// Manages cloud providers and local model runtimes: config persistence,
// encrypted secret references, connection tests, model discovery, routing
// adapters and lifecycle. Kernel workers stay owned by WorkerManager and are
// exposed through KernelProvider wrappers.
import fs from 'node:fs';
import path from 'node:path';
import { getPreset, listPresets } from './provider-registry.mjs';
import {
  ProviderConfigError, loadProviderConfigFile, normalizeProviderConfig, saveProviderConfigFile,
  snapshotProviderConfigFile, restoreProviderConfigSnapshot,
} from './provider-config.mjs';
import { normalizeRetryPolicy, retryDelayMs } from './retry-policy.mjs';
import { ProviderError } from './http-client.mjs';
import { OpenAICompatibleProvider } from './cloud/openai-compatible.mjs';
import { AnthropicProvider } from './cloud/anthropic.mjs';
import { GeminiProvider } from './cloud/gemini.mjs';
import { AzureOpenAIProvider } from './cloud/azure-openai.mjs';
import { OllamaProvider } from './local/ollama.mjs';
import { LMStudioProvider } from './local/lmstudio.mjs';
import { VllmProvider } from './local/vllm.mjs';
import { LlamaCppProvider } from './local/llamacpp.mjs';
import { HostedRuntimeProcess } from './local/runtime-process.mjs';
import { KernelProvider } from './kernel/kernel-provider.mjs';
import { redactString } from '../security/redaction.mjs';
import { LifecycleCoordinator } from './lifecycle-coordinator.mjs';
import { assertTransition } from './state-machine.mjs';
import { enforceOutboundPolicy } from './network-policy.mjs';

function createAdapter(config, { secretStore, preset, logger }) {
  const opts = { secretStore, preset, logger };
  switch (preset.id) {
    case 'anthropic': return new AnthropicProvider(config, opts);
    case 'gemini': return new GeminiProvider(config, opts);
    case 'azure-openai': return new AzureOpenAIProvider(config, opts);
    case 'ollama': return new OllamaProvider(config, opts);
    case 'lmstudio': return new LMStudioProvider(config, opts);
    case 'vllm': return new VllmProvider(config, opts);
    case 'llamacpp': return new LlamaCppProvider(config, opts);
    default: return new OpenAICompatibleProvider(config, opts);
  }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function stableObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return '{}';
  return JSON.stringify(Object.keys(value).sort().map((k) => [k, value[k]]));
}

function hostingRuntimeChanged(prevRaw, nextRaw) {
  const prev = prevRaw || {};
  const next = nextRaw || {};
  return (Boolean(prev.enabled) !== Boolean(next.enabled))
    || (String(prev.command || '').trim() !== String(next.command || '').trim())
    || (JSON.stringify(Array.isArray(prev.args) ? prev.args : []) !== JSON.stringify(Array.isArray(next.args) ? next.args : []))
    || (String(prev.cwd || '.').trim() !== String(next.cwd || '.').trim())
    || (stableObject(prev.env) !== stableObject(next.env))
    || (stableObject(prev.envRefs) !== stableObject(next.envRefs));
}

export class ProviderManager {
  constructor({ root, config = {}, secretStore, providerSecrets, registry, workers = null, logger = () => {}, reservedIds = [], coordinator = null, operationManager = null } = {}) {
    this.root = root || process.cwd();
    this.coordinator = coordinator || new LifecycleCoordinator({
      logger: (line) => this._log(line),
      operationManager,
    });
    this.operationManager = operationManager || this.coordinator.operationManager || null;
    this.secretStore = secretStore;
    this.providerSecrets = providerSecrets;
    this.registry = registry;
    this.workers = workers;
    this.logger = logger;
    this.reservedIds = reservedIds;
    this.configFile = path.resolve(this.root, config.storage?.providersFile || 'data/providers.json');
    this.entries = new Map();
    this._kernelProviders = new Map();
    this._refreshPromises = new Map();
    this._testPromises = new Map();
    this._lifecycleBusy = new Map();
    this._lastRefreshAttempt = 0;
    this._fs = fs;
    this._retryPolicy = normalizeRetryPolicy(config.providerRetry || {});
    this._retryRandom = Math.random;
    this._invalidRecords = [];
    this._loadError = null;
    this._configDiagnostics = {
      file: this.configFile, state: 'missing', error: null, errors: [], invalidRecords: 0,
    };
    this._loadFile();
  }

  _log(line) {
    try { this.logger(redactString(String(line))); } catch {}
  }

  _logLifecycle(entry, action, extra = '') {
    const ts = new Date().toISOString();
    const kind = entry.config.kind;
    const state = entry.runtimeState || 'unknown';
    const code = entry.lastError ? ` code=${entry.lastError.split(':')[0]}` : '';
    this._log(`${ts} [${kind}] id=${entry.config.id} action=${action} status=${state}${code}${extra ? ` ${extra}` : ''}`);
  }

  _bumpRevision(entry) {
    entry.revision = (entry.revision || 0) + 1;
    return entry.revision;
  }

  _setObservedState(entry, next) {
    const kind = entry.config.kind;
    if (entry.runtimeState === next) return next;
    assertTransition(kind, entry.runtimeState, next, entry.config.id);
    entry.runtimeState = next;
    this._bumpRevision(entry);
    return next;
  }

  _desiredActive(entry) {
    if (!entry.config.enabled) return false;
    const desired = this._desiredState(entry);
    return entry.config.kind === 'local-runtime' ? desired === 'connected' : desired === 'running';
  }

  _healthState(entry, runtimeState) {
    if (!entry.config.enabled || runtimeState === 'disabled') return 'unknown';
    if (entry.health?.ok === true) return 'healthy';
    if (entry.health?.ok === false) return 'unhealthy';
    return 'unknown';
  }

  _reconciliationState(entry, runtimeState) {
    if (!entry.config.enabled) return 'idle';
    if (['starting', 'connecting', 'disconnecting'].includes(runtimeState)) return 'reconciling';
    if (this._desiredActive(entry) && (runtimeState === 'failed' || (entry.nextRetryAt && Date.parse(entry.nextRetryAt) > Date.now()))) {
      return 'retrying';
    }
    return 'idle';
  }

  _persistDesired(entry, desired) {
    if (entry.config.desiredState === desired) return;
    const config = { ...entry.config, desiredState: desired };
    const nextProviders = [...this.entries.values()].map((e) => (e.config.id === config.id ? config : e.config));
    this._persistMutation({
      configSnapshot: this._snapshotConfig(),
      nextProviders,
      onCommit: () => { entry.config = config; },
    });
  }

  _loadFile() {
    this._invalidRecords = [];
    this._loadError = null;
    this._configDiagnostics = {
      file: this.configFile, state: 'missing', error: null, errors: [], invalidRecords: 0,
    };
    let data;
    try {
      data = loadProviderConfigFile(this.configFile, { fsImpl: this._fs });
    } catch (err) {
      const code = err?.code || 'PROVIDER_CONFIG_UNREADABLE';
      const message = redactString(err?.message || String(err));
      this._loadError = { code, message };
      this._configDiagnostics = {
        file: this.configFile,
        state: 'unreadable',
        error: this._loadError,
        errors: [{ index: null, id: null, code, message }],
        invalidRecords: 0,
      };
      this._log(`provider config unreadable (${code}): ${message}; mutations disabled until fixed`);
      return;
    }
    if (data.state === 'missing') {
      this._configDiagnostics.state = 'missing';
      return;
    }
    data.providers.forEach((raw, index) => {
      try {
        const config = normalizeProviderConfig(raw, { reservedIds: this.reservedIds });
        this._installEntry(config, { initialLoad: true });
      } catch (err) {
        const id = typeof raw?.id === 'string' ? raw.id : null;
        const code = err?.code || 'PROVIDER_CONFIG_INVALID';
        const message = redactString(err?.message || String(err));
        let copy = raw;
        try { copy = JSON.parse(JSON.stringify(raw)); } catch {}
        this._invalidRecords.push({ index, id, raw: copy, error: { code, message } });
        this._log(`provider config record skipped (index=${index} id=${id || 'unknown'}): ${code}: ${message}`);
      }
    });
    const errors = this._invalidRecords.map((r) => ({
      index: r.index, id: r.id, code: r.error.code, message: r.error.message,
    }));
    this._configDiagnostics = {
      file: this.configFile,
      state: errors.length ? 'record_errors' : 'ok',
      error: null,
      errors,
      invalidRecords: errors.length,
    };
  }

  _assertConfigWritable() {
    if (this._loadError) {
      throw new ProviderConfigError('PROVIDER_CONFIG_UNREADABLE',
        `provider config file is unreadable (${this._loadError.message}); refusing to overwrite it`);
    }
  }

  _persist() {
    this._assertConfigWritable();
    const providers = [...this.entries.values()].map((e) => e.config);
    const invalid = this._invalidRecords.map((r) => r.raw);
    const result = saveProviderConfigFile(this.configFile, providers, {
      fsImpl: this._fs, invalidRecords: invalid,
    });
    this._configDiagnostics = {
      file: this.configFile,
      state: this._invalidRecords.length ? 'record_errors' : 'ok',
      error: null,
      errors: this._invalidRecords.map((r) => ({
        index: r.index, id: r.id, code: r.error.code, message: r.error.message,
      })),
      invalidRecords: this._invalidRecords.length,
    };
    return result;
  }

  getDiagnostics() {
    return {
      ...this._configDiagnostics,
      errors: (this._configDiagnostics.errors || []).map((e) => ({ ...e })),
    };
  }

  _snapshotConfig() {
    return snapshotProviderConfigFile(this.configFile, { fsImpl: this._fs });
  }

