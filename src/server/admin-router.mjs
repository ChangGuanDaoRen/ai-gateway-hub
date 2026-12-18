// Proxy /admin/{id}/* to the corresponding worker, preserving original panel.
import {
  buildResponseHeaders, filterRequestHeaders, getHeader, logLine, normalizeHeaderValues,
  readBody, sendJson, waitDrain,
} from './http-utils.mjs';
import { injectAdminShim, rewriteLocation, rewriteSetCookie } from './admin-rewrite.mjs';
import { redactString } from '../security/redaction.mjs';

function stripGatewayCookie(cookie) {
  if (typeof cookie !== 'string') return cookie;
  return cookie.split(';').map((s) => s.trim())
    .filter((s) => s && !s.startsWith('aigw_admin_session=') && !s.startsWith('aigw_admin_csrf='))
    .join('; ');
}

function stripInternalHeaders(headers) {
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase();
    if (lower.startsWith('x-aigw-')) delete headers[key];
  }
  return headers;
}

export async function proxyToWorker(app, req, res, {
  worker,
  workerPath,
  query,
  adminPrefix = null,
  injectShim = false,
  rewriteCookies = false,
  rewriteLocationHeader = false,
  gatewayHost = null,
  body = null,
  headersOverride = null,
  captureBody = null,
  managedAuth = false,
  internalAuthHeader = null,
  csrfToken = '',
  sso = true,
} = {}) {
  const ac = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) ac.abort(new Error('client disconnected'));
  };
  res.on('close', onClose);
  let requestHeaders;
  if (headersOverride) {
    requestHeaders = { ...headersOverride };
  } else {
    requestHeaders = filterRequestHeaders(req, {
      drop: managedAuth ? ['authorization', 'x-api-key', 'api-key', 'x-panel-token'] : [],
      add: {},
    });
    if (managedAuth) {
      stripInternalHeaders(requestHeaders);
      if (internalAuthHeader) requestHeaders['x-aigw-internal-auth'] = internalAuthHeader;
    }
    // Never forward the Gateway admin session cookie to a worker panel.
    if (requestHeaders.cookie) requestHeaders.cookie = stripGatewayCookie(requestHeaders.cookie);
    // HTML may be rewritten (prefix shim); ask upstream for identity encoding so
    // we never try to inject into gzip bytes.
    requestHeaders['accept-encoding'] = 'identity';
    if (body && body.length > 0) requestHeaders['content-length'] = String(body.length);
  }
  let managed;
  try {
    managed = worker.request({
      method: req.method,
      path: workerPath,
      query: query || '',
      headers: requestHeaders,
      body: body && body.length > 0 ? body : null,
      signal: ac.signal,
    });
    const started = await managed.started;
    const rawContentType = getHeader(started.headers, 'content-type');
    const contentType = Array.isArray(rawContentType) ? rawContentType[0] : rawContentType;
    const isHtml = typeof contentType === 'string' && contentType.toLowerCase().includes('text/html');
    const shouldInject = injectShim && isHtml && adminPrefix;
    const headers = buildResponseHeaders(started.headers, {
      transform: (name, values) => {
        if (name === 'set-cookie' && rewriteCookies && adminPrefix) {
          return values.map((c) => rewriteSetCookie(c, adminPrefix));
        }
        if (name === 'location' && rewriteLocationHeader && adminPrefix) {
          return values.map((v) => rewriteLocation(v, adminPrefix, gatewayHost || ''));
        }
        if (shouldInject && name === 'content-length') return null;
        if (shouldInject && name === 'content-security-policy') return null;
        return values;
      },
      drop: shouldInject ? ['content-length'] : [],
    });
    if (captureBody) {
      const chunks = [];
      let total = 0;
      for await (const chunk of managed.body) {
        total += chunk.length;
        if (total > 1024 * 1024) { managed.cancel('capture limit'); throw new Error('captured response exceeds 1MB'); }
        chunks.push(chunk);
      }
      await managed.completed;
      const buf = Buffer.concat(chunks, total);
      try { captureBody({ statusCode: started.statusCode, headers: started.headers, body: buf }); } catch {}
      headers['content-length'] = String(buf.length);
      if (!res.headersSent) res.writeHead(started.statusCode, headers);
      res.end(buf);
      return;
    }
    if (shouldInject) {
      const chunks = [];
      let total = 0;
      const limit = app.config.limits.maxAdminHtmlBytes;
      for await (const chunk of managed.body) {
        total += chunk.length;
        if (total > limit) {
          managed.cancel('admin html exceeds limit');
          throw new Error(`admin HTML exceeds ${limit} bytes`);
        }
        chunks.push(chunk);
      }
      await managed.completed;
      let html = Buffer.concat(chunks, total).toString('utf8');
      if (!html.includes('__AIGW_ADMIN_PREFIX__')) {
        html = injectAdminShim(html, adminPrefix, { csrfToken, sso });
      }
      const out = Buffer.from(html, 'utf8');
      headers['content-length'] = String(out.length);
      if (!res.headersSent) res.writeHead(started.statusCode, headers);
      res.end(out);
      return;
    }
    if (!res.headersSent) res.writeHead(started.statusCode, headers);
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    for await (const chunk of managed.body) {
      if (res.writableEnded || res.destroyed) break;
      if (!res.write(chunk)) await waitDrain(res);
    }
    await managed.completed;
    if (!res.writableEnded) res.end();
  } catch (err) {
    if (ac.signal.aborted) {
      try { managed?.cancel('client aborted'); } catch {}
      if (!res.writableEnded) res.destroy();
      return;
    }
    const message = redactString(err?.message || String(err));
    const code = err?.code || 'WORKER_PROXY_ERROR';
    logLine(app, `[admin] ${worker.id} ${req.method} ${workerPath} error=${code} ${message}`);
    if (!res.headersSent) {
      const status = code === 'WORKER_NOT_RUNNING' ? 503 : code === 'RESPONSE_BUFFER_LIMIT' ? 502 : 502;
      sendJson(res, status, { error: { message, code } });
    } else if (!res.writableEnded) {
      res.destroy();
    }
  } finally {
    res.off('close', onClose);
  }
}

