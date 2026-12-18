// Main HTTP router: dashboard, admin APIs, worker admin panels, OAuth callbacks, /v1.
import fs from 'node:fs';
import path from 'node:path';
import {
  isLoopbackOrigin, logLine, readBody, safePathname, sendJson, validateHostHeader,
} from './http-utils.mjs';
import { handleAdminRoute, proxyToWorker } from './admin-router.mjs';
import { handleApiRoute } from './api-router.mjs';
import { redactString } from '../security/redaction.mjs';

const STATIC_FILES = {
  '/': ['public/index.html', 'text/html; charset=utf-8'],
  '/index.html': ['public/index.html', 'text/html; charset=utf-8'],
  '/css/app.css': ['public/css/app.css', 'text/css; charset=utf-8'],
  '/js/app.js': ['public/js/app.js', 'application/javascript; charset=utf-8'],
};

function gatewayHost(req, app) {
  return req.headers.host || `${app.host}:${app.port}`;
}

function requireAdmin(app, req, res) {
  const check = app.adminAuth.verify(req);
  if (!check.ok) {
    sendJson(res, 401, { error: { message: 'admin login required', code: check.reason || 'unauthorized' } });
    return null;
  }
  return check;
}

function adminOriginOk(req, res) {
  const origin = req.headers.origin;
  if (origin && !isLoopbackOrigin(origin)) {
    sendJson(res, 403, { error: { message: 'invalid origin for admin request', code: 'invalid_origin' } });
    return false;
  }
  return true;
}

async function readJsonBody(req, res, limit = 1024 * 1024) {
  let raw;
  try {
    raw = await readBody(req, limit);
  } catch (err) {
    sendJson(res, err.code === 'PAYLOAD_TOO_LARGE' ? 413 : 400, { error: { message: err.message, code: err.code || 'bad_request' } });
    return null;
  }
  if (raw.length === 0) return {};
  try {
    const obj = JSON.parse(raw.toString('utf8'));
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('JSON object required');
    return obj;
  } catch (err) {
    sendJson(res, 400, { error: { message: `invalid JSON body: ${err.message}`, code: 'invalid_json' } });
    return null;
  }
}

function serveStatic(app, res, relPath, contentType) {
  const full = path.resolve(app.root, relPath);
  const publicRoot = path.resolve(app.root, 'public');
  if (!full.startsWith(publicRoot + path.sep)) {
    sendJson(res, 404, { error: { message: 'not found', code: 'not_found' } });
    return;
  }
  try {
    const data = fs.readFileSync(full);
    res.writeHead(200, {
      'content-type': contentType,
      'content-length': String(data.length),
      'cache-control': 'no-store',
    });
    res.end(data);
  } catch (err) {
    sendJson(res, 404, { error: { message: 'not found', code: 'not_found' } });
  }
}

async function handleOAuthRoute(app, req, res, { pathname, search, host }) {
  const routes = {
    '/oauth/workbuddy/callback': { workerId: 'workbuddy', workerPath: '/oauth/callback' },
    '/oauth/codearts/callback': { workerId: 'codearts', workerPath: '/oauth/callback' },
    '/auth/callback': { workerId: 'workbuddy', workerPath: '/auth/callback' },
  };
  let target = routes[pathname];
  if (pathname === '/oauth/callback') {
    const wb = app.workers.workers.get('workbuddy');
    const ca = app.workers.workers.get('codearts');
    if (wb && wb.status().process === 'running') target = { workerId: 'workbuddy', workerPath: '/oauth/callback' };
    else if (ca) target = { workerId: 'codearts', workerPath: '/oauth/callback' };
    else target = { workerId: 'workbuddy', workerPath: '/oauth/callback' };
  }
  if (pathname === '/oauth/trae/authorize') {
    return handleTraeOAuthCallback(app, req, res, { search, host });
  }
  if (!target) {
    sendJson(res, 404, { error: { message: 'unknown OAuth callback route', code: 'not_found' } });
    return;
  }
  let worker;
  try {
    worker = app.workers.get(target.workerId);
  } catch {
    sendJson(res, 503, { error: { message: `worker ${target.workerId} is not configured`, code: 'worker_not_configured' } });
    return;
  }
  if (worker.status().process !== 'running') {
    sendJson(res, 503, { error: { message: `worker ${target.workerId} is not running`, code: 'worker_unavailable' } });
    return;
  }
  let body = null;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    try { body = await readBody(req, app.config.limits.maxRequestBodyBytes); } catch (err) {
      sendJson(res, 400, { error: { message: err.message, code: err.code || 'bad_request' } });
      return;
    }
  }
  await proxyToWorker(app, req, res, {
    worker,
    workerPath: target.workerPath,
    query: search ? search.replace(/^\?/, '') : '',
    adminPrefix: null,
    injectShim: false,
    rewriteCookies: false,
    rewriteLocationHeader: false,
    gatewayHost: host,
    body,
  });
}

