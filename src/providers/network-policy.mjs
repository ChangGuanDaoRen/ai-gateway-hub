// Explicit outbound network trust policy for provider base URLs.
// - cloud providers: https only (loopback http tolerated for local testing)
// - loopback allowed for local runtimes and loopback test endpoints
// - private/link-local/metadata/multicast/unspecified addresses are rejected
//   unless the provider explicitly opts in via networkPolicy.allowPrivateAddresses
//   (link-local/metadata stay blocked even then, except loopback)
// - DNS resolution results are inspected; failures fall through to fetch so
//   offline/mocked transports still surface their own network errors.
import net from 'node:net';
import dns from 'node:dns';

export class NetworkPolicyError extends Error {
  constructor(code, message, { status = 400 } = {}) {
    super(message);
    this.name = 'NetworkPolicyError';
    this.code = code;
    this.status = status;
  }
}

export function normalizeHost(raw) {
  return String(raw || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
}

export function isLoopbackHost(host) {
  const h = normalizeHost(host);
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '0:0:0:0:0:0:0:1';
}

function ipv4ToInt(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return null;
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

export function classifyIp(ip) {
  const h = normalizeHost(ip);
  const family = net.isIP(h);
  if (family === 4) {
    const n = ipv4ToInt(h);
    if (n === null) return { kind: 'invalid' };
    if ((n & 0xff000000) >>> 0 === 0x7f000000) return { kind: 'loopback' };
    if (n === 0) return { kind: 'unspecified' };
    if ((n & 0xf0000000) >>> 0 === 0xe0000000) return { kind: 'multicast' };
    if ((n & 0xffff0000) >>> 0 === 0xa9fe0000) return { kind: 'link_local' }; // 169.254/16 (incl. metadata)
    if ((n & 0xff000000) >>> 0 === 0x0a000000) return { kind: 'private' };
    if ((n & 0xfff00000) >>> 0 === 0xac100000) return { kind: 'private' };
    if ((n & 0xffff0000) >>> 0 === 0xc0a80000) return { kind: 'private' };
    if ((n & 0xffff0000) >>> 0 === 0xc6120000) return { kind: 'private' }; // 198.18/15 benchmarking
    if ((n & 0xffc00000) >>> 0 === 0x64400000) return { kind: 'private' }; // 100.64/10 CGNAT
    if ((n & 0xf0000000) >>> 0 === 0xf0000000) return { kind: 'reserved' };
    if ((n & 0xffffff00) >>> 0 === 0xc0000200) return { kind: 'reserved' }; // 192.0.2/24 TEST-NET
    return { kind: 'public' };
  }
  if (family === 6) {
    if (h === '::1') return { kind: 'loopback' };
    if (h === '::') return { kind: 'unspecified' };
    if (/^::ffff:/i.test(h)) {
      const v4 = h.slice(7);
      if (net.isIP(v4) === 4) return classifyIp(v4);
    }
    if (/^f[cd]/i.test(h)) return { kind: 'private' };       // fc00::/7 ULA
    if (/^fe[89ab]/i.test(h)) return { kind: 'link_local' }; // fe80::/10
    if (/^ff/i.test(h)) return { kind: 'multicast' };
    return { kind: 'public' };
  }
  return { kind: 'hostname' };
}

export function addressAllowed(address, { allowPrivateAddresses = false } = {}) {
  const c = classifyIp(address);
  if (c.kind === 'public' || c.kind === 'loopback') return true;
  if ((c.kind === 'private') && allowPrivateAddresses) return true;
  return false;
}

export function validateUrlSyntax(rawUrl, { kind = null, allowPrivateAddresses = false } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new NetworkPolicyError('PROVIDER_CONFIG_INVALID', 'baseUrl is required');
  }
  let u;
  try { u = new URL(rawUrl.trim()); } catch {
    throw new NetworkPolicyError('PROVIDER_CONFIG_INVALID', 'baseUrl must be a valid URL');
  }
  if (u.username || u.password) {
    throw new NetworkPolicyError('PROVIDER_CONFIG_INVALID', 'baseUrl must not contain embedded credentials');
  }
  if (!['http:', 'https:'].includes(u.protocol)) {
    throw new NetworkPolicyError('PROVIDER_CONFIG_INVALID', 'baseUrl must use http or https');
  }
  const host = normalizeHost(u.hostname);
  if (kind === 'local-runtime' && !isLoopbackHost(host)) {
    throw new NetworkPolicyError('LOCAL_RUNTIME_LOOPBACK_ONLY',
      'local runtime baseUrl must be a loopback address (127.0.0.1/localhost/::1)');
  }
  if (u.protocol !== 'https:' && !isLoopbackHost(host)) {
    throw new NetworkPolicyError('PROVIDER_CONFIG_INVALID', 'baseUrl must use https (loopback http is allowed for tests)');
  }
  // Literal IP addresses: reject special-purpose ranges unless loopback or
  // explicitly allowed private ranges.
  if (net.isIP(host)) {
    if (isLoopbackHost(host)) return { url: u, host, addressKind: 'loopback' };
    const cls = classifyIp(host);
    if (cls.kind === 'link_local' || cls.kind === 'multicast' || cls.kind === 'unspecified' || cls.kind === 'reserved') {
      throw new NetworkPolicyError('provider_address_blocked',
        `baseUrl address ${host} is a blocked special-purpose range (${cls.kind})`);
    }
    if (cls.kind === 'private' && kind !== 'local-runtime' && !allowPrivateAddresses) {
      throw new NetworkPolicyError('provider_address_blocked',
        `baseUrl address ${host} is a private address; set networkPolicy.allowPrivateAddresses=true to allow a trusted private endpoint`);
    }
    return { url: u, host, addressKind: cls.kind };
  }
  if (host === 'localhost') return { url: u, host, addressKind: 'loopback' };
  return { url: u, host, addressKind: 'hostname' };
}

// Async check before outbound requests: syntax + DNS resolved addresses.
export async function enforceOutboundPolicy(rawUrl, {
  kind = null, allowPrivateAddresses = false, lookup = null, logger = null,
} = {}) {
  const info = validateUrlSyntax(rawUrl, { kind, allowPrivateAddresses });
  if (info.addressKind !== 'hostname') return info;
  let addresses = [];
  try {
    const fn = lookup || ((host) => dns.promises.lookup(host, { all: true, verbatim: true }));
    const res = await fn(info.host);
    addresses = Array.isArray(res) ? res : (res?.address ? [res] : []);
  } catch (err) {
    // DNS failure: let the HTTP client produce its normal network error.
    if (logger) logger(`network policy: DNS lookup failed for ${info.host}: ${err.code || err.message}`);
    return { ...info, addresses: [], dnsError: err.code || err.message };
  }
  for (const entry of addresses) {
    const address = entry.address;
    const cls = classifyIp(address);
    if (cls.kind === 'loopback') continue;
    if (cls.kind === 'public') continue;
    if (cls.kind === 'private' && allowPrivateAddresses) continue;
    throw new NetworkPolicyError('provider_address_blocked',
      `baseUrl host ${info.host} resolves to blocked address ${address} (${cls.kind}); set networkPolicy.allowPrivateAddresses=true only for a trusted private endpoint`);
  }
  return { ...info, addresses };
}
