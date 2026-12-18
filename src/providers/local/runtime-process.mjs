// Optional Gateway-owned process hosting for loopback Local Runtime services.
// The Gateway only stops processes it spawned and verified by PID + executable
// path + creation time; external runtimes are never terminated.
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { RingLog, redactString } from '../../security/redaction.mjs';
import {
  captureProcessIdentity, verifyProcessIdentity, terminateVerifiedProcess, isProcessAlive,
} from '../../process/process-identity.mjs';
import { buildWorkerEnv, resolveWorkerCommand } from '../../process/process-manager.mjs';
import { ProviderError } from '../http-client.mjs';

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

export async function assertPortAvailable(baseUrl, providerId) {
  let u;
  try { u = new URL(baseUrl); } catch {
    throw new ProviderError('RUNTIME_CONFIG_INVALID', `invalid runtime baseUrl for ${providerId}`, { status: 400, providerId });
  }
  const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  if (!Number.isInteger(port) || port <= 0) return true;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', (err) => {
      probe.close();
      if (err.code === 'EADDRINUSE') {
        reject(new ProviderError('RUNTIME_PORT_IN_USE',
          `port conflict: ${host}:${port} is already in use; refusing to start managed runtime ${providerId}`, {
            status: 409, providerId,
          }));
      } else {
        reject(new ProviderError('RUNTIME_PORT_CHECK_FAILED',
          `cannot check port ${host}:${port} for managed runtime ${providerId}: ${err.code || err.message}`, {
            status: 502, providerId,
          }));
      }
    });
    probe.listen({ host, port, exclusive: true }, () => {
      probe.close(() => resolve(true));
    });
  });
  return true;
}

export class HostedRuntimeProcess {
  constructor(config, { root, secretStore, logger = () => {}, onExit = () => {} } = {}) {
    this.config = config;
    this.id = config.id;
    this.root = root;
    this.secretStore = secretStore;
    this.logger = logger;
    this.onExit = onExit;
    this.hosting = config.hosting || {};
    this._logs = new RingLog(config.limits?.maxLogLines || 200);
    this._state = 'stopped';
    this._owned = false;
    this._pid = null;
    this._identity = null;
    this._startedAt = null;
    this._exitCode = null;
    this._exitReason = null;
    this._child = null;
    this._starting = false;
    this._stopping = false;
  }

  isConfigured() {
    return Boolean(this.hosting.enabled && this.hosting.command);
  }

  isAlive() {
    if (!this._pid) return false;
    return isProcessAlive(this._pid);
  }

  isRunningOrStarting() {
    return this._state === 'running' || this._state === 'starting';
  }

  isOwned() {
    return Boolean(this._owned && this._pid);
  }

  _log(line) {
    const text = redactString(String(line));
    this._logs.push(text);
    try { this.logger(`[runtime-process:${this.id}] ${text}`); } catch {}
  }

  logsTail(n = 200) {
    return this._logs.tail(Math.max(1, Math.min(Number(n) || 200, 1000)));
  }

  status() {
    return {
      configured: Boolean(this.hosting.enabled),
      enabled: Boolean(this.hosting.enabled),
      supported: true,
      managed: Boolean(this.hosting.enabled),
      command: this.hosting.command || '',
      args: Array.isArray(this.hosting.args) ? [...this.hosting.args] : [],
      cwd: this.hosting.cwd || '.',
      envRefNames: Object.keys(this.hosting.envRefs || {}),
      state: this._state,
      pid: this._pid,
      owned: this._owned,
      startedAt: this._startedAt,
      exitCode: this._exitCode,
      exitReason: this._exitReason,
      logsCount: this._logs.lines.length,
    };
  }

