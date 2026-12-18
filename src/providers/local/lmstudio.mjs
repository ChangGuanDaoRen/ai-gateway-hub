// LM Studio local runtime adapter. OpenAI-compatible endpoints plus the LM
// Studio v0 REST API for model status/load/unload. Availability of optional
// Anthropic-compatible /v1/messages depends on the installed LM Studio version
// and must be explicitly enabled in the provider protocols.
import { LocalRuntimeBase } from './local-runtime-base.mjs';
import { fetchJson, joinUrl } from '../http-client.mjs';

export class LMStudioProvider extends LocalRuntimeBase {
  getCapabilities() {
    return {
      ...super.getCapabilities(),
      modelManagement: { list: true, info: true, load: true, unload: true, download: false },
    };
  }

  async listModelStates() {
    const res = await fetchJson(joinUrl(this.config.baseUrl, '/api/v0/models'), {
      method: 'GET',
      headers: this._headers(),
      timeoutMs: this.config.timeoutMs || 120000,
      providerId: this.id,
    });
    const list = Array.isArray(res.json?.data) ? res.json.data
      : Array.isArray(res.json?.models) ? res.json.models : [];
    return list;
  }

  async getModelInfo(model) {
    const res = await fetchJson(joinUrl(this.config.baseUrl, `/api/v0/models/${encodeURIComponent(model)}`), {
      method: 'GET',
      headers: this._headers(),
      timeoutMs: this.config.timeoutMs || 120000,
      providerId: this.id,
    });
    return res.json;
  }

  async loadModel(model) {
    const res = await fetchJson(joinUrl(this.config.baseUrl, '/api/v0/models/load'), {
      method: 'POST',
      headers: this._headers({ json: true }),
      body: Buffer.from(JSON.stringify({ model }), 'utf8'),
      timeoutMs: this.config.timeoutMs || 120000,
      providerId: this.id,
    });
    return res.json;
  }

  async unloadModel(model) {
    const res = await fetchJson(joinUrl(this.config.baseUrl, '/api/v0/models/unload'), {
      method: 'POST',
      headers: this._headers({ json: true }),
      body: Buffer.from(JSON.stringify({ model }), 'utf8'),
      timeoutMs: this.config.timeoutMs || 120000,
      providerId: this.id,
    });
    return res.json;
  }
}
