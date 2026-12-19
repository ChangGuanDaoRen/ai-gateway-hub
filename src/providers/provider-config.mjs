// Provider instance configuration normalization and persistence helpers.
// Persisted config contains secret references only, never plaintext keys.
import fs from 'node:fs';
import path from 'node:path';
import { AUTH_TYPES, getPreset, defaultBaseUrlForPreset, knownBaseUrlsForPreset } from './provider-registry.mjs';
import { normalizeProtocols } from '../routing/protocol-capabilities.mjs';
import { normalizeDesiredState } from './state-machine.mjs';
import { validateUrlSyntax } from './network-policy.mjs';
import { atomicWriteFile, atomicWriteJsonFile } from '../security/atomic-file.mjs';

export class ProviderConfigError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ProviderConfigError';
    this.code = code;
  }
}

export const PROVIDER_KINDS = Object.freeze(['cloud-api', 'local-runtime']);
const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const FORBIDDEN_SECRET_FIELDS = ['apiKey', 'api_key', 'key', 'token', 'password', 'secret', 'secretValue', 'authorization'];
const AUTH_HEADER_NAMES = new Set(['authorization', 'x-api-key', 'api-key', 'proxy-authorization']);

function strictBool(value, field) {
  if (typeof value !== 'boolean') {
    throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', `${field} must be a JSON boolean`);
  }
  return value;
}

function strictNumber(value, field, { min, max } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', `${field} must be a finite number`);
  }
  if (min !== undefined && value < min) throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', `${field} must be >= ${min}`);
  if (max !== undefined && value > max) throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', `${field} must be <= ${max}`);
  return value;
}

export function isLoopbackHostname(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

export function isLoopbackUrl(raw) {
  try {
    const u = new URL(raw);
    return isLoopbackHostname(u.hostname);
  } catch { return false; }
}

export function validateProviderBaseUrl(raw, { kind, presetId, field = 'baseUrl' } = {}) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', `${field} is required`);
  }
  let u;
  try { u = new URL(raw.trim()); } catch {
    throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', `${field} must be a valid URL`);
  }
  if (u.username || u.password) {
    throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', `${field} must not contain embedded credentials`);
  }
  if (!['http:', 'https:'].includes(u.protocol)) {
    throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', `${field} must use http or https`);
  }
  if (u.hash) throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', `${field} must not contain a fragment`);
  if (kind === 'local-runtime') {
    if (!isLoopbackHostname(u.hostname)) {
      throw new ProviderConfigError('LOCAL_RUNTIME_LOOPBACK_ONLY',
        `local runtime ${presetId || ''} baseUrl must be a loopback address (127.0.0.1/localhost/::1)`);
    }
  } else if (u.protocol !== 'https:' && !isLoopbackHostname(u.hostname)) {
    throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', `${field} must use https (loopback http is allowed for tests)`);
  }
  return raw.trim().replace(/\/+$/, '') + (u.pathname.endsWith('/') && raw.trim().endsWith('/') ? '/' : '');
}

function normalizeHeadersObject(input, preset) {
  const out = {};
  const base = preset?.auth?.extraHeaders && typeof preset.auth.extraHeaders === 'object'
    ? preset.auth.extraHeaders : {};
  for (const [k, v] of Object.entries(base)) out[String(k)] = String(v);
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    for (const [k, v] of Object.entries(input)) {
      const name = String(k).trim();
      if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name)) {
        throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', `invalid extra header name: ${name}`);
      }
      if (AUTH_HEADER_NAMES.has(name.toLowerCase()) || name.toLowerCase().startsWith('x-aigw-')) {
        throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', `extraHeaders must not set authentication header: ${name}`);
      }
      if (typeof v !== 'string' || /[\r\n]/.test(v)) {
        throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', `invalid extra header value for ${name}`);
      }
      out[name] = v;
    }
  }
  return out;
}