// Trae OAuth callback mapping is implemented after the worker patch; until
// then return an explicit error instead of silently starting a hidden listener.
async function handleTraeOAuthCallback(app, req, res, { search, host }) {
  let worker;
  try { worker = app.workers.get('trae'); } catch {
    sendJson(res, 503, { error: { message: 'trae worker is not configured', code: 'worker_not_configured' } });
    return;
  }
  if (worker.status().process !== 'running') {
    sendJson(res, 503, { error: { message: 'trae worker is not running', code: 'worker_unavailable' } });
    return;
  }
  const token = app.consumeTraeOAuthToken ? app.consumeTraeOAuthToken(search) : null;
  if (!token) {
    sendJson(res, 400, { error: { message: 'OAuth callback state is unknown or expired', code: 'oauth_state_unknown' } });
    return;
  }
  const callbackUrl = `http://${host}${req.url}`;
  const body = Buffer.from(JSON.stringify({ state: token.state, callback_url: callbackUrl }));
  const headers = {
    'content-type': 'application/json',
    'content-length': String(body.length),
    'x-panel-token': token.panelToken,
    host,
  };
  await proxyToWorker(app, req, res, {
    worker,
    workerPath: '/accounts/login/callback',
    query: '',
    adminPrefix: null,
    injectShim: false,
    rewriteCookies: false,
    rewriteLocationHeader: false,
    gatewayHost: host,
    body,
    headersOverride: headers,
  });
}

async function handleAdminApi(app, req, res, { pathname, search }) {
  const originOk = adminOriginOk(req, res);
  if (!originOk) return;
  if (pathname === '/api/gateway/session' && req.method === 'GET') {
    const check = app.adminAuth.verify(req);
    sendJson(res, 200, { authenticated: check.ok });
    return;
  }
  if (pathname === '/api/gateway/login' && req.method === 'POST') {
    const body = await readJsonBody(req, res, 64 * 1024);
    if (!body) return;
    const token = app.adminAuth.login(body.password);
    if (!token) {
      logLine(app, '[admin-auth] login failed');
      sendJson(res, 401, { error: { message: 'invalid admin password', code: 'invalid_password' } });
      return;
    }
    sendJson(res, 200, { ok: true }, { 'set-cookie': app.adminAuth.cookieHeader(token) });
    return;
  }
  if (pathname === '/api/gateway/logout' && req.method === 'POST') {
    const token = app.adminAuth.getSessionToken(req);
    app.adminAuth.logout(token);
    sendJson(res, 200, { ok: true }, { 'set-cookie': app.adminAuth.clearCookieHeader() });
    return;
  }
  const admin = requireAdmin(app, req, res);
  if (!admin) return;

  if (pathname === '/api/gateway/status' && req.method === 'GET') {
    sendJson(res, 200, app.getStatus());
    return;
  }
  if (pathname === '/api/gateway/shutdown' && req.method === 'POST') {
    sendJson(res, 200, { ok: true, shuttingDown: true });
    setTimeout(() => {
      try { app.requestShutdown('admin-api'); } catch {}
    }, 120).unref?.();
    return;
  }
  if (pathname === '/api/gateway/workers' && req.method === 'GET') {
    sendJson(res, 200, { workers: app.workers.statuses() });
    return;
  }
  const wm = /^\/api\/gateway\/workers\/([a-z0-9-]+)\/(start|stop|restart|logs)$/.exec(pathname);
  if (wm) {
    const [, id, action] = wm;
    if (action === 'logs') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: { message: 'method not allowed', code: 'method_not_allowed' } });
        return;
      }
      try {
        const lines = Math.max(1, Math.min(500, Number(new URLSearchParams(search).get('lines') || 100)));
        const worker = app.workers.get(id);
        sendJson(res, 200, { workerId: id, lines: worker.logsTail(lines), status: worker.status() });
      } catch (err) {
        sendJson(res, 404, { error: { message: err.message, code: err.code || 'not_found' } });
      }
      return;
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: { message: 'method not allowed', code: 'method_not_allowed' } });
      return;
    }
    try {
      let workerStatus;
      if (action === 'start') workerStatus = await app.workers.start(id);
      else if (action === 'stop') workerStatus = await app.workers.stop(id);
      else workerStatus = await app.workers.restart(id);
      if (action !== 'stop') {
        const w = app.workers.get(id);
        if (w.status().process === 'running') {
          try { await app.syncWorkerModels(w); } catch {}
        }
      }
      sendJson(res, 200, { ok: true, action, worker: app.workers.get(id).status() });
    } catch (err) {
      sendJson(res, err.code === 'WORKER_NOT_FOUND' ? 404 : 500, { error: { message: redactString(err.message), code: err.code || 'worker_action_failed' } });
    }
    return;
  }
  if (pathname === '/api/gateway/models' && req.method === 'GET') {
    const q = new URLSearchParams(search);
    const providerId = q.get('provider') || null;
    const searchText = (q.get('q') || '').trim().toLowerCase();
    const enabledOnly = q.get('enabled') === '1';
    let models = app.registry.list({ providerId, enabledOnly });
    if (searchText) {
      models = models.filter((m) => m.publicModelId.toLowerCase().includes(searchText)
        || m.rawModelId.toLowerCase().includes(searchText)
        || m.providerId.toLowerCase().includes(searchText));
    }
    sendJson(res, 200, { models, summary: app.registry.summary() });
    return;
  }
  if (pathname === '/api/gateway/models/refresh' && req.method === 'POST') {
    try {
      await app.refreshModels();
      sendJson(res, 200, { ok: true, summary: app.registry.summary() });
    } catch (err) {
      sendJson(res, 500, { error: { message: redactString(err.message), code: 'model_refresh_failed' } });
    }
    return;
  }
  if (pathname === '/api/gateway/models/toggle' && req.method === 'POST') {
    const body = await readJsonBody(req, res, 64 * 1024);
    if (!body) return;
    const rec = app.registry.setEnabled(body.publicModelId, Boolean(body.enabled));
    if (!rec) {
      sendJson(res, 404, { error: { message: 'model not found', code: 'model_not_found' } });
      return;
    }
    sendJson(res, 200, { ok: true, model: rec });
    return;
  }
  sendJson(res, 404, { error: { message: 'unknown admin API endpoint', code: 'not_found' } });
}

