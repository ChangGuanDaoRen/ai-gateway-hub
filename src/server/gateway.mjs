// Gateway application object: owns the single HTTP listener, workers, registry,
// authentication and runtime status.
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { SecretStore } from '../security/secret-store.mjs';
import { ProviderSecrets } from '../security/provider-secrets.mjs';
import { ProviderManager } from '../providers/provider-manager.mjs';
import { createApiAuth } from '../security/api-auth.mjs';
import { AdminAuth } from '../security/admin-auth.mjs';
import { RingLog } from '../security/redaction.mjs';
import { WorkerManager } from '../workers/worker-manager.mjs';
import { ModelRegistry } from '../routing/model-registry.mjs';
import { handleRequest } from './router.mjs';
import { OperationManager } from './operation-manager.mjs';
import { LifecycleCoordinator } from '../providers/lifecycle-coordinator.mjs';
import { InferenceGate } from './concurrency.mjs';
import { ModelRefreshScheduler } from '../routing/refresh-scheduler.mjs';
import { MetricsRegistry } from '../observability/metrics.mjs';

export const GATEWAY_VERSION = '0.5.0';

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function assertGatewayPortAvailable(host, port) {
  if (!Number.isInteger(port) || port <= 0) return;
  await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', (err) => {
      try { probe.close(); } catch {}
      if (err.code === 'EADDRINUSE') {
        const e = new Error(`port conflict: cannot listen on ${host}:${port} (EADDRINUSE; address already in use). Gateway will not choose another port or terminate the occupying process.`);
        e.code = 'PORT_IN_USE';
        reject(e);
      } else reject(err);
    });
    probe.listen({ host, port, exclusive: true }, () => {
      probe.close(() => resolve());
    });
  });
}

export class Gateway {
  constructor(config, { root = config.root || process.cwd() } = {}) {
    this.config = config;
    this.root = path.resolve(root);
    this.version = GATEWAY_VERSION;
    this.events = new RingLog(config.limits?.maxLogLines || 200);
    this.providerSecrets = new ProviderSecrets({
      root: this.root,
      file: config.storage?.providerSecretsFile || 'data/provider-secrets.json',
    });
    this.secretStore = new SecretStore({
      root: this.root,
      localSecretsFile: config.security.localSecretsFile || 'data/secrets.json',
      encryptedStore: this.providerSecrets,
    });
    this.apiKey = this.secretStore.resolve(config.security.apiKeyRef, { required: true });
    this.adminPassword = this.secretStore.resolve(config.security.adminAuthRef, { required: true });
    this.apiAuth = createApiAuth(this.apiKey);
    this.adminAuth = new AdminAuth({ password: this.adminPassword });
    this._modelSyncPromises = new Map();
    this._lastRefreshAttempt = 0;
    this._traeOAuthTokens = new Map();
    this._oauthCallbackArtifacts = new Map();
    this.registry = new ModelRegistry({
      root: this.root,
      cacheFile: config.storage?.modelCacheFile || 'data/models.json',
      logger: (line) => this.events.push(`[models] ${line}`),
    });
    this.operations = new OperationManager({
      limit: Math.max(50, config.operationHistoryLimit || 200),
      logger: (line) => this.events.push(line),
    });
    this.coordinator = new LifecycleCoordinator({
      operationManager: this.operations,
      logger: (line) => this.events.push(line),
    });
    this.workers = new WorkerManager(config, {
      root: this.root,
      secretStore: this.secretStore,
      limits: config.limits,
      onEvent: (ev) => this._onWorkerEvent(ev),
      gatewayUrl: () => this.url,
      coordinator: this.coordinator,
      operationManager: this.operations,
    });
    this.providers = new ProviderManager({
      root: this.root,
      config,
      secretStore: this.secretStore,
      providerSecrets: this.providerSecrets,
      registry: this.registry,
      workers: this.workers,
      reservedIds: (config.workers || []).map((w) => w.id),
      logger: (line) => this.events.push(`[providers] ${line}`),
      coordinator: this.coordinator,
      operationManager: this.operations,
    });
    this.httpServer = null;
    this.host = null;
    this.port = null;
    this.startedAt = null;
    this._started = false;
    this._shuttingDown = false;
    this._shutdownRequested = false;
    this._stopPromise = null;
    this._activeRequests = 0;
    this._adminActive = 0;
    this._connections = 0;
    this._refreshTimer = null;
    this._loopMonitor = null;
    this._autoStartPromise = null;
    this.metrics = new MetricsRegistry();
    this.gate = new InferenceGate({
      perProviderMax: config.limits.providerMaxConcurrentRequests,
      perProviderSseMax: config.limits.providerMaxConcurrentSse,
      queueMax: config.limits.providerQueueMax,
      queueWaitMs: config.limits.providerQueueWaitMs,
      maxConcurrentSse: config.limits.maxConcurrentSse,
    });
    this.refreshScheduler = new ModelRefreshScheduler({
      refreshFn: (sourceId, opts) => this._refreshSource(sourceId, opts),
      ttlMs: config.limits.modelCacheTtlMs,
      maxConcurrent: config.limits.modelRefreshMaxConcurrent,
      queueMax: config.limits.modelRefreshQueueMax,
      retryBudget: config.limits.modelRefreshRetryBudget,
      retryPolicy: config.providerRetry,
      logger: (line) => this.events.push(line),
    });
    this._shutdownStats = { abortedRequests: 0, abortedConnections: 0, drained: true };
    this.onShutdown = null;
  }

