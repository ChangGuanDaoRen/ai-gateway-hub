// Per-worker internal authentication used by the Gateway when forwarding
// management requests to a gateway-managed worker over stdio IPC.
//
// The Gateway signs method/path/query/time/nonce with a per-worker key that is
// only injected into that worker's environment. Workers verify the signature
// before treating a request as a trusted administrator request. Client-supplied
// X-AIGW-* headers are stripped by the Gateway before signing.
import crypto from 'node:crypto';

export const INTERNAL_AUTH_HEADER = 'x-aigw-internal-auth';
export const INTERNAL_AUTH_VERSION = 'v1';
export const DEFAULT_INTERNAL_AUTH_TTL_SECONDS = 60;

export function buildInternalAuthPayload({ workerId, method, path, query = '', timestamp, nonce }) {
  return [
    INTERNAL_AUTH_VERSION,
    String(workerId || ''),
    String(method || 'GET').toUpperCase(),
    String(path || '/'),
    String(query || ''),
    String(timestamp),
    String(nonce),
  ].join('\n');
}

export function createInternalAuthHeader({
  key,
  workerId,
  method,
  path,
  query = '',
  nowMs = Date.now(),
  ttlSeconds = DEFAULT_INTERNAL_AUTH_TTL_SECONDS,
} = {}) {
  if (!key || typeof key !== 'string') throw new Error('internal auth key is required');
  if (!workerId) throw new Error('internal auth workerId is required');
  const timestamp = Math.floor(nowMs / 1000);
  const nonce = crypto.randomBytes(12).toString('base64url');
  const payload = buildInternalAuthPayload({ workerId, method, path, query, timestamp, nonce });
  const signature = crypto.createHmac('sha256', key).update(payload).digest('hex');
  // Keep the header value self-describing and versioned.
  return `${INTERNAL_AUTH_VERSION}.${timestamp}.${nonce}.${signature}`;
}

export function verifyInternalAuthHeader({
  header,
  key,
  workerId,
  method,
  path,
  query = '',
  nowMs = Date.now(),
  ttlSeconds = DEFAULT_INTERNAL_AUTH_TTL_SECONDS,
} = {}) {
  if (!key || typeof key !== 'string') return { ok: false, reason: 'key_missing' };
  if (typeof header !== 'string' || !header) return { ok: false, reason: 'header_missing' };
  const parts = header.split('.');
  if (parts.length !== 4 || parts[0] !== INTERNAL_AUTH_VERSION) return { ok: false, reason: 'header_malformed' };
  const [, tsRaw, nonce, signature] = parts;
  if (!/^\d+$/.test(tsRaw) || !nonce || !/^[0-9a-f]{64}$/i.test(signature)) {
    return { ok: false, reason: 'header_malformed' };
  }
  const timestamp = Number(tsRaw);
  const nowSec = Math.floor(nowMs / 1000);
  if (!Number.isFinite(timestamp) || Math.abs(nowSec - timestamp) > ttlSeconds) {
    return { ok: false, reason: 'expired' };
  }
  const payload = buildInternalAuthPayload({ workerId, method, path, query, timestamp, nonce });
  const expected = crypto.createHmac('sha256', key).update(payload).digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signature.toLowerCase(), 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, reason: 'bad_signature' };
  }
  return { ok: true };
}