function normalizeManualModels(input, preset) {
  const list = Array.isArray(input) ? input : [];
  const supported = new Set([...(preset?.protocols || []), ...(preset?.optionalProtocols || [])]);
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const raw = typeof item === 'string' ? { id: item } : item;
    if (!raw || typeof raw !== 'object') {
      throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', 'manualModels entries must be strings or objects');
    }
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    if (!id) throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', 'manualModels entry requires a non-empty id');
    if (seen.has(id)) continue;
    seen.add(id);
    const protocols = raw.protocols !== undefined
      ? normalizeProtocols(raw.protocols)
      : [...(preset?.protocols || [])];
    if (raw.protocols !== undefined) {
      if (!Array.isArray(raw.protocols) || protocols.length === 0) {
        throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', `manual model ${id}: protocols must be a non-empty array`);
      }
      for (const p of protocols) {
        if (!supported.has(p)) {
          throw new ProviderConfigError('PROVIDER_PROTOCOL_UNSUPPORTED', `manual model ${id}: protocol ${p} is not supported by preset`);
        }
      }
    }
    const capabilities = { reasoning: 'unknown', vision: 'unknown', tools: 'unknown' };
    if (raw.capabilities && typeof raw.capabilities === 'object') {
      for (const key of ['reasoning', 'vision', 'tools']) {
        const v = raw.capabilities[key];
        if (typeof v === 'boolean') capabilities[key] = v;
      }
    }
    out.push({ id, protocols, capabilities });
  }
  return out;
}

function pickAllowedInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', 'provider config must be an object');
  }
  for (const key of FORBIDDEN_SECRET_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(input, key)) {
      throw new ProviderConfigError('PLAINTEXT_SECRET_FORBIDDEN',
        `provider config must not contain plaintext field "${key}"; use auth.secretRef and the secrets API`);
    }
  }
  if (input.auth && typeof input.auth === 'object') {
    for (const key of ['value', 'secret', 'key', 'token', 'apiKey', 'api_key']) {
      if (Object.prototype.hasOwnProperty.call(input.auth, key)) {
        throw new ProviderConfigError('PLAINTEXT_SECRET_FORBIDDEN',
          `provider auth must not contain plaintext field "${key}"; use auth.secretRef`);
      }
    }
  }
  if (Object.prototype.hasOwnProperty.call(input, 'enabled')) strictBool(input.enabled, 'enabled');
  if (Object.prototype.hasOwnProperty.call(input, 'autoStart')) strictBool(input.autoStart, 'autoStart');
  if (input.hosting !== undefined && input.hosting !== null) {
    if (typeof input.hosting !== 'object' || Array.isArray(input.hosting)) {
      throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', 'hosting must be an object');
    }
    if (Object.prototype.hasOwnProperty.call(input.hosting, 'enabled')) {
      strictBool(input.hosting.enabled, 'hosting.enabled');
    }
  }
}


function normalizeHosting(input, baseHosting, { id, kind, presetId }) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const base = baseHosting && typeof baseHosting === 'object' ? baseHosting : {};
  for (const key of FORBIDDEN_SECRET_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(src, key)) {
      throw new ProviderConfigError('PLAINTEXT_SECRET_FORBIDDEN',
        `hosting config must not contain plaintext field "${key}"; use hosting.envRefs`);
    }
  }
  const enabled = src.enabled !== undefined
    ? strictBool(src.enabled, 'hosting.enabled')
    : Boolean(base.enabled);
  const command = String(src.command ?? base.command ?? '').trim();
  const argsRaw = src.args !== undefined ? src.args : base.args;
  if (argsRaw !== undefined && !Array.isArray(argsRaw)) {
    throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', 'hosting.args must be an array');
  }
  const args = Array.isArray(argsRaw) ? argsRaw.map((a) => String(a)) : [];
  const cwd = String(src.cwd ?? base.cwd ?? '.').trim() || '.';
  if (/[\r\n]/.test(cwd)) throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', 'hosting.cwd must be a single line');

  const envRaw = src.env !== undefined ? src.env : (base.env || {});
  if (envRaw !== null && (typeof envRaw !== 'object' || Array.isArray(envRaw))) {
    throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', 'hosting.env must be an object');
  }
  const env = {};
  for (const [name, value] of Object.entries(envRaw || {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', `invalid hosting.env name: ${name}`);
    }
    if (/(?:API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|COOKIE|CREDENTIAL)/i.test(name)) {
      throw new ProviderConfigError('PLAINTEXT_SECRET_FORBIDDEN',
        `hosting.env must not contain plaintext secret-like variable "${name}"; use hosting.envRefs`);
    }
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', `hosting.env.${name} must be a scalar string`);
    }
    env[name] = String(value);
  }
  const refsRaw = src.envRefs !== undefined ? src.envRefs : (base.envRefs || {});
  if (refsRaw !== null && (typeof refsRaw !== 'object' || Array.isArray(refsRaw))) {
    throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', 'hosting.envRefs must be an object');
  }
  const envRefs = {};
  for (const [name, ref] of Object.entries(refsRaw || {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', `invalid hosting.envRefs name: ${name}`);
    }
    if (typeof ref !== 'string' || !/^(vault|dpapi|local|env|file):/.test(ref)) {
      throw new ProviderConfigError('PROVIDER_CONFIG_INVALID',
        `hosting.envRefs.${name} must use vault:/dpapi:/local:/env:/file: scheme`);
    }
    envRefs[name] = ref;
  }
  const readyTimeoutMsRaw = src.readyTimeoutMs ?? base.readyTimeoutMs ?? 30000;
  const readyTimeoutMs = strictNumber(readyTimeoutMsRaw, 'hosting.readyTimeoutMs', { min: 1000, max: 600000 });
  const stopTimeoutMsRaw = src.stopTimeoutMs ?? base.stopTimeoutMs ?? 5000;
  const stopTimeoutMs = strictNumber(stopTimeoutMsRaw, 'hosting.stopTimeoutMs', { min: 500, max: 60000 });
  if (enabled && !command) {
    throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', `provider ${id}: hosting.command is required when hosting is enabled`);
  }
  if (kind !== 'local-runtime' && (enabled || command || args.length || Object.keys(envRefs).length)) {
    throw new ProviderConfigError('PROVIDER_CONFIG_INVALID',
      `provider ${id} (${presetId || kind}): process hosting is only supported for local-runtime`);
  }
  return {
    enabled,
    command,
    args,
    cwd,
    env,
    envRefs,
    readyTimeoutMs: Math.trunc(readyTimeoutMs),
    stopTimeoutMs: Math.trunc(stopTimeoutMs),
  };
}