  _restoreConfig(snapshot) {
    restoreProviderConfigSnapshot(this.configFile, snapshot, { fsImpl: this._fs });
  }

  _partialFailure(original, rollbackErrors) {
    const detail = rollbackErrors.map((e) => redactString(e?.message || String(e))).join(' | ');
    const err = new ProviderError('PROVIDER_TRANSACTION_PARTIAL_FAILURE',
      `partial_failure: ${redactString(original?.message || String(original))}; rollback failed: ${detail}`,
      { status: 500 });
    err.partialFailure = true;
    err.originalCode = original?.code || 'unknown';
    err.rollbackErrors = rollbackErrors.map((e) => redactString(e?.message || String(e)));
    return err;
  }

  _runtimePartialFailure(original, rollbackErrors = [], providerId = null) {
    const detail = rollbackErrors.map((e) => redactString(e?.code || '') + ': ' + redactString(e?.message || String(e))).join(' | ');
    const err = new ProviderError('RUNTIME_TRANSACTION_PARTIAL_FAILURE',
      `partial_failure: ${redactString(original?.message || String(original))}; compensation failed: ${detail || 'unknown'}`,
      { status: 500, providerId });
    err.partialFailure = true;
    err.originalCode = original?.code || 'unknown';
    err.rollbackErrors = rollbackErrors.map((e) => redactString(e?.message || String(e)));
    return err;
  }

  _assertNotBusy(id, action = 'operation') {
    const busy = this._lifecycleBusy.get(id);
    if (busy) {
      throw new ProviderError('PROVIDER_OPERATION_CONFLICT',
        `provider ${id} is busy with ${busy}; cannot start ${action}`, {
          status: 409, providerId: id,
        });
    }
  }

  async _restoreHostedAfterFailedMutation(entry, previousRuntimeState, previousConnected) {
    // The process was stopped before persistence. Restart and verify readiness
    // to keep configuration and actual process state aligned when possible.
    await entry.hosted.start();
    if (previousConnected) {
      await this._waitForRuntimeReady(entry);
      this._setObservedState(entry, 'connected');
      entry.runtimeConnected = true;
    } else {
      this._setObservedState(entry, previousRuntimeState);
      entry.runtimeConnected = Boolean(previousConnected);
    }
    entry.lastError = null;
    entry.lastErrorAt = null;
  }

  _secretOp(name, op) {
    if (op.type === 'set') this.providerSecrets.set(name, op.value);
    else if (op.type === 'delete') this.providerSecrets.delete(name);
  }

  _configMatchesSnapshot(snapshot) {
    try {
      const exists = this._fs.existsSync(this.configFile);
      if (!snapshot.existed) return !exists;
      if (!exists) return false;
      return this._fs.readFileSync(this.configFile, 'utf8') === snapshot.text;
    } catch { return false; }
  }

  _secretMatchesSnapshot(snapshot) {
    try {
      if (!snapshot) return true;
      const currentExists = this._fs.existsSync(this.providerSecrets.file);
      if (currentExists !== snapshot.existed) return false;
      if (!snapshot.existed) return true;
      const raw = this._fs.readFileSync(this.providerSecrets.file, 'utf8');
      const parsed = JSON.parse(raw);
      return JSON.stringify(parsed.entries || {}) === JSON.stringify(snapshot.data.entries || {});
    } catch { return false; }
  }

  _persistMutation({ configSnapshot, secretSnapshot, secretOps = [], nextProviders, onCommit }) {
    const rollbackErrors = [];
    let secretTouched = false;
    let configTouched = false;
    const rollback = () => {
      if (secretSnapshot && secretTouched && !this._secretMatchesSnapshot(secretSnapshot)) {
        try { this.providerSecrets.restoreRaw(secretSnapshot); } catch (e) { rollbackErrors.push(e); }
      }
      if (configSnapshot && configTouched && !this._configMatchesSnapshot(configSnapshot)) {
        try { this._restoreConfig(configSnapshot); } catch (e) { rollbackErrors.push(e); }
      }
    };
    let committed = false;
    try {
      for (const op of secretOps) {
        secretTouched = true;
        this._secretOp(op.name, op);
      }
      if (nextProviders) {
        configTouched = true;
        this._persistWithProviders(nextProviders);
      }
      if (typeof onCommit === 'function') onCommit();
      committed = true;
    } catch (err) {
      rollback();
      if (rollbackErrors.length) throw this._partialFailure(err, rollbackErrors);
      throw err;
    }
    return committed;
  }

  _persistWithProviders(providers) {
    this._assertConfigWritable();
    const invalid = this._invalidRecords.map((r) => r.raw);
    const result = saveProviderConfigFile(this.configFile, providers, {
      fsImpl: this._fs, invalidRecords: invalid,
    });
    this._configDiagnostics = {
      file: this.configFile,
      state: this._invalidRecords.length ? 'record_errors' : 'ok',
      error: null,
      errors: this._invalidRecords.map((r) => ({
        index: r.index, id: r.id, code: r.error.code, message: r.error.message,
      })),
      invalidRecords: this._invalidRecords.length,
    };
    return result;
  }

  _initialRuntimeState(config, explicit) {
    if (!config.enabled) return 'disabled';
    if (explicit) return explicit;
    return config.kind === 'local-runtime' ? 'disconnected' : 'stopped';
  }

  _makeEntry(config, {
    initialLoad = false, runtimeState = null, status = null, previous = null,
  } = {}) {
    const preset = getPreset(config.preset);
    if (!preset) throw new ProviderConfigError('PROVIDER_PRESET_UNKNOWN', `unknown preset: ${config.preset}`);
    const adapter = createAdapter(config, {
      secretStore: this.secretStore,
      preset,
      logger: (line) => this._log(`[provider:${config.id}] ${line}`),
    });
    const hosted = config.kind === 'local-runtime'
      ? (previous?.hosted || new HostedRuntimeProcess(config, {
        root: this.root,
        secretStore: this.secretStore,
        logger: (line) => this._log(`[runtime:${config.id}] ${line}`),
        onExit: (ev) => this._onHostedExit(config.id, ev),
      }))
      : null;
    const state = runtimeState || (initialLoad
      ? this._initialRuntimeState(config)
      : (previous?.runtimeState || this._initialRuntimeState(config)));
    const entry = {
      config,
      preset,
      adapter,
      hosted,
      revision: (previous?.revision || 0) + 1,
      status: status || previous?.status || (config.enabled ? 'ok' : 'disabled'),
      runtimeState: config.enabled ? state : 'disabled',
      runtimeConnected: config.kind === 'local-runtime'
        ? (config.enabled && (runtimeState || previous?.runtimeState || 'disconnected') === 'connected')
        : null,
      lastSync: previous?.lastSync || null,
      lastRefreshAttempt: previous?.lastRefreshAttempt || null,
      lastTest: previous?.lastTest || null,
      lastError: previous?.lastError || null,
      lastErrorAt: previous?.lastErrorAt || null,
      consecutiveFailures: Number.isInteger(previous?.consecutiveFailures) ? previous.consecutiveFailures : 0,
      nextRetryAt: previous?.nextRetryAt || null,
      circuitState: previous?.circuitState || 'closed',
      autoRetryCount: Number.isInteger(previous?.autoRetryCount) ? previous.autoRetryCount : 0,
      autoRetryWindowStart: Number.isFinite(previous?.autoRetryWindowStart) ? previous.autoRetryWindowStart : 0,
      health: previous?.health ? { ...previous.health } : { ok: null, checkedAt: null, error: null, latencyMs: null },
      modelCount: previous?.modelCount ?? 0,
      metrics: previous?.metrics ? { ...previous.metrics } : {
        requests: 0, errors: 0, rateLimited: 0, activeRequests: 0, activeStreams: 0,
        totalLatencyMs: 0, lastSuccessAt: null, lastFailureAt: null,
      },
    };
    return entry;
  }

  _installEntry(config, {
    initialLoad = false, runtimeState = null, status = null, previous = null,
  } = {}) {
    const prev = previous || this.entries.get(config.id) || null;
    const entry = this._makeEntry(config, { initialLoad, runtimeState, status, previous: prev });
    if (config.kind === 'local-runtime' && entry.hosted) {
      entry.hosted.config = config;
      entry.hosted.hosting = config.hosting || {};
    }
    this.entries.set(config.id, entry);
    this._kernelProviders.delete(config.id);
    return entry;
  }

  _secretNameFor(id) {
    return `providerKeys.${id}`;
  }

  _extractApiKey(input) {
    if (!input || typeof input !== 'object') return { apiKey: null, clearApiKey: false, cleaned: input };
    const cleaned = { ...input };
    let apiKey = null;
    if (typeof cleaned.apiKey === 'string' && cleaned.apiKey.length > 0) {
      apiKey = cleaned.apiKey;
      delete cleaned.apiKey;
    }
    const clearApiKey = cleaned.clearApiKey === true;
    delete cleaned.clearApiKey;
    if (cleaned.auth && typeof cleaned.auth === 'object') {
      cleaned.auth = { ...cleaned.auth };
      delete cleaned.auth.apiKey;
      delete cleaned.auth.api_key;
    }
    return { apiKey, clearApiKey, cleaned };
  }

  _storeApiKey(id, apiKey, config) {
    const name = this._secretNameFor(id);
    this.providerSecrets.set(name, apiKey);
    config.auth = config.auth || {};
    config.auth.secretRef = `vault:${name}`;
    if (!config.auth.type || config.auth.type === 'none') {
      config.auth.type = 'bearer';
      config.auth.headerName = 'Authorization';
    }
  }

  _secretConfigured(config) {
    const ref = config?.auth?.secretRef;
    if (!ref) return false;
    try {
      return Boolean(this.secretStore.resolve(ref, { required: false }));
    } catch {
      return false;
    }
  }

