// Live provider/model catalog for resident kernels and configured official providers.
// Public entries expose provider + model + reasoning metadata, never ports/keys/internal paths.
import { sanitizeClientError } from './util.mjs';

const PUBLIC_METADATA_KEYS = [
  'reasoning', 'reasoning_efforts', 'reasoning_can_disable', 'capabilities',
  'context_length', 'max_output_tokens', 'max_tokens', 'input', 'name',
];

function safeText(value, max = 300) {
  return String(value ?? '').replace(/[\r\n\t\x00-\x1f]/g, ' ').slice(0, max);
}

function safeError(value, fallback = '模型清单不可用') {
  return sanitizeClientError(safeText(value || fallback), fallback);
}

function rawIdOf(item) {
  if (typeof item === 'string') return item.trim();
  if (!item || typeof item !== 'object') return '';
  return String(item.id ?? item.model ?? item.name ?? '').trim();
}

function copyPublicMetadata(target, meta) {
  if (!meta || typeof meta !== 'object') return target;
  for (const key of PUBLIC_METADATA_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(meta, key)) continue;
    const value = meta[key];
    if (value === undefined || value === null) continue;
    if (typeof value === 'string') target[key] = safeText(value, 200);
    else if (typeof value === 'number' || typeof value === 'boolean') target[key] = value;
    else if (typeof value === 'object') {
      try { target[key] = JSON.parse(JSON.stringify(value)); } catch {}
    }
  }
  return target;
}

export class GatewayRouteError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'GatewayRouteError';
    this.status = status;
    this.code = code;
  }
}

export class ModelCatalog {
  constructor({ config, manager, official = null, logger = () => {}, discoveryTimeoutMs = 8000, cacheTtlMs = 60000, staleTtlMs = 300000, failureRetryMs = 3000 }) {
    this.config = config || {};
    this.manager = manager;
    this.official = official;
    this.log = typeof logger === 'function' ? logger : () => {};
    this.discoveryTimeoutMs = Number(discoveryTimeoutMs) > 0 ? Number(discoveryTimeoutMs) : 8000;
    this.kernels = (Array.isArray(this.config.kernels) ? this.config.kernels : [])
      .filter((k) => k && k.kind !== 'official');
    // 目录缓存：推理请求优先用缓存校验 provider/model，不再每次请求都去问所有上游。
    // cacheTtlMs 内直接命中；超过后进入 stale-while-revalidate，staleTtlMs 内先返回
    // 旧快照并在后台刷新；两者都超时才同步等一次发现（冷启动同此路径）。
    this.cacheTtlMs = Number.isFinite(Number(cacheTtlMs)) && Number(cacheTtlMs) >= 0 ? Number(cacheTtlMs) : 60000;
    this.staleTtlMs = Number.isFinite(Number(staleTtlMs)) && Number(staleTtlMs) >= 0 ? Number(staleTtlMs) : 300000;
    // 目录里有「不可用」来源时的重试间隔：失败不能按正常 TTL 粘 60 秒。
    // 内核重启期间目录会短暂发现失败，若按 cacheTtlMs 缓存，重启后整整一分钟
    // 的请求都会拿到 provider_unavailable，而内核其实几秒后就绪了。
    this.failureRetryMs = Number.isFinite(Number(failureRetryMs)) && Number(failureRetryMs) >= 0 ? Number(failureRetryMs) : 3000;
    this._snap = null;
    this._snapAt = 0;
    this._inflight = null;
    this._inflightRev = null;
    this._background = null;
    // 缓存版本号：invalidate() 递增。刷新开始时记下版本，完成时若版本已变，
    // 说明中途发生过增删改，旧结果不能写回（否则删掉的服务商会复活）。
    this._revision = 0;
    // 每个 source 最后一次成功发现的结果：刷新失败时用它顶替，避免一次抖动
    // 就把一个本来能推理的 provider 判成 provider_unavailable。
    this._lastGood = new Map();
  }

  /**
   * lastGood 的缓存键。
   *
   * 不能只用 `kind:sourceId`：服务商 ID 相同但配置（尤其 baseUrl）变了，
   * 旧目录必须作废，否则 /v1/models 会继续暴露旧地址的模型，而请求实际
   * 打到新地址上 404。同理，删除后用相同 ID 重建也不能继承旧目录。
   *
   * 官方源用配置指纹参与键；内核源没有「配置」概念，仍按 id。
   */
  _sourceKey(source) {
    const base = `${source.kind}:${String(source.sourceId).toLowerCase()}`;
    return source.configFingerprint ? `${base}\u0000${source.configFingerprint}` : base;
  }

