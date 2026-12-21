import crypto from 'node:crypto';

export const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'proxy-connection',
]);

export function nowIso() {
  return new Date().toISOString();
}

export function sendJson(res, status, obj, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed || res.headersSent) return;
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

export function sendHtml(res, status, html, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed || res.headersSent) return;
  const body = Buffer.from(html, 'utf8');
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

export function sendOpenAiError(res, status, message, { type = 'invalid_request_error', code = null } = {}, extraHeaders = {}) {
  const error = { message, type };
  if (code) error.code = code;
  sendJson(res, status, { error }, extraHeaders);
}

export function readBody(req, limitBytes, { timeoutMs = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    let timer = null;
    const finish = (fn, arg) => {
      if (done) return;
      done = true;
      if (timer) { clearTimeout(timer); timer = null; }
      req.off?.('data', onData);
      fn(arg);
    };
    const fail = (err) => finish(reject, err);
    const onData = (chunk) => {
      if (done) return;
      total += chunk.length;
      if (total > limitBytes) {
        const err = new Error(`request body exceeds ${limitBytes} bytes`);
        err.code = 'PAYLOAD_TOO_LARGE';
        fail(err);
        req.resume();
        return;
      }
      chunks.push(chunk);
    };
    // 慢请求体自我保护：server.requestTimeout 对「已声明 Content-Length 但
    // 不发字节」的连接实测不生效，所以网关自己计时。超时后中断连接，
    // 不让一个卡住的客户端永久占着套接字。
    if (Number(timeoutMs) > 0) {
      timer = setTimeout(() => {
        const err = new Error(`request body read timeout after ${timeoutMs}ms`);
        err.code = 'BODY_READ_TIMEOUT';
        fail(err);
        // 不立即 destroy：调用方还要把 408 写回去，直接断连客户端什么都收不到。
        // 给一个宽限窗口，写不完再强制断开，避免卡死连接被永久占用。
        const grace = setTimeout(() => { try { req.destroy?.(); } catch {} }, 5000);
        grace.unref?.();
      }, Number(timeoutMs));
      timer.unref?.();
    }
    req.on('data', onData);
    req.on('end', () => finish(resolve, Buffer.concat(chunks, total)));
    req.on('error', (err) => {
      const wrapped = new Error(`failed to read request body: ${err.message}`);
      wrapped.code = 'REQUEST_ABORTED';
      fail(wrapped);
    });
  });
}

/**
 * 流式读取上游响应体，按**实际字节数**限流。
 *
 * 与 `await res.text()` 的区别：后者会先把整个响应体读进内存再截断，
 * maxBytes 只约束返回值、不约束内存峰值。这里边读边累计，超限立刻取消读取
 * 并抛 BODY_TOO_LARGE。
 *
 * 错误分类（调用方靠 code 区分，不要一律当空字符串）：
 *   BODY_TOO_LARGE   超过上限，调用方可降级为截断提示；
 *   BODY_READ_ABORTED 读取被中止（AbortError/超时/连接断开），**必须向上抛**，
 *                    否则会把「没读到」误认为「上游返回了空体」；
 *   BODY_READ_FAILED 其他读取错误（网络中断等）。
 *
 * Content-Length 只做预判（快速失败），不作为唯一依据：分块传输没有它，
 * 且声明值可能与实际不符。
 */
export async function readTextLimited(response, maxBytes = 2 * 1024 * 1024) {
  const limit = Number(maxBytes) > 0 ? Number(maxBytes) : 2 * 1024 * 1024;
  const declared = Number(response?.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > limit) {
    try { await response.body?.cancel?.(); } catch {}
    const err = new Error(`upstream response body declared ${declared} bytes, limit ${limit}`);
    err.code = 'BODY_TOO_LARGE';
    err.limit = limit;
    err.declared = declared;
    throw err;
  }
  const body = response?.body;
  if (!body || typeof body.getReader !== 'function') {
    // 没有可读流（极少见）：退化为整体读取，但仍做上限判断。
    // 注意：这里不再把读取异常吞成空字符串——调用方需要知道「没读到」。
    let text;
    try {
      text = await response.text();
    } catch (err) {
      throw wrapReadError(err, 'BODY_READ_FAILED');
    }
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > limit) {
      const err = new Error(`upstream response body ${bytes} bytes, limit ${limit}`);
      err.code = 'BODY_TOO_LARGE';
      err.limit = limit;
      throw err;
    }
    return text;
  }
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const buf = Buffer.from(value);
      total += buf.length;
      if (total > limit) {
        const err = new Error(`upstream response body exceeds ${limit} bytes`);
        err.code = 'BODY_TOO_LARGE';
        err.limit = limit;
        err.received = total;
        try { await reader.cancel(); } catch {}
        throw err;
      }
      chunks.push(buf);
    }
  } catch (err) {
    if (err?.code === 'BODY_TOO_LARGE') throw err;
    // 读到一半被中断：区分「主动中止/超时」与「网络错误」，但两者都不能当成空体。
    throw wrapReadError(err, 'BODY_READ_ABORTED');
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

function wrapReadError(err, fallbackCode) {
  const name = String(err?.name || '');
  const code = name === 'AbortError' ? 'BODY_READ_ABORTED'
    : name === 'TimeoutError' ? 'BODY_READ_TIMEOUT'
      : (err?.code === 'ECONNRESET' || err?.code === 'ECONNABORTED') ? 'BODY_READ_ABORTED'
        : fallbackCode;
  const wrapped = new Error(`upstream response body read failed: ${err?.message || String(err)}`);
  wrapped.code = code;
  wrapped.cause = err;
  return wrapped;
}

export function sendRedirect(res, status, location) {
  if (res.writableEnded || res.destroyed || res.headersSent) return;
  res.writeHead(status, { location, 'content-length': '0', 'cache-control': 'no-store' });
  res.end();
}

export function parseCookies(req) {
  const out = {};
  const raw = req.headers?.cookie;
  if (typeof raw !== 'string') return out;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const name = part.slice(0, idx).trim();
    if (!name || Object.prototype.hasOwnProperty.call(out, name)) continue;
    try { out[name] = decodeURIComponent(part.slice(idx + 1).trim()); } catch { out[name] = part.slice(idx + 1).trim(); }
  }
  return out;
}

