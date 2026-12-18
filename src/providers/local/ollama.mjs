// Ollama local runtime adapter. Uses Ollama's own /api/tags and /api/show for
// discovery/info, and the OpenAI-compatible /v1/chat/completions endpoint for
// inference. Download/load/unload controls are intentionally not exposed.
import { LocalRuntimeBase } from './local-runtime-base.mjs';
import { fetchJson, joinUrl } from '../http-client.mjs';

export class OllamaProvider extends LocalRuntimeBase {
  getCapabilities() {
    return {
      ...super.getCapabilities(),
      modelManagement: { list: true, info: true, load: false, unload: false, download: false },
    };
  }

  async listModels() {
    const mode = this.config.modelDiscovery?.mode || 'api';
    if (mode === 'manual' || mode === 'static') return super.listModels();
    const url = joinUrl(this.config.baseUrl, '/api/tags');
    const res = await fetchJson(url, {
      method: 'GET',
      headers: this._headers(),
      timeoutMs: this.config.timeoutMs || 120000,
      providerId: this.id,
    });
    const list = Array.isArray(res.json?.models) ? res.json.models : [];
    const normalized = list.map((item) => ({
      id: item?.name || item?.model || item?.id,
      owned_by: 'ollama',
      capabilities: item?.capabilities,
    })).filter((m) => typeof m.id === 'string' && m.id.trim());
    const merged = this.mergeManualModels(normalized, { protocols: this._protocols() });
    return merged.map((m) => ({ ...m, metadataSource: m.metadataSource === 'manual' ? 'manual' : 'runtime-api' }));
  }

  async getModelInfo(model) {
    const res = await fetchJson(joinUrl(this.config.baseUrl, '/api/show'), {
      method: 'POST',
      headers: this._headers({ json: true }),
      body: Buffer.from(JSON.stringify({ name: model }), 'utf8'),
      timeoutMs: this.config.timeoutMs || 120000,
      providerId: this.id,
    });
    return res.json;
  }
}
