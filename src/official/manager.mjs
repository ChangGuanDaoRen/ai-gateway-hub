// Official API virtual kernel runtime: provider CRUD, model discovery, health
// tests and /v1/* forwarding/translation (explicit provider routing).
import { EventEmitter } from 'node:events';
import path from 'node:path';
import {
  OfficialError, getPreset, listPresets, normalizeProviderInput, buildAuthHeaders, joinUrl, resolveBaseUrl,
} from './presets.mjs';
import { OfficialStore, effectiveModels } from './store.mjs';
import { translateChatRequestToAnthropic, translateAnthropicResponse, translateAnthropicSse, applyReasoningEffortToAnthropic } from './anthropic-translate.mjs';
import { sendJson, sendOpenAiError, sanitizeClientError } from '../util.mjs';

const DISCOVERY_TIMEOUT_MS = 15000;
const TEST_TIMEOUT_MS = 15000;
const MAX_ERROR_BODY_BYTES = 2 * 1024 * 1024;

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

async function readTextLimited(upstream, maxBytes = MAX_ERROR_BODY_BYTES) {
  try {
    const text = await upstream.text();
    if (text.length > maxBytes) return text.slice(0, maxBytes);
    return text;
  } catch {
    return '';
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
  constructor({ root, secretsFile, stateFile, maxRequestBodyBytes, logger = console, reservedIds = [] } = {}) {
    super();
    this.root = root;
    this.logger = logger;
    this.maxRequestBodyBytes = Number(maxRequestBodyBytes) > 0 ? Number(maxRequestBodyBytes) : 64 * 1024 * 1024;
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
    const text = await readTextLimited(res);
    if (!res.ok) {
      throw new OfficialError(502, 'MODEL_DISCOVERY_FAILED', `获取模型列表失败: HTTP ${res.status} ${upstreamErrorMessage(text, '')}`.trim());
    }
    let json;
    try { json = JSON.parse(text || '{}'); } catch {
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
        return {
          ...base,
          ok: false,
          code: err?.code || 'MODEL_DISCOVERY_FAILED',
          error: String(err?.message || err).slice(0, 300),
          models: [],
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
      const text = await readTextLimited(res, 64 * 1024);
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

  async _forwardTranslatedAnthropicChat({ req, res, upstream, ac, body, model, provider, logCtx }) {
    const contentType = String(upstream.headers.get('content-type') || '').toLowerCase();
    const wantsStream = Boolean(body.stream);
    if (!upstream.ok) {
      const text = await readTextLimited(upstream);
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
      try {
        for await (const chunk of translateAnthropicSse(upstream.body, model)) {
          const ok = await writeChunk(res, chunk);
          if (!ok) { ac.abort(); break; }
        }
      } catch (err) {
        if (!ac.signal.aborted) {
          const msg = sanitizeClientError(`上游流式响应中断: ${err?.message || String(err)}`);
          try { await writeChunk(res, `data: ${JSON.stringify({ error: { message: msg, type: 'upstream_error', code: 'upstream_error' } })}\n\n`); } catch {}
        }
      } finally {
        if (!res.writableEnded) res.end();
      }
      return;
    }
    const text = await readTextLimited(upstream);
    let json;
    try { json = JSON.parse(text || '{}'); } catch {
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

  async _forwardPassthrough({ req, res, upstream, ac, logCtx }) {
    if (!upstream.ok) {
      const text = await readTextLimited(upstream);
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
    if (ct && ct.toLowerCase().includes('text/event-stream')) headers['x-accel-buffering'] = 'no';
    res.writeHead(upstream.status, headers);
    logCtx.status = upstream.status;
    if (!upstream.body) { res.end(); return; }
    try {
      for await (const chunk of upstream.body) {
        const ok = await writeChunk(res, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        if (!ok) { ac.abort(); break; }
      }
    } catch (err) {
      if (!ac.signal.aborted && !res.destroyed) {
        try { res.destroy(); } catch {}
      }
    } finally {
      if (!res.writableEnded) res.end();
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
      const status = err instanceof OfficialError ? err.status : 400;
      const code = err?.code || 'bad_request';
      finishLog(provider, rawModel, 'build request failed');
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
    const onClose = () => { if (!res.writableEnded) ac.abort(); };
    res.on('close', onClose);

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
      res.off('close', onClose);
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
      const text = await readTextLimited(upstream);
      res.off('close', onClose);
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
    try {
      if (built.translateChat) {
        await this._forwardTranslatedAnthropicChat({ req, res, upstream, ac, body, model: rawModel, provider, logCtx });
      } else {
        await this._forwardPassthrough({ req, res, upstream, ac, logCtx });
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
      res.off('close', onClose);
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
