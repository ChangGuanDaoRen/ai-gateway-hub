// One managed worker process: stdio RPC, health, models, safe lifecycle.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { RpcClient } from '../ipc/rpc-client.mjs';
import { RequestManager } from '../ipc/request-manager.mjs';
import { RingLog, redactString } from '../security/redaction.mjs';
import { buildWorkerEnv, resolveWorkerCommand, captureWorkerIdentity, checkWorkerIdentity, stopVerifiedWorker } from '../process/process-manager.mjs';
import { isProcessAlive } from '../process/process-identity.mjs';
import { getAdapter } from './adapters.mjs';
import { createInternalAuthHeader } from '../security/internal-auth.mjs';

function timeoutSignal(ms) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error(`timeout after ${ms}ms`)), ms);
  timer.unref?.();
  return { signal: ac.signal, clear: () => clearTimeout(timer) };
}

export class BaseWorker {
  constructor(config, {
    root, secretStore, limits = {}, onEvent = () => {}, gatewayUrl = () => null,
    captureIdentity = captureWorkerIdentity, checkIdentity = checkWorkerIdentity,
    stopVerified = stopVerifiedWorker, isAlive = isProcessAlive,
  }) {
    this.config = config;
    this.id = config.id;
    this.displayName = config.displayName || config.id;
    this.root = root;
    this.secretStore = secretStore;
    this.limits = limits;
    this.onEvent = onEvent;
    this.gatewayUrl = gatewayUrl;
    this.adapter = getAdapter(config);
    this._captureIdentity = captureIdentity;
    this._checkIdentity = checkIdentity;
    this._stopVerified = stopVerified;
    this._isAlive = isAlive;
    this.enabled = config.enabled !== false;
    this.autoStart = config.autoStart === true;
    this._desiredState = this.autoStart ? 'running' : 'stopped';
    this._restartAttempts = 0;
    this._restartTimer = null;
    this._restartPolicy = {
      enabled: Boolean(config.restartPolicy?.enabled),
      maxRestarts: Number.isInteger(config.restartPolicy?.maxRestarts) && config.restartPolicy.maxRestarts > 0
        ? config.restartPolicy.maxRestarts : 3,
      delayMs: Number.isFinite(Number(config.restartPolicy?.delayMs)) && Number(config.restartPolicy.delayMs) >= 100
        ? Number(config.restartPolicy.delayMs) : 500,
    };
    this.gatewayManaged = config.gatewayManaged !== false && config.mode !== 'native';
    // Per-process internal auth key. It is generated at runtime and injected
    // only into this worker's environment; never persisted or logged.
    this._internalKey = crypto.randomBytes(32).toString('hex');
    this.adminPrefix = config.adminPrefix || `/admin/${this.id}/`;
    if (!this.adminPrefix.startsWith('/') || !this.adminPrefix.endsWith('/')) {
      throw new Error(`worker ${this.id}: adminPrefix must start and end with '/': ${this.adminPrefix}`);
    }
    this.dataDir = config.dataDir ? path.resolve(root, config.dataDir) : null;
    this.logs = new RingLog(limits.maxLogLines || 200);
    this.secretEnv = {};
    this.workerApiKey = null;
    this._resolveSecrets();

    this._client = null;
    this._manager = null;
    this._identity = null;
    this._process = 'stopped';
    this._ipc = 'disconnected';
    this._api = 'unknown';
    this._accounts = { state: 'unknown', count: null, summary: null };
    this._routes = { state: 'unknown', modelCount: 0, lastSync: null, lastError: null };
    this._version = null;
    this._readyInfo = null;
    this._pid = null;
    this._startedAt = null;
    this._lastError = null;
    this._health = null;
    this.revision = 1;
    this._healthCheckedAt = null;
    this._stopping = false;
  }

  _resolveSecrets() {
    const refs = Array.isArray(this.config.secretRefs) ? this.config.secretRefs : [];
    for (const item of refs) {
      if (!item || typeof item !== 'object' || !item.ref) continue;
      const envName = item.env || this.adapter.apiKeyEnv || 'API_KEY';
      const value = this.secretStore.resolve(item.ref, { required: true });
      this.secretEnv[envName] = value;
    }
    this.workerApiKey = this.secretEnv[this.adapter.apiKeyEnv] || null;
  }