  _isFresh() {
    if (!this._snap) return false;
    const age = Date.now() - this._snapAt;
    // 快照里有仍不可用的来源：只按 failureRetryMs 认「新鲜」，让请求能尽快
    // 重新发现（内核重启、上游抖动恢复后立刻可用），而不是等满 cacheTtlMs。
    const hasFailure = Array.isArray(this._snap.sources) && this._snap.sources.some((s) => !s.ok || s.stale);
    return age < (hasFailure ? Math.min(this.cacheTtlMs, this.failureRetryMs) : this.cacheTtlMs);
  }

  _isStaleUsable() {
    return Boolean(this._snap) && (Date.now() - this._snapAt) < (this.cacheTtlMs + this.staleTtlMs);
  }

  /**
   * 缓存失效：服务商增删改、模型清单强制刷新时调用。
   *
   * 递增版本号而不是只清快照：如果此时正有一个慢刷新在跑，它完成后会带着
   * 旧的服务商列表写回缓存（实测：删除服务商后旧数据复活）。版本不匹配的结果
   * 直接丢弃，并基于最新状态重新拉一次。
   */
  invalidate() {
    this._revision += 1;
    this._snap = null;
    this._snapAt = 0;
    this._inflight = null;
    this._inflightRev = null;
  }

  _normalizeKernelModels(items) {
    const models = [];
    const seen = new Set();
    for (const item of Array.isArray(items) ? items : []) {
      const rawId = rawIdOf(item);
      if (!rawId || seen.has(rawId)) continue;
      seen.add(rawId);
      models.push({ rawId, meta: item && typeof item === 'object' ? item : {} });
      if (models.length >= 500) break;
    }
    return models;
  }

  // 上游目录未声明档位但实测支持的模型：只补已知事实，不猜。
  // CodeArts /v1/models 只返回 id/上下文，不返回 reasoning_efforts。
  // 下表的档位来自 workbuddy-hub/wb_codearts.py 的上游校验记录与本机实测：
  //   - 除下列模型外的 CodeArts 模型（speed/智速模式 属自动选模，Qwen3-VL 当前 404 无权限）
  //     没有确认过思考档位，不在此补；
  //   - 实测 none 仍会输出 reasoning_content（DeepSeek/GLM/Kimi/OpenPangu），
  //     因此不声明 reasoning_can_disable，避免 UI 出现“关”却关不掉。
  _enrichKernelModels(sourceId, models) {
    if (sourceId !== 'codearts') return models;
    const EFFORTS = {
      'deepseek-v4.1-flash-1017': ['low', 'medium', 'high', 'xhigh', 'max'],
      'glm-5.2': ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      'glm-5.2-arkts-spark': ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      'glm-5.2-sft-harmony': ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      'glm-5.3': ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      'glm-5.3-flash': ['low', 'high', 'max'],
      'kimi-k3': ['low', 'high', 'max'],
      'kimi-k3.1-pro': ['low', 'high', 'max'],
      'openpangu-2.1-pro': ['low', 'high', 'max'],
    };
    return models.map((item) => {
      const efforts = EFFORTS[String(item.rawId || '').toLowerCase()];
      if (!efforts) return item;
      const meta = item.meta && typeof item.meta === 'object' ? { ...item.meta } : {};
      const declared = Array.isArray(meta.reasoning_efforts) ? meta.reasoning_efforts.filter(Boolean) : [];
      if (declared.length === 0) {
        meta.reasoning = true;
        meta.reasoning_efforts = [...efforts];
        meta.reasoning_can_disable = false;
      }
      meta.capabilities = { ...(meta.capabilities && typeof meta.capabilities === 'object' ? meta.capabilities : {}), reasoning: true };
      return { ...item, meta };
    });
  }

