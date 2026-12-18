// Shared outbound HTTP client for cloud and local providers.
// Uses Node's built-in fetch; never puts credentials in URLs or logs.
import { redactString } from '../security/redaction.mjs';

export class ProviderError extends Error {
  constructor(code, message, { status = 502, upstreamStatus = null, providerId = null } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    this.status = status;
    this.upstreamStatus = upstreamStatus;
    this.providerId = providerId;
  }
}

export function joinUrl(baseUrl, pathname = '') {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  if (!pathname) return base;
  if (/^https?:\/\//i.test(pathname)) return pathname;
  const p = String(pathname).startsWith('/') ? pathname : `/${pathname}`;
  return `${base}${p}`;
}

export function headersToObject(headers) {
  const out = {};
  if (!headers) return out;
  try {
    for (const [k, v] of headers.entries()) out[k.toLowerCase()] = v;
  } catch {}
  try {
    if (typeof headers.getSetCookie === 'function') {
      const cookies = headers.getSetCookie();
      if (cookies && cookies.length) out['set-cookie'] = cookies;
    }
  } catch {}
  return out;
}

function timeoutError(providerId, timeoutMs) {
  return new ProviderError('provider_timeout', `provider ${providerId} timed out after ${timeoutMs}ms`, {
    status: 504, providerId,
  });
}

function abortReason(ac, signal, timeoutFlag, providerId, timeoutMs) {
  if (timeoutFlag.value) return timeoutError(providerId, timeoutMs);
  if (signal?.aborted) return new ProviderError('client_cancelled', 'request cancelled by client', { status: 499, providerId });
  if (ac.signal.reason instanceof ProviderError) return ac.signal.reason;
  return new ProviderError('provider_network_error', `provider ${providerId} request aborted`, { status: 502, providerId });
}

function classifyNetworkError(err, { providerId, signal, timeoutFlag, timeoutMs, ac }) {
  if (err instanceof ProviderError) return err;
  if (timeoutFlag.value || err?.name === 'TimeoutError' || err?.name === 'AbortError' && timeoutFlag.value) {
    return timeoutError(providerId, timeoutMs);
  }
  if (signal?.aborted) {
    return new ProviderError('client_cancelled', 'request cancelled by client', { status: 499, providerId });
  }
  if (ac?.signal?.aborted) return abortReason(ac, signal, timeoutFlag, providerId, timeoutMs);
  const message = redactString(String(err?.cause?.message || err?.message || err || 'network error'));
  return new ProviderError('provider_unreachable', `provider ${providerId} unreachable: ${message}`, { status: 502, providerId });
}

export function classifyHttpError(status, text, providerId) {
  const cleaned = redactString(String(text || '').replace(/\s+/g, ' ').trim()).slice(0, 500);
  const detail = cleaned ? `: ${cleaned}` : '';
  if (status === 401 || status === 403) {
    return new ProviderError('provider_auth_error', `provider ${providerId} authentication failed (HTTP ${status})${detail}`, {
      status: 502, upstreamStatus: status, providerId,
    });
  }
  if (status === 404) {
    return new ProviderError('provider_model_not_found', `provider ${providerId} endpoint/model not found (HTTP 404)${detail}`, {
      status: 404, upstreamStatus: status, providerId,
    });
  }
  if (status === 429) {
    return new ProviderError('provider_rate_limited', `provider ${providerId} rate limited (HTTP 429)${detail}`, {
      status: 429, upstreamStatus: status, providerId,
    });
  }
  if (status === 400 || status === 422) {
    return new ProviderError('provider_bad_request', `provider ${providerId} rejected request (HTTP ${status})${detail}`, {
      status: 400, upstreamStatus: status, providerId,
    });
  }
  if (status >= 500) {
    return new ProviderError('provider_upstream_error', `provider ${providerId} upstream error (HTTP ${status})${detail}`, {
      status: 502, upstreamStatus: status, providerId,
    });
  }
  if (status >= 300 && status < 400) {
    return new ProviderError('provider_redirect_blocked', `provider ${providerId} returned redirect HTTP ${status}`, {
      status: 502, upstreamStatus: status, providerId,
    });
  }
  return new ProviderError('provider_http_error', `provider ${providerId} HTTP ${status}${detail}`, {
    status: 502, upstreamStatus: status, providerId,
  });
}

function makeAbort({ signal, timeoutMs, providerId }) {
  const ac = new AbortController();
  const timeoutFlag = { value: false };
  const timer = setTimeout(() => {
    timeoutFlag.value = true;
    ac.abort(timeoutError(providerId, timeoutMs));
  }, timeoutMs);
  timer.unref?.();
  const onAbort = () => ac.abort(new ProviderError('client_cancelled', 'request cancelled by client', { status: 499, providerId }));
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const cleanup = () => {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  };
  return { ac, timeoutFlag, cleanup };
}

export async function fetchJson(url, {
  method = 'GET',
  headers = {},
  body = null,
  timeoutMs = 120000,
  signal = null,
  providerId = 'provider',
  maxResponseBytes = 8 * 1024 * 1024,
  allowNonJson = false,
} = {}) {
  const { ac, timeoutFlag, cleanup } = makeAbort({ signal, timeoutMs, providerId });
  let resp;
  try {
    resp = await fetch(url, {
      method,
      headers,
      body,
      signal: ac.signal,
      redirect: 'manual',
    });
  } catch (err) {
    cleanup();
    throw classifyNetworkError(err, { providerId, signal, timeoutFlag, timeoutMs, ac });
  }
  cleanup();
  const text = await resp.text();
  if (Buffer.byteLength(text, 'utf8') > maxResponseBytes) {
    throw new ProviderError('provider_response_too_large', `provider ${providerId} response exceeds limit`, { status: 502, providerId });
  }
  if (!resp.ok) throw classifyHttpError(resp.status, text, providerId);
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {
    if (!allowNonJson) {
      throw new ProviderError('provider_invalid_json', `provider ${providerId} returned invalid JSON`, {
        status: 502, upstreamStatus: resp.status, providerId,
      });
    }
  }
  return { status: resp.status, headers: headersToObject(resp.headers), json, text };
}

export async function openUpstreamStream(url, {
  method = 'POST',
  headers = {},
  body = null,
  timeoutMs = 120000,
  signal = null,
  providerId = 'provider',
} = {}) {
  const { ac, timeoutFlag, cleanup: clearAbort } = makeAbort({ signal, timeoutMs, providerId });
  let resp;
  try {
    resp = await fetch(url, {
      method,
      headers,
      body,
      signal: ac.signal,
      redirect: 'manual',
    });
  } catch (err) {
    clearAbort();
    throw classifyNetworkError(err, { providerId, signal, timeoutFlag, timeoutMs, ac });
  }
  // Once response headers arrive, streaming requests stay open until the
  // client cancels or the stream ends; the header timeout is cleared.
  clearAbort();
  if (!resp.ok) {
    let text = '';
    try { text = await resp.text(); } catch {}
    throw classifyHttpError(resp.status, text, providerId);
  }
  let finished = false;
  const cleanup = () => {
    if (finished) return;
    finished = true;
    if (signal) signal.removeEventListener('abort', onAbort);
  };
  const onAbort = () => {
    try { ac.abort(new ProviderError('client_cancelled', 'request cancelled by client', { status: 499, providerId })); } catch {}
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const statusCode = resp.status;
  const responseHeaders = headersToObject(resp.headers);
  async function* iterateBody() {
    try {
      if (!resp.body) return;
      for await (const chunk of resp.body) {
        if (ac.signal.aborted) throw ac.signal.reason || new ProviderError('client_cancelled', 'request cancelled', { status: 499, providerId });
        yield Buffer.from(chunk);
      }
    } finally {
      cleanup();
    }
  }
  return {
    statusCode,
    headers: responseHeaders,
    body: iterateBody(),
    cancel(reason = 'cancelled') {
      cleanup();
      try { ac.abort(new ProviderError('client_cancelled', String(reason), { status: 499, providerId })); } catch {}
    },
  };
}