  _modelsAvailable(entry) {
    if (!entry.config.enabled) return 0;
    if (!this.registry?.list) return entry.runtimeState === 'running' || entry.runtimeState === 'connected' ? entry.modelCount : 0;
    try {
      return this.registry.list({ providerId: entry.config.id })
        .filter((m) => m.enabled !== false && !m.stale && m.status === 'available').length;
    } catch {
      return 0;
    }
  }

  _desiredState(entry) {
    const configured = entry.config.desiredState;
    if (configured === 'running' || configured === 'stopped' || configured === 'connected' || configured === 'disconnected') {
      return configured;
    }
    // Legacy config migration fallback (expected persisted at load time).
    if (!entry.config.enabled) return entry.config.kind === 'local-runtime' ? 'disconnected' : 'stopped';
    if (entry.config.kind === 'local-runtime') {
      return entry.runtimeConnected && entry.runtimeState === 'connected' ? 'connected' : 'disconnected';
    }
    return ['running', 'starting'].includes(entry.runtimeState) ? 'running' : 'stopped';
  }

  _healthy(entry) {
    if (!entry.config.enabled) return false;
    if (entry.config.kind === 'local-runtime' && entry.runtimeState !== 'connected') return false;
    if (entry.config.kind === 'cloud-api' && !['running', 'starting'].includes(entry.runtimeState)) return false;
    return Boolean(entry.health?.ok);
  }

  _effectiveStatus(entry) {
    if (!entry.config.enabled) return 'disabled';
    if (entry.runtimeState === 'failed' || entry.status === 'error') return 'error';
    if (entry.config.kind === 'local-runtime') {
      if (entry.runtimeState === 'connected' || entry.runtimeConnected) return 'ok';
      if (entry.runtimeState === 'connecting') return 'connecting';
      if (entry.runtimeState === 'disconnected') return 'disconnected';
      return entry.runtimeState;
    }
    if (entry.runtimeState === 'running' || entry.runtimeState === 'starting') {
      return entry.health?.ok === false ? 'error' : 'ok';
    }
    return entry.runtimeState;
  }

  summary(entry) {
    const { config, preset, adapter } = entry;
    const capabilities = adapter.getCapabilities();
    const runtimeState = config.enabled ? entry.runtimeState : 'disabled';
    const hostingStatus = entry.hosted ? entry.hosted.status() : null;
    const hostingCfg = config.hosting ? {
      enabled: Boolean(config.hosting.enabled),
      command: config.hosting.command || '',
      args: [...(config.hosting.args || [])],
      cwd: config.hosting.cwd || '.',
      env: { ...(config.hosting.env || {}) },
      envRefs: { ...(config.hosting.envRefs || {}) },
      readyTimeoutMs: config.hosting.readyTimeoutMs,
      stopTimeoutMs: config.hosting.stopTimeoutMs,
    } : null;
    return {
      id: config.id,
      kind: config.kind,
      providerType: config.kind,
      preset: config.preset,
      vendor: config.vendor,
      displayName: config.displayName,
      description: preset.description || '',
      docsUrl: preset.docsUrl || '',
      enabled: config.enabled,
      autoStart: Boolean(config.autoStart),
      desiredState: this._desiredState(entry),
      observedState: runtimeState,
      healthState: this._healthState(entry, runtimeState),
      reconciliationState: this._reconciliationState(entry, runtimeState),
      revision: entry.revision || 0,
      lastOperation: this.coordinator ? this.coordinator.latestFor(config.id, { resourceType: 'provider' }) : null,
      activeOperation: this.coordinator ? this.coordinator.activeFor(config.id, { resourceType: 'provider' }) : null,
      runtimeState,
      runtimeConnected: config.kind === 'local-runtime' ? runtimeState === 'connected' : null,
      healthy: this._healthy(entry),
      modelsAvailable: this._modelsAvailable(entry),
      baseUrl: config.baseUrl,
      auth: {
        type: config.auth?.type || 'none',
        headerName: config.auth?.headerName || '',
        secretConfigured: this._secretConfigured(config),
      },
      protocols: [...config.protocols],
      optionalProtocols: [...(preset.optionalProtocols || [])],
      modelDiscovery: { ...config.modelDiscovery },
      manualModels: (config.manualModels || []).map((m) => ({ ...m, protocols: [...(m.protocols || [])], capabilities: { ...m.capabilities } })),
      timeoutMs: config.timeoutMs,
      streamIdleTimeoutMs: config.streamIdleTimeoutMs ?? config.timeoutMs,
      networkPolicy: { allowPrivateAddresses: config.networkPolicy?.allowPrivateAddresses === true },
      ...(config.region !== undefined ? { region: config.region } : {}),
      ...(config.workspaceId !== undefined ? { workspaceId: config.workspaceId } : {}),
      ...(config.billingPlan !== undefined ? { billingPlan: config.billingPlan } : {}),
      ...(config.endpoint !== undefined ? { endpoint: config.endpoint } : {}),
      ...(config.apiVersion !== undefined ? { apiVersion: config.apiVersion } : {}),
      ...(config.deployment !== undefined ? { deployment: config.deployment } : {}),
      status: this._effectiveStatus(entry),
      lastSync: entry.lastSync,
      lastModelSync: entry.lastSync,
      lastRefreshAttempt: entry.lastRefreshAttempt || null,
      lastTest: entry.lastTest,
      lastError: entry.lastError,
      lastErrorAt: entry.lastErrorAt,
      consecutiveFailures: entry.consecutiveFailures || 0,
      nextRetryAt: entry.nextRetryAt || null,
      circuitState: entry.circuitState || 'closed',
      autoRetryCount: entry.autoRetryCount || 0,
      retryPolicy: { ...this._retryPolicy },
      health: { ...entry.health, ok: entry.health?.ok ?? null },
      modelCount: entry.modelCount,
      metrics: entry.metrics ? { ...entry.metrics } : null,
      capabilities,
      ...(hostingStatus ? {
        hosting: {
          ...hostingStatus,
          readyTimeoutMs: hostingCfg.readyTimeoutMs,
          stopTimeoutMs: hostingCfg.stopTimeoutMs,
          env: hostingCfg.env,
          envRefs: hostingCfg.envRefs,
        },
      } : {}),
    };
  }

  listPresets({ kind = null } = {}) {
    return listPresets({ kind });
  }

  list() {
    return [...this.entries.values()].map((e) => this.summary(e));
  }

  listRuntimes() {
    return [...this.entries.values()]
      .filter((e) => e.config.kind === 'local-runtime')
      .map((e) => this.summary(e));
  }

  getEntry(id) {
    const entry = this.entries.get(id);
    if (!entry) {
      throw new ProviderConfigError('PROVIDER_NOT_FOUND', `provider not found: ${id}`);
    }
    return entry;
  }

  getAdapter(id) {
    const entry = this.entries.get(id);
    if (entry) return entry.adapter;
    if (this.workers) {
      try {
        const worker = this.workers.get(id);
        if (!this._kernelProviders.has(id)) this._kernelProviders.set(id, new KernelProvider(worker));
        return this._kernelProviders.get(id);
      } catch {}
    }
    return null;
  }

  _requireBoolean(value, name) {
    if (typeof value !== 'boolean') {
      throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', `${name} must be a JSON boolean`);
    }
    return value;
  }

  _checkInvalidIdConflict(id) {
    if (this._invalidRecords.some((r) => r.id === id)) {
      throw new ProviderConfigError('PROVIDER_CONFIG_CONFLICT',
        `provider id ${id} conflicts with an unreadable record in ${this.configFile}; fix the config file first`);
    }
  }

  _createSecretFromApiKey(config, id, apiKey) {
    const name = this._secretNameFor(id);
    config.auth = config.auth || {};
    config.auth.secretRef = `vault:${name}`;
    if (!config.auth.type || config.auth.type === 'none') {
      config.auth.type = 'bearer';
      config.auth.headerName = 'Authorization';
    }
    return { type: 'set', name, value: apiKey };
  }

  _createImpl(input) {
    this._assertConfigWritable();
    const { apiKey, clearApiKey, cleaned: rawCleaned } = this._extractApiKey(input);
    const cleaned = { ...rawCleaned };
    delete cleaned.desiredState;
    const rawId = String(cleaned?.id || '').trim();
    if (rawId && this.entries.has(rawId)) {
      throw new ProviderConfigError('PROVIDER_ALREADY_EXISTS', `provider already exists: ${rawId}`);
    }
    const id = rawId || this._generateId(cleaned?.preset);
    this._checkInvalidIdConflict(id);
    const config = normalizeProviderConfig({ ...cleaned, id }, { reservedIds: this.reservedIds });
    let secretOp = null;
    if (apiKey) secretOp = this._createSecretFromApiKey(config, id, apiKey);
    if (clearApiKey) config.auth.secretRef = null;
    if (config.auth.secretRef) {
      const providedByOp = secretOp && secretOp.type === 'set' && secretOp.name === this._secretNameFor(id);
      if (!providedByOp) {
        const resolved = this.secretStore.resolve(config.auth.secretRef, { required: false });
        if (resolved === null) {
          throw new ProviderConfigError('PROVIDER_KEY_MISSING', `secret reference is not configured: ${config.auth.secretRef}`);
        }
      }
    }
    const runtimeState = config.enabled
      ? (config.kind === 'local-runtime' ? 'disconnected' : 'running')
      : 'disabled';
    const candidate = this._makeEntry(config, { runtimeState });
    const nextProviders = [...this.entries.values()].map((e) => e.config).concat([config]);
    const configSnapshot = this._snapshotConfig();
    const secretSnapshot = secretOp ? this.providerSecrets.snapshotRaw() : null;
    let entry = candidate;
    this._persistMutation({
      configSnapshot,
      secretSnapshot,
      secretOps: secretOp ? [secretOp] : [],
      nextProviders,
      onCommit: () => {
        entry.hosted = candidate.hosted;
        this.entries.set(id, entry);
        this._kernelProviders.delete(id);
      },
    });
    this._logLifecycle(entry, 'created', `preset=${config.preset}`);
    return this.summary(entry);
  }

