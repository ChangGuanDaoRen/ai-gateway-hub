// Gateway dashboard admin auth: password ref + in-memory HttpOnly session cookie.
// Separate from Gateway API key and from each upstream panel's own auth.
import crypto from 'node:crypto';
import { timingSafeEqualString } from './api-auth.mjs';

export const ADMIN_COOKIE = 'aigw_admin_session';

export class AdminAuth {
  constructor({ password, sessionTtlMs = 12 * 3600 * 1000, cookieName = ADMIN_COOKIE } = {}) {
    if (!password) throw new Error('Gateway admin password is not configured');
    this._password = String(password);
    this.sessionTtlMs = sessionTtlMs;
    this.cookieName = cookieName;
    this._sessions = new Map();
  }

  login(password) {
    if (typeof password !== 'string' || !timingSafeEqualString(password, this._password)) {
      return null;
    }
    const token = crypto.randomBytes(32).toString('base64url');
    this._sessions.set(token, { expiresAt: Date.now() + this.sessionTtlMs });
    this._prune();
    return token;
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
      if (name === this.cookieName) return decodeURIComponent(part.slice(idx + 1).trim());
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
    return { ok: true, token };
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