function config0StreamIdleDefault(timeoutMs) { return timeoutMs; }

export function normalizeProviderConfig(input, { existing = null, preset: presetOverride = null, reservedIds = [] } = {}) {
  pickAllowedInput(input);
  const base = existing || {};
  const presetId = String(input.preset || base.preset || '').trim();
  const preset = presetOverride || getPreset(presetId);
  if (!preset) throw new ProviderConfigError('PROVIDER_PRESET_UNKNOWN', `unknown provider preset: ${presetId || '(empty)'}`);
  const id = String(input.id || base.id || '').trim();
  if (!PROVIDER_ID_RE.test(id)) {
    throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', 'provider id must be lowercase letters/digits/hyphen (max 64 chars)');
  }
  if (reservedIds.includes(id)) {
    throw new ProviderConfigError('PROVIDER_ID_CONFLICT', `provider id conflicts with an existing worker: ${id}`);
  }
  const kind = String(input.kind || base.kind || preset.kind);
  if (kind !== preset.kind) {
    throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', `provider kind ${kind} does not match preset kind ${preset.kind}`);
  }
  const displayName = String(input.displayName ?? base.displayName ?? preset.displayName).trim() || preset.displayName;
  const enabled = input.enabled !== undefined
    ? strictBool(input.enabled, 'enabled')
    : (base.enabled !== undefined ? Boolean(base.enabled) : true);
  const autoStart = input.autoStart !== undefined
    ? strictBool(input.autoStart, 'autoStart')
    : (base.autoStart !== undefined ? Boolean(base.autoStart) : false);
  const desiredState = normalizeDesiredState(kind,
    input.desiredState !== undefined ? input.desiredState : base.desiredState,
    { enabled });
  const networkPolicyInput = input.networkPolicy !== undefined ? input.networkPolicy : (base.networkPolicy || {});
  if (networkPolicyInput !== null && (typeof networkPolicyInput !== 'object' || Array.isArray(networkPolicyInput))) {
    throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', 'networkPolicy must be an object');
  }
  const allowPrivateAddresses = networkPolicyInput?.allowPrivateAddresses !== undefined
    ? strictBool(networkPolicyInput.allowPrivateAddresses, 'networkPolicy.allowPrivateAddresses')
    : false;
  const networkPolicy = { allowPrivateAddresses };
  const hostingInput = input.hosting !== undefined ? input.hosting : base.hosting;
  const hosting = normalizeHosting(hostingInput, base.hosting, { id, kind, presetId: preset.id });

  // Preset-specific fields / base URL resolution.
  const region = input.region ?? base.region ?? (preset.id === 'dashscope' ? 'cn' : undefined);
  const workspaceId = input.workspaceId ?? base.workspaceId ?? '';
  const billingPlan = input.billingPlan ?? base.billingPlan ?? (preset.id === 'dashscope' ? 'payg' : undefined);
  const endpoint = input.endpoint ?? base.endpoint ?? '';
  const apiVersion = input.apiVersion ?? base.apiVersion ?? (preset.id === 'azure-openai' ? '2024-10-21' : '');
  const deployment = input.deployment ?? base.deployment ?? '';

  let baseUrl = input.baseUrl ?? base.baseUrl ?? '';
  if (preset.id === 'dashscope') {
    if (!preset.variants[region]) throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', `unknown DashScope region: ${region}`);
    if (!['payg', 'subscription', 'free'].includes(billingPlan)) {
      throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', `unknown DashScope billingPlan: ${billingPlan}`);
    }
    const regionUrl = preset.variants[region].baseUrl;
    if (!baseUrl) baseUrl = regionUrl;
    const known = knownBaseUrlsForPreset(preset).map((u) => u.replace(/\/+$/, ''));
    const normalized = String(baseUrl).replace(/\/+$/, '');
    if (known.includes(normalized) && normalized !== regionUrl.replace(/\/+$/, '')) {
      throw new ProviderConfigError('PROVIDER_CONFIG_CONFLICT',
        `DashScope region ${region} expects ${regionUrl}, not ${baseUrl}; do not mix region/baseUrl/API key`);
    }
  }
  if (preset.id === 'azure-openai') {
    if (!endpoint) throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', 'azure-openai requires endpoint');
    if (!apiVersion) throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', 'azure-openai requires apiVersion');
    baseUrl = endpoint;
  }
  if (!baseUrl) baseUrl = defaultBaseUrlForPreset(preset, { region, endpoint });
  if (!baseUrl) throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', 'baseUrl is required');
  baseUrl = validateProviderBaseUrl(baseUrl, { kind, presetId: preset.id });
  try {
    validateUrlSyntax(baseUrl, { kind, allowPrivateAddresses });
  } catch (err) {
    throw new ProviderConfigError(err.code || 'PROVIDER_CONFIG_INVALID', err.message);
  }

  const authInput = input.auth && typeof input.auth === 'object' ? input.auth : {};
  const baseAuth = base.auth && typeof base.auth === 'object' ? base.auth : {};
  const authType = String(authInput.type ?? baseAuth.type ?? preset.auth.type ?? 'none');
  if (!AUTH_TYPES.includes(authType)) {
    throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', `unsupported auth type: ${authType}`);
  }
  let headerName = String(authInput.headerName ?? baseAuth.headerName ?? preset.auth.headerName ?? '');
  if (authType === 'header' && !/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(headerName)) {
    throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', 'auth.headerName is required for auth type header');
  }
  if (['bearer', 'x-api-key', 'api-key'].includes(authType) && !headerName) {
    headerName = authType === 'bearer' ? 'Authorization' : authType;
  }
  const secretRef = String(authInput.secretRef ?? baseAuth.secretRef ?? '').trim();
  if (secretRef && !/^(vault|dpapi|local|env|file):/.test(secretRef)) {
    throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', 'auth.secretRef must use vault:/dpapi:/local:/env:/file: scheme');
  }
  const extraHeaders = normalizeHeadersObject(
    input.extraHeaders !== undefined ? input.extraHeaders : base.extraHeaders,
    preset,
  );

  const allowedProtocols = [...new Set([...(preset.protocols || []), ...(preset.optionalProtocols || [])])];
  const requestedProtocols = input.protocols !== undefined
    ? input.protocols
    : (base.protocols !== undefined ? base.protocols : preset.protocols);
  if (!Array.isArray(requestedProtocols) || requestedProtocols.length === 0) {
    throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', 'protocols must be a non-empty array');
  }
  const protocols = normalizeProtocols(requestedProtocols);
  if (protocols.length !== requestedProtocols.length || protocols.length === 0) {
    throw new ProviderConfigError('PROVIDER_PROTOCOL_UNSUPPORTED', 'protocols contains an unsupported protocol name');
  }
  for (const p of protocols) {
    if (!allowedProtocols.includes(p)) {
      throw new ProviderConfigError('PROVIDER_PROTOCOL_UNSUPPORTED', `preset ${preset.id} does not support protocol ${p}`);
    }
  }

  const discoveryInput = input.modelDiscovery && typeof input.modelDiscovery === 'object' ? input.modelDiscovery : {};
  const baseDiscovery = base.modelDiscovery && typeof base.modelDiscovery === 'object' ? base.modelDiscovery : {};
  const discoveryMode = String(discoveryInput.mode ?? baseDiscovery.mode ?? preset.modelDiscovery.mode);
  if (!['api', 'manual', 'static'].includes(discoveryMode)) {
    throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', `unsupported modelDiscovery mode: ${discoveryMode}`);
  }
  const discoveryPath = String(discoveryInput.path ?? baseDiscovery.path ?? preset.modelDiscovery.path ?? '');
  const manualModels = normalizeManualModels(
    input.manualModels !== undefined ? input.manualModels : base.manualModels,
    preset,
  );
  const timeoutRaw = input.timeoutMs ?? base.timeoutMs ?? preset.timeoutMs ?? 120000;
  const timeoutMs = strictNumber(timeoutRaw, 'timeoutMs', { min: 1000, max: 600000 });
  const streamIdleRaw = input.streamIdleTimeoutMs ?? base.streamIdleTimeoutMs
    ?? (config0StreamIdleDefault(timeoutMs));
  const streamIdleTimeoutMs = strictNumber(streamIdleRaw, 'streamIdleTimeoutMs', { min: 1000, max: 600000 });

  const config = {
    id,
    kind,
    preset: preset.id,
    vendor: preset.vendor,
    displayName,
    enabled,
    autoStart,
    desiredState,
    networkPolicy,
    baseUrl,
    auth: { type: authType, headerName, secretRef: secretRef || null },
    extraHeaders,
    protocols,
    modelDiscovery: { mode: discoveryMode, path: discoveryPath },
    manualModels,
    timeoutMs,
    streamIdleTimeoutMs,
  };
  if (preset.id === 'dashscope') {
    config.region = region;
    config.workspaceId = String(workspaceId || '');
    config.billingPlan = billingPlan;
  }
  if (preset.id === 'azure-openai') {
    config.endpoint = String(endpoint).replace(/\/+$/, '');
    config.apiVersion = String(apiVersion);
    config.deployment = String(deployment || '');
  }
  if (kind === 'local-runtime') config.hosting = hosting;
  return config;
}