  _updateImpl(id, input) {
    this._assertConfigWritable();
    const entry = this.getEntry(id);
    this._assertNotBusy(id, 'update');
    const { apiKey, clearApiKey, cleaned: rawCleaned } = this._extractApiKey(input);
    const cleaned = { ...rawCleaned };
    delete cleaned.desiredState;
    const config = normalizeProviderConfig({ ...cleaned, id }, {
      existing: entry.config,
      reservedIds: this.reservedIds,
    });
    if (!config.enabled) config.desiredState = config.kind === 'local-runtime' ? 'disconnected' : 'stopped';
    else if (!entry.config.enabled) config.desiredState = config.kind === 'local-runtime' ? 'disconnected' : 'running';
    if (entry.hosted?.isOwned()) {
      const changes = [];
      if (config.baseUrl !== entry.config.baseUrl) changes.push('baseUrl');
      if (config.enabled !== entry.config.enabled) changes.push('enabled');
      if (hostingRuntimeChanged(entry.config.hosting, config.hosting)) {
        const prevH = entry.config.hosting || {};
        const nextH = config.hosting || {};
        if (Boolean(prevH.enabled) !== Boolean(nextH.enabled)) changes.push('hosting.enabled');
        if (String(prevH.command || '').trim() !== String(nextH.command || '').trim()) changes.push('hosting.command');
        if (JSON.stringify(prevH.args || []) !== JSON.stringify(nextH.args || [])) changes.push('hosting.args');
        if (String(prevH.cwd || '.').trim() !== String(nextH.cwd || '.').trim()) changes.push('hosting.cwd');
        if (stableObject(prevH.env) !== stableObject(nextH.env)) changes.push('hosting.env');
        if (stableObject(prevH.envRefs) !== stableObject(nextH.envRefs)) changes.push('hosting.envRefs');
        if (!changes.some((c) => c.startsWith('hosting.'))) changes.push('hosting');
      }
      if (changes.length) {
        throw new ProviderError('RUNTIME_STOP_REQUIRED',
          `runtime ${id} has a Gateway-owned process; stop the hosted process before changing ${changes.join(', ')}`, {
            status: 409, providerId: id,
          });
      }
    }
    const secretName = this._secretNameFor(id);
    const secretOps = [];
    if (apiKey) {
      const op = this._createSecretFromApiKey(config, id, apiKey);
      secretOps.push(op);
    }
    if (clearApiKey) {
      secretOps.push({ type: 'delete', name: secretName });
      config.auth.secretRef = null;
    }
    if (config.auth.secretRef) {
      const providedBySet = secretOps.some((op) => op.type === 'set' && op.name === secretName);
      if (!providedBySet) {
        const resolved = this.secretStore.resolve(config.auth.secretRef, { required: false });
        if (resolved === null) {
          throw new ProviderConfigError('PROVIDER_KEY_MISSING', `secret reference is not configured: ${config.auth.secretRef}`);
        }
      }
    }
    let nextState = entry.runtimeState;
    if (!config.enabled) nextState = 'disabled';
    else if (!entry.config.enabled) {
      nextState = config.kind === 'local-runtime' ? 'disconnected' : 'running';
    } else if (config.kind === 'local-runtime' && config.baseUrl !== entry.config.baseUrl) {
      nextState = entry.runtimeState === 'connected' ? 'disconnected' : entry.runtimeState;
    }
    if (config.kind === 'local-runtime' && nextState !== entry.runtimeState) {
      assertTransition(config.kind, entry.runtimeState, nextState, id);
    }
    const candidate = this._makeEntry(config, { previous: entry, runtimeState: nextState });
    const nextProviders = [...this.entries.values()].map((e) => (e.config.id === id ? config : e.config));
    const configSnapshot = this._snapshotConfig();
    const secretSnapshot = secretOps.length ? this.providerSecrets.snapshotRaw() : null;
    this._persistMutation({
      configSnapshot,
      secretSnapshot,
      secretOps,
      nextProviders,
      onCommit: () => {
        if (config.kind === 'local-runtime' && candidate.hosted) {
          candidate.hosted.config = config;
          candidate.hosted.hosting = config.hosting || {};
        }
        this.entries.set(id, candidate);
        this._kernelProviders.delete(id);
      },
    });
    if (!config.enabled && this.registry?.markProviderUnavailable) {
      this.registry.markProviderUnavailable(id, 'provider disabled');
    }
    this._logLifecycle(candidate, 'updated');
    return this.summary(candidate);
  }

  async _removeImpl(id) {
    this._assertConfigWritable();
    const entry = this.getEntry(id);
    this._assertNotBusy(id, 'delete');
    this._lifecycleBusy.set(id, 'delete');
    const previousRuntimeState = entry.runtimeState;
    const previousConnected = entry.runtimeConnected;
    try {
      let stoppedHosted = false;
      if (entry.hosted?.isOwned()) {
        const stopped = await entry.hosted.stop();
        if (!stopped?.ok) {
          const provider = this.summary(entry);
          const err = new ProviderError('RUNTIME_STOP_FAILED',
            `cannot remove runtime ${id}: Gateway-owned process could not be stopped (${stopped?.reason || 'unknown'})`,
            { status: 409, providerId: id });
          err.provider = provider;
          throw err;
        }
        stoppedHosted = true;
      }
      const secretName = this._secretNameFor(id);
      const secretRef = entry.config.auth?.secretRef;
      const secretOps = secretRef === `vault:${secretName}` ? [{ type: 'delete', name: secretName }] : [];
      const nextProviders = [...this.entries.values()].filter((e) => e.config.id !== id).map((e) => e.config);
      const configSnapshot = this._snapshotConfig();
      const secretSnapshot = secretOps.length ? this.providerSecrets.snapshotRaw() : null;
      try {
        this._persistMutation({
          configSnapshot,
          secretSnapshot,
          secretOps,
          nextProviders,
          onCommit: () => {
            this.entries.delete(id);
            this._kernelProviders.delete(id);
            if (this.registry?.removeProvider) this.registry.removeProvider(id);
          },
        });
      } catch (err) {
        if (stoppedHosted) {
          try {
            await this._restoreHostedAfterFailedMutation(entry, previousRuntimeState, previousConnected);
          } catch (restoreErr) {
            const failureAt = new Date().toISOString();
            try { this._setObservedState(entry, 'failed'); } catch { entry.runtimeState = 'failed'; }
            entry.runtimeConnected = false;
            entry.lastError = `partial_failure: ${redactString(restoreErr?.message || String(restoreErr))}`;
            entry.lastErrorAt = failureAt;
            entry.health = { ok: false, checkedAt: failureAt, error: entry.lastError, latencyMs: null };
            if (this.registry?.markProviderUnavailable) this.registry.markProviderUnavailable(id, entry.lastError);
            throw this._runtimePartialFailure(err, [restoreErr], id);
          }
        }
        throw err;
      }
      this._log(`provider removed: ${id}`);
      return { ok: true, id, action: 'delete', status: 'removed' };
    } finally {
      this._lifecycleBusy.delete(id);
    }
  }

  // ---- public lifecycle operations (all routed through LifecycleCoordinator) ----
  create(input) {
    const rawId = String(input?.id || '').trim();
    const resourceId = rawId || `new-${String(input?.preset || 'provider')}`;
    return this.coordinator.runSync({ resourceType: 'provider', resourceId, action: 'create' },
      () => this._createImpl(input));
  }

  update(id, input) {
    return this.coordinator.runSync({ resourceType: 'provider', resourceId: id, action: 'update' },
      () => this._updateImpl(id, input));
  }

  async remove(id) {
    return this.coordinator.run({ resourceType: 'provider', resourceId: id, action: 'delete' },
      () => this._removeImpl(id));
  }

  async setAutoStart(id, autoStart) {
    return this.coordinator.runSync({ resourceType: 'provider', resourceId: id, action: 'auto-start' },
      () => this._setAutoStartImpl(id, autoStart));
  }

  async setEnabled(id, enabled) {
    return this.coordinator.run({ resourceType: 'provider', resourceId: id, action: enabled ? 'enable' : 'disable' },
      () => this._setEnabledImpl(id, enabled));
  }

  async test(id) {
    return this.coordinator.run({ resourceType: 'provider', resourceId: id, action: 'test', coalesce: true },
      () => this._testImpl(id));
  }

  async start(id) {
    return this.coordinator.run({ resourceType: 'provider', resourceId: id, action: 'start' },
      () => this._startImpl(id));
  }

  async stop(id) {
    return this.coordinator.run({ resourceType: 'provider', resourceId: id, action: 'stop' },
      () => this._stopImpl(id));
  }

  async refreshModels(id, opts = {}) {
    const options = opts && typeof opts === 'object' ? opts : {};
    const { auto = false, idempotencyKey = null, deadlineMs = null, cancellable = true } = options;
    return this.coordinator.run({
      resourceType: 'provider', resourceId: id, action: 'refresh-models',
      coalesce: true, cancellable, idempotencyKey, deadlineMs,
    }, (ctx) => this._refreshModelsImpl(id, { auto, operationCtx: ctx }));
  }

  async connectRuntime(id) {
    return this.coordinator.run({ resourceType: 'provider', resourceId: id, action: 'connect' },
      () => this._connectRuntimeImpl(id));
  }

