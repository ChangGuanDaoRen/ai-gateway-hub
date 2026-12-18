// Namespaced model registry. Raw model IDs may contain '/', so parsing is by
// explicit provider + rawModelId mapping, never split('/') on the public ID.
import fs from 'node:fs';
import path from 'node:path';
import { normalizeProtocols } from './protocol-capabilities.mjs';

export class ModelRegistry {
  constructor({ root, cacheFile = 'data/models.json', logger = () => {} } = {}) {
    this.root = root;
    this.cacheFile = path.resolve(root, cacheFile);
    this.logger = logger;
    this.models = new Map();
    this.providers = new Map();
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
        this.models.set(rec.publicModelId, { ...rec, status: 'stale', stale: true });
      }
      for (const p of Array.isArray(parsed.providers) ? parsed.providers : []) {
        if (p && p.providerId) this.providers.set(p.providerId, { ...p, status: 'stale' });
      }
    } catch (err) {
      this.logger(`model cache load failed: ${err.message}`);
    }
  }

  _persist() {
    try {
      fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true });
      const payload = {
        version: 1,
        updatedAt: this.updatedAt,
        providers: [...this.providers.values()],
        models: [...this.models.values()],
      };
      const tmp = `${this.cacheFile}.tmp-${process.pid}-${Date.now()}`;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
      fs.renameSync(tmp, this.cacheFile);
    } catch (err) {
      this.logger(`model cache persist failed: ${err.message}`);
    }
  }

  async syncWorker(worker) {
    const providerId = worker.id;
    const adapterProtocols = normalizeProtocols(worker.status().protocols || worker.adapter.apiProtocols || []);
    const now = new Date().toISOString();
    if (!worker.status || worker.status().process !== 'running') {
      return this.markProviderUnavailable(providerId, 'worker is not running');
    }
    try {
      const rawModels = await worker.listModels();
      const next = new Map();
      for (const raw of rawModels) {
        if (!raw || typeof raw !== 'object') continue;
        const rawId = raw.id ?? raw.model ?? raw.name;
        if (typeof rawId !== 'string' || !rawId) continue;
        const publicModelId = `${providerId}/${rawId}`;
        const prev = this.models.get(publicModelId);
        const protocols = normalizeProtocols(raw.protocols || adapterProtocols);
        const capabilities = { reasoning: 'unknown', vision: 'unknown', tools: 'unknown' };
        if (raw.capabilities && typeof raw.capabilities === 'object') {
          for (const key of ['reasoning', 'vision', 'tools']) {
            const v = raw.capabilities[key];
            if (typeof v === 'boolean') capabilities[key] = v;
          }
        }
        const rec = {
          providerId,
          rawModelId: rawId,
          publicModelId,
          protocols,
          capabilities,
          enabled: prev ? prev.enabled !== false : true,
          status: 'available',
          stale: false,
          lastSeen: now,
          metadataSource: 'upstream',
          ownedBy: typeof raw.owned_by === 'string' ? raw.owned_by : providerId,
        };
        next.set(publicModelId, rec);
      }
      // Replace only this provider's models; keep other providers untouched.
      for (const [key, rec] of [...this.models.entries()]) {
        if (rec.providerId === providerId) this.models.delete(key);
      }
      for (const [key, rec] of next) this.models.set(key, rec);
      this.providers.set(providerId, {
        providerId,
        status: 'ok',
        modelCount: next.size,
        lastSync: now,
        lastError: null,
      });
      this.updatedAt = now;
      worker.setModelCount(next.size, null);
      this._persist();
      return { providerId, modelCount: next.size, models: [...next.values()] };
    } catch (err) {
      return this.markProviderUnavailable(providerId, err.message);
    }
  }

  markProviderUnavailable(providerId, error) {
    const now = new Date().toISOString();
    let count = 0;
    for (const rec of this.models.values()) {
      if (rec.providerId !== providerId) continue;
      rec.status = 'stale';
      rec.stale = true;
      count += 1;
    }
    this.providers.set(providerId, {
      ...(this.providers.get(providerId) || { providerId }),
      providerId,
      status: 'unavailable',
      modelCount: count,
      lastError: String(error || 'unavailable'),
      lastAttempt: now,
    });
    this.updatedAt = now;
    this._persist();
    return { providerId, error: String(error || 'unavailable'), modelCount: count };
  }

  async syncAll(workerManager) {
    const workers = workerManager.list().filter((w) => w.status().process === 'running');
    return Promise.all(workers.map((w) => this.syncWorker(w)));
  }

  list({ providerId = null, enabledOnly = false, includeStale = true } = {}) {
    const out = [];
    for (const rec of this.models.values()) {
      if (providerId && rec.providerId !== providerId) continue;
      if (enabledOnly && rec.enabled === false) continue;
      if (!includeStale && rec.stale) continue;
      out.push({ ...rec });
    }
    out.sort((a, b) => a.publicModelId.localeCompare(b.publicModelId));
    return out;
  }

  get(publicModelId) {
    const rec = this.models.get(publicModelId);
    return rec ? { ...rec } : null;
  }

  setEnabled(publicModelId, enabled) {
    const rec = this.models.get(publicModelId);
    if (!rec) return null;
    rec.enabled = Boolean(enabled);
    this.updatedAt = new Date().toISOString();
    this._persist();
    return { ...rec };
  }

  providerSummary(providerId) {
    return this.providers.get(providerId) || null;
  }

  summary() {
    const models = [...this.models.values()];
    return {
      total: models.length,
      enabled: models.filter((m) => m.enabled !== false).length,
      stale: models.filter((m) => m.stale).length,
      providers: Object.fromEntries([...this.providers.entries()]),
      updatedAt: this.updatedAt,
    };
  }
}
