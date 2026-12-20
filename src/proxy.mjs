// Reverse proxy from the unified gateway port to loopback kernel processes.
// Admin panels get SSO (internal HMAC) + prefix shim; /v1 API traffic is
// streamed to the active kernel with the kernel's own API key injected.
import http from 'node:http';
import { injectAdminShim, rewriteSetCookie, rewriteLocation } from './shim.mjs';
import { createInternalAuthHeader, INTERNAL_AUTH_HEADER } from './security.mjs';
import { filterRequestHeaders, readBody, sendJson, HOP_BY_HOP, timingEqual, sanitizeClientError } from './util.mjs';

function stripGatewayCookies(cookie) {
  if (typeof cookie !== 'string') return '';
  return cookie.split(';').map((s) => s.trim())
    .filter((s) => s && !s.startsWith('aigw_admin_session=') && !s.startsWith('aigw_admin_csrf='))
    .join('; ');
}

function stripInternalHeaders(headers) {
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase();
    if (lower.startsWith('x-aigw-')) delete headers[key];
  }
}

export function extractApiKey(req) {
  const auth = req.headers?.authorization;
  if (typeof auth === 'string') {
    const m = auth.match(/^Bearer\s+(.+)$/i);
    if (m) return m[1].trim();
  }
  const xKey = req.headers?.['x-api-key'] || req.headers?.['api-key'];
  if (typeof xKey === 'string' && xKey.trim()) return xKey.trim();
  return '';
}

export function proxyAdminPanel({
  req, res, spec, upstreamPath, query, internalKey, gatewayHost, gatewayPort,
  maxBodyBytes = 64 * 1024 * 1024, maxHtmlBytes = 24 * 1024 * 1024,
}) {
  return new Promise((resolve) => {
    const prefix = `/admin/${spec.id}/`;
    const upstreamOrigin = `http://127.0.0.1:${spec.port}`;
    const method = String(req.method || 'GET').toUpperCase();
    let upstream = null;
    let finished = false;

    const finish = () => {
      if (finished) return;
      finished = true;
      if (onClientClose) res.off('close', onClientClose);
      resolve();
    };

    const fail = (status, message, code = 'KERNEL_PROXY_ERROR') => {
      if (!res.headersSent) sendJson(res, status, { error: { message: sanitizeClientError(message), code } });
      else if (!res.writableEnded) res.destroy();
      try { upstream?.destroy(); } catch {}
      finish();
    };

    const onClientClose = () => {
      if (!res.writableEnded) {
        try { upstream?.destroy(); } catch {}
      }
      finish();
    };

    const send = async () => {
      let body = null;
      if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
        try {
          body = await readBody(req, maxBodyBytes);
        } catch (err) {
          sendJson(res, err.code === 'PAYLOAD_TOO_LARGE' ? 413 : 400, { error: { message: err.message, code: err.code || 'bad_request' } });
          finish();
          return;
        }
      }
      const headers = filterRequestHeaders(req, {
        drop: ['cookie', 'authorization', 'x-api-key', 'api-key', 'x-panel-token', 'accept-encoding'],
      });
      stripInternalHeaders(headers);
      const keptCookie = stripGatewayCookies(req.headers.cookie);
      if (keptCookie) headers.cookie = keptCookie;
      headers.host = `127.0.0.1:${spec.port}`;
      headers[INTERNAL_AUTH_HEADER] = createInternalAuthHeader({
        key: internalKey, workerId: spec.id, method, path: upstreamPath, query: query || '',
      });
      headers['accept-encoding'] = 'identity';
      if (headers.origin) headers.origin = upstreamOrigin;
      if (headers.referer) headers.referer = `${upstreamOrigin}${upstreamPath}`;
      if (body && body.length > 0) headers['content-length'] = String(body.length);

      upstream = http.request({
        host: '127.0.0.1',
        port: spec.port,
        method,
        path: upstreamPath + (query ? `?${query}` : ''),
        headers,
      });
      if (!finished) res.once('close', onClientClose);

      upstream.on('error', (err) => {
        fail(502, `内核 ${spec.name} 连接失败: ${err.message}`);
      });

      upstream.on('response', (upRes) => {
        const ct = String(upRes.headers['content-type'] || '').toLowerCase();
        const isHtml = ct.includes('text/html');
        const statusCode = upRes.statusCode || 502;
        const outHeaders = {};
        for (const [k, v] of Object.entries(upRes.headers)) {
          const lk = k.toLowerCase();
          if (HOP_BY_HOP.has(lk)) continue;
          if (lk === 'set-cookie') {
            outHeaders[lk] = (Array.isArray(v) ? v : [v]).map((c) => rewriteSetCookie(c, prefix));
            continue;
          }
          if (lk === 'location') {
            outHeaders[lk] = (Array.isArray(v) ? v : [v]).map((x) => rewriteLocation(x, prefix, `${gatewayHost}`));
            continue;
          }
          if (isHtml && (lk === 'content-length' || lk === 'content-security-policy' || lk === 'x-frame-options' || lk === 'content-encoding')) continue;
          outHeaders[lk] = v;
        }
        if (isHtml && statusCode >= 200 && statusCode < 300 && method !== 'HEAD') {
          const chunks = [];
          let total = 0;
          let tooBig = false;
          upRes.on('data', (chunk) => {
            if (tooBig) return;
            total += chunk.length;
            if (total > maxHtmlBytes) {
              tooBig = true;
              upRes.destroy();
              fail(502, `内核面板 HTML 超过大小限制 (${maxHtmlBytes} bytes)`, 'RESPONSE_TOO_LARGE');
              return;
            }
            chunks.push(chunk);
          });
          upRes.on('end', () => {
            if (tooBig) return;
            let html = Buffer.concat(chunks, total).toString('utf8');
            html = injectAdminShim(html, prefix, { returnUrl: '/' });
            const out = Buffer.from(html, 'utf8');
            outHeaders['content-length'] = String(out.length);
            if (!res.headersSent) res.writeHead(statusCode, outHeaders);
            res.end(out);
            finish();
          });
          upRes.on('error', (err) => {
            if (!res.headersSent) fail(502, `读取内核响应失败: ${err.message}`);
            else { if (!res.writableEnded) res.destroy(); finish(); }
          });
          return;
        }
        if (!res.headersSent) res.writeHead(statusCode, outHeaders);
        res.flushHeaders?.();
        upRes.on('error', () => { if (!res.writableEnded) res.destroy(); finish(); });
        upRes.on('aborted', () => { if (!res.writableEnded) res.destroy(); finish(); });
        upRes.on('close', () => finish());
        upRes.on('end', () => finish());
        upRes.pipe(res);
      });

      if (body && body.length > 0) upstream.end(body);
      else upstream.end();
    };

    send().catch((err) => {
      fail(500, err.message || String(err), err.code || 'KERNEL_PROXY_ERROR');
    });
  });
}

