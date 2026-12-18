// Model routing: public model ID -> unified Provider adapter + raw model ID.
import { normalizeProtocols } from './protocol-capabilities.mjs';

export class RoutingError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'RoutingError';
    this.status = status;
    this.code = code;
  }
}

export function routeModel({ registry, workerManager = null, providerManager = null, publicModelId, protocol }) {
  if (typeof publicModelId !== 'string' || !publicModelId) {
    throw new RoutingError(400, 'model_required', 'request body must include a non-empty model');
  }
  const rec = registry.get(publicModelId);
  if (!rec) {
    throw new RoutingError(404, 'model_not_found', `model not found in gateway registry: ${publicModelId}`);
  }
  if (rec.enabled === false) {
    throw new RoutingError(409, 'model_disabled', `model is disabled in gateway registry: ${publicModelId}`);
  }
  const protocols = normalizeProtocols(rec.protocols || []);
  if (!protocols.includes(protocol)) {
    throw new RoutingError(400, 'protocol_not_supported',
      `provider ${rec.providerId} does not support ${protocol} for ${publicModelId}`);
  }
  const providerType = rec.providerType || 'kernel-worker';
  let provider = null;
  if (providerType === 'kernel-worker') {
    if (!workerManager) {
      throw new RoutingError(503, 'provider_not_configured', `worker manager not configured for ${rec.providerId}`);
    }
    let worker;
    try { worker = workerManager.get(rec.providerId); } catch {
      throw new RoutingError(503, 'provider_not_configured', `provider not configured: ${rec.providerId}`);
    }
    const status = worker.status();
    if (status.process !== 'running' || status.ipc !== 'ready') {
      throw new RoutingError(503, 'worker_unavailable',
        `provider worker ${rec.providerId} is not ready (process=${status.process}, ipc=${status.ipc})`);
    }
    const workerProtocols = normalizeProtocols(rec.protocols || status.protocols || worker.adapter.apiProtocols || []);
    if (!workerProtocols.includes(protocol)) {
      throw new RoutingError(400, 'protocol_not_supported',
        `provider ${rec.providerId} does not support ${protocol} for ${publicModelId}`);
    }
    provider = providerManager?.getAdapter(rec.providerId) || null;
    return { record: rec, provider, worker };
  }
  if (!providerManager) {
    throw new RoutingError(503, 'provider_not_configured', `provider manager not configured for ${rec.providerId}`);
  }
  const entry = providerManager.entries.get(rec.providerId);
  if (!entry) {
    throw new RoutingError(503, 'provider_not_configured', `provider not configured: ${rec.providerId}`);
  }
  if (!entry.config.enabled) {
    throw new RoutingError(503, 'provider_disabled', `provider is disabled: ${rec.providerId}`);
  }
  if (entry.config.kind === 'local-runtime' && entry.runtimeConnected === false) {
    throw new RoutingError(503, 'runtime_disconnected', `local runtime ${rec.providerId} is disconnected`);
  }
  const adapterCaps = entry.adapter.getCapabilities();
  const providerProtocols = normalizeProtocols(adapterCaps.protocols || entry.config.protocols || []);
  if (!providerProtocols.includes(protocol)) {
    throw new RoutingError(400, 'protocol_not_supported',
      `provider ${rec.providerId} does not support ${protocol} for ${publicModelId}`);
  }
  return { record: rec, provider: entry.adapter, worker: null };
}
