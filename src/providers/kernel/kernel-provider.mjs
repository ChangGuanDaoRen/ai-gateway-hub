// Unified Provider adapter for existing stdio kernel workers
// (WorkBuddy / Qoder / Trae / CodeArts). Keeps WorkerManager as the lifecycle
// owner; only adapts the request/response surface to the Provider interface.
import { ProviderError } from '../http-client.mjs';
import { normalizeProviderModel } from '../base-provider.mjs';
import { PROTOCOLS } from '../../routing/protocol-capabilities.mjs';

const PROTOCOL_TO_PATH = Object.freeze({
  [PROTOCOLS.CHAT]: '/v1/chat/completions',
  [PROTOCOLS.RESPONSES]: '/v1/responses',
  [PROTOCOLS.MESSAGES]: '/v1/messages',
});

export class KernelProvider {
  constructor(worker) {
    this.worker = worker;
    this.id = worker.id;
    this.kind = 'kernel-worker';
    this.providerType = 'kernel-worker';
    this.vendor = 'kernel';
    this.displayName = worker.displayName || worker.id;
    this.baseUrl = null;
  }

  _protocols() {
    const status = this.worker.status();
    return status.protocols || this.worker.adapter?.apiProtocols || [];
  }

  getCapabilities() {
    return {
      protocols: [...this._protocols()],
      modelDiscovery: { mode: 'api', path: this.worker.adapter?.modelsPath || '/v1/models' },
      modelManagement: { list: true, info: false, load: false, unload: false, download: false },
      providerType: this.providerType,
      vendor: this.vendor,
    };
  }

  async getHealth() {
    const status = this.worker.status();
    return {
      ok: status.process === 'running' && status.ipc === 'ready' && status.api === 'ok',
      process: status.process,
      ipc: status.ipc,
      api: status.api,
      lastError: status.lastError,
      accounts: status.accounts,
      checkedAt: status.healthCheckedAt,
    };
  }

  async testConnection() {
    const status = this.worker.status();
    const ok = status.process === 'running' && status.ipc === 'ready' && status.api === 'ok';
    return {
      ok,
      tested: true,
      process: status.process,
      ipc: status.ipc,
      api: status.api,
      error: ok ? null : { code: 'worker_unavailable', message: status.lastError || `worker ${status.process}` },
    };
  }

  async listModels() {
    const status = this.worker.status();
    if (status.process !== 'running') {
      throw new ProviderError('worker_unavailable', `worker ${this.id} is not running`, {
        status: 503, providerId: this.id,
      });
    }
    const raw = await this.worker.listModels();
    const protocols = this._protocols();
    return raw.map((item) => normalizeProviderModel(item, {
      providerId: this.id,
      protocols: item?.protocols || protocols,
      metadataSource: 'upstream',
      vendor: this.vendor,
      providerType: this.providerType,
    })).filter(Boolean);
  }

  async invoke({ protocol, model, request, signal } = {}) {
    const status = this.worker.status();
    if (status.process !== 'running' || status.ipc !== 'ready') {
      throw new ProviderError('worker_unavailable',
        `provider worker ${this.id} is not ready (process=${status.process}, ipc=${status.ipc})`,
        { status: 503, providerId: this.id });
    }
    const protocols = this._protocols();
    if (!protocols.includes(protocol)) {
      throw new ProviderError('protocol_not_supported',
        `provider ${this.id} does not support ${protocol}`, { status: 400, providerId: this.id });
    }
    const pathname = PROTOCOL_TO_PATH[protocol];
    if (!pathname) {
      throw new ProviderError('protocol_not_supported', `unsupported protocol: ${protocol}`, {
        status: 400, providerId: this.id,
      });
    }
    const payload = { ...(request || {}), model };
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const headers = {
      accept: request?.stream ? 'text/event-stream' : 'application/json',
      'content-type': 'application/json',
      'content-length': String(body.length),
    };
    if (this.worker.workerApiKey) headers.authorization = `Bearer ${this.worker.workerApiKey}`;
    let managed;
    try {
      managed = this.worker.request({
        method: 'POST',
        path: pathname,
        query: '',
        headers,
        body,
        signal,
      });
    } catch (err) {
      throw new ProviderError(err?.code || 'worker_unavailable', err?.message || String(err), {
        status: 503, providerId: this.id,
      });
    }
    const started = await managed.started;
    const statusCode = started.statusCode;
    const responseHeaders = {};
    for (const [k, v] of Object.entries(started.headers || {})) {
      responseHeaders[String(k).toLowerCase()] = v;
    }
    async function* iterateBody() {
      try {
        for await (const chunk of managed.body) yield chunk;
        await managed.completed;
      } finally {
        // Worker request cleanup is owned by RequestManager; cancel on early
        // consumer exit is best-effort.
      }
    }
    return {
      statusCode,
      headers: responseHeaders,
      body: iterateBody(),
      cancel(reason = 'cancelled') {
        try { managed.cancel(String(reason)); } catch {}
      },
    };
  }

  async shutdown() {}
}
