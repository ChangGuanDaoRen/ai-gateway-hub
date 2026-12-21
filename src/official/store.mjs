// Persistent store for official API providers (data/gateway/official.json)
// and provider keys (data/secrets.json → providerKeys.<id>).
import fs from 'node:fs';
import path from 'node:path';
import { getPreset, validateBaseUrl } from './presets.mjs';

function atomicWrite(file, content, mode = 0o644) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, { encoding: 'utf8', mode });
  try {
    // 覆盖前留一份上一版：写坏了还能回滚（仅在目标已存在时）。
    if (fs.existsSync(file)) {
      try { fs.copyFileSync(file, `${file}.bak`); } catch {}
    }
    fs.renameSync(tmp, file);
  } catch {
    // Windows rename can fail when the destination is held open; fall back to copy+unlink.
    fs.copyFileSync(tmp, file);
    try { fs.unlinkSync(tmp); } catch {}
    try { fs.chmodSync(file, mode); } catch {}
  }
}

function uniqueStrings(list) {
  const out = [];
  const seen = new Set();
  if (!Array.isArray(list)) return out;
  for (const item of list) {
    const s = typeof item === 'string' ? item.trim() : '';
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

export function effectiveModels(provider) {
  return uniqueStrings([...(provider.manualModels || []), ...(provider.models || [])]);
}

export class OfficialStore {
  constructor({ stateFile, secretsFile }) {
    this.stateFile = stateFile;
    this.secretsFile = secretsFile;
    this._data = { version: 2, providers: [] };
    this.load();
  }

  load() {
    let raw = null;
    if (fs.existsSync(this.stateFile)) {
      try {
        raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      } catch (err) {
        // 损坏的配置不能静默变成空服务商列表：下一次 upsert 会把原文件覆盖掉，
        // 用户的服务商配置就真没了。先把原文件备份一份再继续（继续是为了
        // 网关还能启动、用户能在面板里重建），并记一条错误日志。
        raw = null;
        try {
          const backup = `${this.stateFile}.corrupt-${Date.now()}`;
          fs.copyFileSync(this.stateFile, backup);
          this.loadWarning = `服务商配置文件损坏，已备份为 ${path.basename(backup)}：${err.message}`;
        } catch (backupErr) {
          this.loadWarning = `服务商配置文件损坏且备份失败：${err.message}；备份错误：${backupErr.message}`;
        }
      }
    }
    const providers = [];
    const seen = new Set();
    const invalid = [];
    if (raw && Array.isArray(raw.providers)) {
      for (const p of raw.providers) {
        if (!p || typeof p !== 'object') continue;
        const id = typeof p.id === 'string' ? p.id.trim().toLowerCase() : '';
        if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(id) || seen.has(id)) continue;
        const preset = getPreset(p.presetId);
        if (!preset) {
          invalid.push(`${id || '(无 ID)'}: 未知预设 ${String(p.presetId ?? '')}`);
          continue;
        }
        let baseUrl;
        try {
          baseUrl = validateBaseUrl(p.baseUrl, { label: 'Base URL', required: true });
        } catch (err) {
          invalid.push(`${id}: ${err.message}`);
          continue;
        }
        const allowed = [...preset.protocols, ...(preset.optionalProtocols || [])];
        const filtered = Array.isArray(p.protocols) && p.protocols.length
          ? p.protocols.filter((x) => allowed.includes(x))
          : [];
        seen.add(id);
        providers.push({
          id,
          name: String(p.name || preset.displayName).slice(0, 60),
          presetId: preset.id,
          baseUrl,
          protocols: filtered.length ? filtered : [...preset.protocols],
          ...(preset.id === 'dashscope' ? { region: p.region === 'intl' ? 'intl' : 'cn', workspaceId: String(p.workspaceId || '').slice(0, 128) } : {}),
          ...(preset.id === 'azure-openai' ? {
            endpoint: String(p.endpoint || p.baseUrl || ''),
            apiVersion: String(p.apiVersion || '2024-10-21').slice(0, 40),
            deployment: String(p.deployment || '').slice(0, 128),
          } : {}),
          manualModels: uniqueStrings(p.manualModels),
          models: uniqueStrings(p.models),
          modelsFetchedAt: typeof p.modelsFetchedAt === 'string' ? p.modelsFetchedAt : null,
          lastTest: p.lastTest && typeof p.lastTest === 'object' ? p.lastTest : null,
          createdAt: p.createdAt || new Date().toISOString(),
          updatedAt: p.updatedAt || new Date().toISOString(),
        });
      }
    }
    if (invalid.length) {
      const msg = `已跳过 ${invalid.length} 个非法服务商配置：${invalid.join('；')}`;
      this.loadWarning = this.loadWarning ? `${this.loadWarning}；${msg}` : msg;
    }
    this._data = { version: 2, providers };
  }

  save() {
    atomicWrite(this.stateFile, JSON.stringify(this._data, null, 2));
  }

  listProviders() {
    return this._data.providers.map((p) => ({ ...p, manualModels: [...(p.manualModels || [])], models: [...(p.models || [])], protocols: [...(p.protocols || [])] }));
  }

  getProvider(id) {
    const p = this._data.providers.find((x) => x.id === id);
    return p ? { ...p, manualModels: [...(p.manualModels || [])], models: [...(p.models || [])], protocols: [...(p.protocols || [])] } : null;
  }

  hasProvider(id) {
    return this._data.providers.some((x) => x.id === id);
  }

  upsertProvider(provider) {
    const idx = this._data.providers.findIndex((x) => x.id === provider.id);
    const rec = {
      ...provider,
      manualModels: uniqueStrings(provider.manualModels),
      models: uniqueStrings(provider.models),
    };
    if (idx >= 0) this._data.providers[idx] = rec;
    else this._data.providers.push(rec);
    this.save();
  }

  removeProvider(id) {
    const idx = this._data.providers.findIndex((x) => x.id === id);
    if (idx < 0) return false;
    this._data.providers.splice(idx, 1);
    this.save();
    return true;
  }

  // ---- secrets (provider keys) ----

  _readSecrets() {
    if (!fs.existsSync(this.secretsFile)) return {};
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(this.secretsFile, 'utf8'));
    } catch (err) {
      // Never treat a corrupt secrets file as empty: a later write would wipe
      // the gateway API key, admin password and kernel keys stored beside
      // providerKeys. Refuse the mutation and leave the file untouched.
      const e = new Error(`无法解析密钥文件 ${this.secretsFile}: ${err.message}`);
      e.code = 'SECRETS_CORRUPT';
      throw e;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      const e = new Error(`密钥文件 ${this.secretsFile} 不是合法的 JSON 对象`);
      e.code = 'SECRETS_CORRUPT';
      throw e;
    }
    return parsed;
  }

  _writeSecrets(secrets) {
    atomicWrite(this.secretsFile, JSON.stringify(secrets, null, 2), 0o600);
  }

  getKey(providerId) {
    let secrets;
    try { secrets = this._readSecrets(); } catch { return ''; }
    const keys = secrets.providerKeys;
    if (!keys || typeof keys !== 'object') return '';
    const v = keys[providerId];
    return typeof v === 'string' ? v : '';
  }

  hasKey(providerId) {
    return Boolean(this.getKey(providerId));
  }

  setKey(providerId, key) {
    const secrets = this._readSecrets();
    if (!secrets.providerKeys || typeof secrets.providerKeys !== 'object') secrets.providerKeys = {};
    secrets.providerKeys[providerId] = key;
    this._writeSecrets(secrets);
  }

  deleteKey(providerId) {
    let secrets;
    try { secrets = this._readSecrets(); } catch { return; }
    if (!secrets.providerKeys || typeof secrets.providerKeys !== 'object') return;
    if (Object.prototype.hasOwnProperty.call(secrets.providerKeys, providerId)) {
      delete secrets.providerKeys[providerId];
      this._writeSecrets(secrets);
    }
  }

  publicState() {
    return {
      providers: this._data.providers.map((p) => {
        const preset = getPreset(p.presetId);
        return {
          ...p,
          presetName: preset?.displayName || p.presetId,
          models: effectiveModels(p),
          discoveredModels: [...(p.models || [])],
          hasKey: this.hasKey(p.id),
          authType: preset?.auth?.type || 'bearer',
        };
      }),
    };
  }
}