const ERROR_BODY_MAX_BYTES = 64 * 1024;

function isModelNotFoundResponse(status, text) {
  if (status !== 404) return false;
  const raw = String(text || '').trim();
  try {
    const json = JSON.parse(raw || '{}');
    const code = String(json?.error?.code || json?.code || '').toLowerCase();
    const message = String(json?.error?.message || json?.message || '');
    if (['model_not_found', 'model_not_exist', 'invalid_model', 'unknown_model', 'not_found_model'].includes(code)) return true;
    return /model.*(not found|does not exist|doesn't exist|not exist|unknown|unsupported)|模型.*(不存在|未找到|未知|不支持)/i.test(message);
  } catch {
    return !raw || /model.*(not found|does not exist|not exist)|模型.*(不存在|未找到)/i.test(raw);
  }
}

function sanitizeUpstreamErrorBody(text, status) {
  const raw = String(text || '');
  let json = null;
  try { json = JSON.parse(raw); } catch {}
  if (json && typeof json === 'object') {
    const clone = JSON.parse(JSON.stringify(json));
    if (clone.error && typeof clone.error === 'object' && typeof clone.error.message === 'string') {
      clone.error.message = sanitizeClientError(clone.error.message);
    } else if (typeof clone.error === 'string') {
      clone.error = sanitizeClientError(clone.error);
    }
    if (typeof clone.message === 'string') clone.message = sanitizeClientError(clone.message);
    return { contentType: 'application/json; charset=utf-8', body: JSON.stringify(clone) };
  }
  return { contentType: 'text/plain; charset=utf-8', body: sanitizeClientError(raw, `HTTP ${status}`) };
}

export function forwardKernelJson({
  req, res, spec, kernelKey, upstreamPath, query, method = 'POST', body,
}) {
  return new Promise((resolve) => {
    const upperMethod = String(method || req.method || 'POST').toUpperCase();
    const payload = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body ?? {}), 'utf8');
    const headers = filterRequestHeaders(req, {
      drop: ['cookie', 'authorization', 'x-api-key', 'api-key', 'x-panel-token', 'origin', 'referer'],
    });
    stripInternalHeaders(headers);
    headers.host = `127.0.0.1:${spec.port}`;
    if (kernelKey) headers.authorization = `Bearer ${kernelKey}`;
    headers['content-type'] = 'application/json';
    headers['content-length'] = String(payload.length);
    headers['accept-encoding'] = 'identity';

    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      res.off('close', onClientClose);
      resolve(result);
    };

    const upstream = http.request({
      host: '127.0.0.1',
      port: spec.port,
      method: upperMethod,
      path: upstreamPath + (query ? `?${query}` : ''),
      headers,
    });

    const onClientClose = () => {
      if (!res.writableEnded) upstream.destroy();
      finish({ handled: true, retryable: false, status: 499, code: 'client_closed', message: 'client closed' });
    };
    res.once('close', onClientClose);

    upstream.on('error', (err) => {
      if (res.destroyed || res.writableEnded) {
        finish({ handled: true, retryable: false, status: 499, code: 'client_closed', message: 'client closed' });
        return;
      }
      if (!res.headersSent) {
        finish({
          handled: false, retryable: false, status: 502, code: 'kernel_proxy_error',
          message: sanitizeClientError(`上游内核连接失败: ${err.message}`),
        });
      } else {
        try { res.destroy(); } catch {}
        finish({ handled: true, retryable: false, status: 502, code: 'kernel_proxy_error', message: sanitizeClientError(err.message) });
      }
    });

    upstream.on('response', (upRes) => {
      const statusCode = upRes.statusCode || 502;
      if (statusCode >= 400) {
        const chunks = [];
        let total = 0;
        upRes.on('data', (chunk) => {
          if (total >= ERROR_BODY_MAX_BYTES) return;
          const remain = ERROR_BODY_MAX_BYTES - total;
          chunks.push(chunk.length > remain ? chunk.subarray(0, remain) : chunk);
          total += Math.min(chunk.length, remain);
        });
        upRes.on('end', () => {
          if (settled) return;
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed = null;
          try { parsed = JSON.parse(text); } catch {}
          if (isModelNotFoundResponse(statusCode, text)) {
            const rawMessage = parsed?.error?.message || parsed?.message || '模型不存在';
            finish({
              handled: false, retryable: true, status: 404, code: 'model_not_found',
              message: sanitizeClientError(rawMessage, '模型不存在'),
            });
            return;
          }
          const safe = sanitizeUpstreamErrorBody(text, statusCode);
          if (!res.headersSent) {
            res.writeHead(statusCode, { 'content-type': safe.contentType, 'cache-control': 'no-store' });
          }
          if (!res.writableEnded) res.end(safe.body);
          finish({ handled: true, retryable: false, status: statusCode, code: 'upstream_error' });
        });
        upRes.on('error', () => {
          finish({ handled: false, retryable: false, status: 502, code: 'kernel_proxy_error', message: '读取上游响应失败' });
        });
        upRes.on('aborted', () => {
          finish({ handled: false, retryable: false, status: 502, code: 'kernel_proxy_error', message: '上游响应中断' });
        });
        return;
      }
      const outHeaders = {};
      for (const [k, v] of Object.entries(upRes.headers)) {
        const lk = k.toLowerCase();
        if (HOP_BY_HOP.has(lk)) continue;
        outHeaders[lk] = v;
      }
      if (!res.headersSent) res.writeHead(statusCode, outHeaders);
      res.flushHeaders?.();
      res.socket?.setNoDelay?.(true);
      let ended = false;
      const done = (error) => {
        if (ended) return;
        ended = true;
        if (error && !res.writableEnded) {
          try { res.destroy(); } catch {}
        } else if (!res.writableEnded) {
          res.end();
        }
        finish({ handled: true, retryable: false, status: statusCode, code: error ? 'kernel_stream_error' : null, message: error ? sanitizeClientError(error.message) : null });
      };
      upRes.on('error', (err) => done(err));
      upRes.on('aborted', () => done(new Error('upstream aborted')));
      upRes.on('end', () => done());
      upRes.pipe(res);
    });

    if (res.destroyed || res.writableEnded) {
      try { upstream.destroy(); } catch {}
      finish({ handled: true, retryable: false, status: 499, code: 'client_closed', message: 'client closed' });
      return;
    }
    upstream.end(payload);
  });
}

export function verifyGatewayApiKey(authHeaderOrKey, expected) {
  if (!expected) return false;
  return timingEqual(authHeaderOrKey || '', expected);
}
