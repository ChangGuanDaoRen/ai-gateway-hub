// Gateway dashboard admin auth: password ref + in-memory HttpOnly session cookie.
// One session cookie is valid for the whole Gateway origin and protects the
// dashboard, Gateway management APIs, all worker admin panels and provider APIs.
import crypto from 'node:crypto';
import { timingSafeEqualString } from './api-auth.mjs';

export const ADMIN_COOKIE = 'aigw_admin_session';
export const CSRF_HEADER = 'x-aigw-csrf';

export class AdminAuth {
  constructor({ password, sessionTtlMs = 12 * 3600 * 1000, cookieName = ADMIN_COOKIE, loginRateLimit = {} } = {}) {
    if (!password) throw new Error('Gateway admin password is not configured');
    this._password = String(password);
    this.sessionTtlMs = sessionTtlMs;
    this.cookieName = cookieName;
    this._sessions = new Map();
    this._loginFailures = new Map();
    const cfg = loginRateLimit && typeof loginRateLimit === 'object' ? loginRateLimit : {};
    this.loginPolicy = {
      freeFailures: Number.isInteger(cfg.freeFailures) && cfg.freeFailures >= 0 ? cfg.freeFailures : 2,
      baseDelayMs: Number.isFinite(cfg.baseDelayMs) && cfg.baseDelayMs >= 1 ? cfg.baseDelayMs : 250,
      maxDelayMs: Number.isFinite(cfg.maxDelayMs) && cfg.maxDelayMs >= 1 ? cfg.maxDelayMs : 30000,
      failureWindowMs: Number.isFinite(cfg.failureWindowMs) && cfg.failureWindowMs >= 1000 ? cfg.failureWindowMs : 5 * 60 * 1000,
    };
  }

  _loginKey(source) {
    return String(source || 'unknown').slice(0, 120);
  }

  _pruneLoginFailures(now = Date.now()) {
    for (const [key, rec] of this._loginFailures) {
      if (rec.windowStart + this.loginPolicy.failureWindowMs <= now && (!rec.lockedUntil || rec.lockedUntil <= now)) {
        this._loginFailures.delete(key);
      }
    }
  }

  checkLoginRateLimit(source, now = Date.now()) {
    this._pruneLoginFailures(now);
    const rec = this._loginFailures.get(this._loginKey(source));
    if (!rec) return { allowed: true, retryAfterMs: 0, failures: 0 };
    if (rec.windowStart + this.loginPolicy.failureWindowMs <= now) {
      this._loginFailures.delete(this._loginKey(source));
      return { allowed: true, retryAfterMs: 0, failures: 0 };
    }
    if (rec.lockedUntil && rec.lockedUntil > now) {
      return { allowed: false, retryAfterMs: rec.lockedUntil - now, failures: rec.failures };
    }
    return { allowed: true, retryAfterMs: 0, failures: rec.failures };
  }

  recordLoginFailure(source, now = Date.now()) {
    const key = this._loginKey(source);
    let rec = this._loginFailures.get(key);
    if (!rec || rec.windowStart + this.loginPolicy.failureWindowMs <= now) {
      rec = { failures: 0, windowStart: now, lockedUntil: 0 };
    }
    rec.failures += 1;
    if (rec.failures > this.loginPolicy.freeFailures) {
      const step = rec.failures - this.loginPolicy.freeFailures - 1;
      const delay = Math.min(this.loginPolicy.maxDelayMs,
        this.loginPolicy.baseDelayMs * (2 ** Math.min(20, step)));
      rec.lockedUntil = now + delay;
    }
    this._loginFailures.set(key, rec);
    return { ...rec, retryAfterMs: Math.max(0, rec.lockedUntil - now) };
  }

  recordLoginSuccess(source) {
    this._loginFailures.delete(this._loginKey(source));
  }

  loginWithRateLimit(password, source) {
    const now = Date.now();
    const gate = this.checkLoginRateLimit(source, now);
    if (!gate.allowed) {
      return {
        ok: false,
        rateLimited: true,
        retryAfterMs: gate.retryAfterMs,
        failures: gate.failures,
      };
    }
    const session = this.loginSession(password);
    if (!session) {
      const rec = this.recordLoginFailure(source, now);
      return {
        ok: false,
        rateLimited: false,
        failures: rec.failures,
        retryAfterMs: rec.retryAfterMs || 0,
      };
    }
    this.recordLoginSuccess(source);
    return { ok: true, session };
  }

  loginSession(password) {
    if (typeof password !== 'string' || !timingSafeEqualString(password, this._password)) {
      return null;
    }
    const token = crypto.randomBytes(32).toString('base64url');
    const csrfToken = crypto.randomBytes(32).toString('base64url');
    const session = { expiresAt: Date.now() + this.sessionTtlMs, csrfToken };
    this._sessions.set(token, session);
    this._prune();
    return { token, csrfToken, expiresAt: session.expiresAt };
  }

  login(password) {
    return this.loginSession(password)?.token || null;
  }

  logout(token) {
    if (token) this._sessions.delete(token);
  }

  getSessionToken(req) {
    const cookie = req.headers?.cookie;
    if (typeof cookie !== 'string') return null;
    for (const part of cookie.split(';')) {
      const idx = part.indexOf('=');
      if (idx < 0) continue;
      const name = part.slice(0, idx).trim();
      if (name === this.cookieName) {
        try { return decodeURIComponent(part.slice(idx + 1).trim()); } catch { return null; }
      }
    }
    return null;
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
    return timingSafeEqualString(supplied, check.csrfToken);
  }

  cookieHeader(token) {
    return `${this.cookieName}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(this.sessionTtlMs / 1000)}`;
  }

  clearCookieHeader() {
    return `${this.cookieName}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
  }

  _prune() {
    const now = Date.now();
    for (const [token, sess] of this._sessions) {
      if (sess.expiresAt <= now) this._sessions.delete(token);
    }
  }
}
