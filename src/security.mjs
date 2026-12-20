// Gateway admin session + CSRF and per-kernel internal HMAC authentication.
import crypto from 'node:crypto';
import { parseCookies, timingEqual, nowIso } from './util.mjs';

export const ADMIN_COOKIE = 'aigw_admin_session';
export const CSRF_HEADER = 'x-aigw-csrf';

export class AdminAuth {
  constructor({ password, sessionTtlMs = 12 * 3600 * 1000 } = {}) {
    if (!password) throw new Error('Gateway admin password is not configured');
    this._password = String(password);
    this.sessionTtlMs = sessionTtlMs;
    this.cookieName = ADMIN_COOKIE;
    this._sessions = new Map();
    this._failures = new Map();
    this.loginPolicy = {
      freeFailures: 2,
      baseDelayMs: 250,
      maxDelayMs: 30000,
      failureWindowMs: 5 * 60 * 1000,
    };
  }

  _prune(now = Date.now()) {
    for (const [token, sess] of this._sessions) {
      if (sess.expiresAt <= now) this._sessions.delete(token);
    }
    for (const [key, rec] of this._failures) {
      if (rec.windowStart + this.loginPolicy.failureWindowMs <= now && (!rec.lockedUntil || rec.lockedUntil <= now)) {
        this._failures.delete(key);
      }
    }
  }

  checkLoginRateLimit(source, now = Date.now()) {
    this._prune(now);
    const rec = this._failures.get(String(source || 'unknown').slice(0, 120));
    if (!rec) return { allowed: true, retryAfterMs: 0 };
    if (rec.windowStart + this.loginPolicy.failureWindowMs <= now) {
      this._failures.delete(String(source || 'unknown').slice(0, 120));
      return { allowed: true, retryAfterMs: 0 };
    }
    if (rec.lockedUntil && rec.lockedUntil > now) return { allowed: false, retryAfterMs: rec.lockedUntil - now };
    return { allowed: true, retryAfterMs: 0 };
  }

  _recordFailure(source, now) {
    const key = String(source || 'unknown').slice(0, 120);
    let rec = this._failures.get(key);
    if (!rec || rec.windowStart + this.loginPolicy.failureWindowMs <= now) {
      rec = { failures: 0, windowStart: now, lockedUntil: 0 };
    }
    rec.failures += 1;
    if (rec.failures > this.loginPolicy.freeFailures) {
      const step = rec.failures - this.loginPolicy.freeFailures - 1;
      const delay = Math.min(this.loginPolicy.maxDelayMs, this.loginPolicy.baseDelayMs * (2 ** Math.min(20, step)));
      rec.lockedUntil = now + delay;
    }
    this._failures.set(key, rec);
    return rec;
  }

  loginWithRateLimit(password, source) {
    const now = Date.now();
    const gate = this.checkLoginRateLimit(source, now);
    if (!gate.allowed) return { ok: false, rateLimited: true, retryAfterMs: gate.retryAfterMs };
    if (typeof password !== 'string' || !timingEqual(password, this._password)) {
      const rec = this._recordFailure(source, now);
      return { ok: false, rateLimited: false, retryAfterMs: Math.max(0, (rec.lockedUntil || 0) - now), failures: rec.failures };
    }
    this._failures.delete(String(source || 'unknown').slice(0, 120));
    return { ok: true, session: this._createSession(now) };
  }

  _createSession(now) {
    const token = crypto.randomBytes(32).toString('base64url');
    const csrfToken = crypto.randomBytes(32).toString('base64url');
    const expiresAt = now + this.sessionTtlMs;
    this._sessions.set(token, { expiresAt, csrfToken, createdAt: now });
    return { token, csrfToken, expiresAt };
  }

  getSessionToken(req) {
    const cookies = parseCookies(req);
    return cookies[this.cookieName] || null;
  }

  verify(req) {
    const token = this.getSessionToken(req);
    if (!token) return { ok: false, reason: 'no_session' };
    const sess = this._sessions.get(token);
    if (!sess) return { ok: false, reason: 'invalid_session' };
    if (sess.expiresAt <= Date.now()) {
      this._sessions.delete(token);
      return { ok: false, reason: 'expired_session' };
    }
    return { ok: true, token, csrfToken: sess.csrfToken, expiresAt: sess.expiresAt };
  }

  verifyCsrf(req, check) {
    if (!check || !check.ok || !check.csrfToken) return false;
    const supplied = req.headers?.[CSRF_HEADER];
    if (typeof supplied !== 'string' || !supplied) return false;
    return timingEqual(supplied, check.csrfToken);
  }

  logout(token) {
    if (token) this._sessions.delete(token);
  }

  cookieHeader(token) {
    return `${this.cookieName}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(this.sessionTtlMs / 1000)}`;
  }

  clearCookieHeader() {
    return `${this.cookieName}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
  }
}

// Internal HMAC auth: version.timestamp.nonce.hex_hmac_sha256
// payload = ["v1", workerId, METHOD, path, query, timestamp, nonce].join("\n")
const INTERNAL_AUTH_VERSION = 'v1';
const INTERNAL_AUTH_HEADER = 'x-aigw-internal-auth';
const DEFAULT_TTL_SECONDS = 60;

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

export function createInternalAuthHeader({ key, workerId, method, path, query = '', nowMs = Date.now() } = {}) {
  if (!key) throw new Error('internal auth key is required');
  if (!workerId) throw new Error('internal auth workerId is required');
  const timestamp = Math.floor(nowMs / 1000);
  const nonce = crypto.randomBytes(12).toString('base64url');
  const payload = buildInternalAuthPayload({ workerId, method, path, query, timestamp, nonce });
  const signature = crypto.createHmac('sha256', key).update(payload).digest('hex');
  return `${INTERNAL_AUTH_VERSION}.${timestamp}.${nonce}.${signature}`;
}

export function verifyInternalAuthHeader({ header, key, workerId, method, path, query = '', nowMs = Date.now(), ttlSeconds = DEFAULT_TTL_SECONDS } = {}) {
  if (!key) return { ok: false, reason: 'key_missing' };
  if (typeof header !== 'string' || !header) return { ok: false, reason: 'header_missing' };
  const parts = header.split('.');
  if (parts.length !== 4 || parts[0] !== INTERNAL_AUTH_VERSION) return { ok: false, reason: 'header_malformed' };
  const [, tsRaw, nonce, signature] = parts;
  if (!/^\d+$/.test(tsRaw) || !nonce || !/^[0-9a-f]{64}$/i.test(signature)) return { ok: false, reason: 'header_malformed' };
  const timestamp = Number(tsRaw);
  if (!Number.isFinite(timestamp) || Math.abs(Math.floor(nowMs / 1000) - timestamp) > ttlSeconds) return { ok: false, reason: 'expired' };
  const payload = buildInternalAuthPayload({ workerId, method, path, query, timestamp, nonce });
  const expected = crypto.createHmac('sha256', key).update(payload).digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signature.toLowerCase(), 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, reason: 'bad_signature' };
  return { ok: true };
}

export { INTERNAL_AUTH_HEADER };