  _workerEnv() {
    const extraEnv = { ...(this.config.env || {}) };
    const gatewayUrl = typeof this.gatewayUrl === 'function' ? this.gatewayUrl() : this.gatewayUrl;
    if (gatewayUrl) {
      for (const [k, v] of Object.entries(extraEnv)) {
        if (typeof v === 'string') extraEnv[k] = v.replaceAll('${GATEWAY_URL}', gatewayUrl);
      }
    }
    if (this.id === 'trae' && extraEnv.QODER_DISABLE === undefined) extraEnv.QODER_DISABLE = '1';
    if (this.gatewayManaged) {
      // Force these after config env so a config file cannot override them.
      extraEnv.AIGW_MANAGED = '1';
      extraEnv.AIGW_WORKER_ID = this.id;
      extraEnv.AIGW_INTERNAL_KEY = this._internalKey;
    } else {
      delete extraEnv.AIGW_MANAGED;
      delete extraEnv.AIGW_WORKER_ID;
      delete extraEnv.AIGW_INTERNAL_KEY;
    }
    if (this.adapter.defaultEnv) {
      for (const [k, v] of Object.entries(this.adapter.defaultEnv)) {
        if (extraEnv[k] === undefined) extraEnv[k] = v;
      }
    }
    return buildWorkerEnv({
      baseEnv: process.env,
      extraEnv,
      secretEnv: this.secretEnv,
      root: this.root,
    });
  }

  _log(line) {
    const text = redactString(`${new Date().toISOString()} ${String(line)}`);
    this.logs.push(text);
    this.onEvent({ type: 'worker.log', workerId: this.id, line: text });
  }

  _setState(patch) {
    if (patch.process !== undefined && patch.process !== this._process) {
      this.revision = (this.revision || 0) + 1;
    }
    if (patch.process !== undefined) this._process = patch.process;
    if (patch.ipc !== undefined) this._ipc = patch.ipc;
    if (patch.api !== undefined) this._api = patch.api;
    if (patch.accounts !== undefined) this._accounts = patch.accounts;
    if (patch.routes !== undefined) this._routes = patch.routes;
    if (patch.lastError !== undefined) this._lastError = patch.lastError;
    if (patch.version !== undefined) this._version = patch.version;
    this.onEvent({ type: 'worker.state', workerId: this.id, status: this.status() });
  }

  _runtimeState() {
    if (!this.enabled) return 'disabled';
    if (this._process === 'running') {
      return this._ipc === 'ready' && this._api === 'ok' ? 'running' : 'degraded';
    }
    return this._process;
  }

  _healthy() {
    return Boolean(this.enabled && this._process === 'running' && this._ipc === 'ready' && this._api === 'ok');
  }

  _modelsAvailable() {
    if (!this.enabled || this._process !== 'running') return 0;
    if (this._routes?.state !== 'ok') return 0;
    return Number(this._routes?.modelCount || 0);
  }

  status() {
    return {
      id: this.id,
      displayName: this.displayName,
      adapter: this.adapter.id,
      enabled: this.enabled,
      autoStart: this.autoStart,
      desiredState: this.enabled ? this._desiredState : 'stopped',
      observedState: this._runtimeState(),
      healthState: this._healthy() ? 'healthy' : (this._process === 'failed' ? 'unhealthy' : 'unknown'),
      revision: this.revision || 0,
      runtimeState: this._runtimeState(),
      healthy: this._healthy(),
      modelsAvailable: this._modelsAvailable(),
      gatewayManaged: this.gatewayManaged,
      adminPrefix: this.adminPrefix,
      adminUrl: this.adminPrefix,
      version: this._version || 'unknown',
      pid: this._pid,
      process: this._process,
      ipc: this._ipc,
      api: this._api,
      accounts: this._accounts,
      routes: { ...this._routes },
      health: this._health,
      healthCheckedAt: this._healthCheckedAt,
      lastError: this._lastError,
      startedAt: this._startedAt,
      dataDir: this.dataDir,
      protocols: Array.isArray(this.config.apiProtocols) && this.config.apiProtocols.length
        ? this.config.apiProtocols
        : this.adapter.apiProtocols,
      workerApiKeyConfigured: Boolean(this.workerApiKey),
      logsCount: this.logs.lines.length,
    };
  }

  logsTail(n = 100) {
    return this.logs.tail(n);
  }

