// Namespaced model registry. Raw model IDs may contain '/', so parsing is by
// explicit provider + rawModelId mapping, never split('/') on the public ID.
// Supports kernel workers, cloud API providers and local model runtimes.
import fs from 'node:fs';
import path from 'node:path';
import { normalizeProtocols } from './protocol-capabilities.mjs';
import { atomicWriteJsonFile } from '../security/atomic-file.mjs';

function normalizeCapabilities(input) {
  const capabilities = { reasoning: 'unknown', vision: 'unknown', tools: 'unknown' };
  if (input && typeof input === 'object') {
    for (const key of ['reasoning', 'vision', 'tools']) {
      const v = input[key];
      if (typeof v === 'boolean') capabilities[key] = v;
    }
  }
  return capabilities;
}

export class ModelRegistry {
  constructor({ root, cacheFile = 'data/models.json', logger = () => {} } = {}) {
    this.root = root;
    this.cacheFile = path.resolve(root, cacheFile);
    this.logger = logger;
    this.models = new Map();
    this.providers = new Map();
    this.epochs = new Map();
    this.updatedAt = null;
    this._loadCache();
  }

  _loadCache() {
    try {
      if (!fs.existsSync(this.cacheFile)) return;
      const parsed = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8'));
      if (!parsed || typeof parsed !== 'object') return;
      this.updatedAt = parsed.updatedAt || null;
      for (const rec of Array.isArray(parsed.models) ? parsed.models : []) {
        if (!rec || !rec.publicModelId || !rec.providerId || !rec.rawModelId) continue;
        this.models.set(rec.publicModelId, {
          ...rec,
          providerType: rec.providerType || 'kernel-worker',
          vendor: rec.vendor || 'kernel',
          protocols: normalizeProtocols(rec.protocols || []),
          capabilities: normalizeCapabilities(rec.capabilities),
          metadataSource: rec.metadataSource || 'upstream',
          alias: rec.alias || null,
          status: 'stale',
          stale: true,
          available: false,
        });
      }
      for (const p of Array.isArray(parsed.providers) ? parsed.providers : []) {
        if (p && p.providerId) {
          this.providers.set(p.providerId, {
            ...p,
            providerType: p.providerType || 'kernel-worker',
            vendor: p.vendor || 'kernel',
            status: 'stale',
          });
        }
      }
    } catch (err) {
      this.logger(`model cache load failed: ${err.message}`);
    }
  }

  providerEpoch(providerId) {
    return this.epochs.get(providerId) || 0;
  }

  advanceEpoch(providerId) {
    const next = (this.epochs.get(providerId) || 0) + 1;
    this.epochs.set(providerId, next);
    return next;
  }

