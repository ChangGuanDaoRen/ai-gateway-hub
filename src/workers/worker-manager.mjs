// Manages all worker sessions, events and safe lifecycle operations.
import fs from 'node:fs';
import path from 'node:path';
import { BaseWorker } from './base-worker.mjs';
import { RingLog, redactString } from '../security/redaction.mjs';

export class WorkerManager {
  constructor(config, { root, secretStore, limits = {}, onEvent = () => {}, gatewayUrl = () => null }) {
    this.root = root;
    this.config = config;
    this.limits = limits;
    this.workers = new Map();
    this.events = new RingLog(limits.maxLogLines || 200);
    this._externalOnEvent = onEvent;
    this.stateFile = path.resolve(this.root, config.storage?.workerStateFile || 'data/worker-state.json');
    this._autoStartOverrides = this._loadStateOverrides();
    for (const wcfg of config.workers || []) {
      if (!wcfg || !wcfg.id) throw new Error('worker config requires id');
      if (this.workers.has(wcfg.id)) throw new Error(`duplicate worker id: ${wcfg.id}`);
      const effectiveConfig = { ...wcfg };
      const override = this._autoStartOverrides[wcfg.id];
      if (override && typeof override.autoStart === 'boolean') {
        effectiveConfig.autoStart = override.autoStart;
      }
      const worker = new BaseWorker(effectiveConfig, {
        root,
        secretStore,
        limits,
        onEvent: (ev) => this._onWorkerEvent(ev),
        gatewayUrl,
      });
      this.workers.set(wcfg.id, worker);
    }
  }

  _loadStateOverrides() {
    try {
      if (!fs.existsSync(this.stateFile)) return {};
      const parsed = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      return parsed && typeof parsed === 'object' && parsed.workers && typeof parsed.workers === 'object'
        ? parsed.workers : {};
    } catch (err) {
      this.events.push(`[workers] state file unreadable: ${err.message}`);
      return {};
    }
  }

  _persistStateOverrides() {
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      const payload = { version: 1, updatedAt: new Date().toISOString(), workers: this._autoStartOverrides };
      const tmp = `${this.stateFile}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
      fs.renameSync(tmp, this.stateFile);
    } catch (err) {
      this.events.push(`[workers] state persist failed: ${redactString(err.message)}`);
    }
  }

  _onWorkerEvent(ev) {
    const ts = new Date().toISOString();
    if (ev.type === 'worker.log') {
      this.events.push(`[${ev.workerId}] ${ev.line.startsWith(ts.slice(0, 10)) ? ev.line : `${ts} ${ev.line}`}`);
    } else if (ev.type === 'worker.event') {
      this.events.push(`[${ev.workerId}] ${ts} action=event status=${ev.event}${ev.data ? ` data=${JSON.stringify(ev.data)}` : ''}`);
    } else if (ev.type === 'worker.state') {
      const s = ev.status;
      this.events.push(`[${ev.workerId}] ${ts} action=state process=${s.process} ipc=${s.ipc} api=${s.api} runtimeState=${s.runtimeState || s.process}${s.lastError ? ` error=${s.lastError}` : ''}`);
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

  async startAuto() {
    const targets = this.list().filter((w) => w.enabled && w.autoStart);
    await Promise.allSettled(targets.map((w) => w.start()));
    return this.statuses();
  }

  setAutoStart(id, autoStart) {
    const worker = this.get(id);
    const enabled = Boolean(autoStart);
    worker.setAutoStart(enabled);
    this._autoStartOverrides[id] = { autoStart: enabled };
    this._persistStateOverrides();
    this.events.push(`[${id}] autoStart=${enabled}`);
    return worker.status();
  }

  summary() {
    const statuses = this.statuses();
    return {
      total: statuses.length,
      enabled: statuses.filter((s) => s.enabled).length,
      running: statuses.filter((s) => s.process === 'running' && s.ipc === 'ready').length,
      healthy: statuses.filter((s) => s.healthy).length,
      failed: statuses.filter((s) => s.process === 'failed' || s.runtimeState === 'failed').length,
      autoStart: statuses.filter((s) => s.autoStart).length,
    };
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

  forceStopSync() {
    for (const w of this.list()) {
      try { w.forceStopSync(); } catch {}
    }
  }
}
