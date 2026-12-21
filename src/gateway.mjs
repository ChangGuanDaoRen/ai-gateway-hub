// Unified gateway HTTP server: admin UI, management API, embedded kernel
// panels (SSO) and OpenAI-compatible forwarding, all on a single port.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {
  sendJson, sendHtml, sendRedirect, sendOpenAiError, readBody, safePathname,
  validateLocalRequest, originMatchesHost, sameSiteOk, queryStringFromSearch, nowIso,
  sanitizeClientError,
} from './util.mjs';
import { proxyAdminPanel, forwardKernelJson, extractApiKey, verifyGatewayApiKey } from './proxy.mjs';
import { OfficialError } from './official/presets.mjs';
import { GatewayRouteError } from './model-catalog.mjs';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const JSON_BODY_LIMIT = 1024 * 1024;

function escapeHtml(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function safeLog(v, max = 120) {
  return String(v ?? '').replace(/[\r\n\t\x00-\x1f]/g, ' ').slice(0, max);
}

export class Gateway {
  constructor({ root, config, secrets, adminAuth, manager, official = null, catalog = null, version = '1.0.0', logger = console }) {
    this.root = root;
    this.config = config;
    this.secrets = secrets;
    this.adminAuth = adminAuth;
    this.manager = manager;
    this.official = official;
    this.catalog = catalog;
    this.version = version;
    this.logger = logger;
    this.publicDir = path.join(root, 'public');
    this.host = config.gateway.host;
    this.port = config.gateway.port;
    this.startedAt = Date.now();
    this.server = null;
    this.gatewayApiKey = String(secrets.gatewayApiKey || '');
    this.limits = {
      maxRequestBodyBytes: config.security?.maxRequestBodyBytes || 64 * 1024 * 1024,
      maxAdminHtmlBytes: config.security?.maxAdminHtmlBytes || 24 * 1024 * 1024,
      // 请求体读取总时长：requestTimeout 在慢请求体上不可靠（实测声明了
      // Content-Length 却不发字节的连接不会被断开），所以自己计时。
      bodyReadTimeoutMs: Number(config.security?.bodyReadTimeoutMs) > 0 ? Number(config.security.bodyReadTimeoutMs) : 120000,
      // 同时进行的推理请求上限：避免上游慢时无限堆叠。
      maxConcurrentInference: Number(config.security?.maxConcurrentInference) > 0 ? Number(config.security.maxConcurrentInference) : 32,
      // 内核推理超时：与官方 API 侧同一套语义（等待头 / 总时长 / SSE 空闲）。
      kernelHeaderTimeoutMs: Number(config.security?.kernelHeaderTimeoutMs) > 0 ? Number(config.security.kernelHeaderTimeoutMs) : 120000,
      kernelTotalTimeoutMs: Number(config.security?.kernelInferenceTimeoutMs) > 0 ? Number(config.security.kernelInferenceTimeoutMs) : 300000,
      kernelStreamIdleTimeoutMs: Number(config.security?.kernelStreamIdleTimeoutMs) > 0 ? Number(config.security.kernelStreamIdleTimeoutMs) : 120000,
    };
    // SSE 长连接上限：独立于推理并发，两者资源模型不同。
    this.maxSseClients = Number(config.security?.maxSseClients) > 0 ? Number(config.security.maxSseClients) : 16;
    this._inflightInference = 0;
    this._sseClients = new Set();
    this._sseMeta = new Map();
    this._onState = (snap) => this.broadcast('state', snap);
    this._onOp = (op) => this.broadcast('op', op);
    this._onLog = (entry) => this.broadcast('log', entry);
    this._onOfficialState = () => { try { this.manager.notifyState(); } catch {} };
  }

  get url() {
    return `http://${this.host}:${this.port}`;
  }

  async start() {
    this.manager.on('state', this._onState);
    this.manager.on('op', this._onOp);
    this.manager.on('log', this._onLog);
    if (this.official && typeof this.official.on === 'function') this.official.on('state', this._onOfficialState);
    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch((err) => this._handleFatal(req, res, err));
    });
    this.server.headersTimeout = 60000;
    this.server.requestTimeout = 0;
    this.server.keepAliveTimeout = 65000;
    await new Promise((resolve, reject) => {
      const onError = (err) => reject(err);
      this.server.once('error', onError);
      this.server.listen(this.port, this.host, () => {
        this.server.off('error', onError);
        resolve();
      });
    });
    const addr = this.server.address();
    if (addr && typeof addr === 'object') this.port = addr.port;
    this.log('INFO', `统一网关已监听 http://${this.host}:${this.port}`);
  }

  async stop() {
    this.manager.off('state', this._onState);
    this.manager.off('op', this._onOp);
    this.manager.off('log', this._onLog);
    if (this.official && typeof this.official.off === 'function') this.official.off('state', this._onOfficialState);
    for (const res of [...this._sseClients]) {
      try { res.end(); } catch {}
      this._dropSseClient(res);
    }
    this._sseClients.clear();
    this._sseMeta.clear();
    if (this.server) {
      await new Promise((resolve) => {
        this.server.close(() => resolve());
        this.server.closeAllConnections?.();
      });
      this.server = null;
    }
  }

  log(level, message) {
    if (typeof this.manager?.log === 'function') this.manager.log(level, message);
    else this.logger.log(`[${nowIso()}] [${level}] ${message}`);
  }

  broadcast(event, data) {
    if (this._sseClients.size === 0) return;
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of this._sseClients) {
      // 写失败要走完整 cleanup（清心跳定时器 + 移出集合），
      // 只 delete 会把定时器和 res 一起留在内存里。
      try { res.write(payload); } catch { this._dropSseClient(res); }
    }
  }

  /** 统一清理入口，幂等：断连、写失败、stop() 都走这里。 */
  _dropSseClient(res) {
    const entry = this._sseMeta.get(res);
    if (entry) {
      if (entry.ping) clearInterval(entry.ping);
      this._sseMeta.delete(res);
    }
    this._sseClients.delete(res);
  }

  _handleFatal(req, res, err) {
    this.log('ERROR', `请求处理异常 ${req.method} ${req.url}: ${err.message}`);
    if (!res.headersSent) sendJson(res, 500, { error: { message: '网关内部错误', code: 'INTERNAL_ERROR' } });
    else if (!res.writableEnded) res.destroy();
  }

  _statusPayload(req) {
    const hostHeader = req.headers.host || `${this.host}:${this.port}`;
    const snap = this.manager.snapshot();
    return {
      gateway: {
        name: 'AI Gateway Hub',
        version: this.version,
        host: this.host,
        port: this.port,
        address: `${this.host}:${this.port}`,
        pid: process.pid,
        startedAt: this.startedAt,
        uptimeSec: Math.floor((Date.now() - this.startedAt) / 1000),
      },
      ...snap,
    };
  }

  _serveFile(res, relPath, method = 'GET') {
    const full = path.resolve(this.publicDir, relPath);
    if (!full.startsWith(path.resolve(this.publicDir) + path.sep)) {
      sendJson(res, 404, { error: { message: 'not found', code: 'not_found' } });
      return;
    }
    fs.readFile(full, (err, data) => {
      if (err) {
        sendJson(res, 404, { error: { message: 'not found', code: 'not_found' } });
        return;
      }
      const ext = path.extname(full).toLowerCase();
      res.writeHead(200, {
        'content-type': MIME[ext] || 'application/octet-stream',
        'content-length': String(data.length),
        'cache-control': 'no-cache',
      });
      if (method === 'HEAD') res.end();
      else res.end(data);
    });
  }

  _kernelNotRunningPage(spec) {
    const title = `${escapeHtml(spec.name)} 暂时不可用`;
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f2f6fa;color:#123044;font:15px/1.6 "Segoe UI","Microsoft YaHei",sans-serif}
.card{max-width:460px;padding:34px 36px;border-radius:16px;background:#fff;border:1px solid #dbe6ef;box-shadow:0 8px 30px rgba(10,45,70,.10);text-align:center}
h1{margin:0 0 10px;font-size:20px}p{margin:0 0 20px;color:#5d7180}a{display:inline-block;padding:9px 18px;border-radius:9px;background:#0b6bcb;color:#fff;text-decoration:none;font-weight:600}a:hover{filter:brightness(1.06)}</style></head>
<body><div class="card"><h1>${title}</h1><p>${escapeHtml(spec.name)} 内核随统一网关常驻运行，当前可能正在启动或异常恢复中，请稍后重试。</p><a href="/">← 返回 AI Gateway Hub 内核卡片</a></div></body></html>`;
  }

  async handle(req, res) {
    const local = validateLocalRequest(req, this.port);
    if (!local.ok) {
      sendJson(res, 403, { error: { message: `拒绝访问: ${local.reason}`, code: 'forbidden_host' } });
      return;
    }
    const rawUrl = req.url || '/';
    const parsed = safePathname(rawUrl);
    if (!parsed) {
      sendJson(res, 400, { error: { message: '非法请求路径', code: 'bad_path' } });
      return;
    }
    const { pathname, rawPathname, search } = parsed;
    const query = queryStringFromSearch(search);
    const method = String(req.method || 'GET').toUpperCase();

    // ---- public pages & assets -------------------------------------------
    if (method === 'GET' || method === 'HEAD') {
      if (pathname === '/healthz') {
        sendJson(res, 200, { ok: true, name: 'ai-gateway-hub', pid: process.pid, uptimeSec: Math.floor((Date.now() - this.startedAt) / 1000) });
        return;
      }
      if (pathname === '/favicon.ico') {
        res.writeHead(204); res.end(); return;
      }
      if (pathname === '/login') {
        this._serveFile(res, 'login.html', method);
        return;
      }
      if (pathname.startsWith('/static/')) {
        const rel = pathname.slice('/static/'.length);
        if (!rel || rel.includes('..')) { sendJson(res, 404, { error: { message: 'not found', code: 'not_found' } }); return; }
        this._serveFile(res, path.posix.join('static', rel), method);
        return;
      }
      if (pathname === '/') {
        const auth = this.adminAuth.verify(req);
        if (!auth.ok) { sendRedirect(res, 302, '/login'); return; }
        this._serveFile(res, 'index.html', method);
        return;
      }
    }

    // ---- embedded kernel panels: /admin/<id>/* ----------------------------
    const adminMatch = pathname.match(/^\/admin\/([a-zA-Z0-9_-]+)(\/.*)?$/);
    if (adminMatch) {
      await this._handleAdminRoute(req, res, {
        id: adminMatch[1],
        hasTrailing: Boolean(adminMatch[2]),
        restDecoded: adminMatch[2] || '',
        rawPathname, query, method,
      });
      return;
    }

    // ---- OpenAI-compatible API: /v1/* --------------------------------------
    if (pathname === '/v1' || pathname.startsWith('/v1/')) {
      await this._handleApiRoute(req, res, { rawPathname, query, method });
      return;
    }

    // ---- gateway management API -------------------------------------------
    if (pathname === '/api/gateway/login') {
      await this._handleLogin(req, res);
      return;
    }
    if (pathname === '/api/gateway/session') {
      const auth = this.adminAuth.verify(req);
      if (!auth.ok) { sendJson(res, 200, { authenticated: false }); return; }
      sendJson(res, 200, { authenticated: true, csrfToken: auth.csrfToken, expiresAt: auth.expiresAt });
      return;
    }
    if (pathname === '/api/gateway/logout') {
      if (method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', code: 'method_not_allowed' } }); return; }
      if (!originMatchesHost(req) || !sameSiteOk(req)) {
        sendJson(res, 403, { error: { message: '跨站请求被拒绝', code: 'csrf_rejected' } });
        return;
      }
      const auth = this.adminAuth.verify(req);
      if (auth.ok) {
        if (!this.adminAuth.verifyCsrf(req, auth)) {
          sendJson(res, 403, { error: { message: 'CSRF 校验失败', code: 'csrf_invalid' } });
          return;
        }
        this.adminAuth.logout(auth.token);
      }
      sendJson(res, 200, { ok: true }, { 'set-cookie': this.adminAuth.clearCookieHeader() });
      return;
    }
    if (pathname.startsWith('/api/gateway/')) {
      await this._handleManagementApi(req, res, { pathname, method });
      return;
    }

    sendJson(res, 404, { error: { message: 'not found', code: 'not_found' } });
  }

  async _handleLogin(req, res) {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: { message: 'method not allowed', code: 'method_not_allowed' } });
      return;
    }
    if (!originMatchesHost(req) || !sameSiteOk(req)) {
      sendJson(res, 403, { error: { message: '跨站请求被拒绝', code: 'csrf_rejected' } });
      return;
    }
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (!ct.includes('application/json')) {
      sendJson(res, 415, { error: { message: 'Content-Type 必须为 application/json', code: 'unsupported_media_type' } });
      return;
    }
    let payload;
    try {
      const raw = await readBody(req, 16 * 1024, { timeoutMs: this.limits.bodyReadTimeoutMs });
      payload = JSON.parse(raw.toString('utf8') || '{}');
    } catch (err) {
      if (err?.code === 'BODY_READ_TIMEOUT') {
        sendJson(res, 408, { error: { message: '读取请求体超时', code: 'request_timeout' } });
        return;
      }
      sendJson(res, 400, { error: { message: '请求体不是合法的 JSON', code: 'bad_request' } });
      return;
    }
    const password = typeof payload.password === 'string' ? payload.password : '';
    const source = req.socket?.remoteAddress || 'unknown';
    const result = this.adminAuth.loginWithRateLimit(password, source);
    if (!result.ok) {
      if (result.rateLimited) {
        sendJson(res, 429, {
          error: { message: `登录失败次数过多，请 ${Math.ceil(result.retryAfterMs / 1000)} 秒后重试`, code: 'rate_limited' },
          retryAfterMs: result.retryAfterMs,
        }, { 'retry-after': String(Math.max(1, Math.ceil(result.retryAfterMs / 1000))) });
      } else {
        this.log('WARN', `管理面板登录失败（来源 ${source}）`);
        sendJson(res, 401, { error: { message: '密码错误', code: 'invalid_password' }, retryAfterMs: result.retryAfterMs || 0 });
      }
      return;
    }
    this.log('INFO', `管理面板登录成功（来源 ${source}）`);
    sendJson(res, 200, { ok: true, csrfToken: result.session.csrfToken, expiresAt: result.session.expiresAt }, {
      'set-cookie': this.adminAuth.cookieHeader(result.session.token),
    });
  }

  async _handleManagementApi(req, res, { pathname, method }) {
    const auth = this.adminAuth.verify(req);
    if (!auth.ok) {
      sendJson(res, 401, { error: { message: '未登录或会话已过期', code: 'UNAUTHENTICATED' } });
      return;
    }
    if (method !== 'GET' && method !== 'HEAD') {
      if (!originMatchesHost(req) || !sameSiteOk(req)) {
        sendJson(res, 403, { error: { message: '跨站请求被拒绝', code: 'csrf_rejected' } });
        return;
      }
      if (!this.adminAuth.verifyCsrf(req, auth)) {
        sendJson(res, 403, { error: { message: 'CSRF 校验失败', code: 'csrf_invalid' } });
        return;
      }
    }
    const sub = pathname.slice('/api/gateway/'.length).replace(/\/+$/, '');
    if (sub === 'status' && method === 'GET') {
      sendJson(res, 200, this._statusPayload(req));
      return;
    }
    if (sub === 'logs' && method === 'GET') {
      const u = new URL(req.url, 'http://127.0.0.1');
      const limit = Number(u.searchParams.get('limit') || 200);
      const kernelId = u.searchParams.get('kernel') || null;
      sendJson(res, 200, { lines: this.manager.getLogs(limit, kernelId) });
      return;
    }
    if (sub === 'events' && method === 'GET') {
      this._handleSse(req, res);
      return;
    }
    if (sub === 'official' || sub.startsWith('official/')) {
      await this._handleOfficialManagement(req, res, { sub, method });
      return;
    }
    sendJson(res, 404, { error: { message: 'not found', code: 'not_found' } });
  }

  async _readJsonObject(req, limitBytes = 64 * 1024) {
    try {
      const raw = await readBody(req, limitBytes, { timeoutMs: this.limits.bodyReadTimeoutMs });
      const obj = JSON.parse(raw.toString('utf8') || '{}');
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('not object');
      return obj;
    } catch (err) {
      const tooLarge = err?.code === 'PAYLOAD_TOO_LARGE';
      const timedOut = err?.code === 'BODY_READ_TIMEOUT';
      const e = new Error(timedOut ? '读取请求体超时' : tooLarge ? '请求体过大' : '请求体不是合法的 JSON 对象');
      e.code = timedOut ? 'BODY_READ_TIMEOUT' : tooLarge ? 'PAYLOAD_TOO_LARGE' : 'INVALID_JSON';
      e.status = timedOut ? 408 : tooLarge ? 413 : 400;
      throw e;
    }
  }

  _sendOfficialError(res, err) {
    const status = Number.isInteger(err?.status) && err.status >= 400 && err.status <= 599 ? err.status : 500;
    const code = err?.code || 'OFFICIAL_ERROR';
    sendJson(res, status, { error: { message: err?.message || String(err), code } });
  }

  async _handleOfficialManagement(req, res, { sub, method }) {
    if (!this.official) {
      sendJson(res, 503, { error: { message: '官方 API 模块未启用', code: 'OFFICIAL_DISABLED' } });
      return;
    }
    const official = this.official;
    const state = () => official.getPublicState();
    try {
      if (sub === 'official/presets') {
        if (method !== 'GET') { sendJson(res, 405, { error: { message: 'method not allowed', code: 'method_not_allowed' } }); return; }
        sendJson(res, 200, official.listPresets());
        return;
      }
      if (sub === 'official/providers') {
        if (method === 'GET') {
          sendJson(res, 200, state());
          return;
        }
        if (method === 'POST') {
          const body = await this._readJsonObject(req, 256 * 1024);
          const provider = official.createProvider(body);
          sendJson(res, 201, { ok: true, provider, ...state() });
          return;
        }
        sendJson(res, 405, { error: { message: 'method not allowed', code: 'method_not_allowed' } });
        return;
      }
      const m = sub.match(/^official\/providers\/([a-z0-9][a-z0-9_-]{0,39})(?:\/(test|refresh-models))?$/);
      if (m) {
        const [, id, action] = m;
        if (!action) {
          if (method === 'PUT') {
            const body = await this._readJsonObject(req, 256 * 1024);
            const provider = official.updateProvider(id, body);
            sendJson(res, 200, { ok: true, provider, ...state() });
            return;
          }
          if (method === 'DELETE') {
            const result = official.deleteProvider(id);
            sendJson(res, 200, { ok: true, deleted: result.deleted, ...state() });
            return;
          }
          sendJson(res, 405, { error: { message: 'method not allowed', code: 'method_not_allowed' } });
          return;
        }
        if (method !== 'POST') { sendJson(res, 405, { error: { message: 'method not allowed', code: 'method_not_allowed' } }); return; }
        if (action === 'test') {
          const test = await official.testProvider(id);
          sendJson(res, 200, { ok: true, test, ...state() });
          return;
        }
        if (action === 'refresh-models') {
          const refresh = await official.refreshModels(id);
          sendJson(res, 200, { ok: true, ...refresh, ...state() });
          return;
        }
      }
      sendJson(res, 404, { error: { message: 'not found', code: 'not_found' } });
    } catch (err) {
      if (err instanceof OfficialError || (Number.isInteger(err?.status) && err?.code)) {
        this._sendOfficialError(res, err);
        return;
      }
      this.log('ERROR', `官方 API 管理请求异常 ${method} ${sub}: ${err.message}`);
      sendJson(res, 500, { error: { message: err.message || '内部错误', code: 'OFFICIAL_ERROR' } });
    }
  }

  _handleSse(req, res) {
    // 上限：SSE 是长连接，无上限时异常客户端可以占满进程。
    if (this._sseClients.size >= this.maxSseClients) {
      sendJson(res, 503, { error: { message: '状态推送连接数已达上限，请稍后重试', code: 'SSE_LIMIT_REACHED' } });
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write(`event: state\ndata: ${JSON.stringify(this._statusPayload(req))}\n\n`);
    this._sseClients.add(res);
    const ping = setInterval(() => {
      try { res.write(': ping\n\n'); } catch { this._dropSseClient(res); }
    }, 15000);
    ping.unref?.();
    this._sseMeta.set(res, { ping, startedAt: Date.now() });
    // req 'close' 与 res 'close' 都挂：只挂 req 时，keep-alive 连接下
    // 响应已结束但 req 不一定立刻 close，清理会滞后。cleanup 幂等，多调无副作用。
    const cleanup = () => this._dropSseClient(res);
    req.on('close', cleanup);
    req.on('aborted', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
  }

  async _handleAdminRoute(req, res, { id, hasTrailing, rawPathname, query, method }) {
    const spec = this.manager.byId.get(id);
    if (!spec) {
      sendJson(res, 404, { error: { message: `未知内核: ${id}`, code: 'unknown_kernel' } });
      return;
    }
    const auth = this.adminAuth.verify(req);
    const wantsJson = method !== 'GET' || String(req.headers.accept || '').includes('application/json') || Boolean(req.headers['x-requested-with']);
    if (!auth.ok) {
      if (wantsJson) sendJson(res, 401, { error: { message: '未登录或会话已过期', code: 'UNAUTHENTICATED' } });
      else sendRedirect(res, 302, '/login');
      return;
    }
    if (method !== 'GET' && method !== 'HEAD') {
      if (!originMatchesHost(req) || !sameSiteOk(req)) {
        sendJson(res, 403, { error: { message: '跨站请求被拒绝', code: 'csrf_rejected' } });
        return;
      }
    }
    if (spec.kind === 'official') {
      if (method === 'GET' || method === 'HEAD') sendRedirect(res, 302, `/#${id}`);
      else sendJson(res, 405, { error: { message: 'method not allowed', code: 'method_not_allowed' } });
      return;
    }
    if (!hasTrailing) {
      sendRedirect(res, 308, `/admin/${id}/${query ? `?${query}` : ''}`);
      return;
    }
    try {
      await this.manager.waitReady(id, { timeoutMs: 3000 });
    } catch {
      if (wantsJson) {
        sendJson(res, 503, { error: { message: `内核 ${spec.name} 当前正在启动或异常恢复中，请稍后重试`, code: 'KERNEL_NOT_RUNNING' } });
      } else {
        sendHtml(res, 503, this._kernelNotRunningPage(spec));
      }
      return;
    }
    // Keep the raw (still percent-encoded) upstream path so the HMAC payload
    // matches exactly what the kernel sees in its request line.
    const prefixRaw = `/admin/${id}`;
    let upstreamPath = rawPathname.startsWith(prefixRaw) ? rawPathname.slice(prefixRaw.length) : '/';
    if (!upstreamPath.startsWith('/')) upstreamPath = `/${upstreamPath}`;
    await proxyAdminPanel({
      req, res, spec, upstreamPath, query,
      internalKey: this.manager.internalKey,
      gatewayHost: req.headers.host || `${this.host}:${this.port}`,
      gatewayPort: this.port,
      maxBodyBytes: this.limits.maxRequestBodyBytes,
      maxHtmlBytes: this.limits.maxAdminHtmlBytes,
      bodyReadTimeoutMs: this.limits.bodyReadTimeoutMs,
    });
  }

  async _handleApiRoute(req, res, { rawPathname, query, method }) {
    const supplied = extractApiKey(req);
    if (!supplied || !verifyGatewayApiKey(supplied, this.gatewayApiKey)) {
      sendOpenAiError(res, 401, '统一网关 API Key 无效或缺失（Authorization: Bearer <gateway api key>）', {
        type: 'invalid_request_error', code: 'invalid_api_key',
      });
      return;
    }
    if (!this.catalog) {
      sendOpenAiError(res, 503, '模型路由未启用', { type: 'service_unavailable', code: 'catalog_disabled' });
      return;
    }
    const pathname = String(rawPathname || '/').replace(/\/+$/, '') || '/';
    const upperMethod = String(method || req.method || 'GET').toUpperCase();

    if (pathname === '/v1/models') {
      if (upperMethod !== 'GET') {
        sendOpenAiError(res, 405, '仅支持 GET /v1/models', { type: 'invalid_request_error', code: 'method_not_allowed' });
        return;
      }
      try {
        const payload = await this.catalog.listPublic();
        sendJson(res, 200, payload);
      } catch (err) {
        this.log('ERROR', `读取实时模型清单失败: ${safeLog(err.message)}`);
        sendOpenAiError(res, 502, '读取实时模型清单失败', { type: 'upstream_error', code: 'model_catalog_error' });
      }
      return;
    }

    const protocol = pathname === '/v1/chat/completions' ? 'chat.completions'
      : pathname === '/v1/responses' ? 'responses'
        : pathname === '/v1/messages' ? 'messages' : null;
    if (!protocol) {
      sendOpenAiError(res, 404, `未知的 API 路径: ${pathname}`, { type: 'invalid_request_error', code: 'not_found' });
      return;
    }
    if (upperMethod !== 'POST') {
      sendOpenAiError(res, 405, `仅支持 POST ${pathname}`, { type: 'invalid_request_error', code: 'method_not_allowed' });
      return;
    }

    let rawBody;
    try {
      rawBody = await readBody(req, this.limits.maxRequestBodyBytes, { timeoutMs: this.limits.bodyReadTimeoutMs });
    } catch (err) {
      const timedOut = err?.code === 'BODY_READ_TIMEOUT';
      const tooLarge = err?.code === 'PAYLOAD_TOO_LARGE';
      sendOpenAiError(res, tooLarge ? 413 : timedOut ? 408 : 400,
        tooLarge ? '请求体过大' : timedOut ? '读取请求体超时' : '读取请求体失败', {
          type: 'invalid_request_error',
          code: tooLarge ? 'payload_too_large' : timedOut ? 'request_timeout' : 'invalid_request',
        });
      return;
    }
    let payload;
    try {
      payload = JSON.parse(rawBody.toString('utf8') || '{}');
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('not an object');
    } catch {
      sendOpenAiError(res, 400, '请求体不是合法的 JSON 对象', { type: 'invalid_request_error', code: 'invalid_json' });
      return;
    }
    const requestedModel = typeof payload.model === 'string' ? payload.model.trim() : '';
    if (!requestedModel) {
      sendOpenAiError(res, 400, '缺少 model 字段', { type: 'invalid_request_error', code: 'model_required' });
      return;
    }
    const requestedProvider = typeof payload.provider === 'string' ? payload.provider.trim() : '';
    if (!requestedProvider) {
      sendOpenAiError(res, 400, '缺少 provider 字段', { type: 'invalid_request_error', code: 'provider_required' });
      return;
    }

    let route;
    try {
      route = await this.catalog.resolve({
        provider: requestedProvider,
        model: requestedModel,
        protocol,
        reasoningEffort: payload.reasoning_effort,
      });
    } catch (err) {
      if (err instanceof GatewayRouteError) {
        sendOpenAiError(res, err.status, err.message, {
          type: err.status >= 500 ? 'service_unavailable' : 'invalid_request_error',
          code: err.code,
        });
      } else {
        this.log('ERROR', `模型路由异常 provider=${safeLog(requestedProvider)} model=${safeLog(requestedModel)}: ${safeLog(err.message || err)}`);
        sendOpenAiError(res, 502, '模型路由失败', { type: 'upstream_error', code: 'routing_error' });
      }
      return;
    }

    // resolve() 是异步的（目录发现可能几百毫秒到几秒）：客户端可能在这期间
    // 已经断开。此时不能再往上游发请求，也不能占并发名额。
    if (res.destroyed || res.writableEnded) {
      this.log('INFO', `API ${upperMethod} ${pathname} provider=${safeLog(route.sourceId)} 客户端在路由解析期间断开，未发上游请求`);
      return;
    }

    const upstreamPayload = { ...payload };
    delete upstreamPayload.provider;
    upstreamPayload.model = route.rawModelId;
    if (route.reasoningEffort) upstreamPayload.reasoning_effort = route.reasoningEffort;
    else delete upstreamPayload.reasoning_effort;

    // 并发推理上限：超过上限直接返回 503，不排队、不把上游拖得更慢。
    if (this._inflightInference >= this.limits.maxConcurrentInference) {
      sendOpenAiError(res, 503, `网关并发推理已达上限（${this.limits.maxConcurrentInference}），请稍后重试`, {
        type: 'service_unavailable', code: 'too_many_concurrent_requests',
      }, { 'retry-after': '1' });
      return;
    }
    this._inflightInference += 1;
    let released = false;
    const releaseSlot = () => { if (!released) { released = true; this._inflightInference -= 1; } };
    // 无论正常结束、出错还是客户端断开，都要归还名额；
    // 同时挂 res close，避免连接被对端掐断时名额永久泄漏。
    res.once('close', releaseSlot);

    const started = Date.now();
    let result = null;
    if (route.kind === 'kernel') {
      const spec = this.manager.byId.get(route.sourceId);
      if (!spec) {
        result = { handled: false, status: 503, code: 'provider_unavailable', message: '提供者不存在' };
      } else {
        try {
          await this.manager.waitReady(route.sourceId, { timeoutMs: 8000 });
          result = await forwardKernelJson({
            req, res, spec,
            kernelKey: this.manager.kernelApiKey(route.sourceId),
            upstreamPath: rawPathname,
            query,
            method: upperMethod,
            body: Buffer.from(JSON.stringify(upstreamPayload), 'utf8'),
            headerTimeoutMs: this.limits.kernelHeaderTimeoutMs,
            totalTimeoutMs: this.limits.kernelTotalTimeoutMs,
            streamIdleTimeoutMs: this.limits.kernelStreamIdleTimeoutMs,
          });
        } catch (err) {
          // Never echo internal paths/ports/keys from kernel start errors to API callers.
          result = {
            handled: false,
            status: err?.code === 'PROVIDER_UNAVAILABLE' ? 503 : 502,
            code: String(err?.code || 'kernel_proxy_error').toLowerCase(),
            message: sanitizeClientError(err?.message || String(err), '内核暂不可用'),
          };
        }
      }
    } else if (route.kind === 'official') {
      if (!this.official) {
        result = { handled: false, status: 503, code: 'provider_unavailable', message: '官方 API 模块未启用' };
      } else {
        try {
          result = await this.official.tryInference(req, res, {
            rawPathname, query, method: upperMethod,
            providerId: route.sourceId, model: route.rawModelId, body: upstreamPayload,
          });
        } catch (err) {
          result = {
            handled: false, status: 502, code: 'upstream_error',
            message: sanitizeClientError(err?.message || String(err), '官方服务商请求失败'),
          };
        }
      }
    } else {
      result = { handled: false, status: 500, code: 'invalid_route', message: '无效的内部路由' };
    }

    releaseSlot();
    const ms = Date.now() - started;
    if (result?.handled) {
      const status = Number(result.status) || 200;
      const level = status >= 500 ? 'ERROR' : status >= 400 ? 'WARN' : 'INFO';
      this.log(level, `API ${upperMethod} ${pathname} provider=${safeLog(route.sourceId)} model=${safeLog(requestedModel)} status=${status} ${ms}ms`);
      return;
    }
    const status = Number(result?.status) || 502;
    const errorCode = String(result?.code || 'upstream_error').toLowerCase();
    this.log('WARN', `API ${upperMethod} ${pathname} provider=${safeLog(route.sourceId)} model=${safeLog(requestedModel)} status=${status} code=${safeLog(errorCode)} ${ms}ms`);
    if (!res.writableEnded && !res.destroyed) {
      if (res.headersSent) {
        try { res.destroy(); } catch {}
      } else {
        sendOpenAiError(res, status, sanitizeClientError(result?.message || '请求失败'), {
          type: status >= 500 ? 'upstream_error' : 'invalid_request_error',
          code: errorCode,
        });
      }
    }
  }
}
