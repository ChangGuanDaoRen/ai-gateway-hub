// Unified administrator authentication middleware for the whole Gateway origin.
//
// Scope:
//   /api/gateway/* (except login/session), /admin/*, /kernels/*,
//   /providers/*, /runtimes/*, /api/providers/*, /api/models/manage/*,
//   /api/runtime/*
//
// Responsibilities:
//   - verify the global HttpOnly admin session cookie
//   - redirect browser navigation to /login?returnTo=...
//   - return JSON 401 for AJAX/API requests
//   - validate Origin / Sec-Fetch-Site for state-changing requests
//   - validate the per-session CSRF token on state-changing requests
//   - log concise security events without secrets
import { sendJson } from '../server/http-utils.mjs';

export const LOGIN_PATH = '/login';
// SPA-only views served by public/index.html; they are admin-protected pages.
export const SPA_VIEW_PATHS = new Set(['/models', '/api', '/logs', '/settings']);

export function isAdminProtectedPath(pathname) {
  if (pathname === '/api/gateway/session' || pathname === '/api/gateway/login') return false;
  if (pathname === '/api/gateway/logout') return true;
  if (pathname.startsWith('/api/gateway/')) return true;
  if (pathname === '/admin' || pathname.startsWith('/admin/')) return true;
  if (pathname === '/kernels' || pathname.startsWith('/kernels/')) return true;
  if (pathname === '/runtimes' || pathname.startsWith('/runtimes/')) return true;
  if (pathname === '/providers' || pathname.startsWith('/providers/')) return true;
  if (SPA_VIEW_PATHS.has(pathname)) return true;
  if (pathname === '/api/providers' || pathname.startsWith('/api/providers/')) return true;
  if (pathname === '/api/models/manage' || pathname.startsWith('/api/models/manage/')) return true;
  if (pathname === '/api/runtime' || pathname.startsWith('/api/runtime/')) return true;
  return false;
}

export function isStateChangingMethod(method) {
  return !['GET', 'HEAD', 'OPTIONS'].includes(String(method || 'GET').toUpperCase());
}

function logSecurityEvent(app, line) {
  try { app?.events?.push(`[admin-auth] ${line}`); } catch {}
}

function requestOrigin(req) {
  const host = req.headers?.host;
  if (typeof host !== 'string' || !host) return null;
  return `http://${host.toLowerCase()}`;
}

export function validateAdminOrigin(app, req, res) {
  const site = String(req.headers?.['sec-fetch-site'] || '').toLowerCase();
  if (site === 'cross-site') {
    logSecurityEvent(app, 'request rejected: cross-site fetch');
    sendJson(res, 403, { error: { message: 'cross-site admin request rejected', code: 'invalid_origin' } });
    return false;
  }
  const origin = req.headers?.origin;
  if (typeof origin !== 'string' || !origin) return true;
  const expected = requestOrigin(req);
  let normalized;
  try { normalized = new URL(origin).origin.toLowerCase(); } catch { normalized = null; }
  if (!expected || normalized !== expected) {
    logSecurityEvent(app, `request rejected: invalid origin (${origin.slice(0, 120)})`);
    sendJson(res, 403, { error: { message: 'invalid origin for admin request', code: 'invalid_origin' } });
    return false;
  }
  return true;
}

function wantsNavigation(req, pathname) {
  if (!['GET', 'HEAD'].includes(String(req.method || 'GET').toUpperCase())) return false;
  if (String(req.headers?.['x-requested-with'] || '').toLowerCase() === 'xmlhttprequest') return false;
  const accept = String(req.headers?.accept || '').toLowerCase();
  if (accept.includes('application/json')) return false;
  if (accept.includes('text/html') || accept.includes('application/xhtml+xml')) return true;
  const mode = String(req.headers?.['sec-fetch-mode'] || '').toLowerCase();
  if (mode === 'cors' || mode === 'same-origin') return false;
  // Top-level access to a panel/provider entry in tests and simple clients
  // without an explicit Accept header is still treated as browser navigation.
  if (/^\/(?:admin|kernels|runtimes)\/[a-z0-9-]+\/?$/.test(pathname)) return true;
  if (/^\/(?:providers|runtimes|kernels)(?:\/[a-z0-9-]+\/?)?$/.test(pathname)) return true;
  if (SPA_VIEW_PATHS.has(pathname)) return true;
  return false;
}

function redirectToLogin(res, pathname, search) {
  const returnTo = `${pathname}${search || ''}`;
  const location = `${LOGIN_PATH}?returnTo=${encodeURIComponent(returnTo)}`;
  res.writeHead(302, {
    location,
    'cache-control': 'no-store',
    'content-length': '0',
  });
  res.end();
}

/**
 * Enforce the Gateway admin session before a protected route handler runs.
 * Returns the verified check object, or null after responding.
 */
export function enforceAdminAccess(app, req, res, { pathname, search = '' } = {}) {
  if (!validateAdminOrigin(app, req, res)) return null;
  const check = app.adminAuth.verify(req);
  if (!check.ok) {
    if (wantsNavigation(req, pathname)) {
      logSecurityEvent(app, `unauthenticated navigation redirected: ${pathname}`);
      redirectToLogin(res, pathname, search);
    } else {
      logSecurityEvent(app, `unauthenticated request rejected: ${req.method} ${pathname} (${check.reason})`);
      const headers = {};
      if (check.reason === 'expired_session' || check.reason === 'invalid_session') {
        headers['set-cookie'] = app.adminAuth.clearCookieHeader();
      }
      sendJson(res, 401, {
        error: { message: 'admin login required', code: check.reason || 'unauthorized' },
      }, headers);
    }
    return null;
  }
  if (isStateChangingMethod(req.method) && !app.adminAuth.verifyCsrf(req, check)) {
    logSecurityEvent(app, `csrf check failed: ${req.method} ${pathname}`);
    sendJson(res, 403, {
      error: { message: 'invalid or missing admin CSRF token', code: 'csrf_invalid' },
    });
    return null;
  }
  return check;
}