  async _kernelResults() {
    if (typeof this.manager.getCatalogModels === 'function') {
      try {
        const list = await this.manager.getCatalogModels({ timeoutMs: this.discoveryTimeoutMs });
        const byId = new Map((Array.isArray(list) ? list : []).map((r) => [r.id, r]));
        return this.kernels.map((spec) => {
          const base = {
            kind: 'kernel',
            sourceId: spec.id,
            name: spec.name || spec.id,
            protocols: Array.isArray(spec.protocols) ? [...spec.protocols] : [],
          };
          const r = byId.get(spec.id);
          if (r && r.ok) {
            return { ...base, ok: true, models: this._enrichKernelModels(spec.id, this._normalizeKernelModels(r.models)), error: null, code: null };
          }
          return {
            ...base, ok: false, models: [],
            code: r?.code || 'KERNEL_MODEL_DISCOVERY_FAILED',
            error: safeError(r?.error),
          };
        });
      } catch (err) {
        return this.kernels.map((spec) => ({
          kind: 'kernel',
          sourceId: spec.id,
          name: spec.name || spec.id,
          protocols: Array.isArray(spec.protocols) ? [...spec.protocols] : [],
          ok: false, models: [], code: 'KERNEL_MODEL_DISCOVERY_FAILED',
          error: safeError(err?.message || err),
        }));
      }
    }
    return Promise.all(this.kernels.map(async (spec) => {
      const base = {
        kind: 'kernel',
        sourceId: spec.id,
        name: spec.name || spec.id,
        protocols: Array.isArray(spec.protocols) ? [...spec.protocols] : [],
      };
      try {
        const items = await this.manager.getLiveModels(spec.id, { timeoutMs: this.discoveryTimeoutMs });
        return { ...base, ok: true, models: this._enrichKernelModels(spec.id, this._normalizeKernelModels(items)), error: null, code: null };
      } catch (err) {
        return {
          ...base, ok: false, models: [],
          code: err?.code || 'KERNEL_MODEL_DISCOVERY_FAILED',
          error: safeError(err?.message || err),
        };
      }
    }));
  }

  async _refreshOnce() {
    const officialTask = this.official
      ? this.official.listLiveModels({ timeoutMs: this.discoveryTimeoutMs }).then((list) => (Array.isArray(list) ? list : []))
        .catch((err) => {
          // 官方模块整体失败不能当成「没有官方服务商」按成功缓存：保留上一份
          // 快照里的官方源并标失败，让 _applyLastGood 用 lastGood 顶替并触发重试。
          const error = safeError(err?.message || err, '官方模型清单不可用');
          const prev = Array.isArray(this._snap?.sources) ? this._snap.sources.filter((s) => s.kind === 'official') : [];
          return prev.map((s) => {
            const keepManual = Boolean(s.manualOnly && Array.isArray(s.models) && s.models.length);
            return {
              providerId: s.sourceId,
              name: s.name,
              protocols: s.protocols,
              configFingerprint: s.configFingerprint,
              ok: false,
              manualOnly: keepManual,
              models: keepManual ? s.models.map((m) => ({ id: m.rawId })) : [],
              code: 'OFFICIAL_MODEL_DISCOVERY_FAILED',
              error,
            };
          });
        })
      : Promise.resolve([]);

    const [kernelResults, officialResults] = await Promise.all([
      this._kernelResults(),
      officialTask,
    ]);

    const sources = [...kernelResults];
    for (const item of officialResults) {
      const providerId = String(item?.providerId || '');
      if (!providerId || providerId === '_official') continue;
      const models = [];
      const seen = new Set();
      for (const raw of Array.isArray(item.models) ? item.models : []) {
        const rawId = rawIdOf(raw);
        if (!rawId || seen.has(rawId)) continue;
        seen.add(rawId);
        models.push({ rawId, meta: raw && typeof raw === 'object' ? raw : {} });
        if (models.length >= 500) break;
      }
      const protocols = Array.isArray(item.protocols) ? [...item.protocols] : [];
      sources.push({
        kind: 'official',
        sourceId: providerId,
        name: item.name || providerId,
        protocols,
        ok: Boolean(item.ok),
        // 发现失败时上游仍会把管理员配置的手动模型带回来，这些模型能正常路由：
        // 「模型清单发现失败」与「推理不可用」是两件事，不能一错两罚。
        models,
        manualOnly: item.ok ? false : Boolean(item.manualOnly),
        error: item.ok ? null : safeError(item.error),
        code: item.code || (item.ok ? null : 'MODEL_DISCOVERY_FAILED'),
        // 配置指纹：同一 ID 的配置变了（如改 baseUrl），旧目录必须作废。
        configFingerprint: item.configFingerprint || null,
      });
    }

    return { at: Date.now(), sources };
  }

  /**
   * 取当前目录快照。
   *
   * 缓存命中 → 直接返回（不发任何上游请求）。
   * 缓存过期但仍在 stale 窗口 → 先返回旧快照，后台刷新一次（不阻塞推理）。
   * 无缓存或超过 stale 窗口 → 同步发现一次（冷启动路径）。
   */
  async refresh({ force = false } = {}) {
    if (!force && this._isFresh()) return this._snap;
    if (!force && this._isStaleUsable()) {
      this._revalidateInBackground();
      return this._snap;
    }
    return this._refreshShared();
  }

