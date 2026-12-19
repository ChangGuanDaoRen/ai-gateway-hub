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

function timeoutError(providerId, timeoutMs, detail = '') {
  return new ProviderError('provider_timeout', `provider ${providerId} ${detail || `timed out after ${timeoutMs}ms`}`, {
    status: 504, providerId,
  });
}

function clientCancelledError(providerId) {
  return new ProviderError('client_cancelled', 'request cancelled by client', { status: 499, providerId });
}

function abortReason(ac, signal, timeoutFlag, providerId, timeoutMs) {
  if (timeoutFlag.value) return timeoutError(providerId, timeoutMs);
  if (signal?.aborted) return clientCancelledError(providerId);
  if (ac.signal.reason instanceof ProviderError) return ac.signal.reason;
  return new ProviderError('provider_network_error', `provider ${providerId} request aborted`, { status: 502, providerId });
}

function classifyNetworkError(err, { providerId, signal, timeoutFlag, timeoutMs, ac }) {
  if (err instanceof ProviderError) return err;
  if (timeoutFlag.value || (err?.name === 'TimeoutError' && timeoutFlag.value)
      || (err?.name === 'AbortError' && timeoutFlag.value)) {
    return timeoutError(providerId, timeoutMs);
  }
  if (signal?.aborted) return clientCancelledError(providerId);
  if (ac?.signal?.aborted) return abortReason(ac, signal, timeoutFlag, providerId, timeoutMs);
  const message = redactString(String(err?.cause?.message || err?.message || err || 'network error'));
  return new ProviderError('provider_unreachable', `provider ${providerId} unreachable: ${message}`, { status: 502, providerId });
}

export function parseRetryAfterMs(headers) {
  try {
    if (!headers) return null;
    let raw = null;
    if (typeof headers.get === 'function') raw = headers.get('retry-after');
    else raw = headers['retry-after'] ?? headers['Retry-After'] ?? null;
    if (raw === null || raw === undefined) return null;
    const secs = Number(raw);
    if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
    const at = Date.parse(String(raw));
    if (Number.isFinite(at)) return Math.max(0, at - Date.now());
  } catch {}
  return null;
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
  const onAbort = () => ac.abort(clientCancelledError(providerId));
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

async function readLimitedBody(resp, {
  maxResponseBytes, providerId, signal, context = '',
}) {
  if (!resp.body) return '';
  const reader = resp.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let text = '';
  let total = 0;
  const onAbort = () => {
    try { reader.cancel(signal?.reason instanceof Error ? signal.reason : undefined).catch(() => {}); } catch {}
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    for (;;) {
      let result;
      try {
        result = await reader.read();
      } catch (err) {
        if (signal?.aborted) {
          throw signal.reason instanceof ProviderError ? signal.reason : clientCancelledError(providerId);
        }
        throw err;
      }
      if (result.done) break;
      const chunk = Buffer.from(result.value);
      total += chunk.length;
      if (total > maxResponseBytes) {
        const err = new ProviderError('provider_response_too_large',
          `provider ${providerId} ${context}response exceeds ${maxResponseBytes} bytes`, { status: 502, providerId });
        try { await reader.cancel(err); } catch {}
        throw err;
      }
      text += decoder.decode(chunk, { stream: true });
    }
    text += decoder.decode();
    if (signal?.aborted) {
      throw signal.reason instanceof ProviderError ? signal.reason : clientCancelledError(providerId);
    }
    return text;
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    try { reader.releaseLock?.(); } catch {}
  }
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
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new ProviderError('provider_timeout_config_invalid', `invalid timeoutMs for provider ${providerId}`, {
      status: 500, providerId,
    });
  }
  const { ac, timeoutFlag, cleanup } = makeAbort({ signal, timeoutMs, providerId });
  try {
    const resp = await fetch(url, {
      method,
      headers,
      body,
      signal: ac.signal,
      redirect: 'manual',
    });
    const text = await readLimitedBody(resp, {
      maxResponseBytes, providerId, signal: ac.signal, context: resp.ok ? '' : 'error ',
    });
    if (!resp.ok) {
      const err = classifyHttpError(resp.status, text, providerId);
      const retryAfterMs = parseRetryAfterMs(resp.headers);
      if (retryAfterMs !== null) err.retryAfterMs = retryAfterMs;
      throw err;
    }
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch {
      if (!allowNonJson) {
        throw new ProviderError('provider_invalid_json', `provider ${providerId} returned invalid JSON`, {
          status: 502, upstreamStatus: resp.status, providerId,
        });
      }
    }
    return { status: resp.status, headers: headersToObject(resp.headers), json, text };
  } catch (err) {
    if (err instanceof ProviderError) throw err;
    if (ac.signal.aborted) throw abortReason(ac, signal, timeoutFlag, providerId, timeoutMs);
    throw classifyNetworkError(err, { providerId, signal, timeoutFlag, timeoutMs, ac });
  } finally {
    cleanup();
  }
}

