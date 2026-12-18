// Shared HTTP helpers for Gateway routes.
import { redactString } from '../security/redaction.mjs';

export const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'proxy-connection',
]);

export function sendJson(res, status, obj, extraHeaders = {}) {
  if (res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
    ...extraHeaders,
  };
  res.writeHead(status, headers);
  res.end(body);
}

export function openAiError(message, { type = 'invalid_request_error', code = null } = {}) {
  const error = { message, type };
  if (code) error.code = code;
  return { error };
}

export function sendOpenAiError(res, status, message, opts = {}, extraHeaders = {}) {
  sendJson(res, status, openAiError(message, opts), extraHeaders);
}

export async function readBody(req, limitBytes) {
  const chunks = [];
  let total = 0;
  try {
    for await (const chunk of req) {
      total += chunk.length;
      if (total > limitBytes) {
        const err = new Error(`request body exceeds ${limitBytes} bytes`);
        err.code = 'PAYLOAD_TOO_LARGE';
        throw err;
      }
      chunks.push(chunk);
    }
  } catch (err) {
    if (err.code === 'PAYLOAD_TOO_LARGE') throw err;
    const wrapped = new Error(`failed to read request body: ${err.message}`);
    wrapped.code = 'REQUEST_ABORTED';
    throw wrapped;
  }
  return Buffer.concat(chunks, total);
}

export function validateHostHeader(req, { allowMissing = false } = {}) {
  const host = req.headers?.host;
  if (!host) return allowMissing;
  if (typeof host !== 'string') return false;
  const trimmed = host.trim().toLowerCase();
  let hostname;
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    if (end < 0) return false;
    hostname = trimmed.slice(1, end);
  } else {
    hostname = trimmed.split(':')[0];
  }
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
}

export function isLoopbackOrigin(origin) {
  if (typeof origin !== 'string' || !origin) return true;
  try {
    const u = new URL(origin);
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]' || u.hostname === '::1';
  } catch {
    return false;
  }
}

export function safePathname(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/')) return null;
  const qIdx = rawUrl.indexOf('?');
  const rawPath = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
  const search = qIdx >= 0 ? rawUrl.slice(qIdx) : '';
  if (rawPath.includes('\0') || rawPath.includes('\\')) return null;
  let decoded;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return null;
  const parts = decoded.split('/');
  if (parts.some((p) => p === '..' || p === '.')) return null;
  if (!decoded.startsWith('/')) return null;
  return { pathname: decoded, search, rawPathname: rawPath };
}

export function filterRequestHeaders(req, { drop = [], add = {} } = {}) {
  const dropSet = new Set([...HOP_BY_HOP, 'content-length', ...drop].map((h) => h.toLowerCase()));
  const out = {};
  for (const [k, v] of Object.entries(req.headers || {})) {
    const lower = k.toLowerCase();
    if (dropSet.has(lower)) continue;
    out[lower] = v;
  }
  for (const [k, v] of Object.entries(add)) {
    if (v !== undefined && v !== null) out[k.toLowerCase()] = v;
  }
  return out;
}

export function normalizeHeaderValues(v) {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v.map(String) : [String(v)];
}

export function getHeader(headers, name) {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v;
  }
  return undefined;
}

export function buildResponseHeaders(workerHeaders, { transform = null, drop = [] } = {}) {
  const dropSet = new Set([...HOP_BY_HOP, ...drop].map((h) => h.toLowerCase()));
  const out = {};
  for (const [k, v] of Object.entries(workerHeaders || {})) {
    const lower = k.toLowerCase();
    if (dropSet.has(lower)) continue;
    let values = normalizeHeaderValues(v);
    if (transform) values = transform(lower, values);
    if (values === null || values === undefined) continue;
    if (!Array.isArray(values)) values = [values];
    if (values.length === 0) continue;
    out[lower] = values.length === 1 ? values[0] : values;
  }
  return out;
}

export function waitDrain(res) {
  return new Promise((resolve) => res.once('drain', resolve));
}

export function logLine(app, line) {
  const text = redactString(String(line));
  app.events.push(text);
  try { console.error(text); } catch {}
}