  async disconnectRuntime(id, opts = {}) {
    const { stopHosted = false } = opts || {};
    return this.coordinator.run({ resourceType: 'provider', resourceId: id, action: 'disconnect' },
      () => this._disconnectRuntimeImpl(id, { stopHosted }));
  }

  async startHosted(id) {
    return this.coordinator.run({ resourceType: 'provider', resourceId: id, action: 'host-start' },
      () => this._startHostedImpl(id));
  }

  async stopHosted(id) {
    return this.coordinator.run({ resourceType: 'provider', resourceId: id, action: 'host-stop' },
      () => this._stopHostedImpl(id));
  }

  async runtimeModelAction(id, action, model) {
    return this.coordinator.run({ resourceType: 'provider', resourceId: id, action: `model-${action}` },
      () => this._runtimeModelActionImpl(id, action, model));
  }

  _generateId(presetId) {
    const base = String(presetId || 'provider').replace(/[^a-z0-9-]/g, '-').toLowerCase() || 'provider';
    for (let i = 1; i < 10000; i += 1) {
      const id = i === 1 ? `${base}-main` : `${base}-${i}`;
      if (!this.entries.has(id) && !this.reservedIds.includes(id)
          && !this._invalidRecords.some((r) => r.id === id)) return id;
    }
    throw new ProviderConfigError('PROVIDER_ID_CONFLICT', 'could not allocate a provider id');
  }

  _setAutoStartImpl(id, autoStart) {
    this._assertConfigWritable();
    const entry = this.getEntry(id);
    this._assertNotBusy(id, 'auto-start');
    const next = this._requireBoolean(autoStart, 'autoStart');
    if (entry.config.autoStart === next) return this.summary(entry);
    const config = { ...entry.config, autoStart: next };
    const nextProviders = [...this.entries.values()].map((e) => (e.config.id === id ? config : e.config));
    const configSnapshot = this._snapshotConfig();
    this._persistMutation({
      configSnapshot,
      nextProviders,
      onCommit: () => { entry.config = config; },
    });
    this._logLifecycle(entry, 'autoStart', `value=${next}`);
    return this.summary(entry);
  }

  async _setEnabledImpl(id, enabled) {
    this._assertConfigWritable();
    const entry = this.getEntry(id);
    const next = this._requireBoolean(enabled, 'enabled');
    if (entry.config.enabled === next) return this.summary(entry);
    this._assertNotBusy(id, next ? 'enable' : 'disable');
    this._lifecycleBusy.set(id, next ? 'enable' : 'disable');
    try {
      const previousRuntimeState = entry.runtimeState;
      const previousConnected = entry.runtimeConnected;
      const config = {
        ...entry.config,
        enabled: next,
        desiredState: next
          ? (entry.config.kind === 'local-runtime' ? 'disconnected' : 'running')
          : (entry.config.kind === 'local-runtime' ? 'disconnected' : 'stopped'),
      };
      const nextProviders = [...this.entries.values()].map((e) => (e.config.id === id ? config : e.config));
      const commitEnabledState = () => {
        entry.config = config;
        if (!next) {
          this._setObservedState(entry, 'disabled');
          entry.runtimeConnected = config.kind === 'local-runtime' ? false : null;
        } else if (config.kind === 'local-runtime') {
          this._setObservedState(entry, 'disconnected');
          entry.runtimeConnected = false;
        } else {
          this._setObservedState(entry, 'running');
        }
      };
      if (!next && entry.hosted?.isOwned()) {
        // Stop the Gateway-owned process before persisting the disabled state.
        // A failed stop must never leave a disabled config with a live process
        // while reporting success.
        const stopped = await entry.hosted.stop();
        if (!stopped?.ok) {
          if (entry.hosted.isOwned()) {
            try { this._setObservedState(entry, previousConnected ? 'connected' : previousRuntimeState); } catch {}
            entry.runtimeConnected = Boolean(previousConnected);
          }
          const provider = this.summary(entry);
          const err = new ProviderError('RUNTIME_STOP_FAILED',
            `cannot disable runtime ${id}: Gateway-owned process could not be stopped (${stopped?.reason || 'unknown'})`, {
              status: 409, providerId: id,
            });
          err.provider = provider;
          throw err;
        }
        const configSnapshot = this._snapshotConfig();
        try {
          this._persistMutation({
            configSnapshot,
            nextProviders,
            onCommit: commitEnabledState,
          });
        } catch (err) {
          // Persistence failed after the process was stopped. Try to restart
          // and verify it so the old enabled/connected state remains truthful.
          try {
            await this._restoreHostedAfterFailedMutation(entry, previousRuntimeState, previousConnected);
          } catch (restoreErr) {
            const failureAt = new Date().toISOString();
            try { this._setObservedState(entry, 'failed'); } catch { entry.runtimeState = 'failed'; }
            entry.runtimeConnected = false;
            entry.lastError = `partial_failure: ${redactString(restoreErr?.message || String(restoreErr))}`;
            entry.lastErrorAt = failureAt;
            entry.health = { ok: false, checkedAt: failureAt, error: entry.lastError, latencyMs: null };
            if (this.registry?.markProviderUnavailable) this.registry.markProviderUnavailable(id, entry.lastError);
            throw this._runtimePartialFailure(err, [restoreErr], id);
          }
          throw err;
        }
        if (this.registry?.markProviderUnavailable) this.registry.markProviderUnavailable(id, 'provider disabled');
        this._logLifecycle(entry, 'enabled', 'false');
        return this.summary(entry);
      }
      const configSnapshot = this._snapshotConfig();
      this._persistMutation({
        configSnapshot,
        nextProviders,
        onCommit: commitEnabledState,
      });
      if (!next) {
        if (this.registry?.markProviderUnavailable) this.registry.markProviderUnavailable(id, 'provider disabled');
      } else if (config.kind === 'cloud-api') {
        this._logLifecycle(entry, 'enabled');
        try { await this.refreshModels(id); } catch {}
      } else {
        this._logLifecycle(entry, 'enabled');
      }
      this._logLifecycle(entry, next ? 'enabled' : 'disabled');
      return this.summary(entry);
    } finally {
      this._lifecycleBusy.delete(id);
    }
  }

  async _testImpl(id) {
    const existing = this._testPromises.get(id);
    if (existing) return existing;
    const p = (async () => {
      const entry = this.getEntry(id);
      const startedAt = Date.now();
      let result;
      try {
        await this._enforceNetwork(entry);
        result = await entry.adapter.testConnection();
      } catch (err) {
        result = {
          ok: false, tested: true, latencyMs: Date.now() - startedAt,
          error: { code: err?.code || 'provider_test_failed', status: err?.status ?? 502, message: err?.message || String(err) },
        };
      }
      const now = new Date().toISOString();
      entry.lastTest = now;
      entry.health = result.ok
        ? { ok: true, checkedAt: now, error: null, latencyMs: result.latencyMs ?? null }
        : { ok: false, checkedAt: now, error: result.error ? `${result.error.code}: ${result.error.message}` : 'test failed', latencyMs: result.latencyMs ?? null };
      if (result.ok) {
        entry.lastError = null;
        entry.lastErrorAt = null;
      } else {
        entry.lastError = result.error ? `${result.error.code}: ${result.error.message}` : 'test failed';
        entry.lastErrorAt = now;
        if (entry.config.kind === 'local-runtime' && entry.runtimeState !== 'connected') {
          try { this._setObservedState(entry, 'failed'); } catch {}
          entry.runtimeConnected = false;
        }
      }
      this._logLifecycle(entry, 'test', `ok=${Boolean(result.ok)} ms=${Date.now() - startedAt}`);
      return { ...result, action: 'test', status: this.summary(entry), provider: this.summary(entry) };
    })().finally(() => this._testPromises.delete(id));
    this._testPromises.set(id, p);
    return p;
  }

  _activeForRefresh(entry) {
    if (!entry.config.enabled) return false;
    if (entry.config.kind === 'local-runtime') {
      return entry.runtimeConnected === true && entry.runtimeState === 'connected';
    }
    return ['running', 'starting', 'degraded'].includes(entry.runtimeState);
  }

  _eligibleForManualRefresh(entry) {
    if (!entry.config.enabled) return false;
    if (entry.config.kind === 'local-runtime') {
      return entry.runtimeState === 'connected' || entry.runtimeState === 'connecting';
    }
    return ['running', 'starting', 'degraded', 'failed'].includes(entry.runtimeState);
  }

  async _startImpl(id) {
    const entry = this.getEntry(id);
    if (entry.config.kind === 'local-runtime') return this.connectRuntime(id);
    if (!entry.config.enabled) {
      throw new ProviderConfigError('PROVIDER_DISABLED', `provider is disabled: ${id}`);
    }
    if (entry.runtimeState === 'starting') {
      return { ok: true, action: 'start', status: this.summary(entry), provider: this.summary(entry) };
    }
    this._persistDesired(entry, 'running');
    this._setObservedState(entry, 'starting');
    entry.lastError = null;
    entry.lastErrorAt = null;
    this._logLifecycle(entry, 'start');
    try {
      const result = await this.refreshModels(id);
      if (entry.runtimeState === 'starting') this._setObservedState(entry, 'running');
      this._logLifecycle(entry, 'start', 'ok=true');
      const provider = this.summary(entry);
      return { ...result, ok: true, action: 'start', status: provider, provider };
    } catch (err) {
      try { this._setObservedState(entry, 'failed'); } catch {}
      entry.lastError = `${err.code || 'provider_start_failed'}: ${redactString(err.message || String(err))}`;
      entry.lastErrorAt = new Date().toISOString();
      if (this.registry?.markProviderUnavailable) this.registry.markProviderUnavailable(id, entry.lastError);
      this._logLifecycle(entry, 'start', `ok=false`);
      const provider = this.summary(entry);
      return {
        ok: false,
        action: 'start',
        status: provider,
        provider,
        error: { code: err.code || 'provider_start_failed', status: err.status ?? 502, message: redactString(err.message || String(err)) },
      };
    }
  }

