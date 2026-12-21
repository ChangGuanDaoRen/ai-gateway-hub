// Live provider/model catalog for resident kernels and configured official providers.
// Public entries expose provider + model + reasoning metadata, never ports/keys/internal paths.
const PUBLIC_METADATA_KEYS = [
  'reasoning', 'reasoning_efforts', 'reasoning_can_disable', 'capabilities',
  'context_length', 'max_output_tokens', 'max_tokens', 'input', 'name',
];

function safeText(value, max = 300) {
  return String(value ?? '').replace(/[\r\n\t\x00-\x1f]/g, ' ').slice(0, max);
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
  constructor({ config, manager, official = null, logger = () => {}, discoveryTimeoutMs = 8000, cacheTtlMs = 60000, staleTtlMs = 300000 }) {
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
    this._snap = null;
    this._snapAt = 0;
    this._inflight = null;
    this._background = null;
  }

  _isFresh() {
    return Boolean(this._snap) && (Date.now() - this._snapAt) < this.cacheTtlMs;
  }

  _isStaleUsable() {
    return Boolean(this._snap) && (Date.now() - this._snapAt) < (this.cacheTtlMs + this.staleTtlMs);
  }

  /** 缓存失效：服务商增删改、模型清单强制刷新时调用。 */
  invalidate() {
    this._snap = null;
    this._snapAt = 0;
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
            error: safeText(r?.error || '模型清单不可用'),
          };
        });
      } catch (err) {
        return this.kernels.map((spec) => ({
          kind: 'kernel',
          sourceId: spec.id,
          name: spec.name || spec.id,
          protocols: Array.isArray(spec.protocols) ? [...spec.protocols] : [],
          ok: false, models: [], code: 'KERNEL_MODEL_DISCOVERY_FAILED',
          error: safeText(err?.message || err),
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
          error: safeText(err?.message || err),
        };
      }
    }));
  }

  async _refreshOnce() {
    const officialTask = this.official
      ? this.official.listLiveModels({ timeoutMs: this.discoveryTimeoutMs }).then((list) => (Array.isArray(list) ? list : []))
        .catch((err) => [{
          providerId: '_official', name: '官方 API', ok: false, models: [],
          code: 'OFFICIAL_MODEL_DISCOVERY_FAILED', error: safeText(err?.message || err),
        }])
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
        error: item.ok ? null : safeText(item.error || '模型清单不可用'),
        code: item.code || (item.ok ? null : 'MODEL_DISCOVERY_FAILED'),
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
    if (this._inflight) return this._inflight;
    this._inflight = this._refreshOnce()
      .then((snap) => {
        this._snap = snap;
        this._snapAt = snap.at;
        return snap;
      })
      .finally(() => { this._inflight = null; });
    return this._inflight;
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
        error: s.ok ? null : safeText(s.error || '不可用'),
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
    const snap = await this.refresh();
    const providerKey = providerId.toLowerCase();
    const source = snap.sources.find((s) => String(s.sourceId).toLowerCase() === providerKey);
    if (!source) {
      throw new GatewayRouteError(404, 'provider_not_found', `提供者不存在或尚未配置: ${providerId}`);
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
