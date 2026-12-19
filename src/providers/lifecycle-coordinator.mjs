// Unified lifecycle coordinator: keyed per-resource mutual exclusion,
// idempotency, deadlines and honest cancellation for Worker / Provider /
// Runtime lifecycle operations.
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import { redactString } from '../security/redaction.mjs';

export class OperationConflictError extends Error {
  constructor(resourceType, resourceId, action, active) {
    super(`${resourceType} ${resourceId} is busy with ${active.action}; cannot start ${action}`);
    this.name = 'OperationConflictError';
    this.code = 'PROVIDER_OPERATION_CONFLICT';
    this.status = 409;
    this.resourceType = resourceType;
    this.resourceId = resourceId;
    this.activeOperationId = active.operationId;
    this.activeAction = active.action;
  }
}

export class OperationShutdownError extends Error {
  constructor() {
    super('gateway is shutting down; lifecycle operations are rejected');
    this.name = 'OperationShutdownError';
    this.code = 'gateway_shutting_down';
    this.status = 503;
  }
}

function nowIso(now) { return new Date(now()).toISOString(); }
function sanitizeSummary(value) {
  if (!value || typeof value !== 'object') return null;
  const out = {};
  const keys = ['ok', 'id', 'action', 'status', 'providerId', 'runtimeId', 'workerId', 'modelCount', 'stoppedHosted', 'tested'];
  for (const k of keys) {
    const v = value[k];
    if (v === null || typeof v === 'boolean' || typeof v === 'number') out[k] = v;
    else if (typeof v === 'string') out[k] = redactString(v).slice(0, 80);
  }
  if (value.error?.code) out.errorCode = String(value.error.code).slice(0, 80);
  return out;
}

export class LifecycleCoordinator {
  constructor({ logger = () => {}, operationManager = null, now = () => Date.now(), idempotencyTtlMs = 10 * 60 * 1000, maxIdempotencyEntries = 500 } = {}) {
    this.logger = logger;
    this.operationManager = operationManager;
    this.now = now;
    this.idempotencyTtlMs = idempotencyTtlMs;
    this.maxIdempotencyEntries = maxIdempotencyEntries;
    this.ops = new Map();               // operationId -> internal op
    this.active = new Map();            // key -> operationId
    this.idempotency = new Map();       // key|idem -> { operationId, createdAt }
    this._als = new AsyncLocalStorage();
    this._shuttingDown = false;
    if (this.operationManager && typeof this.operationManager.setCanceller === 'function') {
      this.operationManager.setCanceller((id) => this.cancel(id));
    }
  }

  beginShutdown() {
    this._shuttingDown = true;
  }

  get shuttingDown() { return this._shuttingDown; }

  _key(resourceType, resourceId) { return `${resourceType}:${resourceId}`; }

  _assertNotShuttingDown() {
    if (this._shuttingDown) throw new OperationShutdownError();
  }

  _cleanupIdempotency() {
    const cutoff = this.now() - this.idempotencyTtlMs;
    for (const [k, v] of this.idempotency) {
      if (v.createdAt < cutoff) this.idempotency.delete(k);
    }
    while (this.idempotency.size > this.maxIdempotencyEntries) {
      const first = this.idempotency.keys().next().value;
      this.idempotency.delete(first);
    }
  }

  latestFor(resourceId, { resourceType = null } = {}) {
    let best = null;
    for (const op of this.ops.values()) {
      if (op.resourceId !== resourceId) continue;
      if (resourceType && op.resourceType !== resourceType) continue;
      if (!best || op.startedAtMs >= best.startedAtMs) best = op;
    }
    if (!best) return null;
    return {
      operationId: best.operationId, action: best.action, status: best.status,
      stage: best.stage, startedAt: best.startedAt, endedAt: best.endedAt,
    };
  }

  activeFor(resourceId, { resourceType = null } = {}) {
    for (const opId of this.active.values()) {
      const op = this.ops.get(opId);
      if (op && op.resourceId === resourceId && (!resourceType || op.resourceType === resourceType)) {
        return { operationId: op.operationId, action: op.action, status: op.status, stage: op.stage };
      }
    }
    return null;
  }