  async start({ isRestart = false } = {}) {
    if (this._process === 'running' || this._process === 'starting') return this.status();
    if (!this.enabled) {
      this._desiredState = 'stopped';
      this._setState({ process: 'stopped', ipc: 'disconnected', api: 'unknown', lastError: 'worker disabled in config' });
      return this.status();
    }
    if (!isRestart) this._restartAttempts = 0;
    if (this._restartTimer) { clearTimeout(this._restartTimer); this._restartTimer = null; }
    this._stopping = false;
    this._desiredState = 'running';
    this._lastError = null;
    this._health = null;
    this._setState({ process: 'starting', ipc: 'connecting', api: 'unknown', lastError: null });
    const command = resolveWorkerCommand(this.config.command, this.root);
    const cwd = path.resolve(this.root, this.config.cwd || '.');
    const args = Array.isArray(this.config.args) ? this.config.args.map(String) : [];
    if (this.dataDir) {
      try { fs.mkdirSync(this.dataDir, { recursive: true }); } catch (err) {
        this._setState({ process: 'failed', ipc: 'error', api: 'error', lastError: `cannot create dataDir: ${err.message}` });
        return this.status();
      }
    }
    const client = new RpcClient({
      command,
      args,
      cwd,
      env: this._workerEnv(),
      name: `worker:${this.id}`,
      maxFrameBytes: this.limits.maxFrameBytes,
      readyTimeoutMs: this.config.readyTimeoutMs || 30000,
      stderrLines: this.limits.maxLogLines || 200,
    });
    this._client = client;
    client.on('log', (line) => this._log(line));
    client.on('event', (header) => {
      this.onEvent({ type: 'worker.event', workerId: this.id, event: header.event, data: header.data, requestId: header.id });
      if (header.event === 'cancelled') this._log(`worker event cancelled id=${header.id}`);
    });
    client.on('workerError', (header) => {
      this._log(`worker error ${header.code || ''}: ${header.message || ''}`);
    });
    client.on('transportError', (err) => {
      if (this._stopping) return;
      if (this._process === 'starting') {
        this._lastError = `${err.code || 'WORKER_ERROR'}: ${err.message}`;
      }
    });
    client.on('exit', (info) => this._onExit(info));
    this._manager = new RequestManager(client, {
      maxConcurrent: this.limits.maxConcurrentRequestsPerWorker || 64,
      maxResponseBufferBytes: this.limits.maxResponseBufferBytesPerRequest || 8 * 1024 * 1024,
    });
    this._manager.on('workerEvent', (header) => {
      if (header.type === 'worker.error') this._log(`worker error ${header.code || ''}: ${header.message || ''}`);
    });
    try {
      const ready = await client.start();
      this._readyInfo = ready;
      this._pid = client.pid;
      this._version = ready.version || 'unknown';
      this._startedAt = new Date().toISOString();
      this._setState({ process: 'running', ipc: 'ready', api: 'unknown', version: this._version, lastError: null });
      try {
        this._identity = await this._captureIdentity(client.pid);
      } catch (err) {
        this._identity = null;
        this._log(`identity capture failed: ${err.message}; cleaning up the directly spawned child`);
        let stillAlive = false;
        try { client.kill('SIGTERM'); } catch {}
        await new Promise((r) => setTimeout(r, 250));
        stillAlive = this._isAlive(client.pid);
        if (stillAlive) {
          try { client.kill('SIGKILL'); } catch {}
          await new Promise((r) => setTimeout(r, 250));
          stillAlive = this._isAlive(client.pid);
        }
        try { this._manager?.close(); } catch {}
        try { client.close({ timeoutMs: 100 }); } catch {}
        this._manager = null;
        if (stillAlive) {
          this._pid = client.pid;
          this._client = client;
          this._setState({
            process: 'failed', ipc: 'error', api: 'error',
            lastError: `identity capture failed and child pid=${client.pid} did not exit after SIGKILL`,
          });
        } else {
          this._client = null;
          this._pid = null;
          this._setState({
            process: 'failed', ipc: 'error', api: 'error',
            lastError: `identity capture failed: ${err.message}; child cleaned up`,
          });
        }
        this._log(`start failed: ${this._lastError}`);
        return this.status();
      }
      await this.checkHealth();
      this._restartAttempts = 0;
      this._log(`started pid=${client.pid} version=${this._version}`);
      return this.status();
    } catch (err) {
      const tail = client.stderrTail.slice(-5).join(' | ');
      const msg = `${err.code || 'START_FAILED'}: ${err.message}${tail ? ` | stderr: ${tail}` : ''}`;
      this._setState({ process: 'failed', ipc: 'error', api: 'error', lastError: redactString(msg) });
      this._log(`start failed: ${msg}`);
      try { this._manager?.close(); } catch {}
      try { await client.close({ timeoutMs: 500, beforeKill: async () => true }); } catch {}
      let stillAlive = false;
      if (client.pid) {
        await new Promise((r) => setTimeout(r, 100));
        stillAlive = this._isAlive(client.pid);
        if (stillAlive) {
          try { client.kill('SIGKILL'); } catch {}
          await new Promise((r) => setTimeout(r, 250));
          stillAlive = this._isAlive(client.pid);
        }
      }
      this._manager = null;
      if (stillAlive) {
        this._client = client;
        this._pid = client.pid;
        this._setState({ process: 'failed', ipc: 'error', api: 'error', lastError: redactString(`${msg} | pid=${client.pid} still alive`) });
      } else {
        this._client = null;
        this._pid = null;
      }
      return this.status();
    }
  }