  _revalidateInBackground() {
    if (this._inflight || this._background) return;
    this._background = this._refreshShared()
      .catch((err) => { this.log('WARN', `模型目录后台刷新失败: ${safeText(err?.message || err)}`); })
      .finally(() => { this._background = null; });
  }

  /** singleflight：同一时刻只跑一次发现，其余调用复用同一个 Promise。 */
  _refreshShared() {
    if (this._inflight && this._inflightRev === this._revision) return this._inflight;
    const rev = this._revision;
    const p = this._refreshOnce()
      .then((snap) => {
        // 版本变了说明中途有增删改：这份结果基于旧列表，不能写回缓存。
        // 重新拉一次（此时 _inflight 已清空，会走新的一轮）。
        if (rev !== this._revision) return this._refreshShared();
        this._snap = this._applyLastGood(snap);
        this._snapAt = Date.now();
        return this._snap;
      })
      .finally(() => {
        if (this._inflight === p) { this._inflight = null; this._inflightRev = null; }
      });
    this._inflight = p;
    this._inflightRev = rev;
    return p;
  }

  /**
   * 把「本次发现失败但以前成功过」的 source 用上一次的模型目录顶上。
   *
   * 目的：上游 /models 临时抖动不该让一个实际能推理的 provider 变成
   * provider_unavailable（实测：先成功再 503，第二次路由直接失败）。
   * 保留 stale 标记与失败原因，让面板能看出这是旧数据。
   */
  _applyLastGood(snap) {
    const seen = new Set();
    const sources = snap.sources.map((source) => {
      const key = this._sourceKey(source);
      seen.add(key);
      if (source.ok) {
        this._lastGood.set(key, { models: source.models, at: snap.at, protocols: source.protocols, name: source.name });
        return { ...source, stale: false };
      }
      const prev = this._lastGood.get(key);
      // 手动模型优先：即使没有历史目录，官方服务商的手动模型也能路由。
      const manualModels = Array.isArray(source.models) ? source.models : [];
      if (manualModels.length) {
        return { ...source, stale: false };
      }
      if (!prev) return { ...source, stale: false };
      const age = Date.now() - prev.at;
      if (age > this.cacheTtlMs + this.staleTtlMs) {
        // 旧数据过期太久：不再使用，避免无限期拿过期目录骗人。
        this._lastGood.delete(key);
        return { ...source, stale: false };
      }
      return {
        ...source,
        ok: true,
        models: prev.models,
        protocols: Array.isArray(source.protocols) && source.protocols.length ? source.protocols : (prev.protocols || []),
        stale: true,
        discoveryFailed: true,
        lastSuccessAt: prev.at,
        error: source.error,
        code: source.code,
      };
    });
    // 已删除的 provider 不保留旧目录。
    for (const key of [...this._lastGood.keys()]) {
      if (!seen.has(key)) this._lastGood.delete(key);
    }
    return { ...snap, sources };
  }

