// Gateway application object: owns the single HTTP listener, workers, registry,
// authentication and runtime status.
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { SecretStore } from '../security/secret-store.mjs';
import { ProviderSecrets } from '../security/provider-secrets.mjs';
import { ProviderManager } from '../providers/provider-manager.mjs';
import { createApiAuth } from '../security/api-auth.mjs';
import { AdminAuth } from '../security/admin-auth.mjs';
import { RingLog } from '../security/redaction.mjs';
import { WorkerManager } from '../workers/worker-manager.mjs';
import { ModelRegistry } from '../routing/model-registry.mjs';
import { handleRequest } from './router.mjs';

export const GATEWAY_VERSION = '0.3.0';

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
    this.registry = new ModelRegistry({
      root: this.root,
      cacheFile: config.storage?.modelCacheFile || 'data/models.json',
      logger: (line) => this.events.push(`[models] ${line}`),
    });
    this.workers = new WorkerManager(config, {
      root: this.root,
      secretStore: this.secretStore,
      limits: config.limits,
      onEvent: (ev) => this._onWorkerEvent(ev),
      gatewayUrl: () => this.url,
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
    });
    this.httpServer = null;
    this.host = null;
    this.port = null;
    this.startedAt = null;
    this._started = false;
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
    const p = this.registry.syncWorker(worker)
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

  async ensureModelsFresh() {
    const ttl = this.config.limits.modelCacheTtlMs || 60000;
    try { await this.providers.ensureFresh(ttl); } catch {}
    const running = this.workers.list().filter((w) => w.status().process === 'running' && w.status().ipc === 'ready');
    if (!running.length) return { workers: [] };
    const stale = running.some((w) => {
      const p = this.registry.providerSummary(w.id);
      if (!p || !p.lastSync) return true;
      return Date.now() - Date.parse(p.lastSync) > ttl;
    });
    if (!stale) return { workers: [] };
    if (Date.now() - this._lastRefreshAttempt < 500 && this.registry.summary().total === 0) return { workers: [] };
    const workerResults = await Promise.all(running.map((w) => this.syncWorkerModels(w)));
    return { workers: workerResults };
  }

  // Trae OAuth state -> panel token map (used by /oauth/trae/authorize).
  rememberTraeOAuth(state, panelToken) {
    if (!state || !panelToken) return;
    this._traeOAuthTokens.set(state, { state, panelToken, expiresAt: Date.now() + 15 * 60 * 1000 });
    for (const [k, v] of this._traeOAuthTokens) {
      if (v.expiresAt <= Date.now()) this._traeOAuthTokens.delete(k);
    }
  }

  consumeTraeOAuthToken(search) {
    const params = new URLSearchParams(search || '');
    const state = params.get('state') || params.get('login_trace_id') || params.get('loginTraceID');
    if (!state) return null;
    const entry = this._traeOAuthTokens.get(state);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this._traeOAuthTokens.delete(state);
      return null;
    }
    return entry;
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
      },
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
    await assertGatewayPortAvailable(this.config.gateway.host, this.config.gateway.port);
    this.httpServer = http.createServer((req, res) => {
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
    this.httpServer.requestTimeout = 0;
    this.httpServer.headersTimeout = 60000;
    this.httpServer.keepAliveTimeout = 5000;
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
    this.events.push(`[gateway] shutdown requested (${reason})`);
    if (typeof this.onShutdown === 'function') this.onShutdown(reason);
  }

  forceStopSync() {
    try { this.workers?.forceStopSync?.(); } catch {}
    try { this.providers?.forceStopSync?.(); } catch {}
  }

  async stop() {
    if (!this._started && !this.httpServer) return;
    this._started = false;
    await this.workers.shutdown();
    try { await this.providers.shutdown(); } catch {}
    if (this.httpServer) {
      await new Promise((resolve) => {
        try { this.httpServer.close(() => resolve()); } catch { resolve(); }
        // Do not wait forever on keep-alive sockets.
        setTimeout(resolve, 1500).unref?.();
      });
      this.httpServer = null;
    }
    this.events.push('[gateway] stopped');
  }
}