  _onExit(info) {
    if (this._process === 'stopping' || this._process === 'stopped') return;
    const msg = `worker exited (code=${info.code}, signal=${info.signal})`;
    this._pid = null;
    this._identity = null;
    this._setState({ process: 'failed', ipc: 'disconnected', api: 'error', lastError: msg });
    this._log(msg);
    this._scheduleAutoRestart(msg);
  }

  _scheduleAutoRestart(reason) {
    if (!this._restartPolicy.enabled || !this.enabled || this._desiredState !== 'running') return;
    if (this._restartAttempts >= this._restartPolicy.maxRestarts) {
      this._log(`auto-restart limit reached (${this._restartPolicy.maxRestarts})`);
      return;
    }
    this._restartAttempts += 1;
    const attempt = this._restartAttempts;
    const delay = Math.min(this._restartPolicy.delayMs * attempt, 10000);
    this._log(`scheduling auto-restart attempt ${attempt}/${this._restartPolicy.maxRestarts} in ${delay}ms (${reason})`);
    this._restartTimer = setTimeout(() => {
      this._restartTimer = null;
      if (!this.enabled || this._desiredState !== 'running') return;
      this.start({ isRestart: true }).catch((err) => this._log(`auto-restart failed: ${err.message}`));
    }, delay);
    this._restartTimer.unref?.();
  }

  createInternalAuthHeader({ method, path, query = '' }) {
    if (!this.gatewayManaged) return null;
    return createInternalAuthHeader({
      key: this._internalKey,
      workerId: this.id,
      method,
      path,
      query,
    });
  }

  request(opts) {
    if (!this._manager || this._process !== 'running') {
      const err = new Error(`worker ${this.id} is not running (process=${this._process})`);
      err.code = 'WORKER_NOT_RUNNING';
      throw err;
    }
    return this._manager.request(opts);
  }

  async _simpleJsonRequest(pathname, { timeoutMs = 10000, headers = {}, method = 'GET' } = {}) {
    const t = timeoutSignal(timeoutMs);
    const req = this._manager.request({
      method,
      path: pathname,
      headers: { accept: 'application/json', ...headers },
      signal: t.signal,
    });
    try {
      const started = await req.started;
      const chunks = [];
      for await (const chunk of req.body) chunks.push(chunk);
      await req.completed;
      const text = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch {}
      return { statusCode: started.statusCode, headers: started.headers, text, json };
    } finally {
      t.clear();
    }
  }

  async checkHealth() {
    if (this._process !== 'running' || !this._manager) return;
    try {
      const res = await this._simpleJsonRequest(this.adapter.healthPath, { timeoutMs: 8000 });
      this._healthCheckedAt = new Date().toISOString();
      if (res.statusCode >= 200 && res.statusCode < 300) {
        this._health = { statusCode: res.statusCode, body: res.json ?? res.text.slice(0, 500) };
        let accounts = { state: 'unknown', count: null, summary: null };
        if (res.json && typeof res.json === 'object') {
          const a = res.json.accounts;
          if (typeof a === 'number') {
            accounts = { state: a > 0 ? 'available' : 'empty', count: a, summary: res.json };
          } else if (Array.isArray(a)) {
            accounts = { state: a.length > 0 ? 'available' : 'empty', count: a.length, summary: null };
          } else if (res.json.account !== undefined || res.json.ok !== undefined) {
            accounts = { state: 'unknown', count: null, summary: null };
          }
        }
        this._setState({ api: 'ok', accounts, lastError: null });
      } else {
        this._setState({ api: 'error', lastError: `health check HTTP ${res.statusCode}` });
      }
    } catch (err) {
      this._healthCheckedAt = new Date().toISOString();
      this._health = { error: err.message };
      this._setState({ api: 'error', lastError: `health check failed: ${err.code || err.message}` });
    }
  }