  _resolveEnv() {
    const extra = { ...(this.hosting.env || {}) };
    const secretEnv = {};
    for (const [name, ref] of Object.entries(this.hosting.envRefs || {})) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        throw new ProviderError('RUNTIME_CONFIG_INVALID', `invalid env var name: ${name}`, { status: 400, providerId: this.id });
      }
      if (!this.secretStore) {
        throw new ProviderError('provider_key_missing', `secret store unavailable for env:${name}`, { status: 503, providerId: this.id });
      }
      try {
        secretEnv[name] = this.secretStore.resolve(ref, { required: true });
      } catch {
        throw new ProviderError('provider_key_missing', `managed runtime secret ref for ${name} is not configured`, {
          status: 503, providerId: this.id,
        });
      }
    }
    return buildWorkerEnv({
      baseEnv: process.env,
      extraEnv: extra,
      secretEnv,
      root: this.root,
    });
  }

  _attachOutput(stream, level) {
    let buf = '';
    if (!stream) return;
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      buf += chunk;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const line of lines) {
        if (line.trim()) this._log(`[${level}] ${line}`);
      }
    });
    stream.on('end', () => {
      if (buf.trim()) this._log(`[${level}] ${buf}`);
      buf = '';
    });
  }

  async start() {
    if (!this.isConfigured()) {
      throw new ProviderError('RUNTIME_HOSTING_DISABLED',
        `runtime ${this.id} has no managed process configuration`, { status: 400, providerId: this.id });
    }
    if ((this._state === 'running' || this._state === 'starting') && this._pid && this.isAlive()) {
      return this.status();
    }
    if (this._starting) {
      throw new ProviderError('RUNTIME_PROCESS_BUSY', `runtime ${this.id} process is already starting`, {
        status: 409, providerId: this.id,
      });
    }
    this._starting = true;
    this._state = 'starting';
    this._stopping = false;
    this._exitCode = null;
    this._exitReason = null;
    this._owned = false;
    this._pid = null;
    this._identity = null;
    try {
      await assertPortAvailable(this.config.baseUrl, this.id);
      const command = resolveWorkerCommand(this.hosting.command, this.root);
      const args = Array.isArray(this.hosting.args) ? this.hosting.args.map(String) : [];
      const cwd = path.resolve(this.root, this.hosting.cwd || '.');
      const env = this._resolveEnv();
      const child = spawn(command, args, {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
      });
      this._child = child;
      await new Promise((resolve, reject) => {
        let settled = false;
        const onSpawn = () => { if (!settled) { settled = true; resolve(); } };
        const onError = (err) => { if (!settled) { settled = true; reject(err); } };
        child.once('spawn', onSpawn);
        child.once('error', onError);
      }).catch((err) => {
        throw new ProviderError('RUNTIME_START_FAILED',
          `failed to start managed runtime ${this.id}: ${err.code || err.message}`, { status: 502, providerId: this.id });
      });
      if (!child.pid) {
        throw new ProviderError('RUNTIME_START_FAILED', `managed runtime ${this.id} spawned without pid`, {
          status: 502, providerId: this.id,
        });
      }
      this._pid = child.pid;
      this._owned = true;
      this._startedAt = new Date().toISOString();
      this._state = 'running';
      this._attachOutput(child.stdout, 'stdout');
      this._attachOutput(child.stderr, 'stderr');
      try {
        this._identity = await captureProcessIdentity(child.pid);
      } catch (err) {
        this._log(`identity capture failed: ${err.message}`);
        try { child.kill('SIGTERM'); } catch {}
        this._pid = null;
        this._owned = false;
        this._state = 'failed';
        this._exitReason = 'identity_capture_failed';
        throw new ProviderError('RUNTIME_START_FAILED',
          `cannot verify managed runtime ${this.id} process identity: ${err.message}`, { status: 502, providerId: this.id });
      }
      child.once('exit', (code, signal) => this._onExit(code, signal));
      this._log(`started pid=${child.pid} command=${this.hosting.command} state=running`);
      return this.status();
    } catch (err) {
      if (this._state === 'starting') {
        this._state = 'failed';
        this._exitReason = err.code || err.message;
      }
      this._log(`start failed: ${err.code || err.message}`);
      throw err;
    } finally {
      this._starting = false;
    }
  }

  _onExit(code, signal) {
    const intentional = this._stopping || this._state === 'stopped' || this._state === 'stopping'
      || this._exitReason === 'stopped_by_gateway';
    const pid = this._pid;
    this._child = null;
    this._pid = null;
    this._identity = null;
    this._owned = false;
    this._exitCode = code === null || code === undefined ? null : Number(code);
    if (!intentional) {
      this._exitReason = signal ? `signal:${signal}` : `exit_code:${this._exitCode}`;
    }
    this._state = intentional ? 'stopped' : 'failed';
    this._log(`process exited pid=${pid ?? '—'} code=${this._exitCode ?? 'null'} signal=${signal || 'null'}${intentional ? ' (intentional)' : ''}`);
    if (!intentional) {
      try {
        this.onExit({ id: this.id, code: this._exitCode, signal, reason: this._exitReason, wasStopping: false });
      } catch {}
    }
  }

  async stop({ timeoutMs = null } = {}) {
    if (!this._owned || !this._identity) {
      return { ok: false, stopped: false, reason: 'not_gateway_owned' };
    }
    if (!this._pid || !isProcessAlive(this._pid)) {
      this._owned = false;
      this._pid = null;
      this._identity = null;
      this._state = 'stopped';
      this._exitReason = 'already_exited';
      return { ok: true, stopped: true, alreadyExited: true };
    }
    const check = await verifyProcessIdentity(this._identity);
    if (!check.ok) {
      this._log(`refusing to stop managed runtime: identity check failed (${check.reason})`);
      return { ok: false, stopped: false, reason: check.reason || 'identity_mismatch' };
    }
    this._stopping = true;
    this._state = 'stopping';
    const timeout = Number(timeoutMs || this.hosting.stopTimeoutMs || 5000);
    let result = await terminateVerifiedProcess(this._identity, { signal: 'SIGTERM', timeoutMs: timeout });
    if (!result.ok && result.reason === 'still_alive') {
      result = await terminateVerifiedProcess(this._identity, { signal: 'SIGKILL', timeoutMs: 2000 });
    }
    if (!result.ok) {
      this._stopping = false;
      this._state = this._pid && isProcessAlive(this._pid) ? 'running' : 'failed';
      this._log(`stop failed: ${result.reason || 'unknown'}`);
      return { ok: false, stopped: false, reason: result.reason || 'stop_failed' };
    }
    this._state = 'stopped';
    this._exitReason = 'stopped_by_gateway';
    this._owned = false;
    this._pid = null;
    this._identity = null;
    this._stopping = false;
    this._log('stopped by gateway');
    return { ok: true, stopped: true };
  }

  async shutdown() {
    if (!this.isOwned()) return { ok: true, skipped: true };
    try { return await this.stop(); } catch (err) {
      this._log(`shutdown stop failed: ${err.message}`);
      return { ok: false, reason: err.message };
    }
  }

  forceStopSync() {
    if (!this._owned || !this._child) return;
    try { this._stopping = true; } catch {}
    try { this._child.kill('SIGTERM'); } catch {}
  }
}
