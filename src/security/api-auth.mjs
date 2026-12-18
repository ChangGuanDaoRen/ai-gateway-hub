// Gateway API key authentication (independent from admin session auth).
import crypto from 'node:crypto';

export function timingSafeEqualString(a, b) {
  const ba = Buffer.from(String(a ?? ''), 'utf8');
  const bb = Buffer.from(String(b ?? ''), 'utf8');
  if (ba.length !== bb.length) {
    // Still compare to keep a stable-ish code path; length mismatch always false.
    crypto.timingSafeEqual(ba, ba);
    return false;
  }
  return crypto.timingSafeEqual(ba, bb);
}

export function extractBearerToken(req) {
  const auth = req.headers?.authorization;
  if (typeof auth === 'string') {
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (m) return m[1].trim();
  }
  const xkey = req.headers?.['x-api-key'];
  if (typeof xkey === 'string' && xkey.trim()) return xkey.trim();
  return null;
}

export function createApiAuth(apiKey) {
  if (!apiKey) throw new Error('Gateway API key is not configured');
  return {
    verify(req) {
      const token = extractBearerToken(req);
      if (!token) return { ok: false, reason: 'missing_api_key' };
      if (!timingSafeEqualString(token, apiKey)) return { ok: false, reason: 'invalid_api_key' };
      return { ok: true };
    },
  };
}

export function openAiErrorBody(message, { type = 'invalid_request_error', code = null } = {}) {
  const error = { message, type };
  if (code) error.code = code;
  return { error };
}
