// Manages all worker sessions, events and safe lifecycle operations.
import fs from 'node:fs';
import path from 'node:path';
import { BaseWorker } from './base-worker.mjs';
import { RingLog, redactString } from '../security/redaction.mjs';
import { atomicWriteJsonFile } from '../security/atomic-file.mjs';
import { LifecycleCoordinator } from '../providers/lifecycle-coordinator.mjs';

export class WorkerManager {
  constructor(config, { root, secretStore, limits = {}, onEvent = () => {}, gatewayUrl = () => null, fsImpl = fs, coordinator = null, operationManager = null }) {
    this.root = root;
    this.coordinator = coordinator || new LifecycleCoordinator({
      logger: (line) => this.events.push(redactString(String(line))),
      operationManager,
    });
    this.config = config;
    this.limits = limits;
    this.workers = new Map();
    this.events = new RingLog(limits.maxLogLines || 200);
    this._externalOnEvent = onEvent;
    this._fs = fsImpl;
    this.stateFile = path.resolve(this.root, config.storage?.workerStateFile || 'data/worker-state.json');
    this._stateFileError = null;
    this._autoStartOverrides = this._loadStateOverrides();
    for (const wcfg of config.workers || []) {
      if (!wcfg || !wcfg.id) throw new Error('worker config requires id');
      if (this.workers.has(wcfg.id)) throw new Error(`duplicate worker id: ${wcfg.id}`);
      const effectiveConfig = { ...wcfg };
      const override = this._autoStartOverrides[wcfg.id];
      if (!this._stateFileError && override && typeof override.autoStart === 'boolean') {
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

  _setStateError(code, message) {
    this._stateFileError = { code, message: redactString(message) };
    this.events.push(`[workers] state file unreadable (${code}): ${this._stateFileError.message}; writes disabled`);
  }

  _loadStateOverrides() {
    this._stateFileError = null;
    try {
      if (!this._fs.existsSync(this.stateFile)) return {};
      const raw = this._fs.readFileSync(this.stateFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
          || !parsed.workers || typeof parsed.workers !== 'object' || Array.isArray(parsed.workers)) {
        throw new Error('state file must contain a workers object');
      }
      const out = {};
      for (const [id, value] of Object.entries(parsed.workers)) {
        if (!value || typeof value !== 'object' || Array.isArray(value)
            || typeof value.autoStart !== 'boolean') {
          throw new Error(`worker state entry ${id} must contain boolean autoStart`);
        }
        out[id] = { autoStart: value.autoStart };
      }
      return out;
    } catch (err) {
      this._setStateError('WORKER_STATE_UNREADABLE', err.message);
      return {};
    }
  }

  stateStatus() {
    const exists = this._fs.existsSync(this.stateFile);
    return {
      file: this.stateFile,
      exists,
      state: this._stateFileError ? 'unreadable' : (exists ? 'ok' : 'missing'),
      error: this._stateFileError ? { ...this._stateFileError } : null,
    };
  }

  _persistStateOverrides(overrides) {
    try {
      const payload = { version: 1, updatedAt: new Date().toISOString(), workers: overrides };
      atomicWriteJsonFile(this.stateFile, payload, {
        fsImpl: this._fs,
        mode: 0o600,
        backup: true,
        backupLabel: 'bak',
        validate: (parsed) => {
          if (!parsed.workers || typeof parsed.workers !== 'object' || Array.isArray(parsed.workers)) {
            throw new Error('persisted workers map missing');
          }
        },
      });
    } catch (err) {
      const wrapped = new Error(`cannot persist worker state: ${err.message}`);
      wrapped.code = 'WORKER_STATE_PERSIST_FAILED';
      throw wrapped;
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
    return this.list().map((w) => {
      const st = w.status();
      return {
        ...st,
        lastOperation: this.coordinator ? this.coordinator.latestFor(w.id, { resourceType: 'worker' }) : null,
        activeOperation: this.coordinator ? this.coordinator.activeFor(w.id, { resourceType: 'worker' }) : null,
      };
    });
  }

  async startAll() {
    const enabled = this.list().filter((w) => w.enabled);
    await Promise.allSettled(enabled.map((w) => this.start(w.id)));
    return this.statuses();
  }

  async startAuto() {
    const targets = this.list().filter((w) => w.enabled && w.autoStart);
    await Promise.allSettled(targets.map((w) => this.start(w.id)));
    return this.statuses();
  }

  _setAutoStartImpl(id, autoStart) {
    const worker = this.get(id);
    if (typeof autoStart !== 'boolean') {
      const err = new Error('autoStart must be a JSON boolean');
      err.code = 'WORKER_STATE_INVALID';
      throw err;
    }
    if (this._stateFileError) {
      const err = new Error(`worker state file is unreadable (${this._stateFileError.message}); refusing to overwrite it`);
      err.code = 'WORKER_STATE_UNREADABLE';
      throw err;
    }
    const previousOverrides = this._autoStartOverrides;
    const previousAutoStart = worker.autoStart;
    const nextOverrides = { ...previousOverrides, [id]: { autoStart } };
    this._persistStateOverrides(nextOverrides);
    try {
      this._autoStartOverrides = nextOverrides;
      worker.revision = (worker.revision || 0) + 1;
      worker.setAutoStart(autoStart);
    } catch (err) {
      this._autoStartOverrides = previousOverrides;
      worker.setAutoStart(previousAutoStart);
      throw err;
    }
    this.events.push(`[${id}] autoStart=${autoStart}`);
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

  setAutoStart(id, autoStart) {
    this.get(id);
    return this.coordinator.runSync({ resourceType: 'worker', resourceId: id, action: 'auto-start' },
      () => this._setAutoStartImpl(id, autoStart));
  }

  async start(id) {
    const worker = this.get(id);
    return this.coordinator.run({ resourceType: 'worker', resourceId: id, action: 'start' },
      () => worker.start());
  }

  async stop(id) {
    const worker = this.get(id);
    return this.coordinator.run({ resourceType: 'worker', resourceId: id, action: 'stop' },
      () => worker.stop());
  }

  async restart(id) {
    const worker = this.get(id);
    return this.coordinator.run({ resourceType: 'worker', resourceId: id, action: 'restart' },
      () => worker.restart());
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