  async listModels({ timeoutMs = 10000 } = {}) {
    if (this._process !== 'running') throw new Error(`worker ${this.id} is not running`);
    const headers = { accept: 'application/json' };
    if (this.workerApiKey) headers.authorization = `Bearer ${this.workerApiKey}`;
    const res = await this._simpleJsonRequest(this.adapter.modelsPath, { timeoutMs, headers });
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new Error(`models HTTP ${res.statusCode}: ${res.text.slice(0, 300)}`);
    }
    const data = res.json && Array.isArray(res.json.data) ? res.json.data : [];
    this._setState({ routes: { ...this._routes, state: 'ok', lastSync: new Date().toISOString(), lastError: null } });
    return data;
  }

  setModelCount(count, error = null) {
    this._routes = {
      ...this._routes,
      modelCount: count,
      state: error ? 'error' : 'ok',
      lastSync: error ? this._routes.lastSync : new Date().toISOString(),
      lastError: error ? String(error) : null,
    };
    this.onEvent({ type: 'worker.state', workerId: this.id, status: this.status() });
  }

  async stop() {
    if (this._restartTimer) { clearTimeout(this._restartTimer); this._restartTimer = null; }
    this._desiredState = 'stopped';
    if (this._process === 'stopped') {
      return this.status();
    }
    if (this._process === 'failed') {
      if (this._pid && this._isAlive(this._pid)) {
        // Failed state may still own a live direct child (e.g. identity capture
        // or stop failure). Fall through to the normal stop cleanup path.
        this._stopping = false;
      } else {
        this._pid = null;
        this._identity = null;
        this._client = null;
        this._setState({ process: 'stopped', ipc: 'disconnected', api: 'unknown', routes: { ...this._routes, state: 'unknown' } });
        return this.status();
      }
    }
    if (this._process === 'stopping') return this.status();
    const wasRunning = this._process === 'running';
    this._stopping = true;
    this._setState({ process: 'stopping' });
    const client = this._client;
    const manager = this._manager;
    const identity = this._identity;
    const pid = this._pid;
    try { await manager?.close(); } catch {}
    let closeResult = { graceful: true };
    if (client) {
      try {
        closeResult = await client.close({
          timeoutMs: this.config.stopTimeoutMs || 3000,
          beforeKill: async () => {
            if (!identity) {
              this._log('refusing to kill worker: no captured process identity');
              return false;
            }
            const check = await this._checkIdentity(identity);
            if (!check.ok) {
              this._log(`refusing to kill worker: identity check failed (${check.reason})`);
              this._lastError = `stop refused: process identity ${check.reason}`;
              return false;
            }
            return true;
          },
        });
      } catch (err) {
        this._log(`close error: ${err.message}`);
      }
    }
    let alive = false;
    if (pid) {
      await new Promise((r) => setTimeout(r, 120));
      alive = this._isAlive(pid);
      if (alive && !identity && client && client.pid === pid) {
        try { client.kill('SIGTERM'); } catch {}
        await new Promise((r) => setTimeout(r, 300));
        alive = this._isAlive(pid);
        if (alive) {
          try { client.kill('SIGKILL'); } catch {}
          await new Promise((r) => setTimeout(r, 300));
          alive = this._isAlive(pid);
        }
      }
      if (alive && identity) {
        const check = await this._checkIdentity(identity);
        if (check.ok) {
          let term = await this._stopVerified(identity, { timeoutMs: 2000 });
          if (!term.ok && term.reason === 'still_alive') {
            const killCheck = await this._checkIdentity(identity);
            if (killCheck.ok) term = await this._stopVerified(identity, { timeoutMs: 1500, signal: 'SIGKILL' });
          }
          if (term.ok) alive = false;
        }
      }
    }
    this._manager = null;
    if (alive) {
      // Keep the child handle + captured identity so the admin can retry stop
      // or Gateway shutdown can force cleanup; never pretend stopped.
      this._pid = pid;
      this._identity = identity || null;
      this._setState({
        process: 'failed',
        ipc: 'error',
        api: 'error',
        lastError: this._lastError || 'worker process still alive after stop attempt',
      });
      this._stopping = false;
      return this.status();
    }
    this._client = null;
    this._identity = null;
    this._pid = null;
    this._setState({
      process: 'stopped',
      ipc: 'disconnected',
      api: 'unknown',
      routes: { ...this._routes, state: 'unknown' },
    });
    if (wasRunning) this._log('stopped');
    this._stopping = false;
    return this.status();
  }

  async restart() {
    await this.stop();
    return this.start();
  }

  setAutoStart(value) {
    this.autoStart = Boolean(value);
    this.config.autoStart = this.autoStart;
    return this.status();
  }

  forceStopSync() {
    // Last-resort cleanup for process exit / console close. Only touches the
    // direct child process spawned and owned by this worker instance.
    try { this._client?.kill?.('SIGTERM'); } catch {}
    try { this._client?._child?.kill?.('SIGTERM'); } catch {}
    if (this._restartTimer) { clearTimeout(this._restartTimer); this._restartTimer = null; }
  }
}