export async function handleAdminRoute(app, req, res, { workerId, pathname, search, gatewayHost, adminSession = null }) {
  let worker;
  try {
    worker = app.workers.get(workerId);
  } catch {
    sendJson(res, 404, { error: { message: `unknown worker: ${workerId}`, code: 'worker_not_found' } });
    return;
  }
  const prefix = worker.adminPrefix;
  if (pathname === prefix.slice(0, -1)) {
    res.writeHead(308, { location: `${prefix}${search || ''}`, 'content-length': '0' });
    res.end();
    return;
  }
  if (!pathname.startsWith(prefix)) {
    sendJson(res, 404, { error: { message: 'admin route not found', code: 'not_found' } });
    return;
  }
  const rest = pathname.slice(prefix.length - 1); // keep leading '/'
  const workerPath = rest || '/';
  const query = search ? search.replace(/^\?/, '') : '';
  const internalAuthHeader = worker.gatewayManaged
    ? worker.createInternalAuthHeader({ method: req.method, path: workerPath, query })
    : null;
  let body = null;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    try {
      body = await readBody(req, app.config.limits.maxRequestBodyBytes);
    } catch (err) {
      sendJson(res, err.code === 'PAYLOAD_TOO_LARGE' ? 413 : 400, { error: { message: err.message, code: err.code || 'bad_request' } });
      return;
    }
  }
  const admin = worker.adapter.admin || {};
  let captureBody = null;
  const isTraeStart = workerId === 'trae' && workerPath === '/accounts/login/start' && req.method === 'POST';
  const isOAuthStart = req.method === 'POST'
    && (/oauth\/start$/.test(workerPath) || /accounts\/login\/start$/.test(workerPath));
  if (isTraeStart || isOAuthStart) {
    const panelToken = worker.gatewayManaged
      ? 'aigw-managed-session'
      : req.headers['x-panel-token'];
    captureBody = ({ statusCode, body: respBody }) => {
      if (statusCode !== 200) return;
      const text = respBody.toString('utf8');
      if (isTraeStart && panelToken) {
        try {
          const j = JSON.parse(text);
          if (j && j.state) app.rememberTraeOAuth(j.state, String(panelToken));
        } catch {}
      }
      if (isOAuthStart && typeof app.rememberOAuthResponse === 'function') {
        try { app.rememberOAuthResponse(workerId, text); } catch {}
      }
    };
  }
  await proxyToWorker(app, req, res, {
    worker,
    workerPath,
    query,
    adminPrefix: prefix,
    injectShim: Boolean(admin.injectPrefixShim),
    rewriteCookies: admin.rewriteCookies !== false,
    rewriteLocationHeader: admin.rewriteLocation !== false,
    gatewayHost,
    body,
    captureBody,
    managedAuth: worker.gatewayManaged,
    internalAuthHeader,
    csrfToken: adminSession?.csrfToken || '',
    sso: true,
  });
}
