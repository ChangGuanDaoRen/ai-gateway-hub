// Same-origin JSON API client: CSRF header, AbortError mapping, structured
// error objects and 401 redirect hook.
export class ApiClient {
  constructor({ getCsrf = () => '', onUnauthorized = null, fetchImpl = (...a) => fetch(...a), locationRef = location } = {}) {
    this.getCsrf = getCsrf;
    this.onUnauthorized = onUnauthorized;
    this.fetchImpl = fetchImpl;
    this.locationRef = locationRef;
  }

  async request(reqPath, opts = {}) {
    const method = String(opts.method || 'GET').toUpperCase();
    const headers = { ...(opts.headers || {}) };
    let body = opts.body;
    if (body && typeof body === 'object' && !(body instanceof FormData) && !(body instanceof Blob)) {
      if (!headers['content-type'] && !headers['Content-Type']) headers['content-type'] = 'application/json';
      body = JSON.stringify(body);
    } else if (method === 'POST' && body === undefined) {
      body = '{}';
    }
    const csrf = this.getCsrf();
    if (method !== 'GET' && method !== 'HEAD' && csrf && !headers['X-AIGW-CSRF']) {
      headers['X-AIGW-CSRF'] = csrf;
    }
    let res;
    try {
      res = await this.fetchImpl(reqPath, { ...opts, method, headers, body, credentials: 'same-origin', cache: 'no-store' });
    } catch (err) {
      if (err?.name === 'AbortError') {
        const e = new Error('已取消客户端等待');
        e.code = 'client_cancelled';
        e.cancelled = true;
        throw e;
      }
      const e = new Error('无法连接 Gateway 服务');
      e.code = 'network_error';
      throw e;
    }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
    if (!res.ok) {
      const msg = data?.error?.message || `HTTP ${res.status}`;
      const err = new Error(msg);
      err.status = res.status;
      err.code = data?.error?.code || 'http_error';
      err.data = data;
      const code = err.code;
      err.partialFailure = Boolean(data?.partialFailure) || /_PARTIAL_FAILURE$/.test(code) || /partial_failure/i.test(String(msg));
      if (res.status === 401 && reqPath !== '/api/gateway/session' && reqPath !== '/api/gateway/login') {
        if (this.onUnauthorized) this.onUnauthorized();
        else this.locationRef.href = `/login?returnTo=${encodeURIComponent(this.locationRef.pathname + this.locationRef.search)}`;
      }
      throw err;
    }
    return data;
  }
}