export async function handleRequest(app, req, res) {
  try {
    if (!validateHostHeader(req)) {
      sendJson(res, 421, { error: { message: 'invalid Host header', code: 'invalid_host' } });
      return;
    }
    const parsed = safePathname(req.url || '/');
    if (!parsed) {
      sendJson(res, 400, { error: { message: 'invalid request path', code: 'invalid_path' } });
      return;
    }
    const { pathname, search } = parsed;
    if (pathname === '/healthz') {
      const workers = app.workers.statuses();
      sendJson(res, 200, {
        ok: true,
        service: 'ai-gateway-hub',
        version: app.version,
        pid: process.pid,
        workersOnline: workers.filter((w) => w.process === 'running').length,
        models: app.registry.summary().total,
      });
      return;
    }
    if (pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === 'GET' && Object.prototype.hasOwnProperty.call(STATIC_FILES, pathname)) {
      const [rel, type] = STATIC_FILES[pathname];
      serveStatic(app, res, rel, type);
      return;
    }
    if (pathname.startsWith('/api/gateway/')) {
      await handleAdminApi(app, req, res, { pathname, search });
      return;
    }
    if (pathname.startsWith('/admin/')) {
      const rest = pathname.slice('/admin/'.length);
      const slash = rest.indexOf('/');
      const workerId = slash >= 0 ? rest.slice(0, slash) : rest;
      if (!workerId || !/^[a-z0-9-]+$/.test(workerId)) {
        sendJson(res, 404, { error: { message: 'admin worker not found', code: 'not_found' } });
        return;
      }
      await handleAdminRoute(app, req, res, {
        workerId,
        pathname,
        search,
        gatewayHost: `http://${gatewayHost(req, app)}`,
      });
      return;
    }
    if (pathname === '/oauth/callback' || pathname === '/oauth/workbuddy/callback'
        || pathname === '/oauth/codearts/callback' || pathname === '/auth/callback'
        || pathname === '/oauth/trae/authorize') {
      await handleOAuthRoute(app, req, res, { pathname, search, host: gatewayHost(req, app) });
      return;
    }
    if (pathname === '/v1' || pathname.startsWith('/v1/')) {
      await handleApiRoute(app, req, res, { pathname, search });
      return;
    }
    sendJson(res, 404, { error: { message: 'not found', code: 'not_found' } });
  } catch (err) {
    const message = redactString(err?.message || String(err));
    logLine(app, `[gateway] unhandled error: ${message}`);
    if (!res.headersSent) {
      sendJson(res, 500, { error: { message: 'internal gateway error', code: 'internal_error' } });
    } else if (!res.writableEnded) {
      res.destroy();
    }
  }
}
