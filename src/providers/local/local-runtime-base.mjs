// Shared base for loopback local model runtimes (Ollama / LM Studio / vLLM /
// llama.cpp). These runtimes are external processes with their own loopback
// HTTP listener; the Gateway only connects to them as internal dependencies.
import { BaseProvider } from '../base-provider.mjs';
import { ProviderError, fetchJson, joinUrl, openUpstreamStream } from '../http-client.mjs';

export class LocalRuntimeBase extends BaseProvider {
  constructor(config, opts = {}) {
    super(config, opts);
    this.routes = { ...(this.preset.routes || {}), ...(config.routes || {}) };
    this.healthPath = this.preset.healthPath || null;
  }

  _protocols() {
    return this.config.protocols || this.preset.protocols || [];
  }

  _assertProtocol(protocol) {
    if (!this._protocols().includes(protocol)) {
      throw new ProviderError('protocol_not_supported',
        `runtime ${this.id} does not support protocol ${protocol}`, { status: 400, providerId: this.id });
    }
  }

  _headers({ json = false, stream = false } = {}) {
    return {
      accept: stream ? 'text/event-stream' : 'application/json',
      'accept-encoding': 'identity',
      ...(json ? { 'content-type': 'application/json' } : {}),
      ...this.authHeaders({ required: false }),
    };
  }

  _routeFor(protocol) {
    if (protocol === 'chat.completions') return this.routes.chat || '/v1/chat/completions';
    if (protocol === 'responses') return this.routes.responses || '/v1/responses';
    if (protocol === 'messages') return this.routes.messages || '/v1/messages';
    return null;
  }

  _modelsUrl() {
    const path = this.config.modelDiscovery?.path || this.preset.modelDiscovery?.path || this.routes.models || '/v1/models';
    return joinUrl(this.config.baseUrl, path);
  }

  async _probeHealth() {
    const path = this.healthPath || this.config.modelDiscovery?.path || '/v1/models';
    const url = joinUrl(this.config.baseUrl, path);
    return fetchJson(url, {
      method: 'GET',
      headers: this._headers(),
      timeoutMs: Math.min(this.config.timeoutMs || 10000, 15000),
      providerId: this.id,
      allowNonJson: true,
    });
  }

  async testConnection() {
    const started = Date.now();
    try {
      const res = await this._probeHealth();
      const latencyMs = Date.now() - started;
      this._recordHealth(true, { latencyMs });
      return { ok: true, tested: true, latencyMs, status: res.status, healthText: res.text?.slice(0, 80) || null };
    } catch (err) {
      const latencyMs = Date.now() - started;
      const code = err?.code || 'runtime_test_failed';
      const message = err?.message || String(err);
      this._recordHealth(false, { error: `${code}: ${message}`, latencyMs });
      return { ok: false, tested: true, latencyMs, error: { code, status: err?.status ?? 502, message } };
    }
  }

  async listModels() {
    const mode = this.config.modelDiscovery?.mode || 'api';
    if (mode === 'manual' || mode === 'static') {
      const source = mode === 'static' ? 'static-catalog' : 'manual';
      return this.mergeManualModels([], { protocols: this._protocols() })
        .map((m) => ({ ...m, metadataSource: source }));
    }
    const res = await fetchJson(this._modelsUrl(), {
      method: 'GET',
      headers: this._headers(),
      timeoutMs: this.config.timeoutMs || 120000,
      providerId: this.id,
    });
    const json = res.json;
    const list = Array.isArray(json?.data) ? json.data
      : Array.isArray(json?.models) ? json.models
        : Array.isArray(json) ? json : [];
    const normalized = list.map((item) => typeof item === 'string' ? { id: item } : {
      id: item?.id ?? item?.model ?? item?.name,
      owned_by: item?.owned_by || this.vendor,
      capabilities: item?.capabilities,
    }).filter((m) => typeof m.id === 'string' && m.id.trim());
    const merged = this.mergeManualModels(normalized, { protocols: this._protocols() });
    return merged.map((m) => ({ ...m, metadataSource: m.metadataSource === 'manual' ? 'manual' : 'runtime-api' }));
  }

  async invoke({ protocol, model, request, signal } = {}) {
    this._assertProtocol(protocol);
    const route = this._routeFor(protocol);
    if (!route) {
      throw new ProviderError('protocol_not_supported',
        `runtime ${this.id} has no route for protocol ${protocol}`, { status: 400, providerId: this.id });
    }
    const payload = { ...(request || {}), model };
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const headers = this._headers({ json: true, stream: Boolean(request?.stream) });
    headers['content-length'] = String(body.length);
    return openUpstreamStream(joinUrl(this.config.baseUrl, route), {
      method: 'POST',
      headers,
      body,
      timeoutMs: this.config.timeoutMs || 120000,
      streamIdleTimeoutMs: this.config.streamIdleTimeoutMs || this.config.timeoutMs || 120000,
      signal,
      providerId: this.id,
    });
  }
}