  _publicOp(op) {
    return {
      operationId: op.operationId,
      idempotencyKey: op.idempotencyKey,
      resourceType: op.resourceType,
      resourceId: op.resourceId,
      action: op.action,
      status: op.status,
      stage: op.stage,
      startedAt: op.startedAt,
      updatedAt: op.updatedAt,
      endedAt: op.endedAt,
      deadline: op.deadline,
      cancelRequested: op.cancelRequested,
      cancellable: op.cancellable,
      errorCode: op.errorCode,
      errorMessage: op.errorMessage,
      resultSummary: op.resultSummary,
    };
  }

  list() { return [...this.ops.values()].map((op) => this._publicOp(op)); }

  _sync(op, patch = {}) {
    Object.assign(op, patch, { updatedAt: nowIso(this.now) });
    if (this.operationManager) {
      const rec = this.operationManager.get(op.operationId);
      if (!rec) {
        this.operationManager.create({ ...op });
      }
      if (!op.finished) {
        this.operationManager.update(op.operationId, {
          status: op.status, stage: op.stage,
          ...(patch.cancelRequested !== undefined ? { cancelRequested: op.cancelRequested } : {}),
        });
      }
    }
  }

  async run(options = {}, fnArg) {
    const {
      resourceType = 'provider',
      resourceId,
      action,
      idempotencyKey = null,
      cancellable = false,
      coalesce = false,
      deadlineMs = null,
    } = options;
    const fn = typeof fnArg === 'function' ? fnArg : options.fn;
    if (typeof fn !== 'function') throw new Error('coordinator.run requires fn');
    if (!resourceId) throw new Error('coordinator.run requires resourceId');
    if (!action) throw new Error('coordinator.run requires action');
    const key = this._key(resourceType, resourceId);

    // Re-entrant nested call within the same resource lock: execute directly
    // (must still work while shutting down so cleanup paths can complete).
    const held = this._als.getStore();
    if (held && held.has(key)) {
      return fn({ operationId: held.get(key).operationId, nested: true });
    }
    this._assertNotShuttingDown();

    this._cleanupIdempotency();
    if (idempotencyKey) {
      const idem = this.idempotency.get(`${key}|${idempotencyKey}`);
      if (idem) {
        const existing = this.ops.get(idem.operationId);
        if (existing) {
          if (existing.promise) return existing.promise;
          if (existing.result !== undefined) return existing.result;
          if (existing.error) throw existing.error;
        }
      }
    }

    const activeId = this.active.get(key);
    if (activeId) {
      const activeOp = this.ops.get(activeId);
      if (activeOp) {
        if (idempotencyKey && activeOp.idempotencyKey === idempotencyKey) return activeOp.promise;
        if (coalesce && activeOp.action === action) return activeOp.promise;
        if (idempotencyKey) {
          const idem = this.idempotency.get(`${key}|${idempotencyKey}`);
          if (idem && idem.operationId === activeOp.operationId) return activeOp.promise;
        }
        throw new OperationConflictError(resourceType, resourceId, action, activeOp);
      }
      this.active.delete(key);
    }

    const t = this.now();
    const op = {
      operationId: `op_${crypto.randomUUID()}`,
      idempotencyKey: idempotencyKey || null,
      resourceType, resourceId, action,
      status: 'accepted', stage: 'accepted',
      startedAt: nowIso(this.now), startedAtMs: t,
      updatedAt: nowIso(this.now), endedAt: null,
      deadline: deadlineMs ? new Date(t + Number(deadlineMs)).toISOString() : null,
      cancelRequested: false, cancellable: Boolean(cancellable),
      errorCode: null, errorMessage: null, resultSummary: null,
      finished: false, controller: new AbortController(),
    };

    let resolvePromise;
    op.promise = new Promise((resolve, reject) => { resolvePromise = { resolve, reject }; });
    // Avoid unhandled rejection warnings when coalesced waiters do not attach.
    op.promise.catch(() => {});

    this.ops.set(op.operationId, op);
    this.active.set(key, op.operationId);
    if (idempotencyKey) {
      this.idempotency.set(`${key}|${idempotencyKey}`, { operationId: op.operationId, createdAt: this.now() });
    }
    if (this.operationManager) {
      this.operationManager.create({
        operationId: op.operationId, idempotencyKey: op.idempotencyKey,
        resourceType, resourceId, action, status: 'running', stage: 'started',
        cancellable: op.cancellable, deadlineMs,
      });
    }
    this._sync(op, { status: 'running', stage: 'running' });

    const ctx = {
      operationId: op.operationId,
      resourceType, resourceId, action,
      signal: op.controller.signal,
      deadline: op.deadline,
      setStage: (stage) => { if (!op.finished) this._sync(op, { stage: String(stage).slice(0, 60) }); },
      setWaitingUpstream: (waiting = true) => {
        if (!op.finished) this._sync(op, { status: waiting ? 'waiting_upstream' : 'running', stage: waiting ? 'waiting_upstream' : 'running' });
      },
      setReconciling: (reconcile = true) => {
        if (!op.finished) this._sync(op, { status: reconcile ? 'reconciling' : 'running', stage: reconcile ? 'reconciling' : 'running' });
      },
      requestCancel: () => this.cancel(op.operationId),
    };
    if (op.deadline) {
      op.deadlineTimer = setTimeout(() => {
        op.timedOut = true;
        try { op.controller.abort(new Error('operation deadline exceeded')); } catch {}
      }, Math.max(1, Number(deadlineMs)));
      op.deadlineTimer.unref?.();
    }

    const prevStore = this._als.getStore();
    const nextStore = new Map(prevStore || []);
    nextStore.set(key, op);
    let value;
    let error = null;
    try {
      value = await this._als.run(nextStore, () => fn(ctx));
    } catch (err) {
      error = err;
    } finally {
      if (op.deadlineTimer) clearTimeout(op.deadlineTimer);
    }
    const cancelled = Boolean(op.cancelRequested && (ctx.signal.aborted || error));
    if (error) {
      const isPartial = Boolean(error.partialFailure);
      const isCancel = cancelled && (error.name === 'AbortError' || error.code === 'operation_cancelled' || /abort|cancel/i.test(String(error.message || '')));
      const status = isCancel ? 'cancelled' : (isPartial ? 'partial_failure' : 'failed');
      op.finished = true;
      op.status = status;
      op.stage = status;
      op.endedAt = nowIso(this.now);
      op.errorCode = isCancel ? 'operation_cancelled' : (op.timedOut ? 'operation_timeout' : (error.code || 'operation_failed'));
      op.errorMessage = redactString(error.message || String(error)).slice(0, 500);
      op.error = error;
      op.resultSummary = sanitizeSummary(error.provider || error.runtime);
      if (this.operationManager) {
        this.operationManager.finish(op.operationId, {
          status, stage: status,
          error: { code: op.errorCode, message: op.errorMessage },
          resultSummary: op.resultSummary,
        });
      }
      this.active.delete(key);
      this._storeOpResult(op, { value: undefined, error });
      this.logger(`[ops] ${op.operationId} ${resourceType}:${resourceId} ${action} -> ${status}${op.errorCode ? ` (${op.errorCode})` : ''}`);
      resolvePromise.reject(error);
      throw error;
    }
    const status = 'succeeded';
    op.finished = true;
    op.status = status;
    op.stage = 'completed';
    op.endedAt = nowIso(this.now);
    op.resultSummary = sanitizeSummary(value);
    op.result = value;
    if (this.operationManager) {
      this.operationManager.finish(op.operationId, {
        status, stage: 'completed', resultSummary: op.resultSummary,
      });
    }
    this.active.delete(key);
    this._storeOpResult(op, { value, error: null });
    this.logger(`[ops] ${op.operationId} ${resourceType}:${resourceId} ${action} -> succeeded`);
    resolvePromise.resolve(value);
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      try {
        if (value.operationId === undefined) value.operationId = op.operationId;
      } catch {}
    }
    return value;
  }

  _storeOpResult(op, { value, error }) {
    op.result = value;
    op.error = error;
    // Bound internal op history too (public API reads OperationManager).
    if (this.ops.size > 500) {
      for (const [id, o] of this.ops) {
        if (this.ops.size <= 400) break;
        if (o.finished) this.ops.delete(id);
      }
    }
  }

  // Synchronous variant for fast config mutations (create/update/manual
  // model edits). Same keyed conflict/idempotency contract as run().
  runSync(options = {}, fnArg) {
    const { resourceType = 'provider', resourceId, action, idempotencyKey = null } = options;
    const fn = typeof fnArg === 'function' ? fnArg : options.fn;
    if (typeof fn !== 'function') throw new Error('coordinator.runSync requires fn');
    if (!resourceId || !action) throw new Error('coordinator.runSync requires resourceId and action');
    const key = this._key(resourceType, resourceId);
    const held = this._als.getStore();
    if (held && held.has(key)) return fn({ operationId: held.get(key).operationId, nested: true });
    this._assertNotShuttingDown();
    this._cleanupIdempotency();
    if (idempotencyKey) {
      const idem = this.idempotency.get(`${key}|${idempotencyKey}`);
      if (idem) {
        const existing = this.ops.get(idem.operationId);
        if (existing) {
          if (existing.error) throw existing.error;
          if (existing.finished) return existing.result;
        }
      }
    }
    const activeId = this.active.get(key);
    if (activeId) {
      const activeOp = this.ops.get(activeId);
      if (activeOp) throw new OperationConflictError(resourceType, resourceId, action, activeOp);
    }
    const t = this.now();
    const op = {
      operationId: `op_${crypto.randomUUID()}`,
      idempotencyKey: idempotencyKey || null,
      resourceType, resourceId, action,
      status: 'running', stage: 'running',
      startedAt: nowIso(this.now), startedAtMs: t,
      updatedAt: nowIso(this.now), endedAt: null, deadline: null,
      cancelRequested: false, cancellable: false,
      errorCode: null, errorMessage: null, resultSummary: null,
      finished: false,
    };
    this.ops.set(op.operationId, op);
    this.active.set(key, op.operationId);
    if (idempotencyKey) {
      this.idempotency.set(`${key}|${idempotencyKey}`, { operationId: op.operationId, createdAt: this.now() });
    }
    if (this.operationManager) {
      this.operationManager.create({
        operationId: op.operationId, idempotencyKey: op.idempotencyKey,
        resourceType, resourceId, action, status: 'running', stage: 'running',
      });
    }
    const prevStore = this._als.getStore();
    const nextStore = new Map(prevStore || []);
    nextStore.set(key, op);
    let value;
    try {
      value = this._als.run(nextStore, () => fn({ operationId: op.operationId, nested: false }));
    } catch (err) {
      op.finished = true;
      op.status = err?.partialFailure ? 'partial_failure' : 'failed';
      op.stage = op.status;
      op.endedAt = nowIso(this.now);
      op.errorCode = err?.code || 'operation_failed';
      op.errorMessage = redactString(err?.message || String(err)).slice(0, 500);
      op.error = err;
      if (this.operationManager) {
        this.operationManager.finish(op.operationId, {
          status: op.status, stage: op.stage, error: { code: op.errorCode, message: op.errorMessage },
        });
      }
      this.active.delete(key);
      this._storeOpResult(op, { value: undefined, error: err });
      try { if (err && typeof err === 'object' && err.operationId === undefined) err.operationId = op.operationId; } catch {}
      throw err;
    }
    op.finished = true;
    op.status = 'succeeded';
    op.stage = 'completed';
    op.endedAt = nowIso(this.now);
    op.result = value;
    op.resultSummary = sanitizeSummary(value);
    if (this.operationManager) {
      this.operationManager.finish(op.operationId, {
        status: 'succeeded', stage: 'completed', resultSummary: op.resultSummary,
      });
    }
    this.active.delete(key);
    this._storeOpResult(op, { value, error: null });
    if (value && typeof value === 'object' && !Array.isArray(value) && value.operationId === undefined) {
      try { value.operationId = op.operationId; } catch {}
    }
    return value;
  }

  async cancel(operationId) {
    const op = this.ops.get(operationId);
    if (!op) return { ok: false, status: 404, code: 'operation_not_found', message: `operation not found: ${operationId}` };
    if (op.finished) return { ok: false, status: 409, code: 'operation_already_finished', message: `operation ${operationId} already finished (${op.status})` };
    if (!op.cancellable) return { ok: false, status: 409, code: 'operation_not_cancellable', message: `operation ${operationId} (${op.action}) does not support cancellation` };
    if (op.cancelRequested) return { ok: true, accepted: true, status: 'cancelling', operationId };
    op.cancelRequested = true;
    this._sync(op, { status: 'cancelling', stage: 'cancellation_requested', cancelRequested: true });
    try { op.controller.abort(Object.assign(new Error('cancel requested'), { code: 'operation_cancelled' })); } catch {}
    return { ok: true, accepted: true, status: 'cancelling', operationId };
  }
}
