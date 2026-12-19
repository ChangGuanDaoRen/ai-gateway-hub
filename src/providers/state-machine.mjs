// Lifecycle state machines for cloud providers and local runtimes.
// Observed state transitions must go through these tables; illegal
// transitions are rejected with INVALID_STATE_TRANSITION.

export const CLOUD_STATES = Object.freeze(['disabled', 'stopped', 'starting', 'running', 'failed', 'degraded']);
export const LOCAL_STATES = Object.freeze(['disabled', 'disconnected', 'connecting', 'connected', 'disconnecting', 'failed']);
export const WORKER_STATES = Object.freeze(['stopped', 'starting', 'running', 'failed', 'disabled']);

export const CLOUD_TRANSITIONS = Object.freeze({
  disabled: ['disabled', 'stopped', 'starting', 'running', 'failed'],
  stopped: ['stopped', 'disabled', 'starting', 'running', 'failed'],
  starting: ['starting', 'running', 'failed', 'stopped', 'disabled'],
  running: ['running', 'starting', 'stopped', 'failed', 'disabled', 'degraded'],
  failed: ['failed', 'starting', 'running', 'stopped', 'disabled'],
  degraded: ['degraded', 'running', 'failed', 'starting', 'stopped', 'disabled'],
});

export const LOCAL_TRANSITIONS = Object.freeze({
  disabled: ['disabled', 'disconnected', 'connecting', 'connected', 'failed'],
  disconnected: ['disconnected', 'disabled', 'connecting', 'failed', 'connected'],
  connecting: ['connecting', 'connected', 'failed', 'disconnected', 'disabled'],
  connected: ['connected', 'disconnecting', 'failed', 'disconnected', 'disabled'],
  disconnecting: ['disconnecting', 'disconnected', 'connected', 'failed', 'disabled'],
  failed: ['failed', 'connecting', 'disconnected', 'disabled', 'connected'],
});

export function statesForKind(kind) {
  if (kind === 'local-runtime') return LOCAL_STATES;
  if (kind === 'cloud-api') return CLOUD_STATES;
  return WORKER_STATES;
}

export function transitionsForKind(kind) {
  if (kind === 'local-runtime') return LOCAL_TRANSITIONS;
  if (kind === 'cloud-api') return CLOUD_TRANSITIONS;
  return null;
}

export function canTransition(kind, from, to) {
  const states = statesForKind(kind);
  if (!states.includes(to)) return false;
  if (from === undefined || from === null) return true;
  if (!states.includes(from)) return false;
  const table = transitionsForKind(kind);
  if (!table) return true;
  return (table[from] || []).includes(to);
}

export function assertTransition(kind, from, to, id = 'unknown') {
  if (canTransition(kind, from, to)) return true;
  const states = statesForKind(kind);
  const err = new Error(`illegal ${kind} state transition for ${id}: ${from} -> ${to}`);
  if (!states.includes(to)) {
    err.code = 'INVALID_STATE_TRANSITION';
    err.message = `invalid observed state for ${kind} ${id}: ${to} (allowed: ${states.join(', ')})`;
  } else {
    err.code = 'INVALID_STATE_TRANSITION';
  }
  err.status = 500;
  throw err;
}

export function desiredStatesForKind(kind) {
  return kind === 'local-runtime' ? ['connected', 'disconnected'] : ['running', 'stopped'];
}

export function normalizeDesiredState(kind, value, { enabled = true } = {}) {
  const allowed = desiredStatesForKind(kind);
  if (value !== undefined && value !== null && value !== '') {
    if (!allowed.includes(value)) {
      const err = new Error(`invalid desiredState for ${kind}: ${value} (allowed: ${allowed.join(', ')})`);
      err.code = 'PROVIDER_CONFIG_INVALID';
      throw err;
    }
    return value;
  }
  if (kind === 'local-runtime') return 'disconnected';
  return enabled ? 'running' : 'stopped';
}