export function safePathname(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/')) return null;
  const qIdx = rawUrl.indexOf('?');
  const rawPath = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
  const search = qIdx >= 0 ? rawUrl.slice(qIdx) : '';
  if (rawPath.includes('\0') || rawPath.includes('\\')) return null;
  let decoded;
  try { decoded = decodeURIComponent(rawPath); } catch { return null; }
  if (decoded.includes('\0') || decoded.includes('\\')) return null;
  const parts = decoded.split('/');
  if (parts.some((p) => p === '..' || p === '.')) return null;
  if (!decoded.startsWith('/')) return null;
  return { pathname: decoded, rawPathname: rawPath, search };
}

export function queryStringFromSearch(search) {
  return typeof search === 'string' && search.startsWith('?') ? search.slice(1) : (search || '');
}

export function isLoopbackHostname(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

export function parseHostHeader(hostValue) {
  if (typeof hostValue !== 'string' || !hostValue.trim()) return null;
  const trimmed = hostValue.trim().toLowerCase();
  try {
    const u = new URL(`http://${trimmed}`);
    return { hostname: u.hostname.replace(/^\[|\]$/g, ''), port: u.port || '' };
  } catch {
    return null;
  }
}

export function isLoopbackAddress(addr) {
  const a = String(addr || '');
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

// Defense-in-depth for a loopback-only admin gateway: peer must be loopback,
// Host header must be a loopback host on the actual listening port.
export function validateLocalRequest(req, listenPort) {
  if (!isLoopbackAddress(req.socket?.remoteAddress)) return { ok: false, reason: 'remote_not_loopback' };
  const host = parseHostHeader(req.headers?.host);
  if (!host) return { ok: false, reason: 'host_missing' };
  if (!isLoopbackHostname(host.hostname)) return { ok: false, reason: 'host_not_loopback' };
  const expectedPort = String(listenPort);
  if (host.port) {
    if (host.port !== expectedPort) return { ok: false, reason: 'host_port_mismatch' };
  } else if (expectedPort !== '80') {
    return { ok: false, reason: 'host_port_missing' };
  }
  return { ok: true, host: req.headers.host };
}

export function originMatchesHost(req) {
  const origin = req.headers?.origin;
  if (!origin) return true;
  try {
    const u = new URL(origin);
    const host = parseHostHeader(req.headers?.host);
    if (!host) return false;
    const originPort = u.port || (u.protocol === 'https:' ? '443' : '80');
    const reqPort = host.port || '80';
    return isLoopbackHostname(u.hostname) && String(originPort) === String(reqPort) && (req.headers.host || '').toLowerCase() === u.host.toLowerCase();
  } catch {
    return false;
  }
}

export function sameSiteOk(req) {
  const site = String(req.headers?.['sec-fetch-site'] || '').toLowerCase();
  return site === '' || site === 'same-origin' || site === 'none';
}

export function filterRequestHeaders(req, { drop = [], add = {} } = {}) {
  const dropSet = new Set([...HOP_BY_HOP, 'content-length', ...drop].map((h) => h.toLowerCase()));
  const out = {};
  for (const [k, v] of Object.entries(req.headers || {})) {
    const lower = k.toLowerCase();
    if (dropSet.has(lower)) continue;
    if (v === undefined) continue;
    out[lower] = v;
  }
  for (const [k, v] of Object.entries(add)) {
    if (v !== undefined && v !== null) out[k.toLowerCase()] = v;
  }
  return out;
}

export function timingEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a ?? ''), 'utf8').digest();
  const hb = crypto.createHash('sha256').update(String(b ?? ''), 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function logLine(level, message) {
  const line = `[${nowIso()}] [${String(level || 'INFO').toUpperCase()}] ${message}`;
  console.log(line);
  return line;
}

export function sanitizeClientError(value, fallback = '请求失败') {
  let text = String(value ?? '').trim();
  if (!text) return fallback;
  text = text
    .replace(/aigw-[a-z0-9_-]+-\S+/gi, '[internal]')
    .replace(/\bsk-[A-Za-z0-9_-]{4,}\b/g, '[key]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [key]')
    .replace(/https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?[^\s"'）)]*/gi, '[internal-url]')
    .replace(/\b(?:127\.0\.0\.1|localhost):\d+\b/gi, '[internal-url]')
    .replace(/[A-Za-z]:[\\/][^\s"'）)]+/g, '[internal-path]')
    .replace(/\/(?:tools|Users|home)\/[^\s"'）)]+/g, '[internal-path]');
  return text.slice(0, 400);
}
