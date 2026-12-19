// Main HTTP router: dashboard, admin APIs, worker admin panels, OAuth callbacks, /v1.
import fs from 'node:fs';
import path from 'node:path';
import {
  logLine, readBody, safePathname, sendJson, validateHostHeader,
} from './http-utils.mjs';
import { handleAdminRoute, proxyToWorker } from './admin-router.mjs';
import { handleApiRoute } from './api-router.mjs';
import { handleProviderRoute } from './provider-router.mjs';
import { redactString } from '../security/redaction.mjs';
import {
  enforceAdminAccess, isAdminProtectedPath, validateAdminOrigin, SPA_VIEW_PATHS,
} from '../security/admin-middleware.mjs';

const STATIC_FILES = {
  '/': ['public/index.html', 'text/html; charset=utf-8'],
  '/index.html': ['public/index.html', 'text/html; charset=utf-8'],
  '/login': ['public/login.html', 'text/html; charset=utf-8'],
  '/css/app.css': ['public/css/app.css', 'text/css; charset=utf-8'],
  '/js/app.js': ['public/js/app.js', 'application/javascript; charset=utf-8'],
};

function gatewayHost(req, app) {
  return req.headers.host || `${app.host}:${app.port}`;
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
  const explicitRoutes = {
    '/oauth/workbuddy/callback': { workerId: 'workbuddy', workerPath: '/oauth/callback' },
    '/oauth/codearts/callback': { workerId: 'codearts', workerPath: '/oauth/callback' },
    '/auth/callback': { workerId: 'workbuddy', workerPath: '/auth/callback' },
  };
  if (pathname === '/oauth/trae/authorize') {
    return handleTraeOAuthCallback(app, req, res, { search, host });
  }
  let target = explicitRoutes[pathname] || null;
  if (pathname === '/oauth/callback') {
    const resolved = app.resolveOAuthCallbackTarget ? app.resolveOAuthCallbackTarget(search) : { ok: true, workerId: null };
    if (!resolved.ok) {
      sendJson(res, resolved.status || 400, { error: { message: resolved.message || 'invalid OAuth callback state', code: resolved.code || 'oauth_state_invalid' } });
      return;
    }
    if (resolved.workerId) {
      target = { workerId: resolved.workerId, workerPath: '/oauth/callback' };
    } else {
      // Legacy root callback compatibility: do not infer the target from
      // whichever worker happens to be running. Provider-specific callbacks
      // are preferred; for untagged legacy callbacks use stable configured
      // worker defaults, and explicit provider-specific paths for concurrency.
      const jobs = app.workers;
      let hasCodeArts = false;
      let hasWorkBuddy = false;
      try { jobs.get('codearts'); hasCodeArts = true; } catch {}
      try { jobs.get('workbuddy'); hasWorkBuddy = true; } catch {}
      const params = new URLSearchParams(String(search || '').replace(/^\?/, ''));
      const looksCodeArtsPortal = Boolean(params.get('secret') && params.get('redirect'));
      if (looksCodeArtsPortal) target = { workerId: hasCodeArts ? 'codearts' : 'workbuddy', workerPath: '/oauth/callback' };
      else target = { workerId: hasWorkBuddy ? 'workbuddy' : 'codearts', workerPath: '/oauth/callback' };
    }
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
  const consumed = app.consumeTraeOAuthResult
    ? app.consumeTraeOAuthResult(search)
    : { ok: Boolean(app.consumeTraeOAuthToken?.(search)), entry: app.consumeTraeOAuthToken?.(search) };
  const token = consumed.ok ? consumed.entry : null;
  if (!token) {
    sendJson(res, consumed.status || 400, {
      error: { message: consumed.message || 'OAuth callback state is unknown or expired', code: consumed.code || 'oauth_state_unknown' },
    });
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
  if (worker.gatewayManaged) {
    headers['x-aigw-internal-auth'] = worker.createInternalAuthHeader({
      method: 'POST', path: '/accounts/login/callback', query: '',
    });
  }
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

function sendWorkerOperation(res, action, workerStatus, { extra = {}, failureError = null } = {}) {
  let ok = true;
  let error = failureError;
  if (!error) {
    if (action === 'start' || action === 'restart') {
      if (!(workerStatus.process === 'running' && workerStatus.ipc === 'ready')) {
        ok = false;
        error = {
          code: workerStatus.process === 'failed' ? 'worker_start_failed' : 'worker_unavailable',
          message: workerStatus.lastError || `worker did not become ready (process=${workerStatus.process}, ipc=${workerStatus.ipc})`,
          status: workerStatus.enabled === false ? 409 : 500,
        };
      }
    } else if (action === 'stop') {
      if (workerStatus.process !== 'stopped') {
        ok = false;
        error = {
          code: 'worker_stop_failed',
          message: workerStatus.lastError || `worker process is still present (process=${workerStatus.process})`,
          status: 500,
        };
      }
    } else if (action === 'refresh-models' && extra.refreshError) {
      ok = false;
      error = { code: 'worker_refresh_failed', message: String(extra.refreshError), status: 502 };
    }
  }
  const body = {
    ok,
    action,
    ...(workerStatus?.operationId ? { operationId: workerStatus.operationId } : {}),
    status: workerStatus,
    worker: workerStatus,
    ...(extra.models ? { models: extra.models } : {}),
    ...(extra.result ? { result: extra.result } : {}),
  };
  if (error) body.error = { ...error, message: redactString(error.message || String(error)) };
  sendJson(res, ok ? 200 : (error?.status || 500), body);
}

async function handleAdminApi(app, req, res, { pathname, search, adminSession }) {
  if (pathname === '/api/gateway/logout' && req.method === 'POST') {
    app.adminAuth.logout(adminSession?.token || app.adminAuth.getSessionToken(req));
    logLine(app, '[admin-auth] logout');
    sendJson(res, 200, { ok: true }, { 'set-cookie': app.adminAuth.clearCookieHeader() });
    return;
  }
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
    sendJson(res, 200, { workers: app.workers.statuses(), summary: app.workers.summary() });
    return;
  }
  if (pathname === '/api/gateway/operations' && req.method === 'GET') {
    const q = new URLSearchParams(search);
    const limit = Number(q.get('limit') || 100);
    const ops = app.operations.list({
      status: q.get('status') || null,
      resourceId: q.get('resourceId') || null,
      resourceType: q.get('resourceType') || null,
      limit: Number.isFinite(limit) ? limit : 100,
    });
    sendJson(res, 200, {
      operations: ops,
      active: app.coordinator.list().filter((o) => !['succeeded', 'failed', 'partial_failure', 'cancelled'].includes(o.status)),
      scheduler: app.refreshScheduler.stats(),
    });
    return;
  }
  if (pathname === '/api/gateway/operations' && req.method === 'POST') {
    const body = await readJsonBody(req, res, 64 * 1024);
    if (!body) return;
    const resourceType = String(body.resourceType || '').trim();
    const resourceId = String(body.resourceId || '').trim();
    const action = String(body.action || '').trim();
    if (!resourceType || !resourceId || !action) {
      sendJson(res, 400, { ok: false, error: { message: 'resourceType, resourceId and action are required', code: 'bad_request', status: 400 } });
      return;
    }
    try {
      let result;
      if (resourceType === 'worker') {
        if (action === 'start') result = await app.workers.start(resourceId);
        else if (action === 'stop') result = await app.workers.stop(resourceId);
        else if (action === 'restart') result = await app.workers.restart(resourceId);
        else if (action === 'refresh-models') result = await app.syncWorkerModels(app.workers.get(resourceId));
        else if (action === 'auto-start') result = await app.workers.setAutoStart(resourceId, body.params?.autoStart);
        else {
          sendJson(res, 400, { ok: false, error: { message: `unsupported worker operation: ${action}`, code: 'operation_action_unsupported', status: 400 } });
          return;
        }
      } else if (resourceType === 'provider' || resourceType === 'runtime') {
        const m = app.providers;
        if (action === 'start') result = await m.start(resourceId);
        else if (action === 'stop') result = await m.stop(resourceId);
        else if (action === 'enable') result = await m.setEnabled(resourceId, true);
        else if (action === 'disable') result = await m.setEnabled(resourceId, false);
        else if (action === 'delete') result = await m.remove(resourceId);
        else if (action === 'refresh-models') result = await m.refreshModels(resourceId, { idempotencyKey: body.idempotencyKey || null });
        else if (action === 'connect') result = await m.connectRuntime(resourceId);
        else if (action === 'disconnect') result = await m.disconnectRuntime(resourceId, { stopHosted: body.params?.stopHosted === true });
        else if (action === 'host-start') result = await m.startHosted(resourceId);
        else if (action === 'host-stop') result = await m.stopHosted(resourceId);
        else if (action === 'test') result = await m.test(resourceId);
        else {
          sendJson(res, 400, { ok: false, error: { message: `unsupported provider operation: ${action}`, code: 'operation_action_unsupported', status: 400 } });
          return;
        }
      } else {
        sendJson(res, 400, { ok: false, error: { message: `unsupported resourceType: ${resourceType}`, code: 'operation_action_unsupported', status: 400 } });
        return;
      }
      const operationId = result?.operationId || null;
      sendJson(res, 200, {
        ok: true, accepted: true, operationId,
        operation: operationId ? app.operations.get(operationId) : null,
        result,
      });
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : 500;
      sendJson(res, status, {
        ok: false,
        ...(err?.operationId ? { operationId: err.operationId } : {}),
        error: { code: err?.code || 'operation_failed', message: redactString(err?.message || String(err)), status },
      });
    }
    return;
  }
  const opDetail = /^\/api\/gateway\/operations\/(op_[a-f0-9-]+)$/.exec(pathname);
  if (opDetail && req.method === 'GET') {
    const op = app.operations.get(opDetail[1]);
    if (!op) { sendJson(res, 404, { error: { message: 'operation not found', code: 'operation_not_found' } }); return; }
    sendJson(res, 200, { operation: op });
    return;
  }
  const opCancel = /^\/api\/gateway\/operations\/(op_[a-f0-9-]+)\/cancel$/.exec(pathname);
  if (opCancel && req.method === 'POST') {
    const result = await app.operations.cancel(opCancel[1]);
    const status = result.ok ? 200 : (result.status || 400);
    sendJson(res, status, result);
    return;
  }
  if (pathname === '/api/gateway/metrics' && req.method === 'GET') {
    sendJson(res, 200, app.getMetrics());
    return;
  }
  const workerDetail = /^\/api\/gateway\/workers\/([a-z0-9-]+)$/.exec(pathname);
  if (workerDetail && req.method === 'GET') {
    try {
      const worker = app.workers.get(workerDetail[1]);
      const models = app.registry.list({ providerId: worker.id });
      sendJson(res, 200, { worker: worker.status(), logs: worker.logsTail(100), models, providerSummary: app.registry.providerSummary(worker.id) });
    } catch (err) {
      sendJson(res, 404, { error: { message: redactString(err.message), code: err.code || 'not_found' } });
    }
    return;
  }
  const wm = /^\/api\/gateway\/workers\/([a-z0-9-]+)\/(start|stop|restart|logs|auto-start|refresh-models)$/.exec(pathname);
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
      if (action === 'auto-start') {
        const body = await readJsonBody(req, res, 64 * 1024);
        if (!body) return;
        if (typeof body.autoStart !== 'boolean') {
          sendJson(res, 400, {
            ok: false, action,
            error: { message: 'autoStart boolean is required', code: 'bad_request', status: 400 },
          });
          return;
        }
        const worker = app.workers.setAutoStart(id, body.autoStart);
        sendWorkerOperation(res, action, worker);
        return;
      }
      if (action === 'refresh-models') {
        const worker = app.workers.get(id);
        if (worker.status().process !== 'running' || worker.status().ipc !== 'ready') {
          sendWorkerOperation(res, action, worker.status(), {
            failureError: { code: 'worker_unavailable', message: `worker ${id} is not running`, status: 503 },
          });
          return;
        }
        const result = await app.syncWorkerModels(worker);
        const status = worker.status();
        sendWorkerOperation(res, action, status, {
          extra: {
            result,
            models: app.registry.list({ providerId: id }),
            refreshError: result?.error || (result?.status === 'unavailable' ? result.lastError : null),
          },
        });
        return;
      }
      const worker = app.workers.get(id);
      if ((action === 'start' || action === 'restart') && !worker.enabled) {
        sendWorkerOperation(res, action, worker.status(), {
          failureError: { code: 'worker_disabled', message: `worker ${id} is disabled`, status: 409 },
        });
        return;
      }
      let workerStatus;
      if (action === 'start') workerStatus = await app.workers.start(id);
      else if (action === 'stop') workerStatus = await app.workers.stop(id);
      else workerStatus = await app.workers.restart(id);
      if (action !== 'stop') {
        const w = app.workers.get(id);
        if (w.status().process === 'running' && w.status().ipc === 'ready') {
          try { await app.syncWorkerModels(w); } catch {}
        }
      } else {
        app.registry.markProviderUnavailable(id, 'worker stopped');
      }
      sendWorkerOperation(res, action, app.workers.get(id).status());
    } catch (err) {
      const status = err.code === 'WORKER_NOT_FOUND' ? 404
        : (err.code === 'WORKER_STATE_INVALID' ? 400 : 500);
      let workerStatus = null;
      try { workerStatus = app.workers.get(id).status(); } catch {}
      sendJson(res, status, {
        ok: false,
        action,
        ...(workerStatus ? { status: workerStatus, worker: workerStatus } : {}),
        error: { message: redactString(err.message), code: err.code || 'worker_action_failed', status },
      });
    }
    return;
  }
  if (pathname === '/api/gateway/models' && req.method === 'GET') {
    const q = new URLSearchParams(search);
    const providerId = q.get('provider') || null;
    const searchText = (q.get('q') || '').trim().toLowerCase();
    const enabledOnly = q.get('enabled') === '1';
    const providerType = q.get('type') || q.get('providerType') || null;
    const vendor = q.get('vendor') || null;
    const protocol = q.get('protocol') || null;
    const capability = q.get('capability') || null;
    const capabilityValue = q.get('value');
    const modelStatus = q.get('status') || null;
    const availableOnly = q.get('available') === '1';
    let models = app.registry.list({ providerId, enabledOnly, providerType, vendor, protocol, status: modelStatus, availableOnly });
    if (capability) {
      models = models.filter((m) => {
        const v = m.capabilities?.[capability];
        if (capabilityValue === 'true') return v === true;
        if (capabilityValue === 'false') return v === false;
        if (capabilityValue === 'unknown') return v === 'unknown';
        return v !== undefined;
      });
    }
    if (searchText) {
      models = models.filter((m) => m.publicModelId.toLowerCase().includes(searchText)
        || m.rawModelId.toLowerCase().includes(searchText)
        || m.providerId.toLowerCase().includes(searchText)
        || String(m.vendor || '').toLowerCase().includes(searchText));
    }
    sendJson(res, 200, {
      models,
      summary: app.registry.summary(),
      providers: app.providers.list(),
      workers: app.workers.statuses(),
    });
    return;
  }
  if (pathname === '/api/gateway/models/refresh' && req.method === 'POST') {
    try {
      const result = await app.refreshModels();
      sendJson(res, 200, { ok: true, ...result, summary: app.registry.summary() });
    } catch (err) {
      sendJson(res, 500, { error: { message: redactString(err.message), code: 'model_refresh_failed' } });
    }
    return;
  }
  if (pathname === '/api/gateway/models/toggle' && req.method === 'POST') {
    const body = await readJsonBody(req, res, 64 * 1024);
    if (!body) return;
    if (typeof body.enabled !== 'boolean') {
      sendJson(res, 400, { error: { message: 'enabled boolean is required', code: 'bad_request' } });
      return;
    }
    const rec = app.registry.setEnabled(body.publicModelId, body.enabled);
    if (!rec) {
      sendJson(res, 404, { error: { message: 'model not found', code: 'model_not_found' } });
      return;
    }
    sendJson(res, 200, { ok: true, model: rec });
    return;
  }
  if (pathname === '/api/gateway/models/alias' && req.method === 'POST') {
    const body = await readJsonBody(req, res, 64 * 1024);
    if (!body) return;
    try {
      const rec = app.registry.setAlias(body.publicModelId, body.alias);
      if (!rec) {
        sendJson(res, 404, { error: { message: 'model not found', code: 'model_not_found' } });
        return;
      }
      sendJson(res, 200, { ok: true, model: rec });
    } catch (err) {
      sendJson(res, 400, { error: { message: redactString(err.message), code: err.code || 'invalid_model_alias' } });
    }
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
      // Liveness only: minimal, no internal topology details.
      sendJson(res, 200, {
        ok: true,
        service: 'ai-gateway-hub',
        version: app.version,
        pid: process.pid,
        uptimeMs: app.startedAt ? Date.now() - Date.parse(app.startedAt) : 0,
      });
      return;
    }
    if (pathname === '/readyz') {
      const readiness = app.getReadiness();
      sendJson(res, readiness.ready ? 200 : 503, {
        ok: readiness.ready,
        ready: readiness.ready,
        reasons: readiness.reasons,
      });
      return;
    }
    if (pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (pathname === '/login' && req.method === 'GET') {
      serveStatic(app, res, 'public/login.html', 'text/html; charset=utf-8');
      return;
    }
    if (pathname === '/api/gateway/session' && req.method === 'GET') {
      const check = app.adminAuth.verify(req);
      sendJson(res, 200, {
        authenticated: check.ok,
        csrfToken: check.ok ? check.csrfToken : null,
        expiresAt: check.ok ? new Date(check.expiresAt).toISOString() : null,
      });
      return;
    }
    if (pathname === '/api/gateway/login' && req.method === 'POST') {
      if (!validateAdminOrigin(app, req, res)) return;
      const body = await readJsonBody(req, res, 64 * 1024);
      if (!body) return;
      const source = String(req.socket?.remoteAddress || req.connection?.remoteAddress || 'unknown');
      const result = app.adminAuth.loginWithRateLimit(body.password, source);
      if (!result.ok) {
        if (result.rateLimited) {
          const retryAfterSec = Math.max(1, Math.ceil((result.retryAfterMs || 0) / 1000));
          logLine(app, `[admin-auth] login rate limited source=${source} failures=${result.failures ?? 'unknown'} retryAfterMs=${result.retryAfterMs}`);
          sendJson(res, 429, {
            error: { message: 'too many failed login attempts; please try again later', code: 'login_rate_limited' },
          }, { 'retry-after': String(retryAfterSec) });
          return;
        }
        logLine(app, `[admin-auth] login failed source=${source} failures=${result.failures ?? 'unknown'}`);
        sendJson(res, 401, { error: { message: 'invalid admin password', code: 'invalid_password' } });
        return;
      }
      logLine(app, '[admin-auth] login ok');
      sendJson(res, 200, { ok: true, csrfToken: result.session.csrfToken }, {
        'set-cookie': app.adminAuth.cookieHeader(result.session.token),
      });
      return;
    }
    if (req.method === 'GET' && Object.prototype.hasOwnProperty.call(STATIC_FILES, pathname)) {
      const [rel, type] = STATIC_FILES[pathname];
      serveStatic(app, res, rel, type);
      return;
    }
    // ES module assets under public/js and stylesheets under public/css.
    if (req.method === 'GET' && /^\/(js|css)\/[A-Za-z0-9._\/-]+$/.test(pathname)
        && !pathname.includes('..') && /\.(js|css)$/.test(pathname)) {
      const rel = `public${pathname}`;
      const type = pathname.endsWith('.js') ? 'application/javascript; charset=utf-8' : 'text/css; charset=utf-8';
      serveStatic(app, res, rel, type);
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
    let adminSession = null;
    if (isAdminProtectedPath(pathname)) {
      adminSession = enforceAdminAccess(app, req, res, { pathname, search });
      if (!adminSession) return;
    }
    if (await handleProviderRoute(app, req, res, { pathname, search })) return;
    if (pathname.startsWith('/api/gateway/')) {
      await handleAdminApi(app, req, res, { pathname, search, adminSession });
      return;
    }
    if (pathname === '/providers' || pathname.startsWith('/providers/')
        || pathname === '/runtimes' || pathname.startsWith('/runtimes/')
        || pathname === '/kernels' || pathname.startsWith('/kernels/')
        || SPA_VIEW_PATHS.has(pathname)) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(res, 405, { error: { message: 'method not allowed', code: 'method_not_allowed' } });
        return;
      }
      serveStatic(app, res, 'public/index.html', 'text/html; charset=utf-8');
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
        adminSession,
      });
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
