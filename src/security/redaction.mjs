// Log redaction and small ring-buffer logger utilities.
const SECRET_KEY_RE = /(authorization|proxy-authorization|cookie|set-cookie|token|secret|password|passwd|api[-_]?key|refresh[-_]?token|access[-_]?token|client[-_]?secret)/i;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi;
const SECRET_VALUE_RE = /\b(sk-[A-Za-z0-9_-]{6,}|wb-[A-Za-z0-9_-]{6,}|qd-[A-Za-z0-9_-]{6,}|ca2a-[A-Za-z0-9_-]{6,})\b/g;

export function redactString(value) {
  if (typeof value !== 'string') return value;
  return value
    .replace(BEARER_RE, 'Bearer [REDACTED]')
    .replace(SECRET_VALUE_RE, '[REDACTED]')
    .replace(/((?:password|passwd|token|secret|api[_-]?key)\s*[:=]\s*)[^\s,;&"']+/gi, '$1[REDACTED]');
}

export function redactHeaders(headers = {}) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    if (SECRET_KEY_RE.test(k)) out[k] = '[REDACTED]';
    else if (Array.isArray(v)) out[k] = v.map((x) => redactString(String(x)));
    else out[k] = redactString(String(v));
  }
  return out;
}

export function redactObject(value, depth = 0) {
  if (depth > 8) return '[TRUNCATED]';
  if (typeof value === 'string') return redactString(value);
  if (Array.isArray(value)) return value.map((v) => redactObject(v, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SECRET_KEY_RE.test(k) ? '[REDACTED]' : redactObject(v, depth + 1);
    }
    return out;
  }
  return value;
}

export class RingLog {
  constructor(limit = 200) {
    this.limit = limit;
    this.lines = [];
  }

  push(line) {
    const text = redactString(String(line));
    this.lines.push(text);
    while (this.lines.length > this.limit) this.lines.shift();
    return text;
  }

  tail(n = this.limit) {
    return this.lines.slice(-Math.max(0, Math.min(n, this.limit)));
  }

  clear() {
    this.lines = [];
  }
}
