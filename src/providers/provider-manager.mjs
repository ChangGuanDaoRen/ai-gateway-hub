// Manages cloud providers and local model runtimes: config persistence,
// encrypted secret references, connection tests, model discovery, routing
// adapters and lifecycle. Kernel workers stay owned by WorkerManager and are
// exposed through KernelProvider wrappers.
import fs from 'node:fs';
import path from 'node:path';
import { getPreset, listPresets } from './provider-registry.mjs';
import {
  ProviderConfigError, loadProviderConfigFile, normalizeProviderConfig, saveProviderConfigFile,
} from './provider-config.mjs';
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

export class ProviderManager {
  constructor({ root, config = {}, secretStore, providerSecrets, registry, workers = null, logger = () => {}, reservedIds = [] } = {}) {
    this.root = root || process.cwd();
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
    this._lastRefreshAttempt = 0;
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

  _loadFile() {
    const data = loadProviderConfigFile(this.configFile);
    for (const raw of data.providers) {
      try {
        const config = normalizeProviderConfig(raw, { reservedIds: this.reservedIds });
        this._installEntry(config, { initialLoad: true });
      } catch (err) {
        this._log(`provider config skipped (${raw?.id || 'unknown'}): ${err.message}`);
      }
    }
  }

  _persist() {
    const providers = [...this.entries.values()].map((e) => e.config);
    saveProviderConfigFile(this.configFile, providers);
  }

  _initialRuntimeState(config, explicit) {
    if (!config.enabled) return 'disabled';
    if (explicit) return explicit;
    return config.kind === 'local-runtime' ? 'disconnected' : 'stopped';
  }

  _installEntry(config, {
    initialLoad = false, runtimeState = null, status = null,
  } = {}) {
    const preset = getPreset(config.preset);
    if (!preset) throw new ProviderConfigError('PROVIDER_PRESET_UNKNOWN', `unknown preset: ${config.preset}`);
    const adapter = createAdapter(config, {
      secretStore: this.secretStore,
      preset,
      logger: (line) => this._log(`[provider:${config.id}] ${line}`),
    });
    const previous = this.entries.get(config.id);
    const state = runtimeState || (initialLoad
      ? this._initialRuntimeState(config)
      : (previous?.runtimeState || this._initialRuntimeState(config)));
    let hosted = previous?.hosted || null;
    if (config.kind === 'local-runtime') {
      if (hosted) {
        hosted.config = config;
        hosted.hosting = config.hosting || {};
      } else {
        hosted = new HostedRuntimeProcess(config, {
          root: this.root,
          secretStore: this.secretStore,
          logger: (line) => this._log(`[runtime:${config.id}] ${line}`),
          onExit: (ev) => this._onHostedExit(config.id, ev),
        });
      }
    } else {
      hosted = null;
    }
    const entry = {
      config,
      preset,
      adapter,
      hosted,
      status: status || previous?.status || (config.enabled ? 'ok' : 'disabled'),
      runtimeState: config.enabled ? state : 'disabled',
      runtimeConnected: config.kind === 'local-runtime'
        ? (config.enabled && (runtimeState || previous?.runtimeState || 'disconnected') === 'connected')
        : null,
      lastSync: previous?.lastSync || null,
      lastTest: previous?.lastTest || null,
      lastError: previous?.lastError || null,
      lastErrorAt: previous?.lastErrorAt || null,
      health: previous?.health || { ok: null, checkedAt: null, error: null, latencyMs: null },
      modelCount: previous?.modelCount ?? 0,
    };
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
      ...(config.region !== undefined ? { region: config.region } : {}),
      ...(config.workspaceId !== undefined ? { workspaceId: config.workspaceId } : {}),
      ...(config.billingPlan !== undefined ? { billingPlan: config.billingPlan } : {}),
      ...(config.endpoint !== undefined ? { endpoint: config.endpoint } : {}),
      ...(config.apiVersion !== undefined ? { apiVersion: config.apiVersion } : {}),
      ...(config.deployment !== undefined ? { deployment: config.deployment } : {}),
      status: this._effectiveStatus(entry),
      lastSync: entry.lastSync,
      lastModelSync: entry.lastSync,
      lastTest: entry.lastTest,
      lastError: entry.lastError,
      lastErrorAt: entry.lastErrorAt,
      health: { ...entry.health, ok: entry.health?.ok ?? null },
      modelCount: entry.modelCount,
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

  create(input) {
    const { apiKey, clearApiKey, cleaned } = this._extractApiKey(input);
    const rawId = String(cleaned?.id || '').trim();
    if (rawId && this.entries.has(rawId)) {
      throw new ProviderConfigError('PROVIDER_ALREADY_EXISTS', `provider already exists: ${rawId}`);
    }
    const id = rawId || this._generateId(cleaned?.preset);
    const config = normalizeProviderConfig({ ...cleaned, id }, { reservedIds: this.reservedIds });
    if (apiKey) this._storeApiKey(id, apiKey, config);
    if (clearApiKey) config.auth.secretRef = null;
    if (config.auth.secretRef) {
      const resolved = this.secretStore.resolve(config.auth.secretRef, { required: false });
      if (resolved === null) {
        throw new ProviderConfigError('PROVIDER_KEY_MISSING', `secret reference is not configured: ${config.auth.secretRef}`);
      }
    }
    // Explicit admin creation of an enabled cloud provider makes it logically
    // running immediately; local runtimes still require connect. Gateway boot
    // only auto-starts entries with autoStart=true.
    const runtimeState = config.enabled
      ? (config.kind === 'local-runtime' ? 'disconnected' : 'running')
      : 'disabled';
    const entry = this._installEntry(config, { runtimeState });
    this._persist();
    this._logLifecycle(entry, 'created', `preset=${config.preset}`);
    return this.summary(entry);
  }

  update(id, input) {
    const entry = this.getEntry(id);
    const { apiKey, clearApiKey, cleaned } = this._extractApiKey(input);
    const config = normalizeProviderConfig({ ...cleaned, id }, {
      existing: entry.config,
      reservedIds: this.reservedIds,
    });
    if (apiKey) this._storeApiKey(id, apiKey, config);
    if (clearApiKey) {
      this.providerSecrets.delete(this._secretNameFor(id));
      config.auth.secretRef = null;
    }
    if (config.auth.secretRef) {
      const resolved = this.secretStore.resolve(config.auth.secretRef, { required: false });
      if (resolved === null) {
        throw new ProviderConfigError('PROVIDER_KEY_MISSING', `secret reference is not configured: ${config.auth.secretRef}`);
      }
    }
    let nextState = entry.runtimeState;
    if (!config.enabled) nextState = 'disabled';
    else if (!entry.config.enabled) {
      nextState = config.kind === 'local-runtime' ? 'disconnected' : 'running';
    } else if (config.kind === 'local-runtime' && config.baseUrl !== entry.config.baseUrl) {
      nextState = entry.runtimeState === 'connected' ? 'disconnected' : entry.runtimeState;
    }
    const updated = this._installEntry(config, { runtimeState: nextState });
    updated.lastSync = entry.lastSync;
    updated.lastTest = entry.lastTest;
    updated.lastError = entry.lastError;
    updated.lastErrorAt = entry.lastErrorAt;
    updated.health = entry.health;
    updated.modelCount = entry.modelCount;
    if (config.kind === 'local-runtime') updated.runtimeConnected = nextState === 'connected';
    if (!config.enabled && this.registry?.markProviderUnavailable) {
      this.registry.markProviderUnavailable(id, 'provider disabled');
    }
    this._persist();
    this._logLifecycle(updated, 'updated');
    return this.summary(updated);
  }

  async remove(id) {
    const entry = this.getEntry(id);
    if (entry.hosted?.isOwned()) {
      try { await entry.hosted.stop(); } catch (err) { this._log(`provider remove hosted stop failed: ${id} ${err.message}`); }
    }
    const secretRef = entry.config.auth?.secretRef;
    this.entries.delete(id);
    this._kernelProviders.delete(id);
    if (secretRef && secretRef === `vault:${this._secretNameFor(id)}`) {
      try { this.providerSecrets.delete(this._secretNameFor(id)); } catch {}
    }
    if (this.registry?.removeProvider) this.registry.removeProvider(id);
    this._persist();
    this._log(`provider removed: ${id}`);
    return { ok: true, id };
  }

  _generateId(presetId) {
    const base = String(presetId || 'provider').replace(/[^a-z0-9-]/g, '-').toLowerCase() || 'provider';
    for (let i = 1; i < 10000; i += 1) {
      const id = i === 1 ? `${base}-main` : `${base}-${i}`;
      if (!this.entries.has(id) && !this.reservedIds.includes(id)) return id;
    }
    throw new ProviderConfigError('PROVIDER_ID_CONFLICT', 'could not allocate a provider id');
  }

  async setAutoStart(id, autoStart) {
    const entry = this.getEntry(id);
    entry.config.autoStart = Boolean(autoStart);
    this._persist();
    this._logLifecycle(entry, 'autoStart', `value=${entry.config.autoStart}`);
    return this.summary(entry);
  }

  async setEnabled(id, enabled) {
    const entry = this.getEntry(id);
    const next = Boolean(enabled);
    if (entry.config.enabled === next) return this.summary(entry);
    entry.config.enabled = next;
    if (!next) {
      if (entry.hosted?.isOwned()) {
        try { await entry.hosted.stop(); } catch (err) { this._log(`disable hosted stop failed: ${id} ${err.message}`); }
      }
      entry.runtimeState = 'disabled';
      entry.runtimeConnected = entry.config.kind === 'local-runtime' ? false : null;
      if (this.registry?.markProviderUnavailable) this.registry.markProviderUnavailable(id, 'provider disabled');
    } else if (entry.config.kind === 'local-runtime') {
      entry.runtimeState = 'disconnected';
      entry.runtimeConnected = false;
    } else {
      entry.runtimeState = 'running';
    }
    this._persist();
    this._logLifecycle(entry, next ? 'enabled' : 'disabled');
    if (next && entry.config.kind === 'cloud-api') {
      try { await this.refreshModels(id); } catch {}
    }
    return this.summary(entry);
  }

  async test(id) {
    const entry = this.getEntry(id);
    const startedAt = Date.now();
    const result = await entry.adapter.testConnection();
    const now = new Date().toISOString();
    entry.lastTest = now;
    entry.health = result.ok
      ? { ok: true, checkedAt: now, error: null, latencyMs: result.latencyMs ?? null }
      : { ok: false, checkedAt: now, error: result.error ? `${result.error.code}: ${result.error.message}` : 'test failed', latencyMs: result.latencyMs ?? null };
    if (result.ok) {
      entry.lastError = null;
      entry.lastErrorAt = null;
      if (entry.config.enabled && entry.config.kind === 'cloud-api' && entry.runtimeState === 'stopped') {
        // test does not start a stopped provider
      }
    } else {
      entry.lastError = result.error ? `${result.error.code}: ${result.error.message}` : 'test failed';
      entry.lastErrorAt = now;
      if (entry.config.kind === 'local-runtime' && entry.runtimeState !== 'connected') {
        entry.runtimeState = 'failed';
        entry.runtimeConnected = false;
      }
    }
    this._logLifecycle(entry, 'test', `ok=${Boolean(result.ok)} ms=${Date.now() - startedAt}`);
    return { ...result, provider: this.summary(entry) };
  }

  _activeForRefresh(entry) {
    if (!entry.config.enabled) return false;
    if (entry.config.kind === 'local-runtime') {
      return entry.runtimeConnected === true && entry.runtimeState === 'connected';
    }
    return ['running', 'starting', 'degraded', 'failed'].includes(entry.runtimeState);
  }

  async start(id) {
    const entry = this.getEntry(id);
    if (entry.config.kind === 'local-runtime') return this.connectRuntime(id);
    if (!entry.config.enabled) {
      throw new ProviderConfigError('PROVIDER_DISABLED', `provider is disabled: ${id}`);
    }
    if (entry.runtimeState === 'starting') {
      return { ok: true, provider: this.summary(entry) };
    }
    entry.runtimeState = 'starting';
    entry.lastError = null;
    entry.lastErrorAt = null;
    this._logLifecycle(entry, 'start');
    try {
      const result = await this.refreshModels(id);
      if (entry.runtimeState === 'starting') entry.runtimeState = 'running';
      this._logLifecycle(entry, 'start', 'ok=true');
      return { ...result, ok: true, provider: this.summary(entry) };
    } catch (err) {
      entry.runtimeState = 'failed';
      entry.lastError = `${err.code || 'provider_start_failed'}: ${redactString(err.message || String(err))}`;
      entry.lastErrorAt = new Date().toISOString();
      if (this.registry?.markProviderUnavailable) this.registry.markProviderUnavailable(id, entry.lastError);
      this._logLifecycle(entry, 'start', `ok=false`);
      return {
        ok: false,
        error: { code: err.code || 'provider_start_failed', status: err.status ?? 502, message: redactString(err.message || String(err)) },
        provider: this.summary(entry),
      };
    }
  }

  async stop(id) {
    const entry = this.getEntry(id);
    if (entry.config.kind === 'local-runtime') {
      return this.disconnectRuntime(id, { stopHosted: true });
    }
    entry.runtimeState = entry.config.enabled ? 'stopped' : 'disabled';
    if (this.registry?.markProviderUnavailable) {
      this.registry.markProviderUnavailable(id, entry.config.enabled ? 'provider stopped' : 'provider disabled');
    }
    this._logLifecycle(entry, 'stop');
    return { ok: true, provider: this.summary(entry) };
  }

  async refreshModels(id) {
    const existing = this._refreshPromises.get(id);
    if (existing) return existing;
    const p = (async () => {
      const entry = this.getEntry(id);
      if (!entry.config.enabled) {
        entry.runtimeState = 'disabled';
        const err = new ProviderConfigError('PROVIDER_DISABLED', `provider is disabled: ${id}`);
        throw err;
      }
      if (entry.config.kind === 'cloud-api' && entry.runtimeState === 'stopped') {
        throw new ProviderError('provider_stopped', `provider ${id} is stopped`, { status: 503, providerId: id });
      }
      if (entry.config.kind === 'local-runtime' && !(entry.runtimeState === 'connected' || entry.runtimeState === 'connecting') && !entry.runtimeConnected) {
        throw new ProviderError('runtime_disconnected', `local runtime ${id} is disconnected`, { status: 503, providerId: id });
      }
      const startedAt = Date.now();
      try {
        const models = await entry.adapter.listModels();
        const now = new Date().toISOString();
        entry.lastSync = now;
        entry.lastError = null;
        entry.lastErrorAt = null;
        entry.modelCount = models.length;
        if (entry.config.kind === 'local-runtime') {
          entry.runtimeConnected = true;
          if (['connecting', 'failed', 'disconnected'].includes(entry.runtimeState)) entry.runtimeState = 'connected';
        } else if (['starting', 'failed', 'stopped'].includes(entry.runtimeState)) {
          entry.runtimeState = 'running';
        }
        entry.health = { ok: true, checkedAt: now, error: null, latencyMs: Date.now() - startedAt };
        if (this.registry?.syncProvider) {
          this.registry.syncProvider(entry.adapter, models);
        }
        this._logLifecycle(entry, 'refresh-models', `count=${models.length} ms=${Date.now() - startedAt}`);
        return { ok: true, providerId: id, modelCount: models.length, provider: this.summary(entry) };
      } catch (err) {
        const code = err?.code || 'provider_refresh_failed';
        const message = redactString(err?.message || String(err));
        entry.lastError = `${code}: ${message}`;
        entry.lastErrorAt = new Date().toISOString();
        entry.health = { ok: false, checkedAt: entry.lastErrorAt, error: entry.lastError, latencyMs: null };
        if (entry.config.kind === 'local-runtime') {
          entry.runtimeConnected = false;
          if (!['disabled', 'stopped'].includes(entry.runtimeState)) entry.runtimeState = 'failed';
        } else if (entry.runtimeState === 'starting') {
          entry.runtimeState = 'failed';
        }
        if (this.registry?.markProviderUnavailable) this.registry.markProviderUnavailable(id, entry.lastError);
        this._logLifecycle(entry, 'refresh-models', `ok=false code=${code} ms=${Date.now() - startedAt}`);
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
    const entries = [...this.entries.values()].filter((e) => this._activeForRefresh(e));
    const results = await Promise.allSettled(entries.map((e) => this.refreshModels(e.config.id)));
    return results.map((r, i) => r.status === 'fulfilled' ? r.value : {
      ok: false,
      providerId: entries[i].config.id,
      error: r.reason?.message || String(r.reason),
      code: r.reason?.code || 'provider_refresh_failed',
    });
  }

  async ensureFresh(ttlMs = 60000) {
    const entries = [...this.entries.values()].filter((e) => this._activeForRefresh(e));
    if (!entries.length) return [];
    const stale = entries.some((e) => !e.lastSync || Date.now() - Date.parse(e.lastSync) > ttlMs);
    if (!stale) return [];
    if (Date.now() - this._lastRefreshAttempt < 500) return [];
    const results = await Promise.allSettled(entries.map((e) => this.refreshModels(e.config.id)));
    return results.map((r) => r.status === 'fulfilled' ? r.value : { ok: false, error: r.reason?.message || String(r.reason) });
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

  async connectRuntime(id) {
    const entry = this.getEntry(id);
    if (entry.config.kind !== 'local-runtime') {
      throw new ProviderConfigError('NOT_A_LOCAL_RUNTIME', `provider is not a local runtime: ${id}`);
    }
    if (!entry.config.enabled) {
      throw new ProviderConfigError('PROVIDER_DISABLED', `runtime is disabled: ${id}`);
    }
    if (entry.runtimeState === 'connected' && entry.runtimeConnected) {
      return { ok: true, tested: true, provider: this.summary(entry) };
    }
    entry.runtimeState = 'connecting';
    entry.runtimeConnected = false;
    entry.lastError = null;
    entry.lastErrorAt = null;
    this._logLifecycle(entry, 'connect');
    let result;
    try {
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
      entry.runtimeState = 'failed';
      entry.runtimeConnected = false;
      entry.lastError = `${code}: ${message}`;
      entry.lastErrorAt = new Date().toISOString();
      entry.lastTest = entry.lastErrorAt;
      entry.health = { ok: false, checkedAt: entry.lastErrorAt, error: entry.lastError, latencyMs: null };
      if (this.registry?.markProviderUnavailable) this.registry.markProviderUnavailable(id, entry.lastError);
      this._logLifecycle(entry, 'connect', `ok=false code=${code}`);
      return {
        ok: false,
        tested: true,
        error: { code, status: err?.status ?? 502, message },
        provider: this.summary(entry),
      };
    }
    if (!result || !result.ok) {
      const code = result?.error?.code || 'runtime_connect_failed';
      const message = redactString(result?.error?.message || 'runtime connection test failed');
      entry.runtimeState = 'failed';
      entry.runtimeConnected = false;
      entry.lastError = `${code}: ${message}`;
      entry.lastErrorAt = new Date().toISOString();
      entry.lastTest = entry.lastErrorAt;
      entry.health = { ok: false, checkedAt: entry.lastErrorAt, error: entry.lastError, latencyMs: result?.latencyMs ?? null };
      if (this.registry?.markProviderUnavailable) this.registry.markProviderUnavailable(id, entry.lastError);
      this._logLifecycle(entry, 'connect', `ok=false code=${code}`);
      return {
        ...(result || {}),
        ok: false,
        tested: true,
        error: { code, status: result?.error?.status ?? 502, message },
        provider: this.summary(entry),
      };
    }
    const now = new Date().toISOString();
    entry.lastTest = now;
    entry.runtimeState = 'connected';
    entry.runtimeConnected = true;
    entry.health = { ok: true, checkedAt: now, error: null, latencyMs: result.latencyMs ?? null };
    entry.lastError = null;
    entry.lastErrorAt = null;
    this._logLifecycle(entry, 'connect', `ok=true ms=${result.latencyMs ?? 0}`);
    try {
      await this.refreshModels(id);
    } catch (err) {
      this._logLifecycle(entry, 'connect-refresh', `ok=false code=${err.code || 'error'}`);
    }
    return { ...result, ok: true, provider: this.summary(entry) };
  }

  async disconnectRuntime(id, { stopHosted = false } = {}) {
    const entry = this.getEntry(id);
    if (entry.config.kind !== 'local-runtime') {
      throw new ProviderConfigError('NOT_A_LOCAL_RUNTIME', `provider is not a local runtime: ${id}`);
    }
    if (stopHosted && entry.hosted?.isOwned()) {
      const result = await entry.hosted.stop();
      if (!result.ok) {
        throw new ProviderError('RUNTIME_STOP_FAILED',
          `failed to stop managed runtime ${id}: ${result.reason || 'unknown'}`, { status: 409, providerId: id });
      }
    }
    entry.runtimeState = entry.config.enabled ? 'disconnected' : 'disabled';
    entry.runtimeConnected = false;
    if (this.registry?.markProviderUnavailable) {
      this.registry.markProviderUnavailable(id, entry.config.enabled ? 'runtime disconnected by administrator' : 'provider disabled');
    }
    this._logLifecycle(entry, 'disconnect', `stopHosted=${Boolean(stopHosted)}`);
    return { ok: true, provider: this.summary(entry) };
  }

  async startHosted(id) {
    const entry = this.getEntry(id);
    if (entry.config.kind !== 'local-runtime') {
      throw new ProviderConfigError('NOT_A_LOCAL_RUNTIME', `provider is not a local runtime: ${id}`);
    }
    if (!entry.config.hosting?.enabled) {
      throw new ProviderConfigError('RUNTIME_HOSTING_DISABLED', `runtime ${id} has no managed process host configuration`);
    }
    if (!entry.config.enabled) throw new ProviderConfigError('PROVIDER_DISABLED', `runtime is disabled: ${id}`);
    return this.connectRuntime(id);
  }

  async stopHosted(id) {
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
    entry.runtimeState = entry.config.enabled ? 'disconnected' : 'disabled';
    entry.runtimeConnected = false;
    if (this.registry?.markProviderUnavailable) {
      this.registry.markProviderUnavailable(id, 'managed runtime stopped by administrator');
    }
    this._logLifecycle(entry, 'stop-hosted');
    return { ok: true, stopped: result, provider: this.summary(entry) };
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
      entry.runtimeState = 'failed';
      entry.runtimeConnected = false;
      entry.lastError = `managed runtime exited unexpectedly (${ev.reason || 'unknown'})`;
      entry.lastErrorAt = new Date().toISOString();
      entry.health = { ok: false, checkedAt: entry.lastErrorAt, error: entry.lastError, latencyMs: null };
      if (this.registry?.markProviderUnavailable) this.registry.markProviderUnavailable(id, entry.lastError);
    }
  }

  async runtimeModelAction(id, action, model) {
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
      return { ok: true, model, info: await adapter.getModelInfo(model) };
    }
    if (action === 'load') {
      if (!caps.load || typeof adapter.loadModel !== 'function') {
        throw new ProviderConfigError('RUNTIME_ACTION_UNSUPPORTED', `runtime ${id} does not support model load`);
      }
      return { ok: true, model, result: await adapter.loadModel(model) };
    }
    if (action === 'unload') {
      if (!caps.unload || typeof adapter.unloadModel !== 'function') {
        throw new ProviderConfigError('RUNTIME_ACTION_UNSUPPORTED', `runtime ${id} does not support model unload`);
      }
      return { ok: true, model, result: await adapter.unloadModel(model) };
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
    return adapter.invoke({ protocol, model, request, signal });
  }

  addManualModel(id, input) {
    const entry = this.getEntry(id);
    const modelId = typeof input === 'string' ? input : input?.id;
    if (typeof modelId !== 'string' || !modelId.trim()) {
      throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', 'model id is required');
    }
    const existing = entry.config.manualModels || [];
    if (existing.some((m) => m.id === modelId.trim())) {
      throw new ProviderConfigError('PROVIDER_MODEL_EXISTS', `manual model already exists: ${modelId}`);
    }
    const updated = this.update(id, { manualModels: [...existing, input] });
    return updated;
  }

  removeManualModel(id, rawModelId) {
    const entry = this.getEntry(id);
    const existing = entry.config.manualModels || [];
    const next = existing.filter((m) => m.id !== rawModelId);
    if (next.length === existing.length) {
      throw new ProviderConfigError('PROVIDER_MODEL_NOT_FOUND', `manual model not found: ${rawModelId}`);
    }
    return this.update(id, { manualModels: next });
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
      errors: list.filter((p) => p.status === 'error').length,
      cloudActive: cloud.filter((p) => ['running', 'starting'].includes(p.runtimeState)).length,
      cloudHealthy: cloud.filter((p) => p.healthy).length,
      cloudStopped: cloud.filter((p) => ['stopped', 'disabled'].includes(p.runtimeState)).length,
      localConnected: local.filter((p) => p.runtimeConnected).length,
      localTotal: local.length,
      disabled: list.filter((p) => !p.enabled).length,
      autoStart: list.filter((p) => p.autoStart).length,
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