  _persist() {
    try {
      const payload = {
        version: 2,
        updatedAt: this.updatedAt,
        providers: [...this.providers.values()],
        models: [...this.models.values()],
      };
      atomicWriteJsonFile(this.cacheFile, payload, {
        mode: 0o600,
        backup: true,
        backupLabel: 'bak',
        validate: (parsed) => {
          if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.models)) {
            throw new Error('model cache payload invalid');
          }
        },
      });
    } catch (err) {
      this.logger(`model cache persist failed: ${err.message}`);
    }
  }

  _syncProviderModels(provider, rawModels, {
    providerType = 'cloud-api',
    vendor = null,
    displayName = null,
    protocols = [],
    metadataSource = 'provider-api',
    ownedBy = null,
  } = {}) {
    const providerId = provider.id;
    const adapterProtocols = normalizeProtocols(protocols);
    const now = new Date().toISOString();
    const next = new Map();
    for (const raw of rawModels || []) {
      if (!raw) continue;
      let rec = null;
      if (typeof raw === 'object' && raw.publicModelId && raw.providerId === providerId && raw.rawModelId) {
        const prev = this.models.get(raw.publicModelId);
        rec = {
          providerId,
          providerType: raw.providerType || providerType,
          vendor: raw.vendor || vendor,
          rawModelId: raw.rawModelId,
          publicModelId: raw.publicModelId,
          protocols: normalizeProtocols(raw.protocols || adapterProtocols),
          capabilities: normalizeCapabilities(raw.capabilities),
          enabled: prev ? prev.enabled !== false : true,
          alias: prev?.alias || raw.alias || null,
          status: 'available',
          stale: false,
          available: true,
          lastSeen: now,
          metadataSource: raw.metadataSource || metadataSource,
          ownedBy: raw.ownedBy || ownedBy || providerId,
        };
      } else {
        if (typeof raw !== 'object') {
          if (typeof raw !== 'string') continue;
        }
        const rawId = typeof raw === 'string' ? raw : (raw.id ?? raw.model ?? raw.name);
        if (typeof rawId !== 'string' || !rawId.trim()) continue;
        const id = rawId.trim();
        const publicModelId = `${providerId}/${id}`;
        const prev = this.models.get(publicModelId);
        rec = {
          providerId,
          providerType,
          vendor,
          rawModelId: id,
          publicModelId,
          protocols: normalizeProtocols(raw.protocols || adapterProtocols),
          capabilities: normalizeCapabilities(raw.capabilities),
          enabled: prev ? prev.enabled !== false : true,
          alias: prev?.alias || raw.alias || null,
          status: 'available',
          stale: false,
          available: true,
          lastSeen: now,
          metadataSource: raw.metadataSource || metadataSource,
          ownedBy: typeof raw.owned_by === 'string' ? raw.owned_by : (ownedBy || providerId),
        };
      }
      next.set(rec.publicModelId, rec);
    }
    // Build the next full map and commit atomically so a sync never leaves a
    // partially-replaced provider list visible.
    const nextModels = new Map(this.models);
    for (const [key, rec] of [...nextModels.entries()]) {
      if (rec.providerId === providerId) nextModels.delete(key);
    }
    for (const [key, rec] of next) nextModels.set(key, rec);
    const nextProviders = new Map(this.providers);
    nextProviders.set(providerId, {
      providerId,
      providerType,
      vendor,
      displayName: displayName || provider.displayName || providerId,
      status: 'ok',
      modelCount: next.size,
      lastSync: now,
      lastError: null,
    });
    this.models = nextModels;
    this.providers = nextProviders;
    this.updatedAt = now;
    if (provider && typeof provider.setModelCount === 'function') {
      provider.setModelCount(next.size, null);
    }
    this._persist();
    return { providerId, modelCount: next.size, models: [...next.values()] };
  }

  _staleResult(providerId, reason = 'stale_epoch') {
    return { providerId, stale: true, reason, modelCount: 0 };
  }

  async syncProvider(provider, rawModels, { epoch = null, fence = null } = {}) {
    const providerId = provider.id;
    if (fence && !fence()) return this._staleResult(providerId, 'fence_rejected');
    if (epoch !== null && epoch !== undefined && epoch !== this.providerEpoch(providerId)) {
      return this._staleResult(providerId, 'epoch_mismatch');
    }
    const caps = typeof provider.getCapabilities === 'function' ? provider.getCapabilities() : {};
    const protocols = caps.protocols || provider.config?.protocols || provider.protocols || [];
    return this._syncProviderModels(provider, rawModels, {
      providerType: provider.providerType || provider.kind || 'cloud-api',
      vendor: provider.vendor || provider.config?.vendor || null,
      displayName: provider.displayName || provider.config?.displayName || providerId,
      protocols,
      metadataSource: 'provider-api',
    });
  }

  async syncWorker(worker, { epoch = null, fence = null } = {}) {
    const providerId = worker.id;
    const adapterProtocols = normalizeProtocols(worker.status().protocols || worker.adapter.apiProtocols || []);
    if (!worker.status || worker.status().process !== 'running') {
      return this.markProviderUnavailable(providerId, 'worker is not running', { epoch, fence });
    }
    if (fence && !fence()) return this._staleResult(providerId, 'fence_rejected');
    if (epoch !== null && epoch !== undefined && epoch !== this.providerEpoch(providerId)) {
      return this._staleResult(providerId, 'epoch_mismatch');
    }
    try {
      const rawModels = await worker.listModels();
      if (fence && !fence()) return this._staleResult(providerId, 'fence_rejected');
      if (epoch !== null && epoch !== undefined && epoch !== this.providerEpoch(providerId)) {
        return this._staleResult(providerId, 'epoch_mismatch');
      }
      const result = this._syncProviderModels(worker, rawModels, {
        providerType: 'kernel-worker',
        vendor: 'kernel',
        displayName: worker.displayName || providerId,
        protocols: adapterProtocols,
        metadataSource: 'upstream',
        ownedBy: providerId,
      });
      worker.setModelCount(result.modelCount, null);
      return result;
    } catch (err) {
      return this.markProviderUnavailable(providerId, err.message, { epoch, fence });
    }
  }

  markProviderUnavailable(providerId, error, { epoch = null, fence = null } = {}) {
    if (fence && !fence()) return this._staleResult(providerId, 'fence_rejected');
    if (epoch !== null && epoch !== undefined && epoch !== this.providerEpoch(providerId)) {
      return this._staleResult(providerId, 'epoch_mismatch');
    }
    const now = new Date().toISOString();
    let count = 0;
    for (const rec of this.models.values()) {
      if (rec.providerId !== providerId) continue;
      rec.status = 'stale';
      rec.stale = true;
      rec.available = false;
      rec.unavailableReason = String(error || 'unavailable');
      count += 1;
    }
    const prev = this.providers.get(providerId) || { providerId };
    this.providers.set(providerId, {
      ...prev,
      providerId,
      providerType: prev.providerType || 'kernel-worker',
      vendor: prev.vendor || (prev.providerType === 'kernel-worker' ? 'kernel' : null),
      status: 'unavailable',
      modelCount: count,
      lastError: String(error || 'unavailable'),
      lastAttempt: now,
    });
    this.updatedAt = now;
    this._persist();
    return { providerId, error: String(error || 'unavailable'), modelCount: count };
  }

  removeProvider(providerId) {
    // Tombstone: bump epoch so any late sync/refresh result for the removed
    // provider is rejected instead of resurrecting its models.
    this.advanceEpoch(providerId);
    for (const [key, rec] of [...this.models.entries()]) {
      if (rec.providerId === providerId) this.models.delete(key);
    }
    this.providers.delete(providerId);
    this.updatedAt = new Date().toISOString();
    this._persist();
  }

  async syncAll(workerManager) {
    const workers = workerManager.list().filter((w) => w.status().process === 'running');
    return Promise.all(workers.map((w) => this.syncWorker(w)));
  }

  list({ providerId = null, enabledOnly = false, includeStale = true, providerType = null, vendor = null, protocol = null, availableOnly = false, status = null } = {}) {
    const out = [];
    for (const rec of this.models.values()) {
      if (providerId && rec.providerId !== providerId) continue;
      if (providerType && rec.providerType !== providerType) continue;
      if (vendor && rec.vendor !== vendor) continue;
      if (protocol && !(rec.protocols || []).includes(protocol)) continue;
      if (enabledOnly && rec.enabled === false) continue;
      if (!includeStale && rec.stale) continue;
      const available = Boolean(rec.status === 'available' && !rec.stale && rec.available !== false);
      if (availableOnly && !available) continue;
      if (status === 'available' && !available) continue;
      if (status === 'unavailable' && available) continue;
      if (status === 'stale' && !rec.stale) continue;
      if (status === 'disabled' && rec.enabled !== false) continue;
      out.push({
        ...rec,
        available,
        routable: Boolean(available && rec.enabled !== false),
        alias: rec.alias || null,
        capabilities: { ...(rec.capabilities || {}) },
        protocols: [...(rec.protocols || [])],
      });
    }
    out.sort((a, b) => a.publicModelId.localeCompare(b.publicModelId));
    return out;
  }

  get(publicModelId) {
    const rec = this.models.get(publicModelId);
    if (!rec) return null;
    const available = Boolean(rec.status === 'available' && !rec.stale && rec.available !== false);
    return {
      ...rec,
      available,
      routable: Boolean(available && rec.enabled !== false),
      alias: rec.alias || null,
      protocols: [...(rec.protocols || [])],
      capabilities: { ...(rec.capabilities || {}) },
    };
  }

  setEnabled(publicModelId, enabled) {
    const rec = this.models.get(publicModelId);
    if (!rec) return null;
    rec.enabled = Boolean(enabled);
    this.updatedAt = new Date().toISOString();
    this._persist();
    return this.get(publicModelId);
  }

  setAlias(publicModelId, alias) {
    const rec = this.models.get(publicModelId);
    if (!rec) return null;
    const clean = alias === null || alias === undefined ? '' : String(alias).trim();
    if (clean.length > 120 || /[\r\n]/.test(clean)) {
      const err = new Error('model alias must be a single line (max 120 chars)');
      err.code = 'INVALID_MODEL_ALIAS';
      throw err;
    }
    rec.alias = clean || null;
    this.updatedAt = new Date().toISOString();
    this._persist();
    return this.get(publicModelId);
  }

  providerSummary(providerId) {
    return this.providers.get(providerId) || null;
  }

  summary() {
    const models = [...this.models.values()];
    const byType = {};
    for (const m of models) {
      const t = m.providerType || 'unknown';
      byType[t] = (byType[t] || 0) + 1;
    }
    const available = models.filter((m) => m.enabled !== false && m.status === 'available' && !m.stale && m.available !== false).length;
    return {
      total: models.length,
      enabled: models.filter((m) => m.enabled !== false).length,
      available,
      unavailable: models.length - available,
      stale: models.filter((m) => m.stale).length,
      byType,
      providers: Object.fromEntries([...this.providers.entries()]),
      updatedAt: this.updatedAt,
    };
  }
}
