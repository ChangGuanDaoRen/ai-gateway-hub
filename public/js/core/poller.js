// Adaptive poller: faster while operations are active, exponential backoff on
// failures, paused while the tab is hidden, immediate sync on visibility or
// network recovery.
export class AdaptivePoller {
  constructor({
    tick, idleMs = 5000, activeMs = 2000, maxBackoffMs = 30000,
    isActive = () => false, documentRef = document, windowRef = window, setTimeoutFn = (fn, ms) => setTimeout(fn, ms), clearTimeoutFn = (t) => clearTimeout(t),
  }) {
    this.tick = tick;
    this.idleMs = idleMs;
    this.activeMs = activeMs;
    this.maxBackoffMs = maxBackoffMs;
    this.isActive = isActive;
    this.documentRef = documentRef;
    this.windowRef = windowRef;
    this.setTimeoutFn = setTimeoutFn;
    this.clearTimeoutFn = clearTimeoutFn;
    this.timer = null;
    this.running = false;
    this.failures = 0;
    this.generation = 0;
    this._onVisible = () => {
      if (!this.running) return;
      if (!this.documentRef.hidden) this.triggerNow();
      else this._clear();
    };
    this._onOnline = () => { if (this.running && !this.documentRef.hidden) this.triggerNow(); };
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.documentRef.addEventListener?.('visibilitychange', this._onVisible);
    this.windowRef.addEventListener?.('online', this._onOnline);
    this._schedule(0);
  }

  stop() {
    this.running = false;
    this.generation += 1;
    this._clear();
    this.documentRef.removeEventListener?.('visibilitychange', this._onVisible);
    this.windowRef.removeEventListener?.('online', this._onOnline);
  }

  triggerNow() {
    if (!this.running) return;
    this.generation += 1;
    this._clear();
    this._scheduleDelay(0);
  }

  _clear() {
    if (this.timer) { const clearFn = this.clearTimeoutFn; clearFn(this.timer); this.timer = null; }
  }

  _nextDelay() {
    if (this.failures > 0) {
      return Math.min(this.maxBackoffMs, Math.max(this.idleMs, this.activeMs) * (2 ** Math.min(this.failures - 1, 5)));
    }
    let active = false;
    try { active = Boolean(this.isActive()); } catch {}
    return active ? this.activeMs : this.idleMs;
  }

  _scheduleDelay(ms) {
    const gen = this.generation;
    const setFn = this.setTimeoutFn;
    this.timer = setFn(() => this._run(gen), ms);
  }

  _schedule(ms) { this._scheduleDelay(ms); }

  async _run(gen) {
    this.timer = null;
    if (!this.running || gen !== this.generation) return;
    if (this.documentRef.hidden) return; // resumed by visibilitychange
    try {
      const result = await this.tick();
      if (gen !== this.generation) return;
      if (result === false) this.failures += 1;
      else this.failures = 0;
    } catch {
      if (gen !== this.generation) return;
      this.failures += 1;
    }
    if (this.running && gen === this.generation) this._scheduleDelay(this._nextDelay());
  }
}
