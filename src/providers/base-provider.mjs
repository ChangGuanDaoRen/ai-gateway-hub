// Common provider interface for cloud APIs, local runtimes and kernel workers.
import { getPreset } from './provider-registry.mjs';
import { ProviderError } from './http-client.mjs';
import { normalizeProtocols } from '../routing/protocol-capabilities.mjs';

export function normalizeCapabilities(input) {
  const capabilities = { reasoning: 'unknown', vision: 'unknown', tools: 'unknown' };
  if (input && typeof input === 'object') {
    for (const key of ['reasoning', 'vision', 'tools']) {
      const v = input[key];
      if (typeof v === 'boolean') capabilities[key] = v;
    }
  }
  return capabilities;
}

export function normalizeProviderModel(raw, {
  providerId,
  protocols,
  metadataSource = 'provider-api',
  vendor = null,
  providerType = null,
} = {}) {
  if (!raw) return null;
  const item = typeof raw === 'string' ? { id: raw } : raw;
  if (!item || typeof item !== 'object') return null;
  const rawId = item.id ?? item.model ?? item.name;
  if (typeof rawId !== 'string' || !rawId.trim()) return null;
  const id = rawId.trim();
  return {
    providerId,
    providerType: providerType || null,
    vendor: vendor || null,
    rawModelId: id,
    publicModelId: `${providerId}/${id}`,
    protocols: normalizeProtocols(item.protocols || protocols || []),
    capabilities: normalizeCapabilities(item.capabilities),
    enabled: true,
    status: 'available',
    stale: false,
    lastSeen: new Date().toISOString(),
    metadataSource: item.metadataSource || metadataSource,
    ownedBy: typeof item.owned_by === 'string' ? item.owned_by : providerId,
  };
}

export class BaseProvider {
  constructor(config, { preset = null, secretStore = null, logger = () => {} } = {}) {
    this.config = config;
    this.preset = preset || getPreset(config.preset) || {};
    this.secretStore = secretStore;
    this.logger = logger;
    this.id = config.id;
    this.kind = config.kind;
    this.providerType = config.kind;
    this.displayName = config.displayName || this.preset.displayName || config.id;
    this.vendor = config.vendor || this.preset.vendor || 'custom';
    this._lastHealth = { ok: null, checkedAt: null, error: null, latencyMs: null };
  }

  getCapabilities() {
    return {
      protocols: [...(this.config.protocols || this.preset.protocols || [])],
      modelDiscovery: { ...(this.config.modelDiscovery || this.preset.modelDiscovery || { mode: 'api' }) },
      modelManagement: { list: true, info: false, load: false, unload: false, download: false },
      providerType: this.providerType,
      vendor: this.vendor,
    };
  }

  resolveSecret() {
    const auth = this.config.auth || {};
    if (!auth.secretRef) return null;
    try {
      const value = this.secretStore?.resolve(auth.secretRef, { required: true });
      return value || null;
    } catch (err) {
      throw new ProviderError('provider_key_missing', `provider ${this.id} credential is not configured or unreadable`, {
        status: 503, providerId: this.id,
      });
    }
  }

  authHeaders({ required = true } = {}) {
    const auth = this.config.auth || { type: 'none' };
    const headers = { ...(this.config.extraHeaders || {}) };
    const type = auth.type || 'none';
    if (type === 'none') return headers;
    let secret = null;
    try {
      secret = this.resolveSecret();
    } catch (err) {
      if (required) throw err;
      return headers;
    }
    if (!secret) {
      if (required) {
        throw new ProviderError('provider_key_missing', `provider ${this.id} API key is not configured`, {
          status: 503, providerId: this.id,
        });
      }
      return headers;
    }
    const headerName = String(auth.headerName || (type === 'bearer' ? 'Authorization' : type)).trim();
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(headerName)) {
      throw new ProviderError('provider_auth_config_invalid', `provider ${this.id} has invalid auth header name`, {
        status: 500, providerId: this.id,
      });
    }
    if (type === 'bearer') headers[headerName] = `Bearer ${secret}`;
    else headers[headerName] = secret;
    return headers;
  }

  hasCredential() {
    try {
      return Boolean(this.resolveSecret());
    } catch {
      return false;
    }
  }

  mergeManualModels(discovered = [], { protocols = this.config.protocols || [] } = {}) {
    const out = [];
    const seen = new Set();
    for (const item of discovered) {
      const rec = normalizeProviderModel(item, {
        providerId: this.id,
        protocols,
        metadataSource: item?.metadataSource || 'provider-api',
        vendor: this.vendor,
        providerType: this.providerType,
      });
      if (!rec || seen.has(rec.rawModelId)) continue;
      seen.add(rec.rawModelId);
      out.push(rec);
    }
    for (const item of this.config.manualModels || []) {
      const rec = normalizeProviderModel(item, {
        providerId: this.id,
        protocols: item.protocols || protocols,
        metadataSource: 'manual',
        vendor: this.vendor,
        providerType: this.providerType,
      });
      if (!rec || seen.has(rec.rawModelId)) continue;
      seen.add(rec.rawModelId);
      out.push(rec);
    }
    return out;
  }

  _recordHealth(ok, { error = null, latencyMs = null } = {}) {
    this._lastHealth = {
      ok: Boolean(ok),
      checkedAt: new Date().toISOString(),
      error: error ? String(error) : null,
      latencyMs,
    };
    return { ...this._lastHealth };
  }

  async getHealth() {
    return { ...this._lastHealth };
  }

  async testConnection() {
    const started = Date.now();
    try {
      const models = await this.listModels({ forTest: true });
      const latencyMs = Date.now() - started;
      this._recordHealth(true, { latencyMs });
      return {
        ok: true,
        tested: true,
        latencyMs,
        modelCount: models.length,
        metadataSource: models[0]?.metadataSource || null,
      };
    } catch (err) {
      const latencyMs = Date.now() - started;
      const code = err?.code || 'provider_test_failed';
      const message = err?.message || String(err);
      this._recordHealth(false, { error: `${code}: ${message}`, latencyMs });
      return {
        ok: false,
        tested: true,
        latencyMs,
        error: { code, status: err?.status ?? 502, message },
      };
    }
  }

  async listModels() {
    throw new ProviderError('provider_not_implemented', `provider ${this.id} does not implement listModels`, {
      status: 501, providerId: this.id,
    });
  }

  async invoke() {
    throw new ProviderError('provider_not_implemented', `provider ${this.id} does not implement invoke`, {
      status: 501, providerId: this.id,
    });
  }

  async shutdown() {}
}
