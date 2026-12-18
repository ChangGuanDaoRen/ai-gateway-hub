// Manages all worker sessions, events and safe lifecycle operations.
import { BaseWorker } from './base-worker.mjs';
import { RingLog } from '../security/redaction.mjs';

export class WorkerManager {
  constructor(config, { root, secretStore, limits = {}, onEvent = () => {}, gatewayUrl = () => null }) {
    this.root = root;
    this.config = config;
    this.limits = limits;
    this.workers = new Map();
    this.events = new RingLog(limits.maxLogLines || 200);
    this._externalOnEvent = onEvent;
    for (const wcfg of config.workers || []) {
      if (!wcfg || !wcfg.id) throw new Error('worker config requires id');
      if (this.workers.has(wcfg.id)) throw new Error(`duplicate worker id: ${wcfg.id}`);
      const worker = new BaseWorker(wcfg, {
        root,
        secretStore,
        limits,
        onEvent: (ev) => this._onWorkerEvent(ev),
        gatewayUrl,
      });
      this.workers.set(wcfg.id, worker);
    }
  }

  _onWorkerEvent(ev) {
    if (ev.type === 'worker.log') {
      this.events.push(`[${ev.workerId}] ${ev.line}`);
    } else if (ev.type === 'worker.event') {
      this.events.push(`[${ev.workerId}] event ${ev.event}${ev.data ? ` ${JSON.stringify(ev.data)}` : ''}`);
    } else if (ev.type === 'worker.state') {
      const s = ev.status;
      this.events.push(`[${ev.workerId}] process=${s.process} ipc=${s.ipc} api=${s.api}`);
    }
    this._externalOnEvent(ev);
  }

  get(id) {
    const w = this.workers.get(id);
    if (!w) {
      const err = new Error(`unknown worker: ${id}`);
      err.code = 'WORKER_NOT_FOUND';
      throw err;
    }
    return w;
  }

  list() {
    return [...this.workers.values()];
  }

  statuses() {
    return this.list().map((w) => w.status());
  }

  async startAll() {
    const enabled = this.list().filter((w) => w.enabled);
    await Promise.allSettled(enabled.map((w) => w.start()));
    return this.statuses();
  }

  async start(id) {
    return this.get(id).start();
  }

  async stop(id) {
    return this.get(id).stop();
  }

  async restart(id) {
    return this.get(id).restart();
  }

  logs(id, n = 100) {
    return this.get(id).logsTail(n);
  }

  async shutdown() {
    await Promise.allSettled(this.list().map((w) => w.stop()));
  }
}