  get url() {
    if (!this.host || this.port === null) return null;
    const host = this.host.includes(':') ? `[${this.host}]` : this.host;
    return `http://${host}:${this.port}`;
  }

  get apiBase() {
    return this.url ? `${this.url}/v1` : null;
  }

  _onWorkerEvent(ev) {
    if (ev.type === 'worker.state') {
      const st = ev.status;
      if (st.process === 'running' && st.ipc === 'ready') {
        const w = this.workers.workers.get(ev.workerId);
        if (w) this.syncWorkerModels(w).catch(() => {});
      } else if (st.process === 'failed' || st.process === 'stopped') {
        const provider = this.registry.providerSummary(ev.workerId);
        if (provider) {
          this.registry.markProviderUnavailable(ev.workerId, st.lastError || `worker ${st.process}`);
        }
      }
    }
    if (ev.type === 'worker.event') {
      this.events.push(`[${ev.workerId}] event ${ev.event}`);
    }
  }

  syncWorkerModels(worker) {
    const existing = this._modelSyncPromises.get(worker.id);
    if (existing) return existing;
    const startedRevision = worker.revision || 0;
    const p = this.registry.syncWorker(worker, {
      epoch: this.registry.providerEpoch ? this.registry.providerEpoch(worker.id) : null,
      fence: () => this.workers.workers.get(worker.id) === worker
        && (worker.revision || 0) === startedRevision
        && worker.status().process === 'running',
    })
      .catch((err) => ({ providerId: worker.id, error: err.message }))
      .finally(() => this._modelSyncPromises.delete(worker.id));
    this._modelSyncPromises.set(worker.id, p);
    return p;
  }

  markInactiveSourcesUnavailable() {
    for (const w of this.workers.list()) {
      const st = w.status();
      if (st.process !== 'running' || st.ipc !== 'ready') {
        this.registry.markProviderUnavailable(w.id, w.enabled
          ? `worker ${st.runtimeState || st.process}`
          : 'worker disabled');
      }
    }
    this.providers.markInactiveUnavailable();
  }

  async refreshModels() {
    this._lastRefreshAttempt = Date.now();
    const running = this.workers.list().filter((w) => w.status().process === 'running' && w.status().ipc === 'ready');
    const workerResults = await Promise.all(running.map((w) => this.syncWorkerModels(w)));
    const skippedWorkers = this.workers.list()
      .filter((w) => !running.some((r) => r.id === w.id))
      .map((w) => ({ id: w.id, type: 'kernel-worker', skipped: true, reason: `worker ${w.status().runtimeState || w.status().process}` }));
    this.markInactiveSourcesUnavailable();
    const providerResults = await this.providers.refreshAll();
    this.providers.markInactiveUnavailable();
    return { workers: workerResults, providers: providerResults, skippedWorkers };
  }