export function loadProviderConfigFile(file, { fsImpl = fs } = {}) {
  try {
    if (!fsImpl.existsSync(file)) return { version: 1, providers: [], state: 'missing' };
    const text = fsImpl.readFileSync(file, 'utf8');
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ProviderConfigError('PROVIDER_CONFIG_UNREADABLE', 'provider config file must contain a JSON object');
    }
    if (!Array.isArray(parsed.providers)) {
      throw new ProviderConfigError('PROVIDER_CONFIG_UNREADABLE', 'provider config file must contain a providers array');
    }
    return { version: 1, providers: parsed.providers, state: 'ok' };
  } catch (err) {
    if (err instanceof ProviderConfigError) throw err;
    throw new ProviderConfigError('PROVIDER_CONFIG_UNREADABLE', `cannot read provider config: ${err.message}`);
  }
}

export function saveProviderConfigFile(file, providers, {
  fsImpl = fs, invalidRecords = [], backup = true, backupLabel = 'config-bak',
} = {}) {
  if (!Array.isArray(providers)) {
    throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', 'providers must be an array');
  }
  const payload = {
    version: 1,
    providers: [...providers, ...(Array.isArray(invalidRecords) ? invalidRecords : [])],
  };
  try {
    return atomicWriteJsonFile(file, payload, {
      fsImpl,
      mode: 0o600,
      backup,
      backupLabel,
      validate: (parsed) => {
        if (!Array.isArray(parsed.providers)) throw new Error('persisted providers array missing');
      },
    });
  } catch (err) {
    if (err instanceof ProviderConfigError) throw err;
    throw new ProviderConfigError('PROVIDER_CONFIG_WRITE_FAILED', `cannot write provider config: ${err.message}`);
  }
}

export function snapshotProviderConfigFile(file, { fsImpl = fs } = {}) {
  const existed = fsImpl.existsSync(file);
  if (!existed) return { existed: false, text: null };
  try {
    return { existed: true, text: fsImpl.readFileSync(file, 'utf8') };
  } catch (err) {
    throw new ProviderConfigError('PROVIDER_CONFIG_UNREADABLE', `cannot snapshot provider config: ${err.message}`);
  }
}

export function restoreProviderConfigSnapshot(file, snapshot, { fsImpl = fs } = {}) {
  try {
    if (!snapshot?.existed) {
      if (fsImpl.existsSync(file)) fsImpl.rmSync(file, { force: true });
      return;
    }
    atomicWriteFile(file, snapshot.text, {
      fsImpl,
      mode: 0o600,
      backup: false,
      validate: (text) => {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid config JSON');
      },
    });
  } catch (err) {
    throw new ProviderConfigError('PROVIDER_CONFIG_ROLLBACK_FAILED', `cannot restore provider config: ${err.message}`);
  }
}
