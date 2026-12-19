// Minimal single-source store: direct property access for existing views plus
// explicit set()/subscribe() for paths that want change notification.
export function createStore(initial, { onChange = null } = {}) {
  const state = { ...initial };
  const listeners = new Set();
  const store = {
    state,
    get() { return state; },
    set(patch) {
      if (!patch || typeof patch !== 'object') return state;
      const keys = Object.keys(patch);
      for (const k of keys) state[k] = patch[k];
      for (const fn of listeners) { try { fn(keys, state); } catch {} }
      if (onChange) { try { onChange(keys, state); } catch {} }
      return state;
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
  return store;
}