  async _refreshSource(sourceId, { auto = false } = {}) {
    if (typeof sourceId === 'string' && sourceId.startsWith('worker:')) {
      const id = sourceId.slice('worker:'.length);
      const w = this.workers.get(id);
      const st = w.status();
      if (st.process !== 'running' || st.ipc !== 'ready') {
        const err = new Error(`worker ${id} is not running`);
        err.code = 'worker_unavailable';
        err.status = 503;
        throw err;
      }
      const result = await this.syncWorkerModels(w);
      if (result && result.error) throw Object.assign(new Error(result.error), { code: 'worker_model_sync_failed' });
      return { ok: true, providerId: id, result };
    }
    const entry = this.providers.entries.get(sourceId);
    if (entry && entry.runtimeState === 'failed' && this.providers._desiredActive(entry)) {
      let res;
      try {
        res = entry.config.kind === 'local-runtime'
          ? await this.providers.connectRuntime(sourceId)
          : await this.providers.start(sourceId);
      } catch (err) {
        if (err?.code !== 'PROVIDER_OPERATION_CONFLICT' && err?.code !== 'gateway_shutting_down') {
          this.providers._recordRefreshFailure(entry, err, { auto });
        }
        throw err;
      }
      if (res && res.ok === false) {
        const err = new Error(res.error?.message || 'auto recovery failed');
        err.code = res.error?.code || 'auto_recovery_failed';
        err.status = res.error?.status || 502;
        this.providers._recordRefreshFailure(entry, err, { auto });
        throw err;
      }
      return res;
    }
    return this.providers.refreshModels(sourceId, { auto });
  }

  autoRefreshCandidates() {
    const ttl = this.config.limits.modelCacheTtlMs || 60000;
    const now = Date.now();
    const out = [];
    for (const w of this.workers.list()) {
      const st = w.status();
      if (!w.enabled || st.process !== 'running' || st.ipc !== 'ready') continue;
      const sum = this.registry.providerSummary(w.id);
      const last = sum?.lastSync ? Date.parse(sum.lastSync) : 0;
      if (!last || now - last > ttl || sum?.status === 'unavailable') out.push(`worker:${w.id}`);
    }
    for (const e of this.providers.entries.values()) {
      if (!e.config.enabled) continue;
      const desiredActive = this.providers._desiredActive(e);
      const active = e.config.kind === 'local-runtime'
        ? (e.runtimeConnected && e.runtimeState === 'connected')
        : ['running', 'starting', 'degraded'].includes(e.runtimeState);
      const recoverable = desiredActive && e.runtimeState === 'failed';
      if (!active && !recoverable) continue;
      const last = e.lastSync ? Date.parse(e.lastSync) : 0;
      if (!(recoverable || !last || now - last > ttl)) continue;
      // Reuse ProviderManager retry policy: cooldown, retry budget and
      // permanent-error stop prevent background probes from storming upstream.
      if (!this.providers._canAutoRefresh(e, now)) continue;
      out.push(e.config.id);
    }
    return out;
  }

  // Non-blocking: trigger bounded background refresh of stale sources and
  // return immediately. Never blocks inference or /v1/models.
  scheduleBackgroundModelRefresh() {
    const candidates = this.autoRefreshCandidates();
    const summary = { candidates: candidates.length, scheduled: 0, deduped: 0, skipped: 0, rejected: 0 };
    for (const id of candidates) {
      const r = this.refreshScheduler.scheduleAuto(id);
      if (r.accepted && !r.deduped) summary.scheduled += 1;
      else if (r.deduped) summary.deduped += 1;
      else if (r.rejected) summary.rejected += 1;
      else summary.skipped += 1;
    }
    return summary;
  }

  // Stale-while-revalidate entry point: never awaits discovery.
  async ensureModelsFresh() {
    const summary = this.scheduleBackgroundModelRefresh();
    return { background: true, ...summary };
  }

  getReadiness() {
    const reasons = [];
    if (!this._started) reasons.push('not_started');
    if (this._shuttingDown) reasons.push('shutting_down');
    const diag = this.providers.getDiagnostics ? this.providers.getDiagnostics() : null;
    if (diag && diag.state === 'unreadable') reasons.push('provider_config_unreadable');
    const ws = this.workers.stateStatus ? this.workers.stateStatus() : null;
    if (ws && ws.state === 'unreadable') reasons.push('worker_state_unreadable');
    return { ready: reasons.length === 0, reasons };
  }

