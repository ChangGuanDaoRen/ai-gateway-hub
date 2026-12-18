// Model routing: public model ID -> provider worker + raw model ID.
import { normalizeProtocols } from './protocol-capabilities.mjs';

export class RoutingError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'RoutingError';
    this.status = status;
    this.code = code;
  }
}

export function routeModel({ registry, workerManager, publicModelId, protocol }) {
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
  let worker;
  try {
    worker = workerManager.get(rec.providerId);
  } catch {
    throw new RoutingError(503, 'provider_not_configured', `provider not configured: ${rec.providerId}`);
  }
  const status = worker.status();
  if (status.process !== 'running' || status.ipc !== 'ready') {
    throw new RoutingError(503, 'worker_unavailable', `provider worker ${rec.providerId} is not ready (process=${status.process}, ipc=${status.ipc})`);
  }
  const protocols = normalizeProtocols(rec.protocols || status.protocols || worker.adapter.apiProtocols || []);
  if (!protocols.includes(protocol)) {
    throw new RoutingError(400, 'protocol_not_supported', `provider ${rec.providerId} does not support ${protocol} for ${publicModelId}`);
  }
  return { record: rec, worker };
}
