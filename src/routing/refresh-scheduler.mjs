// Bounded background model-refresh scheduler.
// - global max concurrency + per-source in-flight dedupe
// - bounded queue, manual priority over automatic
// - per-source exponential backoff with jitter + Retry-After for 429
// - permanent errors never auto-retried
// - global retry budget for automatic attempts
import { retryDelayMs } from '../providers/retry-policy.mjs';

const PERMANENT_CODES = new Set([
  'PROVIDER_CONFIG_INVALID', 'PROVIDER_CONFIG_UNREADABLE', 'PROVIDER_KEY_MISSING',
  'provider_auth_error', 'PROVIDER_DISABLED', 'PROVIDER_NOT_FOUND', 'PROVIDER_PRESET_UNKNOWN',
  'PROVIDER_PROTOCOL_UNSUPPORTED', 'provider_not_found', 'LOCAL_RUNTIME_LOOPBACK_ONLY',
]);

export function classifyRefreshError(err) {
  const code = String(err?.code || 'refresh_failed');
  const status = Number(err?.status || 0);
  const permanent = PERMANENT_CODES.has(code) || status === 401 || status === 403 || status === 404;
  let retryAfterMs = null;
  const ra = err?.retryAfterMs ?? err?.retryAfter ?? err?.upstreamStatus === 429 ? err?.retryAfterMs : null;
  if (Number.isFinite(ra) && ra >= 0) retryAfterMs = ra;
  if (err?.headers && typeof err.headers === 'object') {
    const h = err.headers['retry-after'] ?? err.headers['Retry-After'];
    const secs = Number(h);
    if (Number.isFinite(secs) && secs >= 0) retryAfterMs = secs * 1000;
  }
  return { code, status, permanent, retryAfterMs, rateLimited: status === 429 || code === 'provider_rate_limited' };
}

export class ModelRefreshScheduler {
  constructor({
    refreshFn,
    ttlMs = 60000,
    maxConcurrent = 2,
    queueMax = 64,
    retryBudget = 12,
    retryBudgetWindowMs = 10 * 60 * 1000,
    retryPolicy = { baseDelayMs: 500, maxDelayMs: 30000, jitterRatio: 0.2 },
    now = () => Date.now(),
    random = Math.random,
    logger = () => {},
  } = {}) {
    if (typeof refreshFn !== 'function') throw new Error('ModelRefreshScheduler requires refreshFn');
    this.refreshFn = refreshFn;
    this.ttlMs = ttlMs;
    this.maxConcurrent = Math.max(1, maxConcurrent);
    this.queueMax = Math.max(1, queueMax);
    this.retryBudget = Math.max(1, retryBudget);
    this.retryBudgetWindowMs = retryBudgetWindowMs;
    this.retryPolicy = { ...retryPolicy };
    this.now = now;
    this.random = random;
    this.logger = logger;
    this.active = 0;
    this.manualQueue = [];
    this.autoQueue = [];
    this.inFlight = new Map();
    this.states = new Map();
    this.autoAttempts = [];
    this.started = 0;
    this.completed = 0;
    this.failed = 0;
    this.rejected = 0;
    this.skipped = 0;
    this.saturated = 0;
  }

  _state(id) {
    let st = this.states.get(id);
    if (!st) {
      st = { consecutiveFailures: 0, nextAttemptAt: 0, lastSuccessAt: null, lastFailureAt: null, lastErrorCode: null, circuitOpenUntil: 0, permanent: false };
      this.states.set(id, st);
    }
    return st;
  }

  forget(id) {
    this.states.delete(id);
  }

  _pruneBudget(now) {
    const cutoff = now - this.retryBudgetWindowMs;
    while (this.autoAttempts.length && this.autoAttempts[0] < cutoff) this.autoAttempts.shift();
  }

  _budgetAvailable() {
    this._pruneBudget(this.now());
    return this.autoAttempts.length < this.retryBudget;
  }

  _autoBlockedReason(id) {
    const st = this._state(id);
    const now = this.now();
    if (st.permanent) return 'permanent_error';
    if (st.circuitOpenUntil && now < st.circuitOpenUntil) return 'circuit_open';
    if (st.nextAttemptAt && now < st.nextAttemptAt) return 'backoff';
    if (!this._budgetAvailable()) return 'retry_budget_exhausted';
    return null;
  }

  // Schedule a background (auto) refresh: returns immediately, never queues
  // duplicate work for the same source, drops auto work when queue is full.
  scheduleAuto(sourceId) {
    if (this.inFlight.has(sourceId)) {
      this.skipped += 1;
      return { accepted: true, deduped: true, inFlight: true };
    }
    const blocked = this._autoBlockedReason(sourceId);
    if (blocked) {
      this.skipped += 1;
      return { accepted: false, skipped: true, reason: blocked };
    }
    if (this.autoQueue.some((it) => it.sourceId === sourceId)) {
      this.skipped += 1;
      return { accepted: true, deduped: true, queued: true };
    }
    if (this.autoQueue.length + this.manualQueue.length >= this.queueMax) {
      this.rejected += 1;
      this.saturated += 1;
      return { accepted: false, rejected: true, reason: 'queue_full' };
    }
    this.autoQueue.push({ sourceId, manual: false });
    queueMicrotask(() => this._pump());
    return { accepted: true, queued: true };
  }

