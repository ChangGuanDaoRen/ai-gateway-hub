// Unified /v1 API routing with Gateway API key and namespaced models.
import {
  buildResponseHeaders, filterRequestHeaders, logLine, readBody, sendJson,
  sendOpenAiError, waitDrain,
} from './http-utils.mjs';
import { PROTOCOL_PATHS } from '../routing/protocol-capabilities.mjs';
import { RoutingError, routeModel } from '../routing/model-router.mjs';
import { redactString } from '../security/redaction.mjs';

function authFailure(res, reason) {
  sendOpenAiError(res, 401, 'missing or invalid Gateway API key', {
    type: 'authentication_error',
    code: reason || 'invalid_api_key',
  }, { 'www-authenticate': 'Bearer' });
}

export async function handleApiRoute(app, req, res, { pathname, search }) {
  const auth = app.apiAuth.verify(req);
  if (!auth.ok) {
    authFailure(res, auth.reason);
    return;
  }
  if (pathname === '/v1/models') {
    if (req.method !== 'GET') {
      sendOpenAiError(res, 405, 'method not allowed', { code: 'method_not_allowed' }, { allow: 'GET' });
      return;
    }
    try { await app.ensureModelsFresh(); } catch {}
    const models = app.registry.list({ enabledOnly: true }).map((rec) => ({
      id: rec.publicModelId,
      object: 'model',
      created: 0,
      owned_by: rec.providerId,
      provider: rec.providerId,
      raw_model: rec.rawModelId,
      protocols: rec.protocols,
      capabilities: rec.capabilities,
      enabled: rec.enabled,
      status: rec.stale ? 'stale' : rec.status,
      stale: Boolean(rec.stale),
      last_seen: rec.lastSeen,
      metadata_source: rec.metadataSource,
    }));
    sendJson(res, 200, { object: 'list', data: models, gateway: { updated_at: app.registry.updatedAt } });
    return;
  }
  const protocol = PROTOCOL_PATHS[pathname];
  if (!protocol) {
    sendOpenAiError(res, 404, `unknown API endpoint: ${pathname}`, { code: 'not_found' });
    return;
  }
  if (req.method !== 'POST') {
    sendOpenAiError(res, 405, 'method not allowed', { code: 'method_not_allowed' }, { allow: 'POST' });
    return;
  }
  let rawBody;
  try {
    rawBody = await readBody(req, app.config.limits.maxRequestBodyBytes);
  } catch (err) {
    sendOpenAiError(res, err.code === 'PAYLOAD_TOO_LARGE' ? 413 : 400, err.message, { code: err.code || 'invalid_request' });
    return;
  }
  let payload;
  try {
    payload = JSON.parse(rawBody.toString('utf8'));
  } catch (err) {
    sendOpenAiError(res, 400, `invalid JSON request body: ${err.message}`, { code: 'invalid_json' });
    return;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    sendOpenAiError(res, 400, 'request body must be a JSON object', { code: 'invalid_request' });
    return;
  }
  try {
    await app.ensureModelsFresh();
  } catch {}
  let routed;
  try {
    routed = routeModel({
      registry: app.registry,
      workerManager: app.workers,
      publicModelId: payload.model,
      protocol,
    });
  } catch (err) {
    if (err instanceof RoutingError) {
      sendOpenAiError(res, err.status, err.message, { code: err.code });
      return;
    }
    throw err;
  }
  const { record, worker } = routed;
  const rewritten = { ...payload, model: record.rawModelId };
  const body = Buffer.from(JSON.stringify(rewritten), 'utf8');
  const workerHeaders = filterRequestHeaders(req, {
    drop: ['authorization', 'x-api-key', 'host', 'accept-encoding', 'content-length'],
    add: {
      'content-type': 'application/json',
      'content-length': String(body.length),
    },
  });
  if (worker.workerApiKey) workerHeaders.authorization = `Bearer ${worker.workerApiKey}`;
  const ac = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) ac.abort(new Error('client disconnected'));
  };
  res.on('close', onClose);
  let managed;
  const startedAt = Date.now();
  try {
    managed = worker.request({
      method: 'POST',
      path: pathname,
      query: search ? search.replace(/^\?/, '') : '',
      headers: workerHeaders,
      body,
      signal: ac.signal,
    });
    const started = await managed.started;
    const headers = buildResponseHeaders(started.headers);
    if (!res.headersSent) res.writeHead(started.statusCode, headers);
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    for await (const chunk of managed.body) {
      if (res.writableEnded || res.destroyed) break;
      if (!res.write(chunk)) await waitDrain(res);
    }
    await managed.completed;
    if (!res.writableEnded) res.end();
    logLine(app, `[api] ${req.method} ${pathname} provider=${record.providerId} model=${record.publicModelId} status=${started.statusCode} ms=${Date.now() - startedAt}`);
  } catch (err) {
    if (ac.signal.aborted) {
      try { managed?.cancel('client aborted'); } catch {}
      if (!res.writableEnded) res.destroy();
      logLine(app, `[api] ${req.method} ${pathname} provider=${record.providerId} cancelled ms=${Date.now() - startedAt}`);
      return;
    }
    const code = err?.code || 'UPSTREAM_ERROR';
    const message = redactString(err?.message || String(err));
    logLine(app, `[api] ${req.method} ${pathname} provider=${record.providerId} error=${code} ${message}`);
    if (!res.headersSent) {
      const status = code === 'WORKER_NOT_RUNNING' || code === 'WORKER_EXITED' ? 502 : code === 'RESPONSE_BUFFER_LIMIT' ? 502 : 502;
      sendOpenAiError(res, status, message, { type: 'upstream_error', code });
    } else if (!res.writableEnded) {
      res.destroy();
    }
  } finally {
    res.off('close', onClose);
  }
}