  _buildPublic(snap) {
    const entries = [];
    const seen = new Set();
    for (const source of snap.sources) {
      // 发现失败但保留了手动模型的服务商：仍然列出这些模型（它们真能路由）。
      if (!source.ok && !(source.manualOnly && source.models.length)) continue;
      for (const model of source.models) {
        const key = `${source.kind}:${String(source.sourceId).toLowerCase()}\u0000${model.rawId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const entry = {
          id: model.rawId,
          object: 'model',
          created: Number(model.meta?.created) || 0,
          owned_by: 'ai-gateway-hub',
          provider: source.sourceId,
        };
        copyPublicMetadata(entry, model.meta);
        entries.push(entry);
      }
    }
    return entries;
  }

  async listPublic() {
    const snap = await this.refresh();
    return { object: 'list', data: this._buildPublic(snap) };
  }

  /** 强制重新发现（管理面板刷新按钮用）。 */
  async refreshNow() {
    return this.refresh({ force: true });
  }

  async listDetailed() {
    const snap = await this.refresh();
    return {
      object: 'list',
      generatedAt: new Date(snap.at).toISOString(),
      data: this._buildPublic(snap),
      sources: snap.sources.map((s) => ({
        kind: s.kind,
        sourceId: s.sourceId,
        name: s.name,
        ok: Boolean(s.ok),
        modelCount: s.models.length,
        // 发现失败但仍可用（只有手动模型）时把两件事分开报，避免面板把
        // 「模型清单拉不下来」误读成「服务商挂了」。
        discoveryFailed: !s.ok,
        manualOnly: Boolean(s.manualOnly),
        error: s.ok ? null : safeError(s.error, '不可用'),
        code: s.code || null,
      })),
    };
  }

  async resolve({ provider, model, protocol, reasoningEffort } = {}) {
    const providerId = typeof provider === 'string' ? provider.trim() : '';
    if (!providerId) throw new GatewayRouteError(400, 'provider_required', '缺少 provider 字段');
    const modelId = typeof model === 'string' ? model.trim() : '';
    if (!modelId) throw new GatewayRouteError(400, 'model_required', '缺少 model 字段');
    if (reasoningEffort !== undefined && reasoningEffort !== null && typeof reasoningEffort !== 'string') {
      throw new GatewayRouteError(400, 'invalid_reasoning_effort', 'reasoning_effort 必须是字符串');
    }
    let snap = await this.refresh();
    let providerKey = providerId.toLowerCase();
    let source = snap.sources.find((s) => String(s.sourceId).toLowerCase() === providerKey);
    if (!source) {
      throw new GatewayRouteError(404, 'provider_not_found', `提供者不存在或尚未配置: ${providerId}`);
    }
    // 目录里这个来源不可用：可能是内核刚重启还没就绪。先强制重新发现一次再下结论，
    // 否则「重启期间缓存下来的失败」会让请求在恢复后仍然拿到 503。
    // 只重试一次，不做循环；真正的等待就绪由 gateway 侧的 waitReady 负责。
    if (!source.ok && !source.manualOnly) {
      snap = await this.refresh({ force: true });
      source = snap.sources.find((s) => String(s.sourceId).toLowerCase() === providerKey);
      if (!source) {
        throw new GatewayRouteError(404, 'provider_not_found', `提供者不存在或尚未配置: ${providerId}`);
      }
    }
    if (!source.ok) {
      // 模型发现失败 ≠ 推理不可用：官方服务商的手动模型仍然可以路由。
      // 内核没有这个区分（进程不可用就是真的不可用），所以只有官方源会走到这里。
      if (!source.manualOnly) {
        throw new GatewayRouteError(503, 'provider_unavailable', `提供者 ${source.sourceId} 当前不可用${source.error ? `: ${source.error}` : ''}`);
      }
    }
    if (!Array.isArray(source.protocols) || !source.protocols.includes(protocol)) {
      throw new GatewayRouteError(400, 'protocol_not_supported', `提供者 ${source.sourceId} 不支持协议 ${protocol}`);
    }
    const modelEntry = source.models.find((m) => m.rawId === modelId);
    if (!modelEntry) {
      throw new GatewayRouteError(404, 'model_not_found', `提供者 ${source.sourceId} 当前不提供模型: ${modelId}`);
    }
    const rawEffort = typeof reasoningEffort === 'string' ? reasoningEffort.trim() : '';
    let normalizedEffort = null;
    if (rawEffort) {
      const meta = modelEntry.meta || {};
      const efforts = Array.isArray(meta.reasoning_efforts)
        ? meta.reasoning_efforts.map((x) => String(x)).filter(Boolean)
        : [];
      if (efforts.length > 0) {
        const hit = efforts.find((x) => x.toLowerCase() === rawEffort.toLowerCase());
        if (hit) normalizedEffort = hit;
        else if (rawEffort.toLowerCase() === 'none' && meta.reasoning_can_disable === true) normalizedEffort = 'none';
        else {
          throw new GatewayRouteError(400, 'invalid_reasoning_effort', `模型 ${modelId} 不支持思考强度 ${rawEffort}，可用值: ${efforts.join(', ')}`);
        }
      } else if (meta.reasoning === false || meta.capabilities?.reasoning === false) {
        if (rawEffort.toLowerCase() !== 'none') {
          throw new GatewayRouteError(400, 'invalid_reasoning_effort', `模型 ${modelId} 不支持思考强度设置`);
        }
        normalizedEffort = 'none';
      } else {
        normalizedEffort = rawEffort;
      }
    }
    return {
      kind: source.kind,
      sourceId: source.sourceId,
      sourceName: source.name,
      rawModelId: modelId,
      protocols: source.protocols,
      reasoningEffort: normalizedEffort,
    };
  }
}
