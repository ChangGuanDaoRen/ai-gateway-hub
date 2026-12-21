// Official API virtual kernel runtime: provider CRUD, model discovery, health
// tests and /v1/* forwarding/translation (explicit provider routing).
import { EventEmitter } from 'node:events';
import path from 'node:path';
import {
  OfficialError, getPreset, listPresets, normalizeProviderInput, buildAuthHeaders, joinUrl, resolveBaseUrl,
} from './presets.mjs';
import { OfficialStore, effectiveModels } from './store.mjs';
import { translateChatRequestToAnthropic, translateAnthropicResponse, translateAnthropicSse, applyReasoningEffortToAnthropic } from './anthropic-translate.mjs';
import { sendJson, sendOpenAiError, sanitizeClientError, readTextLimited } from '../util.mjs';

const DISCOVERY_TIMEOUT_MS = 15000;
const TEST_TIMEOUT_MS = 15000;
const MAX_ERROR_BODY_BYTES = 2 * 1024 * 1024;
// 推理总超时：上游永久不响应时不能无限占用连接。
const INFERENCE_TIMEOUT_MS = 300000;
// 流式空闲超时：只在「两数据块之间长时间没动静」时触发，正常持续输出不受影响。
const STREAM_IDLE_TIMEOUT_MS = 120000;

function nowIso() { return new Date().toISOString(); }

function sanitizeLogValue(value) {
  return String(value ?? '').replace(/[\r\n\t\x00-\x1f]/g, ' ').slice(0, 120);
}

function validateKey(raw) {
  if (typeof raw !== 'string') throw new OfficialError(400, 'VALIDATION_ERROR', 'API Key 必须是字符串');
  const key = raw.trim();
  if (!key) return '';
  if (key.length > 4096) throw new OfficialError(400, 'VALIDATION_ERROR', 'API Key 过长');
  if (/[\r\n\t\x00-\x1f]/.test(key)) throw new OfficialError(400, 'VALIDATION_ERROR', 'API Key 包含非法控制字符');
  return key;
}