  async _stopImpl(id) {
    const entry = this.getEntry(id);
    if (entry.config.kind === 'local-runtime') {
      return this.disconnectRuntime(id, { stopHosted: true });
    }
    this._persistDesired(entry, 'stopped');
    this._setObservedState(entry, entry.config.enabled ? 'stopped' : 'disabled');
    if (this.registry?.markProviderUnavailable) {
      this.registry.markProviderUnavailable(id, entry.config.enabled ? 'provider stopped' : 'provider disabled');
    }
    this._logLifecycle(entry, 'stop');
    const provider = this.summary(entry);
    return { ok: true, action: 'stop', status: provider, provider };
  }

  _resetRetryState(entry) {
    entry.consecutiveFailures = 0;
    entry.nextRetryAt = null;
    entry.circuitState = 'closed';
    entry.autoRetryCount = 0;
    entry.autoRetryWindowStart = 0;
  }

  _recordRefreshFailure(entry, err, { auto = false } = {}) {
    const now = Date.now();
    const failures = (entry.consecutiveFailures || 0) + 1;
    entry.consecutiveFailures = failures;
    const delay = retryDelayMs(failures, this._retryPolicy, this._retryRandom);
    entry.nextRetryAt = new Date(now + delay).toISOString();
    if (auto) {
      if (!entry.autoRetryWindowStart || now - entry.autoRetryWindowStart > this._retryPolicy.budgetWindowMs) {
        entry.autoRetryWindowStart = now;
        entry.autoRetryCount = 0;
      }
      entry.autoRetryCount = (entry.autoRetryCount || 0) + 1;
    }
    if (failures >= this._retryPolicy.failureThreshold || entry.circuitState === 'half_open') {
      entry.circuitState = 'open';
    } else {
      entry.circuitState = 'closed';
    }
    return delay;
  }

  _canAutoRefresh(entry, now = Date.now()) {
    const active = this._activeForRefresh(entry);
    const recoverable = this._desiredActive(entry) && entry.runtimeState === 'failed';
    if (!active && !recoverable) return false;
    if (this._refreshPromises.has(entry.config.id)) return false;
    if (entry.nextRetryAt && now < Date.parse(entry.nextRetryAt)) return false;
    if (!entry.autoRetryWindowStart || now - entry.autoRetryWindowStart > this._retryPolicy.budgetWindowMs) {
      entry.autoRetryWindowStart = now;
      entry.autoRetryCount = 0;
    }
    if ((entry.autoRetryCount || 0) >= this._retryPolicy.maxAutoRetries) return false;
    if (entry.circuitState === 'open') {
      if (!entry.nextRetryAt || now < Date.parse(entry.nextRetryAt)) return false;
      entry.circuitState = 'half_open';
    } else if (entry.circuitState === 'half_open') {
      // A half-open probe is already in flight or was not completed; wait for
      // its nextRetryAt instead of spawning another one.
      if (!entry.nextRetryAt || now < Date.parse(entry.nextRetryAt)) return false;
    }
    return true;
  }

  async _enforceNetwork(entry) {
    await enforceOutboundPolicy(entry.config.baseUrl, {
      kind: entry.config.kind,
      allowPrivateAddresses: entry.config.networkPolicy?.allowPrivateAddresses === true,
      logger: (line) => this._log(line),
    });
  }

  _assertRefreshFence(id, entry, startedRevision) {
    if (this.entries.get(id) !== entry) {
      throw new ProviderError('PROVIDER_DELETED', `provider ${id} was removed during refresh`, { status: 409, providerId: id });
    }
    if ((entry.revision || 0) !== startedRevision) {
      throw new ProviderError('STALE_REFRESH_RESPONSE',
        `provider ${id} changed during refresh (revision ${startedRevision} -> ${entry.revision}); stale result discarded`, {
          status: 409, providerId: id,
        });
    }
    if (!entry.config.enabled) {
      throw new ProviderConfigError('PROVIDER_DISABLED', `provider is disabled: ${id}`);
    }
  }

  async _refreshModelsImpl(id, { auto = false, operationCtx = null } = {}) {
    const existing = this._refreshPromises.get(id);
    if (existing) return existing;
    const p = (async () => {
      const entry = this.getEntry(id);
      const startedRevision = entry.revision || 0;
      entry.lastRefreshAttempt = new Date().toISOString();
      if (!entry.config.enabled) {
        try { this._setObservedState(entry, 'disabled'); } catch {}
        const err = new ProviderConfigError('PROVIDER_DISABLED', `provider is disabled: ${id}`);
        throw err;
      }
      if (entry.config.kind === 'cloud-api' && entry.runtimeState === 'stopped') {
        throw new ProviderError('provider_stopped', `provider ${id} is stopped`, { status: 503, providerId: id });
      }
      if (entry.config.kind === 'local-runtime'
          && !(entry.runtimeState === 'connected' || entry.runtimeState === 'connecting')
          && !entry.runtimeConnected) {
        throw new ProviderError('runtime_disconnected', `local runtime ${id} is disconnected`, { status: 503, providerId: id });
      }
      const startedAt = Date.now();
      try {
        const listOpts = {
          headerTimeoutMs: entry.config.timeoutMs,
          streamIdleTimeoutMs: entry.config.streamIdleTimeoutMs,
        };
        if (operationCtx?.signal) listOpts.signal = operationCtx.signal;
        await this._enforceNetwork(entry);
        const models = await entry.adapter.listModels(listOpts);
        // Generation/revision fence: a stale result must never overwrite a
        // removed/updated/disabled provider or resurrect its models.
        this._assertRefreshFence(id, entry, startedRevision);
        const epoch = this.registry?.providerEpoch ? this.registry.providerEpoch(id) : null;
        if (this.registry?.syncProvider) {
          const sync = await this.registry.syncProvider(entry.adapter, models, {
            epoch,
            fence: () => this.entries.get(id) === entry
              && (entry.revision || 0) === startedRevision
              && entry.config.enabled === true,
          });
          if (sync && sync.stale) {
            throw new ProviderError('STALE_REFRESH_RESPONSE',
              `provider ${id} refresh result rejected by registry fence (${sync.reason || 'stale'})`, {
                status: 409, providerId: id,
              });
          }
        }
        this._assertRefreshFence(id, entry, startedRevision);
        const now = new Date().toISOString();
        entry.lastSync = now;
        entry.lastError = null;
        entry.lastErrorAt = null;
        entry.modelCount = models.length;
        this._resetRetryState(entry);
        if (entry.config.kind === 'local-runtime') {
          entry.runtimeConnected = true;
          if (['connecting', 'failed', 'disconnected'].includes(entry.runtimeState)) this._setObservedState(entry, 'connected');
        } else if (['starting', 'failed', 'stopped'].includes(entry.runtimeState)) {
          this._setObservedState(entry, 'running');
        }
        entry.health = { ok: true, checkedAt: now, error: null, latencyMs: Date.now() - startedAt };
        this._logLifecycle(entry, 'refresh-models', `count=${models.length} ms=${Date.now() - startedAt}`);
        const provider = this.summary(entry);
        return { ok: true, action: 'refresh-models', providerId: id, modelCount: models.length, status: provider, provider };
      } catch (err) {
        const code = err?.code || 'provider_refresh_failed';
        const message = redactString(err?.message || String(err));
        if (code === 'STALE_REFRESH_RESPONSE' || code === 'PROVIDER_DELETED') {
          this._logLifecycle(entry, 'refresh-models', `ok=false stale=true code=${code}`);
          throw err;
        }
        const cancelled = code === 'operation_cancelled' || err?.name === 'AbortError';
        if (cancelled) {
          const err2 = new ProviderError('operation_cancelled', 'refresh cancelled', { status: 499, providerId: id });
          this._logLifecycle(entry, 'refresh-models', 'cancelled');
          throw err2;
        }
        const failureAt = new Date().toISOString();
        this._recordRefreshFailure(entry, err, { auto });
        entry.lastError = `${code}: ${message}`;
        entry.lastErrorAt = failureAt;
        entry.health = { ok: false, checkedAt: failureAt, error: entry.lastError, latencyMs: null };
        if (entry.config.kind === 'local-runtime') {
          entry.runtimeConnected = false;
          if (!['disabled', 'stopped'].includes(entry.runtimeState)) {
            try { this._setObservedState(entry, 'failed'); } catch {}
          }
        } else if (entry.runtimeState === 'starting') {
          try { this._setObservedState(entry, 'failed'); } catch {}
        }
        if (this.registry?.markProviderUnavailable) this.registry.markProviderUnavailable(id, entry.lastError);
        this._logLifecycle(entry, 'refresh-models',
          `ok=false code=${code} failures=${entry.consecutiveFailures} circuit=${entry.circuitState} nextRetry=${entry.nextRetryAt || '-'} ms=${Date.now() - startedAt}`);
        throw new ProviderError(code, message, { status: err?.status ?? 502, providerId: id });
      } finally {
        this._refreshPromises.delete(id);
      }
    })();
    this._refreshPromises.set(id, p);
    return p;
  }

  async refreshAll() {
    this._lastRefreshAttempt = Date.now();
    const entries = [...this.entries.values()].filter((e) => this._eligibleForManualRefresh(e));
    const results = await Promise.allSettled(entries.map((e) => this.refreshModels(e.config.id, { auto: false })));
    return results.map((r, i) => r.status === 'fulfilled' ? r.value : {
      ok: false,
      action: 'refresh-models',
      providerId: entries[i].config.id,
      status: this.summary(entries[i]),
      error: r.reason?.message || String(r.reason),
      code: r.reason?.code || 'provider_refresh_failed',
    });
  }

