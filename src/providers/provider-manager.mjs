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

  _loadFile() {
    const data = loadProviderConfigFile(this.configFile);
    for (const raw of data.providers) {
      try {
        const config = normalizeProviderConfig(raw, { reservedIds: this.reservedIds });
        this._installEntry(config);
      } catch (err) {
        this._log(`provider config skipped (${raw?.id || 'unknown'}): ${err.message}`);
      }
    }
  }

  _persist() {
    const providers = [...this.entries.values()].map((e) => e.config);
    saveProviderConfigFile(this.configFile, providers);
  }

  _installEntry(config, { status = 'unknown', connected = null } = {}) {
    const preset = getPreset(config.preset);
    if (!preset) throw new ProviderConfigError('PROVIDER_PRESET_UNKNOWN', `unknown preset: ${config.preset}`);
    const adapter = createAdapter(config, {
      secretStore: this.secretStore,
      preset,
      logger: (line) => this._log(`[provider:${config.id}] ${line}`),
    });
    const previous = this.entries.get(config.id);
    const entry = {
      config,
      preset,
      adapter,
      status: previous?.status || status,
      lastSync: previous?.lastSync || null,
      lastTest: previous?.lastTest || null,
      lastError: previous?.lastError || null,
      health: previous?.health || { ok: null, checkedAt: null, error: null, latencyMs: null },
      runtimeConnected: config.kind === 'local-runtime'
        ? (connected !== null ? connected : (previous?.runtimeConnected ?? false))
        : null,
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

  summary(entry) {
    const { config, preset, adapter } = entry;
    const capabilities = adapter.getCapabilities();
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
      status: entry.status,
      runtimeConnected: entry.runtimeConnected,
      lastSync: entry.lastSync,
      lastTest: entry.lastTest,
      lastError: entry.lastError,
      health: entry.health,
      modelCount: entry.modelCount,
      capabilities,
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
      const err = new ProviderConfigError('PROVIDER_NOT_FOUND', `provider not found: ${id}`);
      throw err;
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
    // Validate referenced secret exists if supplied.
    if (config.auth.secretRef) {
      const resolved = this.secretStore.resolve(config.auth.secretRef, { required: false });
      if (resolved === null) {
        throw new ProviderConfigError('PROVIDER_KEY_MISSING', `secret reference is not configured: ${config.auth.secretRef}`);
      }
    }
    const entry = this._installEntry(config, { status: 'unknown' });
    this._persist();
    this._log(`provider added: ${id} (${config.preset})`);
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
    const updated = this._installEntry(config, { status: entry.status });
    updated.lastSync = entry.lastSync;
    updated.lastTest = entry.lastTest;
    updated.lastError = entry.lastError;
    updated.health = entry.health;
    updated.modelCount = entry.modelCount;
    this._persist();
    this._log(`provider updated: ${id}`);
    return this.summary(updated);
  }

  remove(id) {
    const entry = this.getEntry(id);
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

  async test(id) {
    const entry = this.getEntry(id);
    if (entry.config.kind === 'local-runtime' && entry.runtimeConnected === false) {
      // Allow testing even when currently disconnected; testConnection probes.
    }
    const result = await entry.adapter.testConnection();
    entry.lastTest = new Date().toISOString();
    entry.health = result.ok
      ? { ok: true, checkedAt: entry.lastTest, error: null, latencyMs: result.latencyMs ?? null }
      : { ok: false, checkedAt: entry.lastTest, error: result.error ? `${result.error.code}: ${result.error.message}` : 'test failed', latencyMs: result.latencyMs ?? null };
    if (result.ok) {
      entry.status = entry.config.enabled ? 'ok' : 'disabled';
      entry.lastError = null;
    } else {
      entry.status = 'error';
      entry.lastError = result.error ? `${result.error.code}: ${result.error.message}` : 'test failed';
      if (entry.config.kind === 'local-runtime') entry.runtimeConnected = false;
    }
    this._log(`provider test ${id}: ${result.ok ? 'ok' : 'failed'}`);
    return { ...result, provider: this.summary(entry) };
  }

  async refreshModels(id) {
    const existing = this._refreshPromises.get(id);
    if (existing) return existing;
    const p = (async () => {
      const entry = this.getEntry(id);
      if (!entry.config.enabled) {
        const err = new ProviderConfigError('PROVIDER_DISABLED', `provider is disabled: ${id}`);
        entry.status = 'disabled';
        throw err;
      }
      try {
        const models = await entry.adapter.listModels();
        const now = new Date().toISOString();
        entry.lastSync = now;
        entry.lastError = null;
        entry.status = 'ok';
        entry.modelCount = models.length;
        if (entry.config.kind === 'local-runtime') entry.runtimeConnected = true;
        entry.health = { ok: true, checkedAt: now, error: null, latencyMs: entry.health?.latencyMs ?? null };
        if (this.registry?.syncProvider) {
          this.registry.syncProvider(entry.adapter, models);
        }
        this._log(`provider models refreshed: ${id} count=${models.length}`);
        return { ok: true, providerId: id, modelCount: models.length, provider: this.summary(entry) };
      } catch (err) {
        const code = err?.code || 'provider_refresh_failed';
        const message = redactString(err?.message || String(err));
        entry.status = 'error';
        entry.lastError = `${code}: ${message}`;
        entry.health = { ok: false, checkedAt: new Date().toISOString(), error: entry.lastError, latencyMs: null };
        if (entry.config.kind === 'local-runtime') entry.runtimeConnected = false;
        if (this.registry?.markProviderUnavailable) this.registry.markProviderUnavailable(id, entry.lastError);
        this._log(`provider models refresh failed: ${id} ${code}`);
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
    const entries = [...this.entries.values()].filter((e) => e.config.enabled);
    const results = await Promise.allSettled(entries.map((e) => this.refreshModels(e.config.id)));
    return results.map((r, i) => r.status === 'fulfilled' ? r.value : {
      ok: false,
      providerId: entries[i].config.id,
      error: r.reason?.message || String(r.reason),
      code: r.reason?.code || 'provider_refresh_failed',
    });
  }

  async ensureFresh(ttlMs = 60000) {
    const entries = [...this.entries.values()].filter((e) => e.config.enabled);
    if (!entries.length) return [];
    const stale = entries.some((e) => !e.lastSync || Date.now() - Date.parse(e.lastSync) > ttlMs);
    if (!stale) return [];
    if (Date.now() - this._lastRefreshAttempt < 500) return [];
    return this.refreshAll();
  }

  async connectRuntime(id) {
    const entry = this.getEntry(id);
    if (entry.config.kind !== 'local-runtime') {
      throw new ProviderConfigError('NOT_A_LOCAL_RUNTIME', `provider is not a local runtime: ${id}`);
    }
    const result = await this.test(id);
    if (result.ok) {
      entry.runtimeConnected = true;
      try {
        await this.refreshModels(id);
      } catch {}
    } else {
      entry.runtimeConnected = false;
    }
    return { ...result, provider: this.summary(entry) };
  }

  disconnectRuntime(id) {
    const entry = this.getEntry(id);
    if (entry.config.kind !== 'local-runtime') {
      throw new ProviderConfigError('NOT_A_LOCAL_RUNTIME', `provider is not a local runtime: ${id}`);
    }
    entry.runtimeConnected = false;
    entry.status = 'disconnected';
    if (this.registry?.markProviderUnavailable) this.registry.markProviderUnavailable(id, 'runtime disconnected by administrator');
    return { ok: true, provider: this.summary(entry) };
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
      if (entry.config.kind === 'local-runtime' && entry.runtimeConnected === false) {
        throw new ProviderError('runtime_disconnected', `local runtime ${providerId} is disconnected`, {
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
    return {
      total: list.length,
      cloud: list.filter((p) => p.kind === 'cloud-api').length,
      local: list.filter((p) => p.kind === 'local-runtime').length,
      ok: list.filter((p) => p.status === 'ok').length,
      errors: list.filter((p) => p.status === 'error').length,
    };
  }

  async shutdown() {
    await Promise.allSettled([...this.entries.values()].map((e) => e.adapter.shutdown()));
  }
}