  // Manual refresh: awaits the real result (queued with higher priority).
  scheduleManual(sourceId) {
    if (this.inFlight.has(sourceId)) return this.inFlight.get(sourceId);
    if (this.manualQueue.length + this.autoQueue.length >= this.queueMax) {
      this.rejected += 1;
      this.saturated += 1;
      const err = new Error(`model refresh queue is full (${this.queueMax}); try again later`);
      err.code = 'refresh_queue_full';
      err.status = 429;
      return Promise.reject(err);
    }
    return new Promise((resolve, reject) => {
      this.manualQueue.push({ sourceId, manual: true, resolve, reject });
      this._pump();
    });
  }

  _pump() {
    while (this.active < this.maxConcurrent) {
      const item = this.manualQueue.shift() || this.autoQueue.shift();
      if (!item) return;
      const { sourceId, manual } = item;
      if (this.inFlight.has(sourceId)) {
        const p = this.inFlight.get(sourceId);
        if (item.resolve) p.then(item.resolve, item.reject);
        continue;
      }
      const startedAt = this.now();
      if (!manual) this.autoAttempts.push(startedAt);
      this.active += 1;
      this.started += 1;
      const p = Promise.resolve()
        .then(() => this.refreshFn(sourceId, { auto: !manual }))
        .then((value) => {
          const st = this._state(sourceId);
          st.consecutiveFailures = 0;
          st.nextAttemptAt = 0;
          st.circuitOpenUntil = 0;
          st.permanent = false;
          st.lastSuccessAt = this.now();
          this.completed += 1;
          return value;
        }, (err) => {
          const st = this._state(sourceId);
          const info = classifyRefreshError(err);
          st.consecutiveFailures += 1;
          st.lastFailureAt = this.now();
          st.lastErrorCode = info.code;
          st.permanent = info.permanent;
          let delay;
          if (info.retryAfterMs !== null) delay = info.retryAfterMs;
          else delay = retryDelayMs(st.consecutiveFailures, this.retryPolicy, this.random);
          if (info.rateLimited) delay = Math.max(delay, info.retryAfterMs ?? 0);
          if (info.permanent) delay = Number.MAX_SAFE_INTEGER;
          st.nextAttemptAt = this.now() + delay;
          if (!info.permanent && st.consecutiveFailures >= (this.retryPolicy.failureThreshold || 3)) {
            st.circuitOpenUntil = this.now() + Math.max(delay, this.retryPolicy.maxDelayMs || 30000);
          }
          this.failed += 1;
          this.logger(`[refresh] ${sourceId} failed code=${info.code} permanent=${info.permanent} nextAttemptInMs=${info.permanent ? 'never' : delay}`);
          throw err;
        })
        .finally(() => {
          this.active = Math.max(0, this.active - 1);
          this.inFlight.delete(sourceId);
          this._pump();
        });
      p.catch(() => {});
      this.inFlight.set(sourceId, p);
      if (item.resolve) p.then(item.resolve, item.reject);
    }
  }

  stats() {
    const now = this.now();
    const iso = (ms) => (ms && Number.isFinite(ms) && ms < 8.64e15 ? new Date(ms).toISOString() : null);
    this._pruneBudget(now);
    const sources = {};
    for (const [id, st] of this.states) {
      sources[id] = {
        consecutiveFailures: st.consecutiveFailures,
        nextAttemptAt: iso(st.nextAttemptAt),
        lastSuccessAt: iso(st.lastSuccessAt),
        lastFailureAt: iso(st.lastFailureAt),
        lastErrorCode: st.lastErrorCode,
        permanent: st.permanent,
        blockedReason: this._autoBlockedReason(id),
      };
    }
    return {
      ttlMs: this.ttlMs,
      maxConcurrent: this.maxConcurrent,
      queueMax: this.queueMax,
      active: this.active,
      queuedManual: this.manualQueue.length,
      queuedAuto: this.autoQueue.length,
      inFlight: [...this.inFlight.keys()],
      retryBudgetRemaining: Math.max(0, this.retryBudget - this.autoAttempts.length),
      retryBudget: this.retryBudget,
      counters: { started: this.started, completed: this.completed, failed: this.failed, rejected: this.rejected, skipped: this.skipped, saturated: this.saturated },
      sources,
    };
  }

  clearTimers() { /* no timers held */ }
}
