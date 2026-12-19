// Gateway config loading and strict validation.
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_PROVIDER_RETRY_POLICY = Object.freeze({
  failureThreshold: 3,
  baseDelayMs: 500,
  maxDelayMs: 30000,
  jitterRatio: 0.2,
  maxAutoRetries: 5,
  budgetWindowMs: 10 * 60 * 1000,
});

export const DEFAULT_LIMITS = Object.freeze({
  maxRequestBodyBytes: 64 * 1024 * 1024,
  maxConcurrentRequestsPerWorker: 64,
  maxResponseBufferBytesPerRequest: 8 * 1024 * 1024,
  maxFrameBytes: 128 * 1024 * 1024,
  maxLogLines: 200,
  maxAdminHtmlBytes: 16 * 1024 * 1024,
  modelCacheTtlMs: 60000,
  // Inbound HTTP concurrency and provider/runtime inference isolation.
  maxConcurrentRequests: 256,
  maxAdminConcurrentRequests: 32,
  maxConcurrentSse: 64,
  providerMaxConcurrentRequests: 8,
  providerMaxConcurrentSse: 4,
  providerQueueMax: 64,
  providerQueueWaitMs: 15000,
  modelRefreshMaxConcurrent: 2,
  modelRefreshQueueMax: 64,
  modelRefreshRetryBudget: 12,
});

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function assertBool(value, name) {
  if (typeof value !== 'boolean') throw new Error(`${name} must be a JSON boolean`);
  return value;
}