export async function openUpstreamStream(url, {
  method = 'POST',
  headers = {},
  body = null,
  timeoutMs = 120000,
  streamIdleTimeoutMs = null,
  signal = null,
  providerId = 'provider',
  maxResponseBytes = 8 * 1024 * 1024,
} = {}) {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new ProviderError('provider_timeout_config_invalid', `invalid timeoutMs for provider ${providerId}`, {
      status: 500, providerId,
    });
  }
  const idleMs = streamIdleTimeoutMs === null || streamIdleTimeoutMs === undefined
    ? timeoutMs
    : Number(streamIdleTimeoutMs);
  if (!Number.isFinite(idleMs) || idleMs <= 0) {
    throw new ProviderError('provider_timeout_config_invalid', `invalid streamIdleTimeoutMs for provider ${providerId}`, {
      status: 500, providerId,
    });
  }
  const { ac, timeoutFlag, cleanup: clearHeaderAbort } = makeAbort({ signal, timeoutMs, providerId });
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
    clearHeaderAbort();
    throw classifyNetworkError(err, { providerId, signal, timeoutFlag, timeoutMs, ac });
  }
  // Header timeout is done; streaming uses an idle timeout instead of a total
  // duration so long, steadily-producing generations are not cut off.
  clearHeaderAbort();
  const onExternalAbort = () => {
    try { ac.abort(clientCancelledError(providerId)); } catch {}
  };
  if (signal) {
    if (signal.aborted) onExternalAbort();
    else signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  if (!resp.ok) {
    let readTimeoutFlag = false;
    const timer = setTimeout(() => {
      readTimeoutFlag = true;
      try { ac.abort(timeoutError(providerId, timeoutMs)); } catch {}
    }, timeoutMs);
    timer.unref?.();
    try {
      const text = await readLimitedBody(resp, {
        maxResponseBytes, providerId, signal: ac.signal, context: 'error ',
      });
      const err = classifyHttpError(resp.status, text, providerId);
      const retryAfterMs = parseRetryAfterMs(resp.headers);
      if (retryAfterMs !== null) err.retryAfterMs = retryAfterMs;
      throw err;
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      if (readTimeoutFlag || ac.signal.aborted) {
        throw timeoutError(providerId, timeoutMs);
      }
      throw classifyNetworkError(err, { providerId, signal, timeoutFlag, timeoutMs, ac });
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onExternalAbort);
    }
  }

  let finished = false;
  let reader = null;
  let idleTimer = null;
  let idleTimeoutFired = false;
  const clearIdle = () => {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  };
  const armIdle = () => {
    clearIdle();
    idleTimer = setTimeout(() => {
      idleTimeoutFired = true;
      const err = timeoutError(providerId, idleMs, `stream idle timeout after ${idleMs}ms`);
      try { ac.abort(err); } catch {}
      try { reader?.cancel(err).catch(() => {}); } catch {}
    }, idleMs);
    idleTimer.unref?.();
  };
  const cleanup = () => {
    if (finished) return;
    finished = true;
    clearIdle();
    if (signal) signal.removeEventListener('abort', onExternalAbort);
    try { reader?.releaseLock?.(); } catch {}
  };
  const streamAbortError = () => {
    if (idleTimeoutFired) return timeoutError(providerId, idleMs, `stream idle timeout after ${idleMs}ms`);
    if (signal?.aborted) return clientCancelledError(providerId);
    if (ac.signal.reason instanceof ProviderError) return ac.signal.reason;
    return clientCancelledError(providerId);
  };

  async function* iterateBody() {
    if (!resp.body) { cleanup(); return; }
    reader = resp.body.getReader();
    try {
      for (;;) {
        if (idleTimeoutFired || ac.signal.aborted || signal?.aborted) throw streamAbortError();
        armIdle();
        let result;
        try {
          result = await reader.read();
        } catch (err) {
          if (idleTimeoutFired || ac.signal.aborted || signal?.aborted) throw streamAbortError();
          throw classifyNetworkError(err, { providerId, signal, timeoutFlag, timeoutMs, ac });
        } finally {
          clearIdle();
        }
        if (idleTimeoutFired || ac.signal.aborted || signal?.aborted) throw streamAbortError();
        if (result.done) break;
        yield Buffer.from(result.value);
      }
      if (idleTimeoutFired || ac.signal.aborted || signal?.aborted) throw streamAbortError();
    } finally {
      cleanup();
    }
  }

  return {
    statusCode: resp.status,
    headers: headersToObject(resp.headers),
    body: iterateBody(),
    cancel(reason = 'cancelled') {
      const err = clientCancelledError(providerId);
      err.message = `request cancelled by client${reason ? `: ${reason}` : ''}`;
      try { ac.abort(err); } catch {}
      try { reader?.cancel(err).catch(() => {}); } catch {}
      cleanup();
    },
  };
}
