// Per-provider retry policy: bounded exponential backoff with jitter and
// a circuit breaker. Kept dependency-free and deterministic when a random
// source is injected by tests.
export const DEFAULT_PROVIDER_RETRY_POLICY = Object.freeze({
  failureThreshold: 3,
  baseDelayMs: 500,
  maxDelayMs: 30000,
  jitterRatio: 0.2,
  maxAutoRetries: 5,
  budgetWindowMs: 10 * 60 * 1000,
});

function positiveNumber(value, fallback, { integer = false, min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) return fallback;
  return integer ? Math.trunc(value) : value;
}

export function normalizeRetryPolicy(input = {}) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const jitter = src.jitterRatio;
  return {
    failureThreshold: positiveNumber(src.failureThreshold, DEFAULT_PROVIDER_RETRY_POLICY.failureThreshold, { integer: true, min: 1, max: 100 }),
    baseDelayMs: positiveNumber(src.baseDelayMs, DEFAULT_PROVIDER_RETRY_POLICY.baseDelayMs, { integer: true, min: 1, max: 600000 }),
    maxDelayMs: positiveNumber(src.maxDelayMs, DEFAULT_PROVIDER_RETRY_POLICY.maxDelayMs, { integer: true, min: 1, max: 3600000 }),
    jitterRatio: typeof jitter === 'number' && Number.isFinite(jitter) && jitter >= 0 && jitter <= 1
      ? jitter : DEFAULT_PROVIDER_RETRY_POLICY.jitterRatio,
    maxAutoRetries: positiveNumber(src.maxAutoRetries, DEFAULT_PROVIDER_RETRY_POLICY.maxAutoRetries, { integer: true, min: 1, max: 1000 }),
    budgetWindowMs: positiveNumber(src.budgetWindowMs, DEFAULT_PROVIDER_RETRY_POLICY.budgetWindowMs, { integer: true, min: 1000, max: 24 * 3600 * 1000 }),
  };
}

export function retryDelayMs(consecutiveFailures, policy, random = Math.random) {
  const p = normalizeRetryPolicy(policy);
  const failures = Math.max(1, Number(consecutiveFailures) || 1);
  const base = Math.min(p.maxDelayMs, p.baseDelayMs * (2 ** Math.min(30, failures - 1)));
  const jitter = base * p.jitterRatio * Math.max(0, Math.min(1, random()));
  return Math.max(1, Math.min(p.maxDelayMs, Math.round(base + jitter)));
}