  async ensureFresh(ttlMs = 60000) {
    const now = Date.now();
    const entries = [...this.entries.values()].filter((e) => {
      if (!this._desiredActive(e)) return false;
      if (e.runtimeState === 'failed') return true;
      if (!this._activeForRefresh(e)) return false;
      if (!e.lastSync) return true;
      const last = Date.parse(e.lastSync);
      return !Number.isFinite(last) || now - last > ttlMs;
    });
    if (!entries.length) return [];
    const selected = entries.filter((e) => this._canAutoRefresh(e, now));
    if (!selected.length) return [];
    const results = await Promise.allSettled(selected.map((e) => {
      if (e.runtimeState === 'failed') {
        const recover = e.config.kind === 'local-runtime'
          ? this.connectRuntime(e.config.id)
          : this.start(e.config.id);
        return recover.then((res) => {
          if (res && res.ok === false) {
            const code = res.error?.code || res.code || 'auto_recovery_failed';
            const err = Object.assign(new Error(res.error?.message || `auto recovery failed (${code})`), { code });
            this._recordRefreshFailure(e, err, { auto: true });
            throw err;
          }
          return res;
        }, (err) => {
          if (err?.code !== 'PROVIDER_OPERATION_CONFLICT' && err?.code !== 'gateway_shutting_down') {
            this._recordRefreshFailure(e, err, { auto: true });
          }
          throw err;
        });
      }
      return this.refreshModels(e.config.id, { auto: true });
    }));
    return results.map((r, i) => r.status === 'fulfilled' ? r.value : {
      ok: false,
      action: selected[i].runtimeState === 'failed' ? 'auto-recover' : 'refresh-models',
      providerId: selected[i].config.id,
      status: this.summary(selected[i]),
      error: r.reason?.message || String(r.reason),
      code: r.reason?.code || 'provider_refresh_failed',
    });
  }

  async startAuto() {
    const targets = [...this.entries.values()].filter((e) => e.config.enabled && e.config.autoStart);
    const results = await Promise.allSettled(targets.map(async (entry) => {
      this._logLifecycle(entry, 'auto-start');
      if (entry.config.kind === 'local-runtime') return this.connectRuntime(entry.config.id);
      return this.start(entry.config.id);
    }));
    return results.map((r, i) => ({
      id: targets[i].config.id,
      ok: r.status === 'fulfilled' ? Boolean(r.value?.ok) : false,
      error: r.status === 'rejected' ? (r.reason?.message || String(r.reason)) : r.value?.error,
    }));
  }

  markInactiveUnavailable() {
    for (const entry of this.entries.values()) {
      if (this._activeForRefresh(entry)) continue;
      const reason = !entry.config.enabled
        ? 'provider disabled'
        : (entry.config.kind === 'local-runtime' ? `runtime ${entry.runtimeState}` : `provider ${entry.runtimeState}`);
      if (this.registry?.markProviderUnavailable) this.registry.markProviderUnavailable(entry.config.id, reason);
    }
  }

  async _waitForRuntimeReady(entry) {
    const timeout = entry.config.hosting?.readyTimeoutMs || 30000;
    const deadline = Date.now() + timeout;
    let lastError = null;
    while (Date.now() < deadline) {
      const hostedState = entry.hosted?.status();
      if (hostedState && hostedState.state === 'failed' && !entry.hosted?.isRunningOrStarting()) {
        const tail = entry.hosted.logsTail(5).join(' | ');
        throw new ProviderError('RUNTIME_START_FAILED',
          `managed runtime ${entry.config.id} exited (${hostedState.exitReason || 'unknown'})${tail ? `: ${tail}` : ''}`, {
            status: 502, providerId: entry.config.id,
          });
      }
      const test = await entry.adapter.testConnection();
      if (test.ok) return test;
      lastError = test.error;
      await sleep(250);
    }
    throw new ProviderError('RUNTIME_START_TIMEOUT',
      `managed runtime ${entry.config.id} did not become ready within ${timeout}ms${lastError?.message ? `: ${lastError.message}` : ''}`, {
        status: 504, providerId: entry.config.id,
      });
  }

  async _connectRuntimeImpl(id) {
    const entry = this.getEntry(id);
    if (entry.config.kind !== 'local-runtime') {
      throw new ProviderConfigError('NOT_A_LOCAL_RUNTIME', `provider is not a local runtime: ${id}`);
    }
    if (!entry.config.enabled) {
      throw new ProviderConfigError('PROVIDER_DISABLED', `runtime is disabled: ${id}`);
    }
    if (entry.runtimeState === 'connected' && entry.runtimeConnected) {
      const provider = this.summary(entry);
      return { ok: true, action: 'connect', tested: true, status: provider, provider };
    }
    this._persistDesired(entry, 'connected');
    this._setObservedState(entry, 'connecting');
    entry.runtimeConnected = false;
    entry.lastError = null;
    entry.lastErrorAt = null;
    this._logLifecycle(entry, 'connect');
    let result;
    try {
      await this._enforceNetwork(entry);
      if (entry.config.hosting?.enabled) {
        await entry.hosted.start();
        result = await this._waitForRuntimeReady(entry);
      } else {
        result = await entry.adapter.testConnection();
      }
    } catch (err) {
      if (entry.hosted?.isOwned()) {
        try { await entry.hosted.stop(); } catch {}
      }
      const code = err?.code || 'runtime_connect_failed';
      const message = redactString(err?.message || String(err));
      try { this._setObservedState(entry, 'failed'); } catch {}
      entry.runtimeConnected = false;
      entry.lastError = `${code}: ${message}`;
      entry.lastErrorAt = new Date().toISOString();
      entry.lastTest = entry.lastErrorAt;
      entry.health = { ok: false, checkedAt: entry.lastErrorAt, error: entry.lastError, latencyMs: null };
      if (this.registry?.markProviderUnavailable) this.registry.markProviderUnavailable(id, entry.lastError);
      this._logLifecycle(entry, 'connect', `ok=false code=${code}`);
      const provider = this.summary(entry);
      return {
        ok: false,
        action: 'connect',
        status: provider,
        tested: true,
        error: { code, status: err?.status ?? 502, message },
        provider,
      };
    }
    if (!result || !result.ok) {
      const code = result?.error?.code || 'runtime_connect_failed';
      const message = redactString(result?.error?.message || 'runtime connection test failed');
      try { this._setObservedState(entry, 'failed'); } catch {}
      entry.runtimeConnected = false;
      entry.lastError = `${code}: ${message}`;
      entry.lastErrorAt = new Date().toISOString();
      entry.lastTest = entry.lastErrorAt;
      entry.health = { ok: false, checkedAt: entry.lastErrorAt, error: entry.lastError, latencyMs: result?.latencyMs ?? null };
      if (this.registry?.markProviderUnavailable) this.registry.markProviderUnavailable(id, entry.lastError);
      this._logLifecycle(entry, 'connect', `ok=false code=${code}`);
      const provider = this.summary(entry);
      return {
        ...(result || {}),
        ok: false,
        action: 'connect',
        status: provider,
        tested: true,
        error: { code, status: result?.error?.status ?? 502, message },
        provider,
      };
    }
    const now = new Date().toISOString();
    entry.lastTest = now;
    this._setObservedState(entry, 'connected');
    entry.runtimeConnected = true;
    entry.health = { ok: true, checkedAt: now, error: null, latencyMs: result.latencyMs ?? null };
    entry.lastError = null;
    entry.lastErrorAt = null;
    this._logLifecycle(entry, 'connect', `ok=true ms=${result.latencyMs ?? 0}`);
    let modelRefreshError = null;
    try {
      await this.refreshModels(id);
    } catch (err) {
      modelRefreshError = { code: err.code || 'provider_refresh_failed', message: redactString(err.message || String(err)) };
      this._logLifecycle(entry, 'connect-refresh', `ok=false code=${err.code || 'error'}`);
    }
    const provider = this.summary(entry);
    return {
      ...result,
      ok: true,
      action: 'connect',
      status: provider,
      provider,
      ...(modelRefreshError ? { warning: modelRefreshError } : {}),
    };
  }

  async _disconnectRuntimeImpl(id, { stopHosted = false } = {}) {
    const entry = this.getEntry(id);
    if (entry.config.kind !== 'local-runtime') {
      throw new ProviderConfigError('NOT_A_LOCAL_RUNTIME', `provider is not a local runtime: ${id}`);
    }
    if (entry.runtimeState === 'connected') {
      try { this._setObservedState(entry, 'disconnecting'); } catch {}
    }
    if (stopHosted && entry.hosted?.isOwned()) {
      const result = await entry.hosted.stop();
      if (!result.ok) {
        throw new ProviderError('RUNTIME_STOP_FAILED',
          `failed to stop managed runtime ${id}: ${result.reason || 'unknown'}`, { status: 409, providerId: id });
      }
    }
    this._persistDesired(entry, 'disconnected');
    this._setObservedState(entry, entry.config.enabled ? 'disconnected' : 'disabled');
    entry.runtimeConnected = false;
    if (this.registry?.markProviderUnavailable) {
      this.registry.markProviderUnavailable(id, entry.config.enabled ? 'runtime disconnected by administrator' : 'provider disabled');
    }
    this._logLifecycle(entry, 'disconnect', `stopHosted=${Boolean(stopHosted)}`);
    const provider = this.summary(entry);
    return { ok: true, action: 'disconnect', stoppedHosted: Boolean(stopHosted), status: provider, provider };
  }

