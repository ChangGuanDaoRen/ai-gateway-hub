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
  constructor(config, {
    root, secretStore, logger = () => {}, onExit = () => {},
    captureIdentity = captureProcessIdentity, verifyIdentity = verifyProcessIdentity,
    terminateVerified = terminateVerifiedProcess, isAlive = isProcessAlive,
    spawnImpl = spawn,
  } = {}) {
    this.config = config;
    this.id = config.id;
    this.root = root;
    this.secretStore = secretStore;
    this.logger = logger;
    this.onExit = onExit;
    this._captureIdentity = captureIdentity;
    this._verifyIdentity = verifyIdentity;
    this._terminateVerified = terminateVerified;
    this._isAlive = isAlive;
    this._spawnImpl = spawnImpl;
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
    this._cleanupPending = false;
    this._exited = false;
  }

  isConfigured() {
    return Boolean(this.hosting.enabled && this.hosting.command);
  }

  isAlive() {
    if (!this._pid) return false;
    return this._isAlive(this._pid);
  }

  isRunningOrStarting() {
    return this._state === 'running' || this._state === 'starting';
  }

  isOwned() {
    return Boolean((this._owned || this._cleanupPending) && (this._pid || this._child?.pid));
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
      cleanupPending: this._cleanupPending,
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

  _waitForExit(timeoutMs) {
    if (!this._child || this._exited) return Promise.resolve(true);
    const child = this._child;
    return new Promise((resolve) => {
      let settled = false;
      const finish = (exited) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.off('exit', onExit);
        resolve(exited);
      };
      const onExit = () => finish(true);
      const timer = setTimeout(() => finish(this._exited || !this._child || this._child !== child), timeoutMs);
      timer.unref?.();
      child.once('exit', onExit);
      if (this._exited || child.exitCode !== null || child.signalCode !== null) finish(true);
    });
  }

  async _cleanupSpawnedChild({ reason = 'cleanup', timeoutMs = null } = {}) {
    const child = this._child;
    if (!child) {
      this._cleanupPending = false;
      this._owned = false;
      this._pid = null;
      this._identity = null;
      return { ok: true, stopped: true };
    }
    this._cleanupPending = true;
    this._owned = true;
    this._pid = child.pid || this._pid;
    this._state = 'cleanup_pending';
    if (!this._exitReason) this._exitReason = reason;
    const waitMs = Number(timeoutMs || this.hosting.stopTimeoutMs || 5000);
    if (!this._exited) {
      try { child.kill('SIGTERM'); } catch {}
    }
    let exited = await this._waitForExit(waitMs);
    if (!exited) {
      try { child.kill('SIGKILL'); } catch {}
      exited = await this._waitForExit(2000);
    }
    if (exited) {
      this._cleanupPending = false;
      if (this._child === child) {
        // The exit handler normally clears these; keep a safe fallback if an
        // event was missed on a platform quirk.
        this._child = null;
        this._owned = false;
        this._pid = null;
        this._identity = null;
        this._exited = true;
      }
      if (this._state === 'cleanup_pending') this._state = 'failed';
      this._log(`cleanup completed (${reason})`);
      return { ok: true, stopped: true };
    }
    this._cleanupPending = true;
    this._owned = true;
    this._state = 'cleanup_pending';
    this._log(`cleanup pending (${reason}): pid=${this._pid ?? '—'} still alive`);
    return { ok: false, stopped: false, reason: 'cleanup_pending', pid: this._pid };
  }

  async start() {
    if (!this.isConfigured()) {
      throw new ProviderError('RUNTIME_HOSTING_DISABLED',
        `runtime ${this.id} has no managed process configuration`, { status: 400, providerId: this.id });
    }
    if (this._cleanupPending || (this._child && !this._exited)) {
      throw new ProviderError('RUNTIME_PROCESS_BUSY',
        `runtime ${this.id} still has a managed process pending cleanup (pid=${this._pid ?? this._child?.pid ?? 'unknown'})`, {
          status: 409, providerId: this.id,
        });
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
    this._cleanupPending = false;
    this._exited = false;
    this._pid = null;
    this._identity = null;
    this._child = null;
    try {
      await assertPortAvailable(this.config.baseUrl, this.id);
      const command = resolveWorkerCommand(this.hosting.command, this.root);
      const args = Array.isArray(this.hosting.args) ? this.hosting.args.map(String) : [];
      const cwd = path.resolve(this.root, this.hosting.cwd || '.');
      const env = this._resolveEnv();
      const child = this._spawnImpl(command, args, {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
      });
      this._child = child;
      this._pid = child.pid || null;
      this._owned = true;
      this._attachOutput(child.stdout, 'stdout');
      this._attachOutput(child.stderr, 'stderr');
      let spawnError = null;
      // Register error/exit listeners immediately, before waiting for spawn or
      // identity capture, so early exits are never lost.
      const spawnPromise = new Promise((resolve, reject) => {
        let settled = false;
        child.once('spawn', () => {
          if (settled) return;
          settled = true;
          resolve();
        });
        child.once('error', (err) => {
          spawnError = err;
          if (!settled) {
            settled = true;
            reject(err);
          } else {
            this._log(`process error: ${err.message}`);
          }
        });
      });
      child.once('exit', (code, signal) => this._onExit(code, signal, child));
      await spawnPromise.catch(async (err) => {
        // Spawn failures often do not emit exit; release state unless a child
        // pid actually exists.
        if (child.pid) {
          await this._cleanupSpawnedChild({ reason: 'spawn_failed' });
        } else {
          this._child = null;
          this._pid = null;
          this._owned = false;
          this._state = 'failed';
          this._exitReason = 'spawn_failed';
        }
        throw new ProviderError('RUNTIME_START_FAILED',
          `failed to start managed runtime ${this.id}: ${spawnError?.code || err.code || err.message}`, { status: 502, providerId: this.id });
      });
      if (!child.pid) {
        this._child = null;
        this._owned = false;
        throw new ProviderError('RUNTIME_START_FAILED', `managed runtime ${this.id} spawned without pid`, {
          status: 502, providerId: this.id,
        });
      }
      this._pid = child.pid;
      if (this._exited) {
        throw new ProviderError('RUNTIME_START_FAILED',
          `managed runtime ${this.id} exited during startup (${this._exitReason || 'unknown'})`, { status: 502, providerId: this.id });
      }
      try {
        this._identity = await this._captureIdentity(child.pid);
      } catch (err) {
        this._log(`identity capture failed: ${err.message}`);
        const cleanup = await this._cleanupSpawnedChild({
          reason: 'identity_capture_failed',
          timeoutMs: this.hosting.stopTimeoutMs || 5000,
        });
        const extra = cleanup.ok ? '' : `; cleanupPending pid=${cleanup.pid ?? child.pid}`;
        throw new ProviderError('RUNTIME_START_FAILED',
          `cannot verify managed runtime ${this.id} process identity: ${err.message}${extra}`, {
            status: 502, providerId: this.id,
          });
      }
      if (this._exited || !this._child) {
        throw new ProviderError('RUNTIME_START_FAILED',
          `managed runtime ${this.id} exited during identity capture (${this._exitReason || 'unknown'})`, { status: 502, providerId: this.id });
      }
      this._startedAt = new Date().toISOString();
      this._state = 'running';
      this._log(`started pid=${child.pid} command=${this.hosting.command} state=running`);
      return this.status();
    } catch (err) {
      if (this._state === 'starting') {
        this._state = 'failed';
        if (!this._exitReason) this._exitReason = err.code || err.message;
      }
      this._log(`start failed: ${err.code || err.message}`);
      throw err;
    } finally {
      this._starting = false;
    }
  }

  _onExit(code, signal, child = null) {
    if (child && this._child && this._child !== child) return;
    const wasCleanup = this._cleanupPending;
    const intentional = this._stopping || this._state === 'stopped' || this._state === 'stopping'
      || this._exitReason === 'stopped_by_gateway' || wasCleanup;
    const pid = this._pid;
    this._exited = true;
    this._child = null;
    this._cleanupPending = false;
    this._pid = null;
    this._identity = null;
    this._owned = false;
    this._exitCode = code === null || code === undefined ? null : Number(code);
    if (!intentional && !this._exitReason) {
      this._exitReason = signal ? `signal:${signal}` : `exit_code:${this._exitCode}`;
    }
    if (wasCleanup) {
      this._state = 'failed';
    } else {
      this._state = intentional ? 'stopped' : 'failed';
    }
    this._stopping = false;
    this._log(`process exited pid=${pid ?? '—'} code=${this._exitCode ?? 'null'} signal=${signal || 'null'}${intentional ? ' (intentional)' : ''}`);
    if (!intentional) {
      try {
        this.onExit({ id: this.id, code: this._exitCode, signal, reason: this._exitReason, wasStopping: false });
      } catch {}
    }
  }

  async stop({ timeoutMs = null, identity: identityOverride = null } = {}) {
    const identity = identityOverride || this._identity;
    if (this._cleanupPending && this._child) {
      return this._cleanupSpawnedChild({ reason: 'stop_cleanup', timeoutMs: timeoutMs || this.hosting.stopTimeoutMs || 5000 });
    }
    if (!this._owned || !identity) {
      return { ok: false, stopped: false, reason: 'not_gateway_owned' };
    }
    if (!this._pid || !this._isAlive(this._pid)) {
      this._owned = false;
      this._pid = null;
      this._identity = null;
      this._state = 'stopped';
      this._exitReason = 'already_exited';
      return { ok: true, stopped: true, alreadyExited: true };
    }
    const check = await this._verifyIdentity(identity);
    if (!check.ok) {
      this._log(`refusing to stop managed runtime: identity check failed (${check.reason})`);
      return { ok: false, stopped: false, reason: check.reason || 'identity_mismatch' };
    }
    this._stopping = true;
    this._state = 'stopping';
    const timeout = Number(timeoutMs || this.hosting.stopTimeoutMs || 5000);
    let result = await this._terminateVerified(identity, { signal: 'SIGTERM', timeoutMs: timeout });
    if (!result.ok && result.reason === 'still_alive') {
      result = await this._terminateVerified(identity, { signal: 'SIGKILL', timeoutMs: 2000 });
    }
    if (!result.ok) {
      this._stopping = false;
      if (this._pid && this._isAlive(this._pid)) {
        this._state = 'running';
      } else if (this._child) {
        this._state = 'failed';
      }
      this._log(`stop failed: ${result.reason || 'unknown'}`);
      return { ok: false, stopped: false, reason: result.reason || 'stop_failed' };
    }
    // Wait for the real exit event so we never discard PID/ownership before
    // the OS confirms the process is gone.
    const exited = await this._waitForExit(1000);
    if (!exited && this._child && this._pid && this._isAlive(this._pid)) {
      this._stopping = false;
      this._state = 'running';
      return { ok: false, stopped: false, reason: 'still_alive' };
    }
    if (!this._exited) {
      // terminateVerifiedProcess already confirmed the PID is gone; finalize
      // if the platform exit event is delayed.
      this._onExit(null, null, this._child);
    }
    this._exitReason = 'stopped_by_gateway';
    this._cleanupPending = false;
    this._stopping = false;
    this._state = 'stopped';
    this._log('stopped by gateway');
    return { ok: true, stopped: true };
  }

  async shutdown() {
    if (!this.isOwned()) return { ok: true, skipped: true };
    if (this._cleanupPending || !this._identity) {
      const result = await this._cleanupSpawnedChild({
        reason: 'shutdown', timeoutMs: this.hosting.stopTimeoutMs || 5000,
      });
      return result.ok ? { ok: true, stopped: true } : result;
    }
    try {
      const result = await this.stop();
      if (result.ok) return result;
      if (this._child) {
        const fallback = await this._cleanupSpawnedChild({
          reason: `shutdown_${result.reason || 'stop_failed'}`,
          timeoutMs: this.hosting.stopTimeoutMs || 5000,
        });
        return fallback.ok ? { ok: true, stopped: true } : fallback;
      }
      return result;
    } catch (err) {
      this._log(`shutdown stop failed: ${err.message}`);
      return { ok: false, reason: err.message };
    }
  }

  forceStopSync() {
    const child = this._child;
    if (!child) return;
    if (!this._owned && !this._cleanupPending && !this._identity) return;
    try { this._stopping = true; } catch {}
    try { child.kill('SIGTERM'); } catch {}
    try { child.kill('SIGKILL'); } catch {}
  }
}
