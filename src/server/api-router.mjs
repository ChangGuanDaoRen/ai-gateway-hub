// Unified /v1 API routing with Gateway API key and namespaced models.
import {
  buildResponseHeaders, filterRequestHeaders, logLine, readBody, sendJson,
  sendOpenAiError, waitDrain,
} from './http-utils.mjs';
import { PROTOCOL_PATHS } from '../routing/protocol-capabilities.mjs';
import { RoutingError, routeModel } from '../routing/model-router.mjs';
import { redactString } from '../security/redaction.mjs';

function sourceIsActive(app, rec) {
  if (rec.providerType === 'kernel-worker' || !rec.providerType) {
    try {
      const st = app.workers.get(rec.providerId).status();
      return st.enabled && st.process === 'running' && st.ipc === 'ready';
    } catch { return false; }
  }
  const entry = app.providers.entries.get(rec.providerId);
  if (!entry || !entry.config.enabled) return false;
  if (entry.config.kind === 'local-runtime') {
    return entry.runtimeState === 'connected' && entry.runtimeConnected === true;
  }
  return entry.runtimeState === 'running';
}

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
    const models = app.registry.list({ enabledOnly: true, availableOnly: true })
      .filter((rec) => sourceIsActive(app, rec))
      .map((rec) => ({
        id: rec.publicModelId,
        object: 'model',
        created: 0,
        owned_by: rec.providerId,
        provider: rec.providerId,
        raw_model: rec.rawModelId,
        alias: rec.alias || null,
        protocols: rec.protocols,
        capabilities: rec.capabilities,
        enabled: rec.enabled,
        status: rec.status,
        available: true,
        stale: false,
        last_seen: rec.lastSeen,
        metadata_source: rec.metadataSource,
        provider_type: rec.providerType || 'kernel-worker',
        vendor: rec.vendor || null,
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
      providerManager: app.providers,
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
  const { record, provider, worker } = routed;
  if (!provider) {
    sendOpenAiError(res, 503, `provider not available for ${record.providerId}`, {
      type: 'upstream_error', code: 'provider_not_configured',
    });
    return;
  }
  const ac = new AbortController();
  let result = null;
  const onClose = () => {
    if (!res.writableEnded) {
      ac.abort(new Error('client disconnected'));
      try { result?.cancel?.('client disconnected'); } catch {}
    }
  };
  res.on('close', onClose);
  const startedAt = Date.now();
  try {
    result = await provider.invoke({
      protocol,
      model: record.rawModelId,
      request: payload,
      signal: ac.signal,
    });
    const headers = buildResponseHeaders(result.headers);
    if (!res.headersSent) res.writeHead(result.statusCode, headers);
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    for await (const chunk of result.body) {
      if (res.writableEnded || res.destroyed) break;
      if (!res.write(chunk)) await waitDrain(res);
    }
    if (!res.writableEnded) res.end();
    logLine(app, `${new Date().toISOString()} [api] action=${req.method} ${pathname} provider=${record.providerId} type=${record.providerType || 'kernel-worker'} model=${record.publicModelId} status=${result.statusCode} ms=${Date.now() - startedAt}`);
  } catch (err) {
    if (ac.signal.aborted || err?.code === 'client_cancelled') {
      try { result?.cancel?.('client aborted'); } catch {}
      if (!res.writableEnded) res.destroy();
      logLine(app, `${new Date().toISOString()} [api] action=${req.method} ${pathname} provider=${record.providerId} status=cancelled ms=${Date.now() - startedAt}`);
      return;
    }
    const code = err?.code || 'UPSTREAM_ERROR';
    const message = redactString(err?.message || String(err));
    logLine(app, `${new Date().toISOString()} [api] action=${req.method} ${pathname} provider=${record.providerId} status=error code=${code} ${message}`);
    if (!res.headersSent) {
      const status = Number.isInteger(err?.status) && err.status >= 400 && err.status <= 599
        ? err.status
        : (code === 'WORKER_NOT_RUNNING' || code === 'WORKER_EXITED' || code === 'RESPONSE_BUFFER_LIMIT' ? 502 : 502);
      sendOpenAiError(res, status, message, { type: 'upstream_error', code });
    } else if (!res.writableEnded) {
      res.destroy();
    }
  } finally {
    res.off('close', onClose);
  }
}