  async _startHostedImpl(id) {
    const entry = this.getEntry(id);
    if (entry.config.kind !== 'local-runtime') {
      throw new ProviderConfigError('NOT_A_LOCAL_RUNTIME', `provider is not a local runtime: ${id}`);
    }
    if (!entry.config.hosting?.enabled) {
      throw new ProviderConfigError('RUNTIME_HOSTING_DISABLED', `runtime ${id} has no managed process host configuration`);
    }
    if (!entry.config.enabled) throw new ProviderConfigError('PROVIDER_DISABLED', `runtime is disabled: ${id}`);
    const result = await this.connectRuntime(id);
    return { ...result, action: 'host-start' };
  }

  async _stopHostedImpl(id) {
    const entry = this.getEntry(id);
    if (entry.config.kind !== 'local-runtime') {
      throw new ProviderConfigError('NOT_A_LOCAL_RUNTIME', `provider is not a local runtime: ${id}`);
    }
    if (!entry.hosted?.isOwned()) {
      throw new ProviderConfigError('RUNTIME_PROCESS_NOT_OWNED',
        `runtime ${id} is not running as a Gateway-owned process; refusing to stop it`);
    }
    const result = await entry.hosted.stop();
    if (!result.ok) {
      throw new ProviderError('RUNTIME_STOP_FAILED',
        `failed to stop managed runtime ${id}: ${result.reason || 'unknown'}`, { status: 409, providerId: id });
    }
    this._persistDesired(entry, 'disconnected');
    this._setObservedState(entry, entry.config.enabled ? 'disconnected' : 'disabled');
    entry.runtimeConnected = false;
    if (this.registry?.markProviderUnavailable) {
      this.registry.markProviderUnavailable(id, 'managed runtime stopped by administrator');
    }
    this._logLifecycle(entry, 'stop-hosted');
    const provider = this.summary(entry);
    return { ok: true, action: 'host-stop', stopped: result, status: provider, provider };
  }

  runtimeLogs(id, n = 200) {
    const entry = this.getEntry(id);
    if (entry.config.kind !== 'local-runtime') {
      throw new ProviderConfigError('NOT_A_LOCAL_RUNTIME', `provider is not a local runtime: ${id}`);
    }
    return {
      runtimeId: id,
      lines: entry.hosted ? entry.hosted.logsTail(n) : [],
      hosting: entry.hosted ? entry.hosted.status() : null,
      provider: this.summary(entry),
    };
  }

  _onHostedExit(id, ev) {
    const entry = this.entries.get(id);
    if (!entry) return;
    this._logLifecycle(entry, 'hosted-exit', `reason=${ev.reason || 'unknown'} code=${ev.code ?? 'null'}`);
    if (ev.wasStopping) return;
    if (entry.runtimeState === 'connected' || entry.runtimeState === 'connecting') {
      try { this._setObservedState(entry, 'failed'); } catch {}
      entry.runtimeConnected = false;
      entry.lastError = `managed runtime exited unexpectedly (${ev.reason || 'unknown'})`;
      entry.lastErrorAt = new Date().toISOString();
      entry.health = { ok: false, checkedAt: entry.lastErrorAt, error: entry.lastError, latencyMs: null };
      if (this.registry?.markProviderUnavailable) this.registry.markProviderUnavailable(id, entry.lastError);
    }
  }

  async _runtimeModelActionImpl(id, action, model) {
    const entry = this.getEntry(id);
    if (entry.config.kind !== 'local-runtime') {
      throw new ProviderConfigError('NOT_A_LOCAL_RUNTIME', `provider is not a local runtime: ${id}`);
    }
    const adapter = entry.adapter;
    const caps = adapter.getCapabilities().modelManagement || {};
    if (action === 'info') {
      if (!caps.info || typeof adapter.getModelInfo !== 'function') {
        throw new ProviderConfigError('RUNTIME_ACTION_UNSUPPORTED', `runtime ${id} does not support model info`);
      }
      const info = await adapter.getModelInfo(model);
      return { ok: true, action: action, status: this.summary(entry), model, info };
    }
    if (action === 'load') {
      if (!caps.load || typeof adapter.loadModel !== 'function') {
        throw new ProviderConfigError('RUNTIME_ACTION_UNSUPPORTED', `runtime ${id} does not support model load`);
      }
      const result = await adapter.loadModel(model);
      return { ok: true, action: action, status: this.summary(entry), model, result };
    }
    if (action === 'unload') {
      if (!caps.unload || typeof adapter.unloadModel !== 'function') {
        throw new ProviderConfigError('RUNTIME_ACTION_UNSUPPORTED', `runtime ${id} does not support model unload`);
      }
      const result = await adapter.unloadModel(model);
      return { ok: true, action: action, status: this.summary(entry), model, result };
    }
    throw new ProviderConfigError('RUNTIME_ACTION_UNSUPPORTED', `unknown runtime model action: ${action}`);
  }

  async invoke({ providerId, protocol, model, request, signal }) {
    const adapter = this.getAdapter(providerId);
    if (!adapter) {
      throw new ProviderError('provider_not_configured', `provider not configured: ${providerId}`, {
        status: 503, providerId,
      });
    }
    const entry = this.entries.get(providerId);
    if (entry) {
      if (!entry.config.enabled) {
        throw new ProviderError('provider_disabled', `provider is disabled: ${providerId}`, {
          status: 503, providerId,
        });
      }
      if (entry.config.kind === 'local-runtime' && (entry.runtimeState !== 'connected' || !entry.runtimeConnected)) {
        throw new ProviderError('runtime_disconnected', `local runtime ${providerId} is disconnected`, {
          status: 503, providerId,
        });
      }
      if (entry.config.kind === 'cloud-api' && entry.runtimeState !== 'running') {
        throw new ProviderError('provider_stopped', `provider ${providerId} is stopped (${entry.runtimeState})`, {
          status: 503, providerId,
        });
      }
    }
    const startedAt = Date.now();
    const m = entry?.metrics;
    const isStream = Boolean(request && typeof request === 'object' && request.stream === true);
    if (m) {
      m.requests += 1;
      m.activeRequests += 1;
      if (isStream) m.activeStreams += 1;
    }
    try {
      if (entry) await this._enforceNetwork(entry);
      const result = await adapter.invoke({ protocol, model, request, signal });
      if (m) {
        m.totalLatencyMs += Date.now() - startedAt;
        m.lastSuccessAt = new Date().toISOString();
      }
      return result;
    } catch (err) {
      if (m) {
        m.errors += 1;
        if (err?.status === 429 || err?.upstreamStatus === 429 || err?.code === 'provider_rate_limited') m.rateLimited += 1;
        m.lastFailureAt = new Date().toISOString();
        m.totalLatencyMs += Date.now() - startedAt;
      }
      throw err;
    } finally {
      if (m) {
        m.activeRequests = Math.max(0, m.activeRequests - 1);
        if (isStream) m.activeStreams = Math.max(0, m.activeStreams - 1);
      }
    }
  }

  addManualModel(id, input) {
    return this.coordinator.runSync({ resourceType: 'provider', resourceId: id, action: 'add-model' }, () => {
      const entry = this.getEntry(id);
      const modelId = typeof input === 'string' ? input : input?.id;
      if (typeof modelId !== 'string' || !modelId.trim()) {
        throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', 'model id is required');
      }
      const existing = entry.config.manualModels || [];
      if (existing.some((m) => m.id === modelId.trim())) {
        throw new ProviderConfigError('PROVIDER_MODEL_EXISTS', `manual model already exists: ${modelId}`);
      }
      return this.update(id, { manualModels: [...existing, input] });
    });
  }

  removeManualModel(id, rawModelId) {
    return this.coordinator.runSync({ resourceType: 'provider', resourceId: id, action: 'remove-model' }, () => {
      const entry = this.getEntry(id);
      const existing = entry.config.manualModels || [];
      const next = existing.filter((m) => m.id !== rawModelId);
      if (next.length === existing.length) {
        throw new ProviderConfigError('PROVIDER_MODEL_NOT_FOUND', `manual model not found: ${rawModelId}`);
      }
      return this.update(id, { manualModels: next });
    });
  }

  getStatusSummary() {
    const list = this.list();
    const cloud = list.filter((p) => p.kind === 'cloud-api');
    const local = list.filter((p) => p.kind === 'local-runtime');
    return {
      total: list.length,
      cloud: cloud.length,
      local: local.length,
      ok: list.filter((p) => p.status === 'ok').length,
      errors: list.filter((p) => p.status === 'error' || p.status === 'unavailable').length,
      cloudActive: cloud.filter((p) => ['running', 'starting', 'degraded'].includes(p.runtimeState)).length,
      cloudHealthy: cloud.filter((p) => p.healthy).length,
      cloudStopped: cloud.filter((p) => ['stopped', 'disabled'].includes(p.runtimeState)).length,
      cloudFailed: cloud.filter((p) => p.runtimeState === 'failed' || p.circuitState === 'open').length,
      localConnected: local.filter((p) => p.runtimeConnected).length,
      localTotal: local.length,
      disabled: list.filter((p) => !p.enabled).length,
      autoStart: list.filter((p) => p.autoStart).length,
      circuitOpen: list.filter((p) => p.circuitState === 'open' || p.circuitState === 'half_open').length,
      waitingRetry: list.filter((p) => p.nextRetryAt && Date.now() < Date.parse(p.nextRetryAt)).length,
      configErrors: this._configDiagnostics.errors.length,
    };
  }

  async shutdown() {
    await Promise.allSettled([...this.entries.values()].map(async (e) => {
      if (e.hosted?.isOwned()) {
        try { await e.hosted.shutdown(); } catch {}
      }
      try { await e.adapter.shutdown(); } catch {}
    }));
  }

  forceStopSync() {
    for (const e of this.entries.values()) {
      try { e.hosted?.forceStopSync?.(); } catch {}
    }
  }
}
