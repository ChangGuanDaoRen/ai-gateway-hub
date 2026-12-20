import crypto from 'node:crypto';

export const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'proxy-connection',
]);

export function nowIso() {
  return new Date().toISOString();
}

export function sendJson(res, status, obj, extraHeaders = {}) {
  if (res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

export function sendHtml(res, status, html, extraHeaders = {}) {
  if (res.writableEnded) return;
  const body = Buffer.from(html, 'utf8');
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

export function sendOpenAiError(res, status, message, { type = 'invalid_request_error', code = null } = {}, extraHeaders = {}) {
  const error = { message, type };
  if (code) error.code = code;
  sendJson(res, status, { error }, extraHeaders);
}

export function readBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    const fail = (err) => {
      if (done) return;
      done = true;
      reject(err);
    };
    req.on('data', (chunk) => {
      if (done) return;
      total += chunk.length;
      if (total > limitBytes) {
        const err = new Error(`request body exceeds ${limitBytes} bytes`);
        err.code = 'PAYLOAD_TOO_LARGE';
        fail(err);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks, total));
    });
    req.on('error', (err) => {
      const wrapped = new Error(`failed to read request body: ${err.message}`);
      wrapped.code = 'REQUEST_ABORTED';
      fail(wrapped);
    });
  });
}

export function sendRedirect(res, status, location) {
  if (res.writableEnded) return;
  res.writeHead(status, { location, 'content-length': '0', 'cache-control': 'no-store' });
  res.end();
}

export function parseCookies(req) {
  const out = {};
  const raw = req.headers?.cookie;
  if (typeof raw !== 'string') return out;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const name = part.slice(0, idx).trim();
    if (!name || Object.prototype.hasOwnProperty.call(out, name)) continue;
    try { out[name] = decodeURIComponent(part.slice(idx + 1).trim()); } catch { out[name] = part.slice(idx + 1).trim(); }
  }
  return out;
}

export function safePathname(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/')) return null;
  const qIdx = rawUrl.indexOf('?');
  const rawPath = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
  const search = qIdx >= 0 ? rawUrl.slice(qIdx) : '';
  if (rawPath.includes('\0') || rawPath.includes('\\')) return null;
  let decoded;
  try { decoded = decodeURIComponent(rawPath); } catch { return null; }
  if (decoded.includes('\0') || decoded.includes('\\')) return null;
  const parts = decoded.split('/');
  if (parts.some((p) => p === '..' || p === '.')) return null;
  if (!decoded.startsWith('/')) return null;
  return { pathname: decoded, rawPathname: rawPath, search };
}

export function queryStringFromSearch(search) {
  return typeof search === 'string' && search.startsWith('?') ? search.slice(1) : (search || '');
}

export function isLoopbackHostname(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

export function parseHostHeader(hostValue) {
  if (typeof hostValue !== 'string' || !hostValue.trim()) return null;
  const trimmed = hostValue.trim().toLowerCase();
  try {
    const u = new URL(`http://${trimmed}`);
    return { hostname: u.hostname.replace(/^\[|\]$/g, ''), port: u.port || '' };
  } catch {
    return null;
  }
}

export function isLoopbackAddress(addr) {
  const a = String(addr || '');
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

// Defense-in-depth for a loopback-only admin gateway: peer must be loopback,
// Host header must be a loopback host on the actual listening port.
export function validateLocalRequest(req, listenPort) {
  if (!isLoopbackAddress(req.socket?.remoteAddress)) return { ok: false, reason: 'remote_not_loopback' };
  const host = parseHostHeader(req.headers?.host);
  if (!host) return { ok: false, reason: 'host_missing' };
  if (!isLoopbackHostname(host.hostname)) return { ok: false, reason: 'host_not_loopback' };
  const expectedPort = String(listenPort);
  if (host.port) {
    if (host.port !== expectedPort) return { ok: false, reason: 'host_port_mismatch' };
  } else if (expectedPort !== '80') {
    return { ok: false, reason: 'host_port_missing' };
  }
  return { ok: true, host: req.headers.host };
}

export function originMatchesHost(req) {
  const origin = req.headers?.origin;
  if (!origin) return true;
  try {
    const u = new URL(origin);
    const host = parseHostHeader(req.headers?.host);
    if (!host) return false;
    const originPort = u.port || (u.protocol === 'https:' ? '443' : '80');
    const reqPort = host.port || '80';
    return isLoopbackHostname(u.hostname) && String(originPort) === String(reqPort) && (req.headers.host || '').toLowerCase() === u.host.toLowerCase();
  } catch {
    return false;
  }
}

export function sameSiteOk(req) {
  const site = String(req.headers?.['sec-fetch-site'] || '').toLowerCase();
  return site === '' || site === 'same-origin' || site === 'none';
}

export function filterRequestHeaders(req, { drop = [], add = {} } = {}) {
  const dropSet = new Set([...HOP_BY_HOP, 'content-length', ...drop].map((h) => h.toLowerCase()));
  const out = {};
  for (const [k, v] of Object.entries(req.headers || {})) {
    const lower = k.toLowerCase();
    if (dropSet.has(lower)) continue;
    if (v === undefined) continue;
    out[lower] = v;
  }
  for (const [k, v] of Object.entries(add)) {
    if (v !== undefined && v !== null) out[k.toLowerCase()] = v;
  }
  return out;
}

export function timingEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a ?? ''), 'utf8').digest();
  const hb = crypto.createHash('sha256').update(String(b ?? ''), 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function logLine(level, message) {
  const line = `[${nowIso()}] [${String(level || 'INFO').toUpperCase()}] ${message}`;
  console.log(line);
  return line;
}

export function sanitizeClientError(value, fallback = '请求失败') {
  let text = String(value ?? '').trim();
  if (!text) return fallback;
  text = text
    .replace(/aigw-[a-z0-9_-]+-\S+/gi, '[internal]')
    .replace(/\bsk-[A-Za-z0-9_-]{4,}\b/g, '[key]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [key]')
    .replace(/https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?[^\s"'）)]*/gi, '[internal-url]')
    .replace(/\b(?:127\.0\.0\.1|localhost):\d+\b/gi, '[internal-url]')
    .replace(/[A-Za-z]:[\\/][^\s"'）)]+/g, '[internal-path]')
    .replace(/\/(?:tools|Users|home)\/[^\s"'）)]+/g, '[internal-path]');
  return text.slice(0, 400);
}
