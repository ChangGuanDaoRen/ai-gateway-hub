// Azure OpenAI: endpoint + api-version + deployment URL template, api-key auth.
import { OpenAICompatibleProvider } from './openai-compatible.mjs';
import { ProviderError, fetchJson, joinUrl, openUpstreamStream } from '../http-client.mjs';

export class AzureOpenAIProvider extends OpenAICompatibleProvider {
  _apiVersion() {
    return this.config.apiVersion || '2024-10-21';
  }

  _deployment(model) {
    return this.config.deployment || model || '';
  }

  _modelsUrl() {
    const base = joinUrl(this.config.baseUrl, '/openai/models');
    return `${base}?api-version=${encodeURIComponent(this._apiVersion())}`;
  }

  _urlFor(protocol, model) {
    const deployment = encodeURIComponent(this._deployment(model));
    if (protocol === 'chat.completions') {
      return `${joinUrl(this.config.baseUrl, `/openai/deployments/${deployment}/chat/completions`)}?api-version=${encodeURIComponent(this._apiVersion())}`;
    }
    if (protocol === 'responses') {
      return `${joinUrl(this.config.baseUrl, `/openai/deployments/${deployment}/responses`)}?api-version=${encodeURIComponent(this._apiVersion())}`;
    }
    return null;
  }

  async listModels() {
    const mode = this.config.modelDiscovery?.mode || 'manual';
    if (mode !== 'api') {
      const source = mode === 'static' ? 'static-catalog' : 'manual';
      return this.mergeManualModels([], { protocols: this._protocols() })
        .map((m) => ({ ...m, metadataSource: source }));
    }
    const res = await fetchJson(this._modelsUrl(), {
      method: 'GET',
      headers: { accept: 'application/json', 'accept-encoding': 'identity', ...this.authHeaders({ required: true }) },
      timeoutMs: this.config.timeoutMs || 120000,
      providerId: this.id,
    });
    const list = Array.isArray(res.json?.data) ? res.json.data : Array.isArray(res.json?.models) ? res.json.models : [];
    const normalized = list.map((item) => typeof item === 'string' ? { id: item } : { id: item?.id ?? item?.name })
      .filter((m) => typeof m.id === 'string' && m.id.trim());
    return this.mergeManualModels(normalized, { protocols: this._protocols() });
  }

  async testConnection() {
    const started = Date.now();
    try {
      // Even in manual mode, probe the models endpoint for connectivity/auth.
      const res = await fetchJson(this._modelsUrl(), {
        method: 'GET',
        headers: { accept: 'application/json', 'accept-encoding': 'identity', ...this.authHeaders({ required: true }) },
        timeoutMs: this.config.timeoutMs || 120000,
        providerId: this.id,
      });
      const latencyMs = Date.now() - started;
      this._recordHealth(true, { latencyMs });
      return { ok: true, tested: true, latencyMs, modelCount: 0, metadataSource: 'provider-api', status: res.status };
    } catch (err) {
      const latencyMs = Date.now() - started;
      const code = err?.code || 'provider_test_failed';
      const message = err?.message || String(err);
      this._recordHealth(false, { error: `${code}: ${message}`, latencyMs });
      return { ok: false, tested: true, latencyMs, error: { code, status: err?.status ?? 502, message } };
    }
  }

  async invoke({ protocol, model, request, signal } = {}) {
    this._assertProtocol(protocol);
    const url = this._urlFor(protocol, model);
    if (!url) {
      throw new ProviderError('protocol_not_supported',
        `provider ${this.id} has no route for protocol ${protocol}`, { status: 400, providerId: this.id });
    }
    const payload = { ...(request || {}), model };
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const headers = this._baseHeaders({ json: true, stream: Boolean(request?.stream) });
    headers['content-length'] = String(body.length);
    return openUpstreamStream(url, {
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
