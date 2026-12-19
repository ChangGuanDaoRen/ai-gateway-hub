// Management API for cloud providers, local model runtimes and manual models.
// All routes are protected by the unified admin middleware (session + CSRF).
import { logLine, readBody, sendJson } from './http-utils.mjs';
import { redactString } from '../security/redaction.mjs';
import { AUTH_TYPES } from '../providers/provider-registry.mjs';

async function readJson(req, res, limit = 1024 * 1024) {
  let raw;
  try { raw = await readBody(req, limit); } catch (err) {
    sendJson(res, err.code === 'PAYLOAD_TOO_LARGE' ? 413 : 400, {
      error: { message: err.message, code: err.code || 'bad_request' },
    });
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

function errorResponse(app, res, err, fallbackStatus = 500, { action = null, key = 'provider', entity = null } = {}) {
  const code = err?.code || 'provider_error';
  const message = redactString(err?.message || String(err));
  let status = fallbackStatus;
  if (code === 'PROVIDER_NOT_FOUND' || code === 'PROVIDER_MODEL_NOT_FOUND' || code === 'NOT_A_LOCAL_RUNTIME') status = 404;
  else if (['PROVIDER_ALREADY_EXISTS', 'PROVIDER_ID_CONFLICT', 'PROVIDER_MODEL_EXISTS',
    'RUNTIME_PROCESS_NOT_OWNED', 'RUNTIME_PORT_IN_USE', 'RUNTIME_STOP_FAILED', 'RUNTIME_PROCESS_BUSY',
    'RUNTIME_STOP_REQUIRED', 'PROVIDER_OPERATION_CONFLICT'].includes(code)) status = 409;
  else if (['PROVIDER_CONFIG_INVALID', 'PLAINTEXT_SECRET_FORBIDDEN', 'PROVIDER_PROTOCOL_UNSUPPORTED',
    'PROVIDER_PRESET_UNKNOWN', 'PROVIDER_KEY_MISSING', 'PROVIDER_CONFIG_CONFLICT', 'LOCAL_RUNTIME_LOOPBACK_ONLY',
    'RUNTIME_ACTION_UNSUPPORTED', 'RUNTIME_HOSTING_DISABLED', 'INVALID_MODEL_ALIAS'].includes(code)) status = 400;
  else if (['PROVIDER_DISABLED', 'PROVIDER_STOPPED'].includes(code)) status = 409;
  else if (['STALE_REFRESH_RESPONSE', 'PROVIDER_DELETED', 'operation_cancelled'].includes(code)) status = code === 'operation_cancelled' ? 499 : 409;
  else if (code === 'gateway_shutting_down') status = 503;
  else if (code === 'refresh_queue_full' || code === 'provider_overloaded') status = 429;
  else if (code === 'provider_queue_timeout') status = 503;
  else if (code === 'RUNTIME_START_TIMEOUT') status = 504;
  else if (Number.isInteger(err?.status) && err.status >= 400 && err.status <= 599) status = err.status;
  logLine(app, `[providers] ${code}: ${message}`);
  const body = { ok: false, error: { message, code, status } };
  if (err?.operationId) { body.operationId = err.operationId; body.error.operationId = err.operationId; }
  if (action) body.action = action;
  if (entity) {
    body[key] = entity;
    body.status = entity;
  }
  sendJson(res, status, body);
}

const OPERATION_STATUS_BY_CODE = new Map([
  ['PROVIDER_NOT_FOUND', 404], ['PROVIDER_MODEL_NOT_FOUND', 404], ['NOT_A_LOCAL_RUNTIME', 404],
  ['PROVIDER_ALREADY_EXISTS', 409], ['PROVIDER_ID_CONFLICT', 409], ['PROVIDER_MODEL_EXISTS', 409],
  ['RUNTIME_PROCESS_NOT_OWNED', 409], ['RUNTIME_PORT_IN_USE', 409], ['RUNTIME_STOP_FAILED', 409],
  ['RUNTIME_PROCESS_BUSY', 409], ['PROVIDER_CONFIG_INVALID', 400], ['PLAINTEXT_SECRET_FORBIDDEN', 400],
  ['PROVIDER_PROTOCOL_UNSUPPORTED', 400], ['PROVIDER_PRESET_UNKNOWN', 400], ['PROVIDER_KEY_MISSING', 400],
  ['PROVIDER_CONFIG_CONFLICT', 400], ['LOCAL_RUNTIME_LOOPBACK_ONLY', 400], ['RUNTIME_ACTION_UNSUPPORTED', 400],
  ['RUNTIME_HOSTING_DISABLED', 400], ['INVALID_MODEL_ALIAS', 400], ['PROVIDER_DISABLED', 409],
  ['PROVIDER_STOPPED', 409], ['RUNTIME_START_TIMEOUT', 504], ['RUNTIME_START_FAILED', 502],
  ['RUNTIME_STOP_REQUIRED', 409], ['PROVIDER_OPERATION_CONFLICT', 409],
  ['PROVIDER_TRANSACTION_PARTIAL_FAILURE', 500], ['RUNTIME_TRANSACTION_PARTIAL_FAILURE', 500],
  ['STALE_REFRESH_RESPONSE', 409], ['PROVIDER_DELETED', 409], ['INVALID_STATE_TRANSITION', 500],
  ['operation_cancelled', 499], ['gateway_shutting_down', 503], ['refresh_queue_full', 429],
  ['provider_overloaded', 429], ['provider_queue_timeout', 503],
]);

function operationStatus(code, fallback = 500) {
  if (code && OPERATION_STATUS_BY_CODE.has(code)) return OPERATION_STATUS_BY_CODE.get(code);
  return fallback;
}

function sendOperationResult(app, res, result, { action = null, key = 'provider', okStatus = 200 } = {}) {
  const body = { ...(result || {}) };
  if (action) body.action = body.action || action;
  const entity = body[key] || body.provider || null;
  if (entity) {
    body[key] = entity;
    if (!body.status) body.status = entity;
  }
  const ok = body.ok !== false;
  body.ok = ok;
  if (ok) {
    sendJson(res, okStatus, body);
    return;
  }
  const code = body.error?.code || body.code || 'operation_failed';
  const status = Number.isInteger(body.error?.status) && body.error.status >= 400 && body.error.status <= 599
    ? body.error.status : operationStatus(code, 500);
  if (!body.error) {
    body.error = { code, message: redactString(body.error?.message || body.error || body.code || 'operation failed'), status };
  } else {
    body.error = {
      ...body.error,
      code,
      status,
      message: redactString(body.error.message || body.error || code),
    };
  }
  logLine(app, `[providers] ${action || 'operation'} failed id=${body.providerId || body.id || body[key]?.id || 'unknown'} code=${code} status=${status}`);
  sendJson(res, status, body);
}

function normalizeAlias(pathname) {
  if (pathname === '/api/providers' || pathname.startsWith('/api/providers/')) {
    return `/api/gateway/providers${pathname.slice('/api/providers'.length)}`;
  }
  if (pathname === '/api/runtime' || pathname.startsWith('/api/runtime/')) {
    return `/api/gateway/runtimes${pathname.slice('/api/runtime'.length)}`;
  }
  if (pathname === '/api/models/manage' || pathname.startsWith('/api/models/manage/')) {
    return `/api/gateway/models/manage${pathname.slice('/api/models/manage'.length)}`;
  }
  return pathname;
}

export async function handleProviderRoute(app, req, res, { pathname, search }) {
  const p = normalizeAlias(pathname);
  if (!(p.startsWith('/api/gateway/providers') || p.startsWith('/api/gateway/runtimes')
    || p.startsWith('/api/gateway/provider-presets') || p.startsWith('/api/gateway/models/manage'))) {
    return false;
  }

  if (p === '/api/gateway/provider-presets' && req.method === 'GET') {
    sendJson(res, 200, { presets: app.providers.listPresets(), authTypes: AUTH_TYPES });
    return true;
  }

  // ---- providers ----
  if (p === '/api/gateway/providers') {
    if (req.method === 'GET') {
      sendJson(res, 200, {
        providers: app.providers.list(),
        summary: app.providers.getStatusSummary(),
        diagnostics: app.providers.getDiagnostics ? app.providers.getDiagnostics() : null,
      });
      return true;
    }
    if (req.method === 'POST') {
      const body = await readJson(req, res);
      if (!body) return true;
      try {
        const provider = app.providers.create(body);
        sendJson(res, 201, { ok: true, provider });
      } catch (err) { errorResponse(app, res, err); }
      return true;
    }
    sendJson(res, 405, { error: { message: 'method not allowed', code: 'method_not_allowed' } });
    return true;
  }
  const pm = /^\/api\/gateway\/providers\/([a-z0-9-]+)(?:\/(.*))?$/.exec(p);
  if (pm) {
    const id = pm[1];
    const rest = pm[2] || '';
    try {
      if (rest === '' && req.method === 'GET') {
        const entry = app.providers.getEntry(id);
        sendJson(res, 200, { provider: app.providers.summary(entry), diagnostics: app.providers.getDiagnostics ? app.providers.getDiagnostics() : null });
        return true;
      }
      if (rest === '' && (req.method === 'PUT' || req.method === 'PATCH')) {
        const body = await readJson(req, res);
        if (!body) return true;
        const provider = app.providers.update(id, body);
        sendJson(res, 200, { ok: true, provider });
        return true;
      }
      if (rest === '' && req.method === 'DELETE') {
        const result = await app.providers.remove(id);
        sendJson(res, 200, result);
        return true;
      }
      if (rest === 'start' && req.method === 'POST') {
        const result = await app.providers.start(id);
        sendOperationResult(app, res, result, { action: 'start' });
        return true;
      }
      if (rest === 'stop' && req.method === 'POST') {
        const result = await app.providers.stop(id);
        sendOperationResult(app, res, result, { action: 'stop' });
        return true;
      }
      if (rest === 'enable' && req.method === 'POST') {
        const provider = await app.providers.setEnabled(id, true);
        sendOperationResult(app, res, { ok: true, action: 'enable', provider }, { action: 'enable' });
        return true;
      }
      if (rest === 'disable' && req.method === 'POST') {
        const provider = await app.providers.setEnabled(id, false);
        sendOperationResult(app, res, { ok: true, action: 'disable', provider }, { action: 'disable' });
        return true;
      }
      if (rest === 'auto-start' && req.method === 'POST') {
        const body = await readJson(req, res);
        if (!body) return true;
        if (typeof body.autoStart !== 'boolean') {
          sendJson(res, 400, { error: { message: 'autoStart boolean is required', code: 'bad_request' } });
          return true;
        }
        const provider = await app.providers.setAutoStart(id, body.autoStart);
        sendOperationResult(app, res, { ok: true, action: 'auto-start', provider }, { action: 'auto-start' });
        return true;
      }
      if (rest === 'logs' && req.method === 'GET') {
        const q = new URLSearchParams(search || '');
        const n = Math.max(1, Math.min(500, Number(q.get('lines') || 200)));
        const events = (app.events?.tail ? app.events.tail(500) : [])
          .filter((l) => l.includes(`id=${id}`) || l.includes(`[provider:${id}]`));
        sendJson(res, 200, { providerId: id, lines: events.slice(-n), provider: app.providers.summary(app.providers.getEntry(id)) });
        return true;
      }
      if (rest === 'test' && req.method === 'POST') {
        const result = await app.providers.test(id);
        sendOperationResult(app, res, result, { action: 'test' });
        return true;
      }
      if (rest === 'refresh-models' && req.method === 'POST') {
        const result = await app.providers.refreshModels(id);
        sendOperationResult(app, res, result, { action: 'refresh-models' });
        return true;
      }
      if (rest === 'models' && req.method === 'POST') {
        const body = await readJson(req, res);
        if (!body) return true;
        const modelInput = body.id || body.model || body.rawModelId;
        app.providers.addManualModel(id, {
          id: modelInput,
          ...(body.protocols !== undefined ? { protocols: body.protocols } : {}),
          ...(body.capabilities !== undefined ? { capabilities: body.capabilities } : {}),
        });
        try { await app.providers.refreshModels(id); } catch {}
        const entry = app.providers.getEntry(id);
        const provider = app.providers.summary(entry);
        sendJson(res, 200, { ok: true, action: 'add-model', status: provider, provider });
        return true;
      }
      if (rest === 'models' && req.method === 'DELETE') {
        const q = new URLSearchParams(search || '');
        const body = req.method === 'DELETE' ? await readJson(req, res) : {};
        const modelId = q.get('model') || body?.id || body?.model || body?.rawModelId;
        if (!modelId) {
          sendJson(res, 400, { error: { message: 'model id is required', code: 'provider_model_required' } });
          return true;
        }
        const provider = app.providers.removeManualModel(id, modelId);
        try { await app.providers.refreshModels(id); } catch {}
        sendJson(res, 200, { ok: true, action: 'remove-model', status: provider, provider });
        return true;
      }
      sendJson(res, 404, { error: { message: 'unknown provider endpoint', code: 'not_found' } });
      return true;
    } catch (err) {
      let action = null;
      if (['start', 'stop', 'enable', 'disable', 'auto-start', 'test', 'refresh-models'].includes(rest)) action = rest === 'refresh-models' ? 'refresh-models' : rest;
      else if (rest === 'edit') action = 'update';
      else if (rest === 'delete' || (rest === '' && req.method === 'DELETE')) action = 'delete';
      else if (rest === '' && (req.method === 'PUT' || req.method === 'PATCH')) action = 'update';
      else if (rest === 'models') action = req.method === 'POST' ? 'add-model' : 'remove-model';
      let entity = null;
      try { entity = app.providers.summary(app.providers.getEntry(id)); } catch {}
      errorResponse(app, res, err, 500, { action, key: 'provider', entity });
      return true;
    }
  }

  // ---- local runtimes ----
  if (p === '/api/gateway/runtimes') {
    if (req.method === 'GET') {
      sendJson(res, 200, { runtimes: app.providers.listRuntimes() });
      return true;
    }
    sendJson(res, 405, { error: { message: 'method not allowed', code: 'method_not_allowed' } });
    return true;
  }
  const rm = /^\/api\/gateway\/runtimes\/([a-z0-9-]+)(?:\/(.*))?$/.exec(p);
  if (rm) {
    const id = rm[1];
    const rest = rm[2] || '';
    try {
      const entry = app.providers.getEntry(id);
      if (entry.config.kind !== 'local-runtime') {
        sendJson(res, 404, { error: { message: `not a local runtime: ${id}`, code: 'not_a_local_runtime' } });
        return true;
      }
      if (rest === '' && req.method === 'GET') {
        sendJson(res, 200, { runtime: app.providers.summary(entry) });
        return true;
      }
      if (rest === 'connect' && req.method === 'POST') {
        const result = await app.providers.connectRuntime(id);
        sendOperationResult(app, res, result, { action: 'connect', key: 'runtime' });
        return true;
      }
      if (rest === 'disconnect' && req.method === 'POST') {
        const body = await readJson(req, res);
        if (!body) return true;
        if (body.stopHosted !== undefined && typeof body.stopHosted !== 'boolean') {
          sendJson(res, 400, { error: { message: 'stopHosted must be a JSON boolean', code: 'bad_request' } });
          return true;
        }
        const result = await app.providers.disconnectRuntime(id, { stopHosted: body.stopHosted === true });
        sendOperationResult(app, res, result, { action: 'disconnect', key: 'runtime' });
        return true;
      }
      if (rest === 'host/start' && req.method === 'POST') {
        const result = await app.providers.startHosted(id);
        sendOperationResult(app, res, result, { action: 'host-start', key: 'runtime' });
        return true;
      }
      if (rest === 'host/stop' && req.method === 'POST') {
        const result = await app.providers.stopHosted(id);
        sendOperationResult(app, res, result, { action: 'host-stop', key: 'runtime' });
        return true;
      }
      if (rest === 'logs' && req.method === 'GET') {
        const q = new URLSearchParams(search || '');
        const n = Math.max(1, Math.min(500, Number(q.get('lines') || 200)));
        sendJson(res, 200, app.providers.runtimeLogs(id, n));
        return true;
      }
      if (rest === 'refresh-models' && req.method === 'POST') {
        const result = await app.providers.refreshModels(id);
        sendOperationResult(app, res, result, { action: 'refresh-models', key: 'runtime' });
        return true;
      }
      if (rest === 'models' && req.method === 'GET') {
        sendJson(res, 200, { runtime: app.providers.summary(entry) });
        return true;
      }
      const am = /^models\/(info|load|unload)$/.exec(rest);
      if (am && req.method === 'POST') {
        const body = await readJson(req, res);
        if (!body) return true;
        const model = body.model || body.id;
        if (!model) {
          sendJson(res, 400, { error: { message: 'model is required', code: 'runtime_model_required' } });
          return true;
        }
        const result = await app.providers.runtimeModelAction(id, am[1], model);
        sendOperationResult(app, res, result, { action: `model-${am[1]}`, key: 'runtime' });
        return true;
      }
      sendJson(res, 404, { error: { message: 'unknown runtime endpoint', code: 'not_found' } });
      return true;
    } catch (err) {
      const action = rest === 'host/start' ? 'host-start' : rest === 'host/stop' ? 'host-stop'
        : rest === 'refresh-models' ? 'refresh-models' : rest ? rest.replace(/\//g, '-') : null;
      let entity = null;
      try { entity = app.providers.summary(app.providers.getEntry(id)); } catch {}
      errorResponse(app, res, err, 500, { action, key: 'runtime', entity });
      return true;
    }
  }

  // ---- /api/models/manage aliases ----
  if (p === '/api/gateway/models/manage' || p.startsWith('/api/gateway/models/manage/')) {
    const action = p.slice('/api/gateway/models/manage'.length).replace(/^\//, '');
    if ((action === '' || action === 'list') && req.method === 'GET') {
      const q = new URLSearchParams(search || '');
      const models = app.registry.list({
        providerId: q.get('provider') || null,
        providerType: q.get('type') || null,
        vendor: q.get('vendor') || null,
        protocol: q.get('protocol') || null,
        enabledOnly: q.get('enabled') === '1',
        availableOnly: q.get('available') === '1',
        status: q.get('status') || null,
      });
      sendJson(res, 200, { models, summary: app.registry.summary() });
      return true;
    }
    if (action === 'refresh' && req.method === 'POST') {
      const result = await app.refreshModels();
      sendJson(res, 200, { ok: true, ...result, summary: app.registry.summary() });
      return true;
    }
    if (action === 'toggle' && req.method === 'POST') {
      const body = await readJson(req, res);
      if (!body) return true;
      if (typeof body.enabled !== 'boolean') {
        sendJson(res, 400, { error: { message: 'enabled boolean is required', code: 'bad_request' } });
        return true;
      }
      const rec = app.registry.setEnabled(body.publicModelId, body.enabled);
      if (!rec) {
        sendJson(res, 404, { error: { message: 'model not found', code: 'model_not_found' } });
        return true;
      }
      sendJson(res, 200, { ok: true, model: rec });
      return true;
    }
    if (action === 'alias' && req.method === 'POST') {
      const body = await readJson(req, res);
      if (!body) return true;
      try {
        const rec = app.registry.setAlias(body.publicModelId, body.alias);
        if (!rec) {
          sendJson(res, 404, { error: { message: 'model not found', code: 'model_not_found' } });
          return true;
        }
        sendJson(res, 200, { ok: true, model: rec });
      } catch (err) {
        sendJson(res, 400, { error: { message: redactString(err.message), code: err.code || 'invalid_model_alias' } });
      }
      return true;
    }
    sendJson(res, 404, { error: { message: 'unknown model manage endpoint', code: 'not_found' } });
    return true;
  }

  return false;
}