function parseModelList(json) {
  let list = [];
  if (Array.isArray(json)) list = json;
  else if (json && typeof json === 'object') {
    if (Array.isArray(json.data)) list = json.data;
    else if (Array.isArray(json.models)) list = json.models;
    else if (Array.isArray(json.items)) list = json.items;
  }
  const out = [];
  const seen = new Set();
  for (const item of list) {
    let id = '';
    if (typeof item === 'string') id = item;
    else if (item && typeof item === 'object') id = item.id || item.model || item.name || '';
    id = String(id || '').trim().replace(/^models\//, '');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= 500) break;
  }
  return out;
}

// 错误体读取：按字节限流（见 util.readTextLimited）。
//
// 关键：不能把所有异常都吐成空字符串。
//   - BODY_TOO_LARGE：错误页太大，降级为截断提示（展示用，不影响状态码判断）；
//   - 读取中止/超时/网络中断：**必须向上抛**，否则「没读到」会被当成
//     「上游返回了空体」，而空体会被 JSON.parse 成 {}，最终变成「模型目录为空」
//     这种假成功（实测：HTTP 200 但体只写一半 → ok=true, models=[]）。
async function readErrorBody(upstream, maxBytes = MAX_ERROR_BODY_BYTES) {
  try {
    return await readTextLimited(upstream, maxBytes);
  } catch (err) {
    if (err?.code === 'BODY_TOO_LARGE') return `[上游响应体超过 ${maxBytes} 字节，已中止读取]`;
    throw err;
  }
}

// 只读取「错误响应」的体并尽量容忍读取失败：非 2xx 时状态码本身就是结论，
// 错误体只是补充信息，读不到不该把状态码结论也带走。
async function readErrorDetail(upstream, maxBytes = MAX_ERROR_BODY_BYTES) {
  try {
    return await readTextLimited(upstream, maxBytes);
  } catch (err) {
    if (err?.code === 'BODY_TOO_LARGE') return `[上游响应体超过 ${maxBytes} 字节，已中止读取]`;
    return `[错误响应体读取失败：${err?.code || 'unknown'}]`;
  }
}

async function writeChunk(res, chunk) {
  if (res.destroyed || res.writableEnded) return false;
  if (res.write(chunk)) return true;
  await new Promise((resolve) => {
    const done = () => {
      res.off('drain', done);
      res.off('close', done);
      res.off('error', done);
      resolve();
    };
    res.on('drain', done);
    res.on('close', done);
    res.on('error', done);
  });
  return !res.destroyed && !res.writableEnded;
}

function upstreamErrorMessage(text, fallback) {
  try {
    const json = JSON.parse(text);
    const msg = json?.error?.message || json?.message || json?.error;
    if (typeof msg === 'string' && msg.trim()) return sanitizeClientError(msg.trim(), fallback);
  } catch {}
  const t = String(text || '').trim();
  return sanitizeClientError(t ? t.slice(0, 300) : fallback, fallback);
}

function openAiTypeForStatus(status) {
  if (status === 400 || status === 404 || status === 422) return 'invalid_request_error';
  if (status === 401 || status === 403) return 'authentication_error';
  if (status === 429) return 'rate_limit_error';
  if (status >= 500) return 'api_error';
  return 'upstream_error';
}

export class OfficialManager extends EventEmitter {
  constructor({ root, secretsFile, stateFile, maxRequestBodyBytes, logger = console, reservedIds = [], inferenceTimeoutMs, streamIdleTimeoutMs } = {}) {
    super();
    this.root = root;
    this.logger = logger;
    this.maxRequestBodyBytes = Number(maxRequestBodyBytes) > 0 ? Number(maxRequestBodyBytes) : 64 * 1024 * 1024;
    // 推理超时（集中配置，不散落在各方法里）：
    //   inferenceTimeoutMs  总超时（从发起到上游响应体读完/流结束）
    //   streamIdleTimeoutMs 流式响应两数据块之间的空闲上限；正常持续输出不会被误杀
    this.inferenceTimeoutMs = Number(inferenceTimeoutMs) > 0 ? Number(inferenceTimeoutMs) : INFERENCE_TIMEOUT_MS;
    this.streamIdleTimeoutMs = Number(streamIdleTimeoutMs) > 0 ? Number(streamIdleTimeoutMs) : STREAM_IDLE_TIMEOUT_MS;
    this.store = new OfficialStore({
      stateFile: stateFile || path.join(root, 'data', 'gateway', 'official.json'),
      secretsFile: secretsFile || path.join(root, 'data', 'secrets.json'),
    });
    // Provider ids already taken by resident kernels (workbuddy/qoder/trae/codearts/...).
    // Routing looks up kernels first by id, so an official provider with the same
    // id would be shadowed and unreachable; reject such ids up front.
    this.reservedIds = new Set((Array.isArray(reservedIds) ? reservedIds : []).map((x) => String(x).toLowerCase()));
    this._revision = 0;
    this._logFn = null;
  }

  setLog(fn) { this._logFn = typeof fn === 'function' ? fn : null; }

  _log(level, message) {
    const entry = { level: String(level || 'INFO'), message: String(message), ts: nowIso() };
    try { if (this._logFn) this._logFn(entry.level, entry.message); else this.logger.log(`[${entry.ts}] [${entry.level}] ${entry.message}`); } catch {}
    this.emit('log', entry);
  }

  _bump() {
    this._revision += 1;
    this.emit('state', this.describe());
  }

  describe() {
    const providers = this.store.listProviders();
    return {
      providerCount: providers.length,
      revision: this._revision,
    };
  }

  // ---- provider management ----

  listPresets() {
    return { presets: listPresets() };
  }

  getPublicState() {
    return { ...this.store.publicState(), revision: this._revision };
  }

  _publicProvider(id) {
    return this.store.publicState().providers.find((p) => p.id === id) || null;
  }

  _uniqueId(presetId) {
    const base = String(presetId || 'provider').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 30) || 'provider';
    const taken = (id) => this.store.hasProvider(id) || this.reservedIds.has(id);
    if (!taken(base)) return base;
    for (let i = 2; i < 10000; i++) {
      const candidate = `${base}-${i}`;
      if (!taken(candidate)) return candidate;
    }
    throw new OfficialError(409, 'PROVIDER_EXISTS', '无法生成唯一的服务商 ID');
  }

  createProvider(input = {}) {
    const presetId = typeof input.presetId === 'string' ? input.presetId : '';
    const preset = getPreset(presetId);
    if (!preset) throw new OfficialError(400, 'VALIDATION_ERROR', `未知的服务商预设: ${presetId || '(空)'}`);
    const normalized = normalizeProviderInput(preset.id, input, { existing: null });
    if (!normalized.id) normalized.id = this._uniqueId(preset.id);
    else if (this.reservedIds.has(normalized.id)) {
      throw new OfficialError(400, 'VALIDATION_ERROR', `服务商 ID 「${normalized.id}」为内置内核保留，请换一个`);
    } else if (this.store.hasProvider(normalized.id)) {
      throw new OfficialError(409, 'PROVIDER_EXISTS', `服务商 ID 已存在: ${normalized.id}`);
    }
    const key = validateKey(input.apiKey ?? '');
    const now = nowIso();
    const record = { ...normalized, createdAt: now, updatedAt: now };
    this.store.upsertProvider(record);
    if (key) {
      try {
        this.store.setKey(record.id, key);
      } catch (err) {
        // Key store unreadable/corrupt: roll back the half-created provider.
        try { this.store.removeProvider(record.id); } catch {}
        throw new OfficialError(500, 'SECRETS_WRITE_FAILED', `保存 API Key 失败: ${err?.message || err}`);
      }
    }
    this._log('INFO', `已添加官方服务商: ${record.name} (${record.id}，预设 ${preset.id})${key ? '，已保存 API Key' : '，尚未配置 API Key'}`);
    this._bump();
    return this._publicProvider(record.id);
  }

  updateProvider(id, input = {}) {
    const existing = this.store.getProvider(id);
    if (!existing) throw new OfficialError(404, 'UNKNOWN_PROVIDER', `未知的服务商: ${id}`);
    const normalized = normalizeProviderInput(existing.presetId, input, { existing });
    const baseChanged = normalized.baseUrl !== existing.baseUrl;
    const record = {
      ...existing,
      ...normalized,
      id: existing.id,
      models: baseChanged ? [] : normalized.models,
      modelsFetchedAt: baseChanged ? null : normalized.modelsFetchedAt,
      createdAt: existing.createdAt,
      updatedAt: nowIso(),
    };
    // Apply the key change first: if secrets.json is unreadable the provider
    // record stays untouched instead of half-updating.
    if (input.clearKey === true) {
      this.store.deleteKey(id);
    } else if (input.apiKey !== undefined && input.apiKey !== null) {
      const key = validateKey(input.apiKey);
      if (key) {
        try {
          this.store.setKey(id, key);
        } catch (err) {
          throw new OfficialError(500, 'SECRETS_WRITE_FAILED', `保存 API Key 失败: ${err?.message || err}`);
        }
      }
    }
    this.store.upsertProvider(record);
    const hasKey = this.store.hasKey(id);
    this._log('INFO', `已更新官方服务商: ${record.name} (${record.id})${hasKey ? '' : '（未配置 API Key）'}`);
    this._bump();
    return this._publicProvider(record.id);
  }

  deleteProvider(id) {
    const existing = this.store.getProvider(id);
    if (!existing) throw new OfficialError(404, 'UNKNOWN_PROVIDER', `未知的服务商: ${id}`);
    this.store.removeProvider(id);
    this.store.deleteKey(id);
    this._log('INFO', `已删除官方服务商: ${existing.name} (${existing.id})`);
    this._bump();
    return { ok: true, deleted: id };
  }

  // ---- model discovery / connectivity test ----

  _modelsApiUrl(provider, preset) {
    const base = resolveBaseUrl(provider);
    if (preset.id === 'azure-openai') {
      const pathPart = preset.routes.models || '/openai/models';
      return `${joinUrl(base, pathPart)}?api-version=${encodeURIComponent(provider.apiVersion || '2024-10-21')}`;
    }
    const pathPart = preset.modelDiscovery?.path || preset.routes?.models || '/models';
    return joinUrl(base, pathPart);
  }

  async _discoverModels(provider, key, timeoutMs = DISCOVERY_TIMEOUT_MS) {
    const preset = getPreset(provider.presetId);
    if (!preset) throw new OfficialError(400, 'VALIDATION_ERROR', `未知的服务商预设: ${provider.presetId}`);
    const url = this._modelsApiUrl(provider, preset);
    const headers = {
      accept: 'application/json',
      'accept-encoding': 'identity',
      'user-agent': 'ai-gateway-hub/official',
      ...buildAuthHeaders(preset, provider, key),
    };
    let res;
    try {
      res = await fetch(url, { method: 'GET', headers, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    } catch (err) {
      const reason = err?.name === 'TimeoutError' ? '请求超时' : (err?.message || String(err));
      throw new OfficialError(502, 'MODEL_DISCOVERY_FAILED', `获取模型列表失败: ${reason}`);
    }
    let text;
    try {
      text = await readErrorBody(res);
    } catch (err) {
      // 2xx 但响应体没读完（超时/中断）：必须当成发现失败，不能把残缺体
      // 当成合法空目录。非 2xx 时状态码本身已足够，不应被读取失败盖掉。
      if (res.ok) {
        throw new OfficialError(502, 'MODEL_DISCOVERY_FAILED',
          `获取模型列表失败: 响应体未完整读取（${err?.code || 'unknown'}）`);
      }
      text = `[错误响应体读取失败：${err?.code || 'unknown'}]`;
    }
    if (!res.ok) {
      throw new OfficialError(502, 'MODEL_DISCOVERY_FAILED', `获取模型列表失败: HTTP ${res.status} ${upstreamErrorMessage(text, '')}`.trim());
    }
    // 空体不算合法目录：合法的 /models 至少是一个 JSON 对象或数组。
    if (!String(text).trim()) {
      throw new OfficialError(502, 'MODEL_DISCOVERY_FAILED', '获取模型列表失败: 上游返回空响应体');
    }
    let json;
    try { json = JSON.parse(text); } catch {
      throw new OfficialError(502, 'MODEL_DISCOVERY_FAILED', '获取模型列表失败: 上游返回的不是合法 JSON');
    }
    return parseModelList(json);
  }

  async listLiveModels({ timeoutMs = 8000 } = {}) {
    const providers = this.store.listProviders();
    const tasks = providers.map(async (provider) => {
      const preset = getPreset(provider.presetId);
      const protocols = Array.isArray(provider.protocols) && provider.protocols.length
        ? [...provider.protocols]
        : [...(preset?.protocols || [])];
      const base = {
        providerId: provider.id,
        name: provider.name,
        presetId: provider.presetId,
        protocols,
      };
      if (!preset) {
        return { ...base, ok: false, code: 'INVALID_PROVIDER', error: '未知的服务商预设', models: [] };
      }
      const key = this.store.getKey(provider.id);
      if (!key) {
        return { ...base, ok: false, code: 'PROVIDER_WITHOUT_KEY', error: '未配置 API Key', models: [] };
      }
      if (preset.modelDiscovery?.mode === 'manual') {
        return { ...base, ok: true, models: effectiveModels(provider).map((id) => ({ id })) };
      }
      try {
        const ids = await this._discoverModels(provider, key, timeoutMs);
        // Manual models are merged with the discovered list (dedupe); otherwise
        // models the admin added by hand could be listed in state but never
        // resolved or returned by /v1/models.
        const merged = [...new Set([...effectiveModels(provider), ...ids])];
        return { ...base, ok: true, models: merged.map((id) => ({ id })) };
      } catch (err) {
        // 模型发现失败 ≠ 推理不可用：管理员手动配置的模型（以及上一次成功
        // 发现得到的缓存）依然可以路由。两件事分开报：ok=false 表示发现失败，
        // manualOnly=true 表示仍有可用模型。
        const manual = effectiveModels(provider);
        return {
          ...base,
          ok: false,
          manualOnly: manual.length > 0,
          code: err?.code || 'MODEL_DISCOVERY_FAILED',
          error: String(err?.message || err).slice(0, 300),
          models: manual.map((id) => ({ id })),
        };
      }
    });
    return Promise.all(tasks);
  }

  async refreshModels(id) {
    const provider = this.store.getProvider(id);
    if (!provider) throw new OfficialError(404, 'UNKNOWN_PROVIDER', `未知的服务商: ${id}`);
    const key = this.store.getKey(id);
    if (!key) throw new OfficialError(400, 'PROVIDER_WITHOUT_KEY', '该服务商尚未配置 API Key');
    const preset = getPreset(provider.presetId);
    if (preset?.modelDiscovery?.mode !== 'api') {
      this._log('INFO', `服务商 ${provider.name} (${provider.id}) 使用手动模型列表，无需刷新`);
      this._bump();
      const pub = this._publicProvider(id);
      return { models: pub.models, discovered: pub.discoveredModels, fetchedAt: pub.modelsFetchedAt, manualMode: true };
    }
    const discovered = await this._discoverModels(provider, key);
    const current = this.store.getProvider(id);
    if (!current) throw new OfficialError(404, 'UNKNOWN_PROVIDER', `未知的服务商: ${id}`);
    current.models = discovered;
    current.modelsFetchedAt = nowIso();
    this.store.upsertProvider(current);
    this._log('INFO', `已刷新服务商 ${current.name} (${current.id}) 模型列表（${discovered.length} 个）`);
    this._bump();
    const pub = this._publicProvider(id);
    return { models: pub.models, discovered: pub.discoveredModels, fetchedAt: pub.modelsFetchedAt, manualMode: false };
  }

  async testProvider(id) {
    const provider = this.store.getProvider(id);
    if (!provider) throw new OfficialError(404, 'UNKNOWN_PROVIDER', `未知的服务商: ${id}`);
    const key = this.store.getKey(id);
    if (!key) throw new OfficialError(400, 'PROVIDER_WITHOUT_KEY', '该服务商尚未配置 API Key');
    const preset = getPreset(provider.presetId);
    const url = this._modelsApiUrl(provider, preset);
    const headers = {
      accept: 'application/json',
      'accept-encoding': 'identity',
      'user-agent': 'ai-gateway-hub/official',
      ...buildAuthHeaders(preset, provider, key),
    };
    const started = Date.now();
    let result;
    try {
      const res = await fetch(url, { method: 'GET', headers, signal: AbortSignal.timeout(TEST_TIMEOUT_MS), redirect: 'error' });
      const status = res.status;
      let text = '';
      try {
        text = await readTextLimited(res, 64 * 1024);
      } catch (err) {
        // 连接测试只需要状态码和一点点错误详情；响应体过大不影响「服务可达」的判断。
        if (err?.code !== 'BODY_TOO_LARGE') throw err;
      }
      const latencyMs = Date.now() - started;
      const manual = preset?.modelDiscovery?.mode === 'manual';
      if (status >= 200 && status < 300) {
        result = { ok: true, status, message: `连接成功（HTTP ${status}）`, latencyMs };
      } else if (status === 401 || status === 403) {
        result = { ok: false, status, message: `鉴权失败（HTTP ${status}），请检查 API Key`, latencyMs };
      } else if (manual && (status === 404 || status === 405)) {
        result = { ok: true, status, message: `服务可达（HTTP ${status}，该服务商不提供模型列表接口）`, latencyMs };
      } else {
        const detail = upstreamErrorMessage(text, '');
        result = { ok: false, status, message: `上游返回 HTTP ${status}${detail ? `: ${detail}` : ''}`, latencyMs };
      }
    } catch (err) {
      const latencyMs = Date.now() - started;
      const reason = err?.name === 'TimeoutError' ? '请求超时' : (err?.message || String(err));
      result = { ok: false, status: 0, message: `连接失败: ${reason}`, latencyMs };
    }
    const record = { ...result, at: nowIso() };
    const current = this.store.getProvider(id);
    if (current) {
      current.lastTest = record;
      this.store.upsertProvider(current);
    }
    this._log(result.ok ? 'INFO' : 'WARN', `服务商 ${provider.name} (${provider.id}) 连接测试${result.ok ? '通过' : '失败'}: ${result.message}`);
    this._bump();
    return { ...result, lastTest: record };
  }

  // ---- /v1 API forwarding ----

  resolveProvider(providerId, protocol) {
    const provider = this.store.getProvider(providerId);
    if (!provider) throw new OfficialError(404, 'UNKNOWN_PROVIDER', `未知的服务商: ${providerId}`);
    const key = this.store.getKey(providerId);
    if (!key) throw new OfficialError(503, 'PROVIDER_WITHOUT_KEY', `服务商「${provider.name}」未配置 API Key`);
    const preset = getPreset(provider.presetId);
    if (!preset) throw new OfficialError(400, 'INVALID_PROVIDER', `未知的服务商预设: ${provider.presetId}`);
    if (protocol && (!Array.isArray(provider.protocols) || !provider.protocols.includes(protocol))) {
      throw new OfficialError(400, 'protocol_not_supported', `服务商「${provider.name}」未启用协议 ${protocol}`);
    }
    return { provider, key, preset };
  }

  _buildUpstreamRequest({ protocol, provider, preset, body, model, query }) {
    const baseUrl = resolveBaseUrl(provider);
    let url = '';
    let upstreamBody;
    if (preset.id === 'azure-openai') {
      const routeKey = protocol === 'responses' ? 'responses' : 'chat';
      const tmpl = preset.routes[routeKey];
      if (!tmpl) throw new OfficialError(400, 'protocol_not_supported', `服务商 ${provider.name} 不支持协议 ${protocol}`);
      const deployment = provider.deployment || model;
      const pathPart = tmpl.replace('{deployment}', encodeURIComponent(deployment));
      const apiVersion = provider.apiVersion || '2024-10-21';
      url = `${joinUrl(baseUrl, pathPart)}?api-version=${encodeURIComponent(apiVersion)}`;
      upstreamBody = { ...body, model };
      return { url, upstreamBody, translateChat: false, protocol };
    }
    if (preset.id === 'anthropic') {
      const route = protocol === 'chat.completions' ? preset.routes.chat : preset.routes.messages;
      url = joinUrl(baseUrl, route || '/v1/messages');
      if (query) url += `?${query}`;
      if (protocol === 'chat.completions') {
        upstreamBody = translateChatRequestToAnthropic(body, model, body?.reasoning_effort);
        return { url, upstreamBody, translateChat: true, protocol };
      }
      upstreamBody = { ...body, model };
      applyReasoningEffortToAnthropic(upstreamBody, body?.reasoning_effort);
      return { url, upstreamBody, translateChat: false, protocol };
    }
    const routeKey = protocol === 'chat.completions' ? 'chat' : protocol === 'responses' ? 'responses' : 'messages';
    const route = preset.routes?.[routeKey];
    if (!route) throw new OfficialError(400, 'protocol_not_supported', `服务商 ${provider.name} 不支持协议 ${protocol}`);
    url = joinUrl(baseUrl, route);
    if (query) url += `?${query}`;
    upstreamBody = { ...body, model };
    return { url, upstreamBody, translateChat: false, protocol };
  }

  async _sendTranslatedAnthropicError(res, upstream, text) {
    const status = upstream.status >= 400 && upstream.status <= 599 ? upstream.status : 502;
    const message = upstreamErrorMessage(text, `上游返回 HTTP ${upstream.status}`);
    sendOpenAiError(res, status, message, { type: openAiTypeForStatus(status), code: 'upstream_error' });
  }

  /**
   * 流已经开始时，失败要怎么写回客户端。
   *
   * 返回 OpenAI 兼容的 error 对象（调用方包成 `data: {...}` 写进 SSE），
   * 或 null 表示「客户端自己断的，不用写」（写也写不进去）。
   * 关键：超时不能静默 end()，否则客户端看到的是 HTTP 200 + 被截断的流。
   */
  async _streamFailureMessage(err, ac, timeoutInfo) {
    const reason = timeoutInfo?.reason;
    if (reason === 'stream_idle_timeout') {
      return { message: `上游流式响应空闲超时（${this.streamIdleTimeoutMs}ms 无数据）`, type: 'upstream_timeout', code: 'upstream_idle_timeout' };
    }
    if (reason === 'total_timeout') {
      return { message: `上游响应总时长超时（${this.inferenceTimeoutMs}ms）`, type: 'upstream_timeout', code: 'upstream_timeout' };
    }
    if (ac?.signal?.aborted) return null;   // 客户端主动断开或已 abort
    if (err) {
      return { message: sanitizeClientError(`上游流式响应中断: ${err?.message || String(err)}`), type: 'upstream_error', code: 'upstream_error' };
    }
    return null;
  }

  async _forwardTranslatedAnthropicChat({ req, res, upstream, ac, body, model, provider, logCtx, armIdle, timeoutInfo }) {
    const contentType = String(upstream.headers.get('content-type') || '').toLowerCase();
    const wantsStream = Boolean(body.stream);
    if (!upstream.ok) {
      const text = await readErrorDetail(upstream);
      await this._sendTranslatedAnthropicError(res, upstream, text);
      logCtx.status = upstream.status;
      return;
    }
    if (wantsStream && contentType.includes('text/event-stream') && upstream.body) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      logCtx.status = 200;
      // 空闲计时必须从「开始等第一个有效事件」就启动，不能等第一个转换输出。
      // 否则上游返回 200 + SSE 头但一直不发有效事件时，idle 永不生效，
      // 只能等总超时（实测：idle 400ms 失效，20s 后被总超时结束）。
      if (armIdle) armIdle();
      try {
        for await (const chunk of translateAnthropicSse(upstream.body, model)) {
          if (armIdle) armIdle();
          const ok = await writeChunk(res, chunk);
          if (!ok) { ac.abort(); break; }
        }
      } catch (err) {
        const msg = await this._streamFailureMessage(err, ac, timeoutInfo);
        if (msg) {
          try { await writeChunk(res, `data: ${JSON.stringify({ error: msg })}\n\n`); } catch {}
        }
      } finally {
        if (!res.writableEnded && !res.destroyed) res.end();
      }
      return;
    }
    // 2xx 非流式响应体：读不完整必须当成失败，不能 JSON.parse 成 {} 冒充成功。
    let text;
    try {
      text = await readErrorBody(upstream);
    } catch (err) {
      sendOpenAiError(res, 502, `上游响应体未完整读取（${err?.code || 'unknown'}）`, { type: 'api_error', code: 'incomplete_upstream_response' });
      logCtx.status = 502;
      return;
    }
    let json;
    try { json = JSON.parse(text); } catch {
      sendOpenAiError(res, 502, '上游返回的不是合法 JSON', { type: 'api_error', code: 'invalid_upstream_response' });
      logCtx.status = 502;
      return;
    }
    if (wantsStream) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      logCtx.status = 200;
      const translated = translateAnthropicResponse(json, model);
      const chunk = {
        id: translated.id,
        object: 'chat.completion.chunk',
        created: translated.created,
        model: translated.model,
        choices: [{
          index: 0,
          delta: { role: 'assistant', content: translated.choices[0].message.content || '' },
          finish_reason: translated.choices[0].finish_reason,
        }],
      };
      await writeChunk(res, `data: ${JSON.stringify(chunk)}\n\n`);
      await writeChunk(res, 'data: [DONE]\n\n');
      if (!res.writableEnded) res.end();
      return;
    }
    sendJson(res, 200, translateAnthropicResponse(json, model));
    logCtx.status = 200;
  }

  async _forwardPassthrough({ req, res, upstream, ac, logCtx, armIdle, timeoutInfo }) {
    if (!upstream.ok) {
      const text = await readErrorDetail(upstream);
      const ct = String(upstream.headers.get('content-type') || '').toLowerCase();
      const contentType = (ct.includes('json') || ct.includes('text/')) ? upstream.headers.get('content-type') : 'application/json; charset=utf-8';
      const raw = contentType.includes('json') && !ct.includes('json')
        ? JSON.stringify({ error: { message: upstreamErrorMessage(text, `上游返回 HTTP ${upstream.status}`), type: 'upstream_error', code: 'upstream_error' } })
        : text;
      res.writeHead(upstream.status, { 'content-type': contentType, 'cache-control': 'no-store' });
      res.end(raw);
      logCtx.status = upstream.status;
      return;
    }
    const headers = { 'cache-control': 'no-cache' };
    const ct = upstream.headers.get('content-type');
    if (ct) headers['content-type'] = ct;
    const isStream = Boolean(ct && ct.toLowerCase().includes('text/event-stream'));
    if (isStream) headers['x-accel-buffering'] = 'no';
    res.writeHead(upstream.status, headers);
    logCtx.status = upstream.status;
    if (!upstream.body) { res.end(); return; }
    if (isStream && armIdle) armIdle();
    try {
      for await (const chunk of upstream.body) {
        if (isStream && armIdle) armIdle();
        const ok = await writeChunk(res, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        if (!ok) { ac.abort(); break; }
      }
    } catch (err) {
      // 超时（总时长/流空闲）不能静默结束：客户端会看到 HTTP 200 + 截断的流。
      // 流式：写一条 OpenAI 兼容的 SSE error 事件再结束；
      // 非流式：HTTP 头已经发出，状态码改不了，只能断开连接让客户端识别不完整。
      const timeoutMsg = await this._streamFailureMessage(err, ac, timeoutInfo);
      if (timeoutMsg && isStream && !res.destroyed) {
        try { await writeChunk(res, `data: ${JSON.stringify({ error: timeoutMsg })}\n\n`); } catch {}
        try { await writeChunk(res, 'data: [DONE]\n\n'); } catch {}
      } else if (timeoutMsg && !isStream && !res.destroyed) {
        // 非流式 JSON 已经开始，无法改状态码：中断连接，不伪装成完整响应。
        try { res.destroy(); } catch {}
        logCtx.status = 504;
        return;
      } else if (!ac.signal.aborted && !res.destroyed && !timeoutMsg) {
        try { res.destroy(); } catch {}
      }
    } finally {
      // 已经 destroy 的响应不再 end()，避免在已断开的连接上再触发一次写入。
      if (!res.writableEnded && !res.destroyed) res.end();
    }
  }

  async tryInference(req, res, { rawPathname, query = '', method = 'POST', providerId, model, body } = {}) {
    const started = Date.now();
    const upperMethod = String(method || req.method || 'POST').toUpperCase();
    const pathname = String(rawPathname || '/').replace(/\/+$/, '') || '/';
    const protocol = pathname === '/v1/chat/completions' ? 'chat.completions'
      : pathname === '/v1/responses' ? 'responses'
        : pathname === '/v1/messages' ? 'messages' : null;
    const logCtx = { status: 0 };
    const finishLog = (provider, rawModel, extra = '') => {
      const ms = Date.now() - started;
      const lvl = logCtx.status >= 500 ? 'ERROR' : logCtx.status >= 400 ? 'WARN' : 'INFO';
      const parts = [
        `${upperMethod} ${sanitizeLogValue(pathname)}`,
        `provider=${sanitizeLogValue(provider?.id || providerId || '-')}`,
        `model=${sanitizeLogValue(rawModel || model || '-')}`,
        `status=${logCtx.status || '-'}`,
        `${ms}ms`,
      ];
      if (extra) parts.push(extra);
      this._log(lvl, `[官方API] ${parts.join(' ')}`);
    };

    if (!protocol) {
      return { handled: false, retryable: false, status: 404, code: 'not_found', message: `未知的 API 路径: ${pathname}` };
    }
    if (upperMethod !== 'POST') {
      return { handled: false, retryable: false, status: 405, code: 'method_not_allowed', message: `仅支持 POST ${pathname}` };
    }
    // 客户端已经断开就不要发上游请求（网关侧可能已检查过，这里是第二道防线）。
    if (res.destroyed || res.writableEnded) {
      return { handled: true, status: 499, code: 'client_closed', providerId, model: String(model || '').trim() };
    }
    const rawModel = String(model || '').trim();
    if (!rawModel) {
      return { handled: false, retryable: false, status: 400, code: 'model_required', message: '缺少 model 字段' };
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return { handled: false, retryable: false, status: 400, code: 'invalid_json', message: '请求体不是合法的 JSON 对象' };
    }

    let ctx;
    try {
      ctx = this.resolveProvider(providerId, protocol);
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : 503;
      const code = err?.code || 'source_unavailable';
      const retryable = code === 'UNKNOWN_PROVIDER' || code === 'PROVIDER_WITHOUT_KEY' || status >= 500;
      if (retryable) logCtx.status = status;
      finishLog(null, rawModel, retryable ? 'source unavailable' : 'invalid candidate');
      return { handled: false, retryable, status, code, message: err?.message || String(err), providerId, model: rawModel };
    }
    const { provider, key, preset } = ctx;

    let built;
    try {
      built = this._buildUpstreamRequest({ protocol, provider, preset, body, model: rawModel, query });
    } catch (err) {
      const isTranslate = err?.code === 'PROTOCOL_TRANSLATION_ERROR';
      const status = err instanceof OfficialError ? err.status : 400;
      const code = isTranslate ? 'protocol_translation_error' : (err?.code || 'bad_request');
      finishLog(provider, rawModel, 'build request failed');
      // 转换失败是客户端请求的问题（非法工具参数），必须明确告知，
      // 不能静默降级成空对象继续跑。
      if (isTranslate && !res.headersSent) {
        sendOpenAiError(res, status, err.message, { type: 'invalid_request_error', code });
        return { handled: true, status, code, providerId, model: rawModel };
      }
      return { handled: false, retryable: false, status, code, message: err?.message || String(err), providerId, model: rawModel };
    }

    const headers = {
      accept: body.stream ? 'text/event-stream' : 'application/json',
      'content-type': 'application/json',
      'accept-encoding': 'identity',
      'user-agent': 'ai-gateway-hub/official',
      ...buildAuthHeaders(preset, provider, key),
    };
    if (preset.id === 'anthropic' && typeof req.headers['anthropic-beta'] === 'string' && req.headers['anthropic-beta']) {
      headers['anthropic-beta'] = req.headers['anthropic-beta'];
    }

    const ac = new AbortController();
    let clientClosed = false;
    const onClose = () => { if (!res.writableEnded) { clientClosed = true; ac.abort(); } };
    res.on('close', onClose);

    // 网关侧超时（与客户端断开分开记录）：
    //   totalTimer  请求总时长上限，到点无论上游在干什么都 abort
    //   idleTimer   流式空闲上限，每收到一块就重置；只在流式且有数据时生效
    let timeoutReason = null;
    const clearTimers = () => {
      if (totalTimer) { clearTimeout(totalTimer); totalTimer = null; }
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    };
    const abortWith = (reason) => {
      if (!timeoutReason) timeoutReason = reason;
      try { ac.abort(); } catch {}
    };
    let totalTimer = setTimeout(() => abortWith('total_timeout'), this.inferenceTimeoutMs);
    let idleTimer = null;
    // 空闲计时器只在流式转发阶段启动：非流式请求只有总超时。
    const armIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => abortWith('stream_idle_timeout'), this.streamIdleTimeoutMs);
    };

    let upstream;
    try {
      upstream = await fetch(built.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(built.upstreamBody),
        signal: ac.signal,
        redirect: 'error',
      });
    } catch (err) {
      clearTimers();
      res.off('close', onClose);
      if (timeoutReason) {
        // 上游还没回应就超时：明确区分「等响应超时」与「客户端主动断开」。
        const code = timeoutReason === 'stream_idle_timeout' ? 'upstream_idle_timeout' : 'upstream_timeout';
        logCtx.status = 504;
        finishLog(provider, rawModel, `gateway ${code}`);
        if (!res.headersSent) {
          sendOpenAiError(res, 504, `官方服务商响应超时（${timeoutReason === 'stream_idle_timeout' ? '流式空闲' : '总时长'} ${timeoutReason === 'stream_idle_timeout' ? this.streamIdleTimeoutMs : this.inferenceTimeoutMs}ms）`, { type: 'upstream_timeout', code });
        } else if (!res.destroyed) {
          try { res.destroy(); } catch {}
        }
        return { handled: true, status: 504, code, providerId, model: rawModel };
      }
      if (ac.signal.aborted || res.destroyed) {
        logCtx.status = 499;
        finishLog(provider, rawModel, 'client closed');
        return { handled: true, status: 499, providerId, model: rawModel };
      }
      const reason = err?.name === 'TimeoutError' ? '请求超时' : (err?.message || String(err));
      const code = err?.name === 'TimeoutError' ? 'upstream_timeout' : 'upstream_unreachable';
      logCtx.status = err?.name === 'TimeoutError' ? 504 : 502;
      finishLog(provider, rawModel, `retryable ${code}`);
      return {
        handled: false, retryable: true, status: err?.name === 'TimeoutError' ? 504 : 502,
        code, message: `官方服务商请求失败: ${reason}`, providerId, model: rawModel,
      };
    }

    if (!upstream.ok) {
      const text = await readErrorDetail(upstream);
      res.off('close', onClose);
      // 非 2xx 也是完整路径：必须清掉总超时/空闲计时器，否则每次错误响应都会
      // 留下一个挂起的 setTimeout（实测 30 次非 2xx → 30 个未清理的 timer）。
      clearTimers();
      logCtx.status = upstream.status >= 400 ? upstream.status : 502;
      if (upstream.status === 404) {
        const message = upstreamErrorMessage(text, `上游返回 HTTP ${upstream.status}`);
        finishLog(provider, rawModel, 'retryable model_not_found');
        return { handled: false, retryable: true, status: 404, code: 'model_not_found', message, providerId, model: rawModel };
      }
      finishLog(provider, rawModel, 'upstream error');
      if (built.translateChat) {
        const message = upstreamErrorMessage(text, `上游返回 HTTP ${upstream.status}`);
        sendOpenAiError(res, logCtx.status, message, { type: openAiTypeForStatus(logCtx.status), code: 'upstream_error' });
      } else {
        const rawCt = String(upstream.headers.get('content-type') || '');
        const ct = rawCt.toLowerCase();
        const contentType = (ct.includes('json') || ct.includes('text/')) ? rawCt : 'application/json; charset=utf-8';
        const raw = contentType.includes('json') && !ct.includes('json')
          ? JSON.stringify({ error: { message: upstreamErrorMessage(text, `上游返回 HTTP ${upstream.status}`), type: 'upstream_error', code: 'upstream_error' } })
          : text;
        res.writeHead(upstream.status, { 'content-type': contentType, 'cache-control': 'no-store' });
        res.end(raw);
      }
      return { handled: true, status: logCtx.status, providerId, model: rawModel };
    }

    let failure = null;
    // 把「超时原因」暴露给转发函数：它们负责在流已经开始时写 SSE 错误事件，
    // 否则超时只会静默 res.end()，客户端看到 HTTP 200 + 被截断的流。
    const timeoutInfo = { get reason() { return timeoutReason; } };
    try {
      if (built.translateChat) {
        await this._forwardTranslatedAnthropicChat({ req, res, upstream, ac, body, model: rawModel, provider, logCtx, armIdle, timeoutInfo });
      } else {
        await this._forwardPassthrough({ req, res, upstream, ac, logCtx, armIdle, timeoutInfo });
      }
    } catch (err) {
      failure = err;
      if (!res.headersSent) {
        sendOpenAiError(res, 502, sanitizeClientError(`官方服务商响应处理失败: ${err?.message || String(err)}`), { type: 'upstream_error', code: 'upstream_error' });
        logCtx.status = 502;
      } else if (!res.destroyed) {
        try { res.destroy(); } catch {}
      }
    } finally {
      clearTimers();
      res.off('close', onClose);
      if (timeoutReason) {
        const code = timeoutReason === 'stream_idle_timeout' ? 'upstream_idle_timeout' : 'upstream_timeout';
        if (!logCtx.status || logCtx.status === 200) logCtx.status = 504;
        finishLog(provider, rawModel, `gateway ${code}`);
        return { handled: true, status: 504, code, providerId, model: rawModel };
      }
      // 客户端主动断开优先于 200：流已经开始但没写完，对调用方而言是 499。
      if (clientClosed) {
        logCtx.status = 499;
        finishLog(provider, rawModel, 'client closed');
        return { handled: true, status: 499, code: 'client_closed', providerId, model: rawModel };
      }
      if (ac.signal.aborted && !logCtx.status) logCtx.status = 499;
    }
    if (res.destroyed && ac.signal.aborted && logCtx.status === 0) logCtx.status = 499;
    finishLog(provider, rawModel);
    return {
      handled: true,
      status: logCtx.status || (failure ? 502 : 200),
      providerId,
      model: rawModel,
    };
  }
}

export { OfficialError, getPreset, listPresets };
