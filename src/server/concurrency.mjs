// Bounded per-provider inference gate: isolates one provider's saturation
// from the rest of the Gateway and keeps management endpoints responsive.
export class OverloadError extends Error {
  constructor(code, message, { status = 429, retryAfterSeconds = 1 } = {}) {
    super(message);
    this.name = 'OverloadError';
    this.code = code;
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class InferenceGate {
  constructor({
    perProviderMax = 8,
    perProviderSseMax = 4,
    queueMax = 64,
    queueWaitMs = 15000,
    maxConcurrentSse = 64,
    now = () => Date.now(),
  } = {}) {
    this.perProviderMax = Math.max(1, perProviderMax);
    this.perProviderSseMax = Math.max(1, perProviderSseMax);
    this.queueMax = Math.max(1, queueMax);
    this.queueWaitMs = Math.max(1, queueWaitMs);
    this.maxConcurrentSse = Math.max(1, maxConcurrentSse);
    this.now = now;
    this.states = new Map();
    this.sseActive = 0;
    this.rejected = 0;
    this.timedOut = 0;
  }

  _state(key) {
    let st = this.states.get(key);
    if (!st) {
      st = { active: 0, sseActive: 0, queue: [], totalRequests: 0, totalRejected: 0, peakActive: 0 };
      this.states.set(key, st);
    }
    return st;
  }

  _canAcquire(st, sse) {
    if (st.active >= this.perProviderMax) return false;
    if (sse && st.sseActive >= this.perProviderSseMax) return false;
    if (sse && this.sseActive >= this.maxConcurrentSse) return false;
    return true;
  }

  _pump(key) {
    const st = this.states.get(key);
    if (!st) return;
    while (st.queue.length && this._canAcquire(st, st.queue[0].sse)) {
      const waiter = st.queue.shift();
      clearTimeout(waiter.timer);
      waiter.resolve(this._acquire(key, waiter.sse));
    }
  }

  _acquire(key, sse) {
    const st = this._state(key);
    st.active += 1;
    if (st.active > st.peakActive) st.peakActive = st.active;
    if (sse) { st.sseActive += 1; this.sseActive += 1; }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      st.active = Math.max(0, st.active - 1);
      if (sse) {
        st.sseActive = Math.max(0, st.sseActive - 1);
        this.sseActive = Math.max(0, this.sseActive - 1);
      }
      this._pump(key);
    };
  }

  // Resolves with a release() function or throws OverloadError.
  async acquire(key, { sse = false } = {}) {
    const st = this._state(key);
    st.totalRequests += 1;
    if (st.queue.length === 0 && this._canAcquire(st, sse)) {
      return this._acquire(key, sse);
    }
    if (st.queue.length >= this.queueMax) {
      st.totalRejected += 1;
      this.rejected += 1;
      throw new OverloadError('provider_overloaded',
        `provider ${key} is overloaded (active=${st.active}, queued=${st.queue.length}); try again later`,
        { status: 429, retryAfterSeconds: 1 });
    }
    if (sse && this.sseActive >= this.maxConcurrentSse) {
      st.totalRejected += 1;
      this.rejected += 1;
      throw new OverloadError('provider_overloaded',
        `gateway SSE capacity is saturated (${this.sseActive}/${this.maxConcurrentSse})`,
        { status: 503, retryAfterSeconds: 1 });
    }
    return new Promise((resolve, reject) => {
      const waiter = { sse, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const idx = st.queue.indexOf(waiter);
        if (idx >= 0) st.queue.splice(idx, 1);
        st.totalRejected += 1;
        this.timedOut += 1;
        reject(new OverloadError('provider_queue_timeout',
          `provider ${key} queue wait exceeded ${this.queueWaitMs}ms`, { status: 503, retryAfterSeconds: 1 }));
      }, this.queueWaitMs);
      waiter.timer.unref?.();
      st.queue.push(waiter);
    });
  }

  run(key, { sse = false } = {}, fn) {
    return this.acquire(key, { sse }).then(async (release) => {
      try {
        return await fn();
      } finally {
        release();
      }
    });
  }

  stats() {
    const providers = {};
    for (const [id, st] of this.states) {
      providers[id] = {
        active: st.active, sseActive: st.sseActive, queued: st.queue.length,
        peakActive: st.peakActive, totalRequests: st.totalRequests, totalRejected: st.totalRejected,
      };
    }
    return {
      sseActive: this.sseActive,
      maxConcurrentSse: this.maxConcurrentSse,
      perProviderMax: this.perProviderMax,
      perProviderSseMax: this.perProviderSseMax,
      queueMax: this.queueMax,
      queueWaitMs: this.queueWaitMs,
      rejected: this.rejected,
      timedOut: this.timedOut,
      providers,
    };
  }
}