  getMetrics() {
    const usage = process.memoryUsage();
    const lagMs = this._loopMonitor ? this._loopMonitor.mean / 1e6 : 0;
    const ops = this.operations.list({ limit: 200 });
    return {
      timestamp: new Date().toISOString(),
      process: {
        pid: process.pid,
        version: this.version,
        uptimeSec: process.uptime(),
        memory: usage,
        eventLoopLagMsMean: Number(lagMs.toFixed(3)),
        activeHandles: typeof process._getActiveHandles === 'function' ? process._getActiveHandles().length : null,
      },
      gateway: {
        activeRequests: this._activeRequests,
        adminActiveRequests: this._adminActive,
        connections: this._connections,
        sseActive: this.gate.sseActive,
        shuttingDown: this._shuttingDown,
        shutdownStats: { ...this._shutdownStats },
      },
      http: this.metrics.snapshot(),
      inferenceGate: this.gate.stats(),
      refresh: this.refreshScheduler.stats(),
      providers: this.providers.list().map((p) => ({
        id: p.id, kind: p.kind, desiredState: p.desiredState, observedState: p.observedState,
        healthState: p.healthState, reconciliationState: p.reconciliationState, revision: p.revision,
        circuitState: p.circuitState, consecutiveFailures: p.consecutiveFailures,
        nextRetryAt: p.nextRetryAt, metrics: p.metrics || null,
      })),
      workers: this.workers.statuses().map((w) => ({
        id: w.id, process: w.process, ipc: w.ipc, healthy: w.healthy, revision: w.revision,
        modelsAvailable: w.modelsAvailable, lastError: w.lastError,
      })),
      operations: {
        active: this.coordinator.active.size,
        recorded: ops.length,
        byStatus: ops.reduce((acc, op) => { acc[op.status] = (acc[op.status] || 0) + 1; return acc; }, {}),
      },
    };
  }

  // Trae OAuth state -> panel token map (used by /oauth/trae/authorize).
  rememberTraeOAuth(state, panelToken, { ttlMs = 15 * 60 * 1000 } = {}) {
    if (!state || !panelToken) return;
    const now = Date.now();
    this._traeOAuthTokens.set(String(state), {
      state: String(state), panelToken, expiresAt: now + ttlMs, usedAt: null,
    });
    for (const [k, v] of this._traeOAuthTokens) {
      if (v.expiresAt + ttlMs <= now) this._traeOAuthTokens.delete(k);
    }
  }

  consumeTraeOAuthResult(search) {
    const params = new URLSearchParams(String(search || '').replace(/^\?/, ''));
    const state = params.get('state') || params.get('login_trace_id') || params.get('loginTraceID');
    if (!state) return { ok: false, status: 400, code: 'oauth_state_unknown', message: 'OAuth callback state is missing' };
    const entry = this._traeOAuthTokens.get(state);
    if (!entry) return { ok: false, status: 400, code: 'oauth_state_unknown', message: 'OAuth callback state is unknown' };
    const now = Date.now();
    if (entry.usedAt) {
      return { ok: false, status: 409, code: 'oauth_callback_reused', message: 'OAuth callback state was already used' };
    }
    if (entry.expiresAt <= now) {
      this._traeOAuthTokens.delete(state);
      return { ok: false, status: 400, code: 'oauth_state_expired', message: 'OAuth callback state has expired' };
    }
    entry.usedAt = now;
    return { ok: true, entry };
  }

  consumeTraeOAuthToken(search) {
    const result = this.consumeTraeOAuthResult(search);
    return result.ok ? result.entry : null;
  }

  rememberOAuthArtifact(workerId, key, { ttlMs = 15 * 60 * 1000 } = {}) {
    const clean = String(key || '').trim();
    if (!workerId || !clean) return;
    const now = Date.now();
    this._oauthCallbackArtifacts.set(clean, {
      workerId, expiresAt: now + ttlMs, usedAt: null,
    });
    for (const [k, v] of this._oauthCallbackArtifacts) {
      if (v.expiresAt + ttlMs <= now) this._oauthCallbackArtifacts.delete(k);
    }
  }