function assertNumber(value, name, { integer = false, min = 0, max = Number.MAX_SAFE_INTEGER, exclusiveMin = false } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${name} must be a finite number`);
  }
  if (integer && !Number.isInteger(value)) throw new Error(`${name} must be an integer`);
  if (exclusiveMin ? value <= min : value < min) {
    throw new Error(`${name} must be ${exclusiveMin ? '>' : '>='} ${min}`);
  }
  if (value > max) throw new Error(`${name} must be <= ${max}`);
  return value;
}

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
  if (!isPlainObject(input)) {
    throw new Error('gateway config must be a JSON object');
  }
  if (input.gateway !== undefined && !isPlainObject(input.gateway)) {
    throw new Error('gateway must be a JSON object');
  }
  const inputGateway = input.gateway || {};
  const gateway = {
    host: inputGateway.host !== undefined ? inputGateway.host : '127.0.0.1',
    port: inputGateway.port !== undefined ? inputGateway.port : 18787,
    autoStartWorkers: inputGateway.autoStartWorkers !== undefined ? inputGateway.autoStartWorkers : false,
    shutdownDrainTimeoutMs: inputGateway.shutdownDrainTimeoutMs !== undefined
      ? inputGateway.shutdownDrainTimeoutMs : 10000,
    requestTimeoutMs: inputGateway.requestTimeoutMs !== undefined ? inputGateway.requestTimeoutMs : 30000,
    headersTimeoutMs: inputGateway.headersTimeoutMs !== undefined ? inputGateway.headersTimeoutMs : 15000,
    keepAliveTimeoutMs: inputGateway.keepAliveTimeoutMs !== undefined ? inputGateway.keepAliveTimeoutMs : 5000,
    maxHeadersCount: inputGateway.maxHeadersCount !== undefined ? inputGateway.maxHeadersCount : 2000,
    maxRequestsPerSocket: inputGateway.maxRequestsPerSocket !== undefined ? inputGateway.maxRequestsPerSocket : 1000,
  };
  if (typeof gateway.host !== 'string') throw new Error('gateway.host must be a string');
  const allowedHosts = new Set(['127.0.0.1', '::1', 'localhost']);
  if (!allowedHosts.has(gateway.host)) {
    throw new Error(`gateway.host must be loopback (127.0.0.1/::1/localhost), got: ${gateway.host}`);
  }
  assertNumber(gateway.port, 'gateway.port', { integer: true, min: 0, max: 65535 });
  assertBool(gateway.autoStartWorkers, 'gateway.autoStartWorkers');
  assertNumber(gateway.shutdownDrainTimeoutMs, 'gateway.shutdownDrainTimeoutMs', {
    integer: true, min: 50, max: 300000,
  });
  assertNumber(gateway.requestTimeoutMs, 'gateway.requestTimeoutMs', { integer: true, min: 1000, max: 3600000 });
  assertNumber(gateway.headersTimeoutMs, 'gateway.headersTimeoutMs', { integer: true, min: 1000, max: 600000 });
  assertNumber(gateway.keepAliveTimeoutMs, 'gateway.keepAliveTimeoutMs', { integer: true, min: 100, max: 600000 });
  assertNumber(gateway.maxHeadersCount, 'gateway.maxHeadersCount', { integer: true, min: 1, max: 10000 });
  assertNumber(gateway.maxRequestsPerSocket, 'gateway.maxRequestsPerSocket', { integer: true, min: 0, max: 1000000 });
  if (gateway.headersTimeoutMs > gateway.requestTimeoutMs) {
    throw new Error('gateway.headersTimeoutMs must be <= gateway.requestTimeoutMs');
  }

  if (input.security !== undefined && !isPlainObject(input.security)) {
    throw new Error('security must be a JSON object');
  }
  const inputSecurity = input.security || {};
  const security = {
    apiKeyRef: inputSecurity.apiKeyRef !== undefined ? inputSecurity.apiKeyRef : 'env:GATEWAY_API_KEY',
    adminAuthRef: inputSecurity.adminAuthRef !== undefined ? inputSecurity.adminAuthRef : 'env:GATEWAY_ADMIN_PASSWORD',
    localSecretsFile: inputSecurity.localSecretsFile !== undefined ? inputSecurity.localSecretsFile : 'data/secrets.json',
  };
  for (const key of ['apiKeyRef', 'adminAuthRef', 'localSecretsFile']) {
    if (typeof security[key] !== 'string' || !security[key].trim()) {
      throw new Error(`security.${key} must be a non-empty string`);
    }
  }

  if (input.limits !== undefined && !isPlainObject(input.limits)) {
    throw new Error('limits must be a JSON object');
  }
  const limits = { ...DEFAULT_LIMITS, ...(input.limits || {}) };
  const integerLimits = new Set([
    'maxRequestBodyBytes', 'maxConcurrentRequestsPerWorker', 'maxResponseBufferBytesPerRequest',
    'maxFrameBytes', 'maxLogLines', 'maxAdminHtmlBytes', 'modelCacheTtlMs',
    'maxConcurrentRequests', 'maxAdminConcurrentRequests', 'maxConcurrentSse',
    'providerMaxConcurrentRequests', 'providerMaxConcurrentSse', 'providerQueueMax', 'providerQueueWaitMs',
    'modelRefreshMaxConcurrent', 'modelRefreshQueueMax', 'modelRefreshRetryBudget',
  ]);
  const maxByKey = {
    maxRequestBodyBytes: 2 * 1024 * 1024 * 1024,
    maxConcurrentRequestsPerWorker: 10000,
    maxResponseBufferBytesPerRequest: 1024 * 1024 * 1024,
    maxFrameBytes: 2 * 1024 * 1024 * 1024,
    maxLogLines: 10000,
    maxAdminHtmlBytes: 256 * 1024 * 1024,
    modelCacheTtlMs: 24 * 60 * 60 * 1000,
    maxConcurrentRequests: 100000,
    maxAdminConcurrentRequests: 10000,
    maxConcurrentSse: 100000,
    providerMaxConcurrentRequests: 10000,
    providerMaxConcurrentSse: 10000,
    providerQueueMax: 100000,
    providerQueueWaitMs: 600000,
    modelRefreshMaxConcurrent: 1000,
    modelRefreshQueueMax: 10000,
    modelRefreshRetryBudget: 100000,
  };
  for (const key of Object.keys(DEFAULT_LIMITS)) {
    assertNumber(limits[key], `limits.${key}`, {
      integer: integerLimits.has(key), min: 1, max: maxByKey[key] || Number.MAX_SAFE_INTEGER,
      exclusiveMin: false,
    });
  }

  if (input.workers !== undefined && !Array.isArray(input.workers)) {
    throw new Error('workers must be an array');
  }
  const workers = Array.isArray(input.workers) ? input.workers : [];
  const seenIds = new Set();
  const seenPrefixes = new Set();
  const normalizedWorkers = workers.map((w, idx) => {
    if (!isPlainObject(w)) throw new Error(`workers[${idx}] must be an object`);
    if (typeof w.id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(w.id)) {
      throw new Error(`workers[${idx}].id must be lowercase letters/digits/hyphen`);
    }
    if (seenIds.has(w.id)) throw new Error(`duplicate worker id: ${w.id}`);
    seenIds.add(w.id);
    if (w.adminPrefix !== undefined && typeof w.adminPrefix !== 'string') {
      throw new Error(`worker ${w.id}: adminPrefix must be a string`);
    }
    const adminPrefix = w.adminPrefix || `/admin/${w.id}/`;
    if (!adminPrefix.startsWith('/') || !adminPrefix.endsWith('/')) {
      throw new Error(`worker ${w.id}: adminPrefix must start and end with '/'`);
    }
    if (seenPrefixes.has(adminPrefix)) throw new Error(`duplicate adminPrefix: ${adminPrefix}`);
    seenPrefixes.add(adminPrefix);
    if (typeof w.command !== 'string' || !w.command.trim()) {
      throw new Error(`worker ${w.id}: command is required`);
    }
    if (w.enabled !== undefined) assertBool(w.enabled, `worker ${w.id}.enabled`);
    if (w.autoStart !== undefined) assertBool(w.autoStart, `worker ${w.id}.autoStart`);
    if (w.args !== undefined && !Array.isArray(w.args)) {
      throw new Error(`worker ${w.id}: args must be an array`);
    }
    if (w.env !== undefined && !isPlainObject(w.env)) {
      throw new Error(`worker ${w.id}: env must be an object`);
    }
    if (w.secretRefs !== undefined && !Array.isArray(w.secretRefs)) {
      throw new Error(`worker ${w.id}: secretRefs must be an array`);
    }
    if (w.restartPolicy !== undefined) {
      if (!isPlainObject(w.restartPolicy)) throw new Error(`worker ${w.id}: restartPolicy must be an object`);
      if (w.restartPolicy.enabled !== undefined) {
        assertBool(w.restartPolicy.enabled, `worker ${w.id}.restartPolicy.enabled`);
      }
      if (w.restartPolicy.maxRestarts !== undefined) {
        assertNumber(w.restartPolicy.maxRestarts, `worker ${w.id}.restartPolicy.maxRestarts`, {
          integer: true, min: 1, max: 100,
        });
      }
      if (w.restartPolicy.delayMs !== undefined) {
        assertNumber(w.restartPolicy.delayMs, `worker ${w.id}.restartPolicy.delayMs`, {
          integer: true, min: 100, max: 600000,
        });
      }
    }
    return {
      ...w,
      displayName: w.displayName || w.id,
      enabled: w.enabled !== undefined ? w.enabled : true,
      // Per-worker autoStart wins; legacy gateway.autoStartWorkers=true is
      // kept as a fallback for existing configurations/tests.
      autoStart: w.autoStart !== undefined ? w.autoStart : gateway.autoStartWorkers === true,
      transport: w.transport || 'stdio',
      cwd: w.cwd || '.',
      args: Array.isArray(w.args) ? w.args.map(String) : [],
      env: isPlainObject(w.env) ? w.env : {},
      secretRefs: Array.isArray(w.secretRefs) ? w.secretRefs : [],
      adminPrefix,
    };
  });
  for (const w of normalizedWorkers) {
    if (w.transport !== 'stdio') {
      throw new Error(`worker ${w.id}: only stdio transport is supported`);
    }
  }
  if (input.storage !== undefined && !isPlainObject(input.storage)) {
    throw new Error('storage must be a JSON object');
  }
  const inputStorage = input.storage || {};
  const storage = {
    modelCacheFile: 'data/models.json',
    providersFile: 'data/providers.json',
    providerSecretsFile: 'data/provider-secrets.json',
    workerStateFile: 'data/worker-state.json',
    lockFile: 'data/gateway.pid',
    ...inputStorage,
  };
  for (const [key, value] of Object.entries(storage)) {
    if (typeof value !== 'string' || !value.trim()) {
      throw new Error(`storage.${key} must be a non-empty string`);
    }
  }
  if (input.providerRetry !== undefined && !isPlainObject(input.providerRetry)) {
    throw new Error('providerRetry must be a JSON object');
  }
  const providerRetry = { ...DEFAULT_PROVIDER_RETRY_POLICY, ...(input.providerRetry || {}) };
  if (input.providerRetry) {
    for (const key of Object.keys(input.providerRetry)) {
      if (!Object.prototype.hasOwnProperty.call(DEFAULT_PROVIDER_RETRY_POLICY, key)) {
        throw new Error(`providerRetry.${key} is not supported`);
      }
    }
  }
  assertNumber(providerRetry.failureThreshold, 'providerRetry.failureThreshold', { integer: true, min: 1, max: 100 });
  assertNumber(providerRetry.baseDelayMs, 'providerRetry.baseDelayMs', { integer: true, min: 1, max: 600000 });
  assertNumber(providerRetry.maxDelayMs, 'providerRetry.maxDelayMs', { integer: true, min: 1, max: 3600000 });
  assertNumber(providerRetry.jitterRatio, 'providerRetry.jitterRatio', { min: 0, max: 1 });
  assertNumber(providerRetry.maxAutoRetries, 'providerRetry.maxAutoRetries', { integer: true, min: 1, max: 1000 });
  assertNumber(providerRetry.budgetWindowMs, 'providerRetry.budgetWindowMs', { integer: true, min: 1000, max: 24 * 3600 * 1000 });
  if (providerRetry.maxDelayMs < providerRetry.baseDelayMs) {
    throw new Error('providerRetry.maxDelayMs must be >= baseDelayMs');
  }
  return {
    root: path.resolve(root),
    gateway,
    security,
    limits,
    storage,
    providerRetry,
    workers: normalizedWorkers,
  };
}
