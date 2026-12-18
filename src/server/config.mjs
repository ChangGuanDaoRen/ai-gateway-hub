// Gateway config loading and validation.
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_LIMITS = Object.freeze({
  maxRequestBodyBytes: 64 * 1024 * 1024,
  maxConcurrentRequestsPerWorker: 64,
  maxResponseBufferBytesPerRequest: 8 * 1024 * 1024,
  maxFrameBytes: 128 * 1024 * 1024,
  maxLogLines: 200,
  maxAdminHtmlBytes: 16 * 1024 * 1024,
  modelCacheTtlMs: 60000,
});

export function loadConfigFile(configPath, root = process.cwd()) {
  const resolved = path.resolve(root, configPath);
  const raw = fs.readFileSync(resolved, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`invalid gateway config JSON (${resolved}): ${err.message}`);
  }
  return normalizeConfig(parsed, root);
}

export function normalizeConfig(input, root = process.cwd()) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('gateway config must be a JSON object');
  }
  const gateway = { host: '127.0.0.1', port: 18787, autoStartWorkers: false, ...(input.gateway || {}) };
  gateway.port = Number(gateway.port);
  if (!Number.isInteger(gateway.port) || gateway.port < 0 || gateway.port > 65535) {
    throw new Error(`invalid gateway.port: ${input.gateway?.port}`);
  }
  const allowedHosts = new Set(['127.0.0.1', '::1', 'localhost']);
  if (!allowedHosts.has(gateway.host)) {
    throw new Error(`gateway.host must be loopback (127.0.0.1/::1/localhost), got: ${gateway.host}`);
  }
  const security = {
    apiKeyRef: 'env:GATEWAY_API_KEY',
    adminAuthRef: 'env:GATEWAY_ADMIN_PASSWORD',
    localSecretsFile: 'data/secrets.json',
    ...(input.security || {}),
  };
  if (!security.apiKeyRef) throw new Error('security.apiKeyRef is required');
  if (!security.adminAuthRef) throw new Error('security.adminAuthRef is required');
  const limits = { ...DEFAULT_LIMITS, ...(input.limits || {}) };
  for (const key of Object.keys(DEFAULT_LIMITS)) {
    if (!Number.isFinite(Number(limits[key])) || Number(limits[key]) <= 0) {
      throw new Error(`limits.${key} must be a positive number`);
    }
    limits[key] = Number(limits[key]);
  }
  const workers = Array.isArray(input.workers) ? input.workers : [];
  const seenIds = new Set();
  const seenPrefixes = new Set();
  const normalizedWorkers = workers.map((w, idx) => {
    if (!w || typeof w !== 'object') throw new Error(`workers[${idx}] must be an object`);
    if (typeof w.id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(w.id)) {
      throw new Error(`workers[${idx}].id must be lowercase letters/digits/hyphen`);
    }
    if (seenIds.has(w.id)) throw new Error(`duplicate worker id: ${w.id}`);
    seenIds.add(w.id);
    const adminPrefix = w.adminPrefix || `/admin/${w.id}/`;
    if (!adminPrefix.startsWith('/') || !adminPrefix.endsWith('/')) {
      throw new Error(`worker ${w.id}: adminPrefix must start and end with '/'`);
    }
    if (seenPrefixes.has(adminPrefix)) throw new Error(`duplicate adminPrefix: ${adminPrefix}`);
    seenPrefixes.add(adminPrefix);
    if (!w.command || typeof w.command !== 'string') throw new Error(`worker ${w.id}: command is required`);
    return {
      ...w,
      displayName: w.displayName || w.id,
      enabled: w.enabled !== false,
      // Per-worker autoStart wins; legacy gateway.autoStartWorkers=true is
      // kept as a fallback for existing configurations/tests.
      autoStart: w.autoStart !== undefined ? Boolean(w.autoStart) : gateway.autoStartWorkers === true,
      transport: w.transport || 'stdio',
      cwd: w.cwd || '.',
      args: Array.isArray(w.args) ? w.args : [],
      env: w.env && typeof w.env === 'object' ? w.env : {},
      secretRefs: Array.isArray(w.secretRefs) ? w.secretRefs : [],
      adminPrefix,
    };
  });
  for (const w of normalizedWorkers) {
    if (w.transport !== 'stdio') {
      throw new Error(`worker ${w.id}: only stdio transport is supported`);
    }
  }
  return {
    root: path.resolve(root),
    gateway,
    security,
    limits,
    storage: {
      modelCacheFile: 'data/models.json',
      providersFile: 'data/providers.json',
      providerSecretsFile: 'data/provider-secrets.json',
      workerStateFile: 'data/worker-state.json',
      ...(input.storage && typeof input.storage === 'object' ? input.storage : {}),
    },
    workers: normalizedWorkers,
  };
}
