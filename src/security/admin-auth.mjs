// Gateway dashboard admin auth: password ref + in-memory HttpOnly session cookie.
// One session cookie is valid for the whole Gateway origin and protects the
// dashboard, Gateway management APIs, all worker admin panels and provider APIs.
import crypto from 'node:crypto';
import { timingSafeEqualString } from './api-auth.mjs';

export const ADMIN_COOKIE = 'aigw_admin_session';
export const CSRF_HEADER = 'x-aigw-csrf';

export class AdminAuth {
  constructor({ password, sessionTtlMs = 12 * 3600 * 1000, cookieName = ADMIN_COOKIE } = {}) {
    if (!password) throw new Error('Gateway admin password is not configured');
    this._password = String(password);
    this.sessionTtlMs = sessionTtlMs;
    this.cookieName = cookieName;
    this._sessions = new Map();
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