  rememberOAuthResponse(workerId, text, { ttlMs = 15 * 60 * 1000 } = {}) {
    const raw = String(text || '');
    if (!raw) return 0;
    const params = new Map();
    const addQuery = (q) => {
      const usp = new URLSearchParams(String(q || '').replace(/^\?/, ''));
      for (const name of ['state', 'ticket_id', 'login_trace_id', 'loginTraceId', 'session_id', 'oauth_state']) {
        const v = usp.get(name);
        if (v) params.set(name, v);
      }
    };
    const addUrl = (value) => {
      if (typeof value !== 'string' || !value) return;
      if (/^https?:\/\//i.test(value)) {
        try { const u = new URL(value); addQuery(u.search); } catch {}
      }
      const qIdx = value.indexOf('?');
      if (qIdx >= 0) addQuery(value.slice(qIdx + 1));
    };
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch {}
    if (parsed && typeof parsed === 'object') {
      const walk = (obj, depth = 0) => {
        if (!obj || depth > 4) return;
        if (typeof obj === 'string') {
          if (obj.length < 4096) addUrl(obj);
          return;
        }
        if (Array.isArray(obj)) { for (const x of obj) walk(x, depth + 1); return; }
        if (typeof obj === 'object') {
          for (const [k, v] of Object.entries(obj)) {
            if (['state', 'ticket_id', 'login_trace_id', 'loginTraceId', 'session_id', 'oauth_state'].includes(k) && typeof v === 'string') {
              params.set(k, v);
            } else {
              walk(v, depth + 1);
            }
          }
        }
      };
      walk(parsed);
    } else {
      for (const m of raw.matchAll(/[?&](state|ticket_id|login_trace_id|loginTraceId|session_id|oauth_state)=([^&\s"'<>]+)/g)) {
        try { params.set(m[1], decodeURIComponent(m[2])); } catch { params.set(m[1], m[2]); }
      }
    }
    let count = 0;
    for (const [name, value] of params) {
      if (!value || value.length > 512) continue;
      this.rememberOAuthArtifact(workerId, `${name}:${value}`, { ttlMs });
      count += 1;
    }
    return count;
  }

  resolveOAuthCallbackTarget(search) {
    const params = new URLSearchParams(String(search || '').replace(/^\?/, ''));
    const keys = [];
    const collect = (usp) => {
      for (const name of ['state', 'ticket_id', 'login_trace_id', 'loginTraceId', 'session_id', 'oauth_state']) {
        const v = usp.get(name);
        if (v) keys.push(`${name}:${v}`);
      }
    };
    collect(params);
    const redirect = params.get('redirect');
    if (redirect) {
      const qIdx = redirect.indexOf('?');
      if (qIdx >= 0) collect(new URLSearchParams(redirect.slice(qIdx + 1)));
      const tid = params.get('ticket_id');
      if (tid && !keys.includes(`ticket_id:${tid}`)) keys.push(`ticket_id:${tid}`);
    }
    const now = Date.now();
    for (const key of keys) {
      const entry = this._oauthCallbackArtifacts.get(key);
      if (!entry) continue;
      if (entry.usedAt) {
        return { ok: false, status: 409, code: 'oauth_callback_reused', message: 'OAuth callback state was already used' };
      }
      if (entry.expiresAt <= now) {
        this._oauthCallbackArtifacts.delete(key);
        return { ok: false, status: 400, code: 'oauth_state_expired', message: 'OAuth callback state has expired' };
      }
      entry.usedAt = now;
      return { ok: true, workerId: entry.workerId };
    }
    return { ok: true, workerId: null };
  }

  getStatus() {
    const workers = this.workers.statuses();
    const models = this.registry.summary();
    const providerSummary = this.providers.getStatusSummary();
    const providerList = this.providers.list();
    const runtimes = this.providers.listRuntimes();
    const online = workers.filter((w) => w.process === 'running' && w.ipc === 'ready').length;
    const healthyWorkers = workers.filter((w) => w.healthy).length;
    const recentEvents = [...this.workers.events.tail(120), ...this.events.tail(120)];
    const recentErrors = recentEvents
      .filter((l) => /error|failed|unavailable|timeout|conflict|disabled|refused|失败|错误/i.test(l))
      .slice(-30);
    return {
      gateway: {
        service: 'ai-gateway-hub',
        version: this.version,
        pid: process.pid,
        host: this.host,
        port: this.port,
        url: this.url,
        apiBase: this.apiBase,
        startedAt: this.startedAt,
        uptimeMs: this.startedAt ? Date.now() - Date.parse(this.startedAt) : 0,
        workersOnline: online,
        workersRunning: online,
        workersHealthy: healthyWorkers,
        workersTotal: workers.length,
        cloudProvidersTotal: providerSummary.cloud,
        cloudProvidersActive: providerSummary.cloudActive,
        cloudProvidersHealthy: providerSummary.cloudHealthy,
        runtimesTotal: runtimes.length,
        runtimesConnected: providerSummary.localConnected,
        modelsCount: models.total,
        modelsAvailable: models.available,
        modelsUnavailable: models.unavailable,
        modelsStale: models.stale,
        modelsEnabled: models.enabled,
        providersCount: providerList.length,
        runtimesCount: runtimes.length,
        shuttingDown: this._shuttingDown,
      },
      configDiagnostics: {
        providerConfig: this.providers.getDiagnostics ? this.providers.getDiagnostics() : null,
        workerState: this.workers.stateStatus ? this.workers.stateStatus() : null,
      },
      readiness: this.getReadiness(),
      shutdownStats: { ...this._shutdownStats },
      operations: this.operations.list({ limit: 50 }),
      refreshScheduler: this.refreshScheduler.stats(),
      inferenceGate: this.gate.stats(),
      workers,
      models,
      providers: providerList,
      runtimes,
      providerSummary,
      security: {
        adminSession: 'HttpOnly cookie Path=/ SameSite=Strict',
        csrf: 'X-AIGW-CSRF',
        loopbackOnly: true,
        providerSecretBackend: process.platform === 'win32'
          ? 'Windows DPAPI（当前用户）'
          : 'AES-256-GCM（AIGW_SECRET_MASTER_KEY）',
      },
      events: this.workers.events.tail(80),
      recentEvents,
      recentErrors,
    };
  }

  async start() {
    if (this._started) throw new Error('gateway already started');
    this._shuttingDown = false;
    this._shutdownRequested = false;
    this._stopPromise = null;
    this._shutdownStats = { abortedRequests: 0, abortedConnections: 0, drained: true };
    await assertGatewayPortAvailable(this.config.gateway.host, this.config.gateway.port);
    this.httpServer = http.createServer((req, res) => {
      const requestId = crypto.randomUUID();
      req.requestId = requestId;
      const startedAtMs = Date.now();
      try { res.setHeader('x-request-id', requestId); } catch {}
      const rawUrl = String(req.url || '/');
      const isAdminReq = /^\/(api\/gateway\/|api\/|admin\/)/.test(rawUrl);
      const isApiReq = rawUrl === '/v1' || rawUrl.startsWith('/v1/');
      const isHealthReq = rawUrl.startsWith('/healthz') || rawUrl.startsWith('/readyz');
      const limits = this.config.limits || {};
      let recorded = false;
      const record = (outcome) => {
        if (recorded) return;
        recorded = true;
        const durationMs = Date.now() - startedAtMs;
        const status = res.statusCode || 0;
        const route = isApiReq ? (rawUrl.startsWith('/v1/models') ? 'api_models' : 'api_inference')
          : isAdminReq ? 'admin' : isHealthReq ? 'health' : 'other';
        this.metrics.inc('http_requests_total', {
          route, method: req.method || 'GET', status_class: `${Math.floor(status / 100)}xx`, outcome,
        });
        this.metrics.observe('http_request_duration_ms', { route }, durationMs);
        if (res.req?.readableEnded === false && outcome === 'aborted') this.metrics.inc('http_requests_aborted_total', { route });
        this.metrics.setGauge('http_active_requests', {}, this._activeRequests);
        this.metrics.setGauge('http_admin_active_requests', {}, this._adminActive);
        this.metrics.setGauge('sse_active_streams', {}, this.gate.sseActive);
      };
      // Independent management concurrency pool so inference saturation does
      // not starve the dashboard/API.
      if (isAdminReq && this._adminActive >= (limits.maxAdminConcurrentRequests || 32)) {
        res.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'retry-after': '1', 'x-request-id': requestId, connection: 'close' });
        res.end(JSON.stringify({ error: { message: 'admin API concurrency limit reached; try again later', code: 'overloaded' } }));
        this.metrics.inc('http_requests_total', { route: 'admin', method: req.method || 'GET', status_class: '5xx', outcome: 'overloaded' });
        return;
      }
      if (!isAdminReq && !isHealthReq && (this._activeRequests - this._adminActive) >= (limits.maxConcurrentRequests || 256)) {
        res.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'retry-after': '1', 'x-request-id': requestId, connection: 'close' });
        res.end(JSON.stringify({ error: { message: 'gateway concurrency limit reached; try again later', code: 'overloaded' } }));
        this.metrics.inc('http_requests_total', { route: isApiReq ? 'api_inference' : 'other', method: req.method || 'GET', status_class: '5xx', outcome: 'overloaded' });
        return;
      }
      this._activeRequests += 1;
      if (isAdminReq) this._adminActive += 1;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        this._activeRequests = Math.max(0, this._activeRequests - 1);
        if (isAdminReq) this._adminActive = Math.max(0, this._adminActive - 1);
        this.metrics.setGauge('http_active_requests', {}, this._activeRequests);
      };
      res.once('finish', () => { record('completed'); release(); });
      res.once('close', () => { release(); record(res.writableEnded ? 'completed' : 'aborted'); });
      if (this._shuttingDown) {
        res.writeHead(503, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          connection: 'close',
        });
        res.end(JSON.stringify({ error: { message: 'gateway is shutting down', code: 'gateway_shutting_down' } }));
        return;
      }
      handleRequest(this, req, res).catch((err) => {
        this.events.push(`[gateway] request handler error: ${err?.message || err}`);
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: { message: 'internal gateway error', code: 'internal_error' } }));
        } else if (!res.writableEnded) {
          res.destroy();
        }
      });
    });
    this.httpServer.on('connection', (socket) => {
      this._connections += 1;
      socket.once('close', () => { this._connections = Math.max(0, this._connections - 1); });
    });
    this.httpServer.requestTimeout = this.config.gateway.requestTimeoutMs;
    this.httpServer.headersTimeout = this.config.gateway.headersTimeoutMs;
    this.httpServer.keepAliveTimeout = this.config.gateway.keepAliveTimeoutMs;
    this.httpServer.maxHeadersCount = this.config.gateway.maxHeadersCount;
    this.httpServer.maxRequestsPerSocket = this.config.gateway.maxRequestsPerSocket;
    // Node checks header/request timeouts on this interval (default 30s);
    // align it with the configured header timeout so slow-header protection
    // takes effect promptly.
    this.httpServer.connectionsCheckingInterval = Math.max(50, Math.min(1000, Math.floor(this.config.gateway.headersTimeoutMs / 2)));
    this.httpServer.on('clientError', (err, socket) => {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    });
    try {
      await new Promise((resolve, reject) => {
        const onError = (err) => {
          this.httpServer.off('listening', onListening);
          if (err.code === 'EADDRINUSE') {
            const e = new Error(`port conflict: cannot listen on ${this.config.gateway.host}:${this.config.gateway.port} (EADDRINUSE; address already in use). Gateway will not choose another port or terminate the occupying process.`);
            e.code = 'PORT_IN_USE';
            reject(e);
          } else reject(err);
        };
        const onListening = () => {
          this.httpServer.off('error', onError);
          resolve();
        };
        this.httpServer.once('error', onError);
        this.httpServer.once('listening', onListening);
        this.httpServer.listen(this.config.gateway.port, this.config.gateway.host);
      });
    } catch (err) {
      try { this.httpServer?.close(); } catch {}
      this.httpServer = null;
      throw err;
    }
    const addr = this.httpServer.address();
    this.host = typeof addr === 'object' && addr ? addr.address : this.config.gateway.host;
    this.port = typeof addr === 'object' && addr ? addr.port : this.config.gateway.port;
    this.startedAt = new Date().toISOString();
    this._started = true;
    this.events.push(`[gateway] listening on ${this.url}`);
    try {
      this._loopMonitor = monitorEventLoopDelay({ resolution: 20 });
      this._loopMonitor.enable();
    } catch {}
    const intervalMs = Math.max(1000, Math.min(30000, Math.floor((this.config.limits.modelCacheTtlMs || 60000) / 2)));
    this._refreshTimer = setInterval(() => {
      if (!this._shuttingDown) {
        try { this.scheduleBackgroundModelRefresh(); } catch {}
      }
    }, intervalMs);
    this._refreshTimer.unref?.();
    // Auto-start sources (worker/provider start); model refresh is bounded
    // and /v1 requests never wait for background discovery.
    await this._startAutoSources();
  }

  async _startAutoSources() {
    const startedAt = Date.now();
    const workerStatuses = await this.workers.startAuto();
    const runningWorkers = this.workers.list().filter((w) => w.status().process === 'running' && w.status().ipc === 'ready');
    await Promise.allSettled(runningWorkers.map((w) => this.syncWorkerModels(w)));
    let providerResults = [];
    try { providerResults = await this.providers.startAuto(); } catch (err) {
      this.events.push(`[gateway] auto-start providers error: ${err.message}`);
    }
    this.markInactiveSourcesUnavailable();
    const startedWorkers = workerStatuses.filter((w) => w.autoStart && w.process === 'running').map((w) => w.id);
    const startedProviders = providerResults.filter((r) => r.ok).map((r) => r.id);
    this.events.push(`[gateway] auto-start complete workers=[${startedWorkers.join(',')}] providers=[${startedProviders.join(',')}] ms=${Date.now() - startedAt}`);
  }

  requestShutdown(reason = 'requested') {
    if (this._shutdownRequested) return;
    this._shutdownRequested = true;
    this.events.push(`[gateway] shutdown requested (${reason})`);
    if (typeof this.onShutdown === 'function') this.onShutdown(reason);
  }

  forceStopSync() {
    try { this.workers?.forceStopSync?.(); } catch {}
    try { this.providers?.forceStopSync?.(); } catch {}
  }

  async stop() {
    if (this._stopPromise) return this._stopPromise;
    this._stopPromise = this._doStop();
    return this._stopPromise;
  }

  async _doStop() {
    if (!this._started && !this.httpServer) return;
    const startedAt = Date.now();
    this._shuttingDown = true;
    try { this.coordinator.beginShutdown(); } catch {}
    if (this._refreshTimer) { try { clearInterval(this._refreshTimer); } catch {} this._refreshTimer = null; }
    if (this._loopMonitor) { try { this._loopMonitor.disable(); } catch {} }
    this.events.push('[gateway] shutdown begin: rejecting new requests and lifecycle operations');
    const server = this.httpServer;
    let closePromise = Promise.resolve();
    let abortedRequests = 0;
    let abortedConnections = 0;
    let drained = true;
    if (server) {
      closePromise = new Promise((resolve) => {
        try { server.close(() => resolve()); } catch { resolve(); }
      });
      try { server.closeIdleConnections?.(); } catch {}
      const drainTimeout = this.config.gateway?.shutdownDrainTimeoutMs ?? 10000;
      const deadline = Date.now() + drainTimeout;
      while (this._activeRequests > 0 && Date.now() < deadline) {
        await sleep(20);
      }
      if (this._activeRequests > 0) {
        drained = false;
        abortedRequests = this._activeRequests;
        abortedConnections = await new Promise((resolve) => {
          try { server.getConnections((err, n) => resolve(err ? 0 : n)); } catch { resolve(0); }
        });
        try { server.closeAllConnections?.(); } catch {}
        this.events.push(`[gateway] shutdown drain timeout after ${drainTimeout}ms; force-closing activeRequests=${abortedRequests} connections=${abortedConnections}`);
        const forceDeadline = Date.now() + 500;
        while (this._activeRequests > 0 && Date.now() < forceDeadline) await sleep(20);
        await Promise.race([closePromise, sleep(500)]);
      }
    }
    this._shutdownStats = { abortedRequests, abortedConnections, drained };
    // Stop sources only after active requests drained (or were force-closed).
    await this.workers.shutdown();
    try { await this.providers.shutdown(); } catch (err) {
      this.events.push(`[gateway] providers shutdown error: ${err?.message || err}`);
    }
    if (server) {
      // closePromise normally resolves once closeAllConnections/active
      // requests release sockets; don't hang shutdown forever.
      await Promise.race([closePromise, sleep(1500)]);
      try { server.closeAllConnections?.(); } catch {}
      this.httpServer = null;
    }
    this._started = false;
    this.events.push(`[gateway] stopped ms=${Date.now() - startedAt} drained=${drained} abortedRequests=${abortedRequests} abortedConnections=${abortedConnections}`);
  }
}
