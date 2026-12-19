// Generic OpenAI-compatible cloud provider adapter (also used by Gemini's
// OpenAI-compatible endpoint). Direct HTTPS from the Node Gateway process.
import { BaseProvider } from '../base-provider.mjs';
import { ProviderError, fetchJson, joinUrl, openUpstreamStream } from '../http-client.mjs';

export class OpenAICompatibleProvider extends BaseProvider {
  constructor(config, opts = {}) {
    super(config, opts);
    this.routes = { ...(this.preset.routes || {}), ...(config.routes || {}) };
  }

  _routeFor(protocol) {
    if (protocol === 'chat.completions') return this.routes.chat || '/chat/completions';
    if (protocol === 'responses') return this.routes.responses || '/responses';
    if (protocol === 'messages') return this.routes.messages || '/messages';
    return null;
  }

  _protocols() {
    return this.config.protocols || this.preset.protocols || [];
  }

  _assertProtocol(protocol) {
    if (!this._protocols().includes(protocol)) {
      throw new ProviderError('protocol_not_supported',
        `provider ${this.id} does not support protocol ${protocol}`, { status: 400, providerId: this.id });
    }
  }

  _baseHeaders({ json = false, stream = false } = {}) {
    const headers = {
      accept: stream ? 'text/event-stream' : 'application/json',
      'accept-encoding': 'identity',
      ...(json ? { 'content-type': 'application/json' } : {}),
      ...this.authHeaders({ required: true }),
    };
    if (this.config.preset === 'dashscope' && this.config.workspaceId) {
      headers['X-DashScope-WorkSpace'] = this.config.workspaceId;
    }
    return headers;
  }

  _modelsUrl() {
    const discovery = this.config.modelDiscovery || this.preset.modelDiscovery || {};
    const path = discovery.path || this.routes.models || '/models';
    return joinUrl(this.config.baseUrl, path);
  }

  async _fetchModels(signal = null) {
    const headers = {
      accept: 'application/json',
      'accept-encoding': 'identity',
      ...this.authHeaders({ required: true }),
    };
    if (this.config.preset === 'dashscope' && this.config.workspaceId) {
      headers['X-DashScope-WorkSpace'] = this.config.workspaceId;
    }
    const res = await fetchJson(this._modelsUrl(), {
      method: 'GET',
      headers,
      timeoutMs: this.config.timeoutMs || this.preset.timeoutMs || 120000,
      providerId: this.id,
      ...(signal ? { signal } : {}),
    });
    const json = res.json;
    let list = [];
    if (Array.isArray(json)) list = json;
    else if (Array.isArray(json?.data)) list = json.data;
    else if (Array.isArray(json?.models)) list = json.models;
    else if (Array.isArray(json?.items)) list = json.items;
    const normalized = [];
    for (const item of list) {
      if (typeof item === 'string') {
        normalized.push({ id: item });
        continue;
      }
      if (!item || typeof item !== 'object') continue;
      const rawId = item.id ?? item.name ?? item.model;
      if (typeof rawId !== 'string' || !rawId.trim()) continue;
      normalized.push({
        id: rawId.trim(),
        owned_by: item.owned_by || item.ownedBy || this.vendor,
        capabilities: item.capabilities,
      });
    }
    return normalized;
  }

  async listModels({ forTest = false, signal = null } = {}) {
    const mode = this.config.modelDiscovery?.mode || this.preset.modelDiscovery?.mode || 'api';
    if (mode === 'manual' || mode === 'static') {
      const source = mode === 'static' ? 'static-catalog' : 'manual';
      const manual = this.mergeManualModels([], { protocols: this._protocols() })
        .map((m) => ({ ...m, metadataSource: source }));
      if (forTest) {
        // Even manual providers can probe their configured models endpoint for
        // connectivity/auth when one exists; otherwise report untested.
        if (!this._modelsUrl()) return manual;
        const res = await fetchJson(this._modelsUrl(), {
          method: 'GET',
          headers: this._baseHeaders(),
          timeoutMs: this.config.timeoutMs || this.preset.timeoutMs || 120000,
          providerId: this.id,
          ...(signal ? { signal } : {}),
        });
        if (res.status >= 200 && res.status < 300) return manual;
      }
      return manual;
    }
    const discovered = await this._fetchModels(signal);
    return this.mergeManualModels(discovered, { protocols: this._protocols() });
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

  _buildInvokeBody(protocol, model, request) {
    const payload = { ...(request || {}), model };
    return payload;
  }

  _invokeUrl(protocol) {
    const path = this._routeFor(protocol);
    if (!path) {
      throw new ProviderError('protocol_not_supported',
        `provider ${this.id} has no route for protocol ${protocol}`, { status: 400, providerId: this.id });
    }
    return joinUrl(this.config.baseUrl, path);
  }

  async invoke({ protocol, model, request, signal } = {}) {
    this._assertProtocol(protocol);
    const payload = this._buildInvokeBody(protocol, model, request);
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const headers = this._baseHeaders({ json: true, stream: Boolean(request?.stream) });
    headers['content-length'] = String(body.length);
    const url = this._invokeUrl(protocol);
    return openUpstreamStream(url, {
      method: 'POST',
      headers,
      body,
      timeoutMs: this.config.timeoutMs || this.preset.timeoutMs || 120000,
      streamIdleTimeoutMs: this.config.streamIdleTimeoutMs || this.config.timeoutMs || this.preset.timeoutMs || 120000,
      signal,
      providerId: this.id,
    });
  }
}

export function createOpenAICompatibleProvider(config, opts) {
  return new OpenAICompatibleProvider(config, opts);
}
