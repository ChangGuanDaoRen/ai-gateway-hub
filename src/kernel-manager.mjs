// Resident kernel supervisor: all reverse-proxy kernels start and stop with the
// unified gateway, run in parallel, and restart automatically if they crash.
import { EventEmitter } from 'node:events';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { nowIso, readTextLimited } from './util.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const MODEL_LIST_MAX_BYTES = 4 * 1024 * 1024;
const RESTART_BASE_MS = 2000;
const RESTART_MAX_MS = 30000;

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function sanitizeLog(value) {
  return String(value ?? '').replace(/[\r\n\t\x00-\x1f]/g, ' ').slice(0, 300);
}

export class KernelManager extends EventEmitter {
  constructor({ root, kernels, secrets, options = {}, virtualHandlers = {} }) {
    super();
    this.root = root;
    this.kernels = kernels;
    this.physicalKernels = kernels.filter((k) => k && k.kind !== 'official');
    this.officialSpec = kernels.find((k) => k && k.kind === 'official') || null;
    this.byId = new Map(kernels.map((k) => [k.id, k]));
    this.secrets = secrets || {};
    this.options = options;
    this.virtualHandlers = virtualHandlers || {};
    this.startTimeoutMs = options.kernelStartTimeoutMs || 45000;
    this.internalKey = crypto.randomBytes(32).toString('hex');
    this.runDir = path.join(root, 'data', 'gateway');
    this.logDir = path.join(this.runDir, 'logs');
    fs.mkdirSync(this.logDir, { recursive: true });
    this._kernelKeys = {};
    for (const k of this.physicalKernels) {
      const key = (this.secrets.workerKeys && this.secrets.workerKeys[k.apiKeyRef || k.id]) || '';
      this._kernelKeys[k.id] = String(key || '').trim() || `aigw-${k.id}-${crypto.randomBytes(16).toString('hex')}`;
    }
    this._states = new Map();
    for (const k of this.kernels) {
      const virtual = k.kind === 'official';
      this._states.set(k.id, {
        status: virtual ? 'running' : 'stopped',
        pid: null,
        startedAt: virtual ? Date.now() : null,
        lastError: null,
        lastExit: null,
        restartAttempts: 0,
        nextRetryAt: null,
      });
    }
    this._children = new Map();
    this._stopping = new Set();
    this._restartTimers = new Map();
    this._startPromises = new Map();
    this._shuttingDown = false;
    this._stopAllPromise = null;
    this._logs = [];
    this._lineBuffers = new Map();
    this._busy = false;
  }

  kernelApiKey(id) {
    return this._kernelKeys[id] || '';
  }

  physicalSpecs() {
    return this.physicalKernels;
  }

  isKernelActive(id) {
    return this._states.get(id)?.status === 'running' && Boolean(this.byId.get(id));
  }

  notifyState() {
    this._emitState();
  }

  log(level, message, kernelId = null) {
    const ts = nowIso();
    const lv = String(level || 'INFO').toUpperCase();
    const entry = { ts, level: lv, message: String(message) };
    const suffix = kernelId ? ` [${kernelId}]` : '';
    const line = `[${ts}] [${lv}]${suffix} ${entry.message}`;
    this._logs.push({ ts, level: lv, line, kernelId });
    if (this._logs.length > 600) this._logs.splice(0, this._logs.length - 600);
    try { fs.appendFileSync(path.join(this.logDir, 'gateway.log'), line + '\n', 'utf8'); } catch {}
    if (kernelId) {
      try { fs.appendFileSync(path.join(this.logDir, `kernel-${kernelId}.log`), line + '\n', 'utf8'); } catch {}
    }
    this.emit('log', { line, level: lv, kernelId, ts });
    console.log(line);
  }

  getLogs(limit = 200, kernelId = null) {
    const max = Math.max(1, Math.min(600, Number(limit) || 200));
    let rows = this._logs;
    if (kernelId) rows = rows.filter((r) => r.kernelId === kernelId || r.kernelId === null);
    return rows.slice(-max);
  }

  _spec(id) {
    const spec = this.byId.get(id);
    if (!spec) {
      const err = new Error(`未知内核: ${id}`);
      err.code = 'UNKNOWN_KERNEL';
      throw err;
    }
    return spec;
  }

  _isVirtual(spec) {
    return Boolean(spec && spec.kind === 'official');
  }

  _handler(spec) {
    return this.virtualHandlers[spec.id] || null;
  }

  _publicKernel(spec) {
    const st = this._states.get(spec.id);
    const virtual = this._isVirtual(spec);
    let official = null;
    if (virtual) {
      try { official = this._handler(spec)?.describe?.() || null; } catch { official = null; }
    }
    const base = {
      id: spec.id,
      name: spec.name,
      subtitle: spec.subtitle,
      description: spec.description,
      color: spec.color,
      protocols: spec.protocols || [],
      internalPort: virtual ? null : spec.port,
      panelUrl: virtual ? '/#official' : `/admin/${spec.id}/`,
      status: st.status,
      pid: virtual ? null : st.pid,
      startedAt: st.startedAt,
      uptimeSec: st.status === 'running' && st.startedAt ? Math.max(0, Math.floor((Date.now() - st.startedAt) / 1000)) : null,
      lastError: st.lastError,
      retrying: Boolean(this._restartTimers.has(spec.id)),
      restartAttempts: st.restartAttempts || 0,
      isActive: st.status === 'running',
    };
    if (virtual) return { ...base, virtual: true, official };
    return base;
  }

  snapshot() {
    return {
      kernels: this.kernels.map((k) => this._publicKernel(k)),
      busy: false,
      operation: null,
    };
  }

  _emitState() {
    this.emit('state', this.snapshot());
  }

  // ---- port / process helpers -------------------------------------------

  isPortOpen(port, host = '127.0.0.1', timeoutMs = 400) {
    return new Promise((resolve) => {
      const sock = net.connect({ port, host });
      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        try { sock.destroy(); } catch {}
        resolve(val);
      };
      sock.setTimeout(timeoutMs, () => done(false));
      sock.once('connect', () => done(true));
      sock.once('error', () => done(false));
    });
  }

  async waitPortClosed(port, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!(await this.isPortOpen(port, '127.0.0.1', 250))) return true;
      await sleep(250);
    }
    return !(await this.isPortOpen(port, '127.0.0.1', 250));
  }

  findPidOnPort(port) {
    if (process.platform !== 'win32') return null;
    try {
      const out = execFileSync('netstat', ['-ano', '-p', 'tcp'], { encoding: 'utf8', windowsHide: true, timeout: 6000 });
      const suffix = `:${port}`;
      for (const raw of out.split(/\r?\n/)) {
        const cols = raw.trim().split(/\s+/);
        if (cols.length < 5) continue;
        if (!/^TCP$/i.test(cols[0])) continue;
        const local = cols[1];
        const state = cols[3];
        if (!local.endsWith(suffix)) continue;
        if (!/^LISTENING$/i.test(state)) continue;
        const pid = Number(cols[cols.length - 1]);
        if (Number.isInteger(pid) && pid > 0) return pid;
      }
    } catch {}
    return null;
  }

  getCommandLine(pid) {
    if (process.platform !== 'win32') {
      try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim(); } catch { return ''; }
    }
    try {
      const script = `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}" -ErrorAction SilentlyContinue).CommandLine`;
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8', windowsHide: true, timeout: 9000,
      });
      return String(out || '').trim();
    } catch {
      return '';
    }
  }

  verifyKernelProcess(pid, kernelId) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    const spec = this.byId.get(kernelId);
    if (!spec || this._isVirtual(spec)) return false;
    const cmd = this.getCommandLine(pid);
    if (!cmd) return false;
    const norm = cmd.toLowerCase().replace(/\\/g, '/');
    const rootNorm = this.root.toLowerCase().replace(/\\/g, '/');
    if (!norm.includes(rootNorm)) return false;
    if (spec.kind === 'python') {
      return norm.includes('launch_kernel.py') && norm.includes(`--kernel ${spec.id}`);
    }
    if (spec.kind === 'codearts') {
      return norm.includes('codearts2api') && norm.includes('codearts.config.json');
    }
    return false;
  }

  async killVerified(pid, kernelId) {
    if (!this.verifyKernelProcess(pid, kernelId)) return false;
    this.log('WARN', `结束经核验的遗留内核进程 (kernel=${kernelId}, pid=${pid})`);
    try {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 10000 });
      } else {
        process.kill(pid, 'SIGTERM');
      }
    } catch {}
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && isPidAlive(pid)) await sleep(200);
    if (isPidAlive(pid) && process.platform !== 'win32') {
      try { process.kill(pid, 'SIGKILL'); } catch {}
      await sleep(300);
    }
    return !isPidAlive(pid);
  }

  // ---- startup / resident supervision -----------------------------------

  async cleanupOrphans() {
    for (const spec of this.physicalKernels) {
      if (!(await this.isPortOpen(spec.port))) continue;
      const pid = this.findPidOnPort(spec.port);
      if (pid && this.verifyKernelProcess(pid, spec.id)) {
        const ok = await this.killVerified(pid, spec.id);
        if (ok) {
          await this.waitPortClosed(spec.port, 8000);
          this.log('INFO', `已清理上次遗留的 ${spec.name} 内核进程 (pid=${pid})`);
          continue;
        }
      }
      this.log('WARN', `内部端口 127.0.0.1:${spec.port} 被未知程序占用${pid ? ` (PID ${pid})` : ''}，${spec.name} 将稍后重试`);
    }
  }

  async startAll() {
    if (this._shuttingDown) return;
    this.log('INFO', '统一网关正在常驻启动全部反代内核…');
    await this.cleanupOrphans();
    this._emitState();
    const results = await Promise.allSettled(this.physicalKernels.map((spec) => this._startResident(spec)));
    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      if (r.status === 'rejected') {
        this.log('ERROR', `${this.physicalKernels[i].name} 首次启动失败，将在后台自动重试: ${sanitizeLog(r.reason?.message || r.reason)}`);
      }
    }
    this._emitState();
  }

  async start() {
    return this.startAll();
  }

  _startResident(spec, { restart = false } = {}) {
    if (this._shuttingDown) return Promise.reject(new Error('网关正在停止，不再启动内核'));
    const existing = this._startPromises.get(spec.id);
    if (existing) return existing;
    const p = this._doStartResident(spec, { restart })
      .catch((err) => {
        this._recordStartFailure(spec, err);
        throw err;
      })
      .finally(() => {
        if (this._startPromises.get(spec.id) === p) this._startPromises.delete(spec.id);
      });
    this._startPromises.set(spec.id, p);
    return p;
  }

  async _doStartResident(spec, { restart = false } = {}) {
    const st = this._states.get(spec.id);
    if (!st) throw new Error(`unknown kernel state: ${spec.id}`);
    if (this._shuttingDown) throw new Error('网关正在停止');
    if (st.status === 'running') {
      if (await this.checkHealth(spec)) return;
      // 健康检查瞬时失败不能把仍在运行的受监督子进程杀掉重启：
      // 请求路径的 waitReady 会轮询健康，进程真退出时由 _onChildExit 接管。
      const child = this._children.get(spec.id);
      const alive = (child && child.exitCode === null) || (Number.isInteger(st.pid) && isPidAlive(st.pid));
      if (alive) return;
    }
    if (restart) this.log('INFO', `${spec.name} 正在自动重启（第 ${st.restartAttempts || 1} 次重试）…`, spec.id);
    st.nextRetryAt = null;
    st.lastError = null;
    await this._spawnKernel(spec);
  }

  _recordStartFailure(spec, err) {
    const st = this._states.get(spec.id);
    if (!st) return;
    if (this._shuttingDown || this._stopping.has(spec.id)) return;
    st.status = 'error';
    st.pid = null;
    st.startedAt = null;
    st.lastError = sanitizeLog(err?.message || err);
    this._emitState();
    this._scheduleRestart(spec.id);
  }

  _scheduleRestart(kernelId) {
    if (this._shuttingDown || this._restartTimers.has(kernelId)) return;
    const spec = this.byId.get(kernelId);
    const st = this._states.get(kernelId);
    if (!spec || !st) return;
    st.restartAttempts = (st.restartAttempts || 0) + 1;
    const exponent = Math.min(4, st.restartAttempts - 1);
    const delay = Math.min(RESTART_MAX_MS, RESTART_BASE_MS * (2 ** exponent));
    st.nextRetryAt = Date.now() + delay;
    this.log('WARN', `${spec.name} 异常退出，${Math.round(delay / 1000)} 秒后自动重启（第 ${st.restartAttempts} 次重试）`, spec.id);
    const timer = setTimeout(() => {
      this._restartTimers.delete(kernelId);
      if (this._shuttingDown) return;
      const current = this._states.get(kernelId);
      if (current) current.nextRetryAt = null;
      this._startResident(spec, { restart: true }).catch(() => {});
    }, delay);
    timer.unref?.();
    this._restartTimers.set(kernelId, timer);
    this._emitState();
  }

  _clearRestartTimer(id) {
    const timer = this._restartTimers.get(id);
    if (timer) { clearTimeout(timer); this._restartTimers.delete(id); }
    const st = this._states.get(id);
    if (st) st.nextRetryAt = null;
  }

  async checkHealth(spec) {
    try {
      const url = `http://127.0.0.1:${spec.port}${spec.healthPath || '/health'}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(1800) });
      try { await res.arrayBuffer(); } catch {}
      return res.status >= 200 && res.status < 400;
    } catch {
      return false;
    }
  }

  prepareCodeArtsConfig(spec) {
    const basePath = path.join(this.root, spec.baseConfig);
    let base = {};
    if (fs.existsSync(basePath)) {
      try { base = JSON.parse(fs.readFileSync(basePath, 'utf8')); } catch (err) {
        throw new Error(`无法解析 CodeArts 配置 ${spec.baseConfig}: ${err.message}`);
      }
    }
    const runtimePath = path.join(this.root, spec.runtimeConfig);
    fs.mkdirSync(path.dirname(runtimePath), { recursive: true });
    const cfg = { ...base };
    cfg.listen = `127.0.0.1:${spec.port}`;
    // 认证 Key 唯一来源是 _kernelKeys：网关转发（kernelApiKey）和模型发现都用它，
    // 运行时配置必须用同一个值，否则内核会用 base.api_key 校验、网关用另一个发，
    // 两边不一致时所有转发都 401。用户自定义的 base.api_key 不再生效，
    // 但要记一条迁移日志，不静默丢弃。
    const effectiveKey = this._kernelKeys[spec.id];
    const legacyKey = String(base.api_key || '').trim();
    if (legacyKey && legacyKey !== effectiveKey) {
      this.log('WARN', `CodeArts 配置里的 api_key 与网关内部 Key 不一致，已改用网关 Key（旧值不再生效）；如需自定义请改 data/secrets.json 的 workerKeys.codearts`);
    }
    cfg.api_key = effectiveKey;
    cfg.auth_dir = cfg.auth_dir || 'data/codearts/auths';
    cfg.state_file = cfg.state_file || 'data/codearts/data/state.json';
    fs.mkdirSync(path.resolve(this.root, cfg.auth_dir), { recursive: true });
    fs.mkdirSync(path.dirname(path.resolve(this.root, cfg.state_file)), { recursive: true });
    // 运行时配置含 API Key：尽量收紧权限（Windows 下 POSIX 位无效，靠目录 ACL）。
    fs.writeFileSync(runtimePath, JSON.stringify(cfg, null, 2), { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(runtimePath, 0o600); } catch {}
    return runtimePath;
  }

  buildCommand(spec) {
    const env = {
      ...process.env,
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
      AIGW_MANAGED: '1',
      AIGW_INTERNAL_KEY: this.internalKey,
      AIGW_WORKER_ID: spec.id,
    };
    // 不把网关自身的密钥/管理密码透传给内核子进程（Python/CodeArts 都能读环境变量）。
    delete env.AIGW_API_KEY;
    delete env.AIGW_ADMIN_PASSWORD;
    delete env.AIGW_KERNEL_API_KEY;
    if (spec.kind === 'python') {
      const launcher = path.join(this.root, 'kernels', 'launch_kernel.py');
      const apiKey = this._kernelKeys[spec.id];
      const args = [
        '-X', 'utf8', '-u', launcher,
        '--kernel', spec.id,
        '--app-dir', path.join(this.root, spec.appDir),
        '--data-dir', path.join(this.root, spec.dataDir),
        '--port', String(spec.port),
        // 不再用 --api-key：进程命令行在任务管理器 / Get-CimInstance / ps 里
        // 对同用户进程完全可见，等于把内核密钥公开。改用环境变量传递，
        // 环境变量默认只有同用户/管理员可读。
      ];
      if (apiKey) env.AIGW_KERNEL_API_KEY = apiKey;
      const command = process.env.AIGW_PYTHON || 'python';
      return { command, args, env, cwd: this.root };
    }
    if (spec.kind === 'codearts') {
      const exe = path.join(this.root, spec.binary);
      if (!fs.existsSync(exe)) throw new Error(`CodeArts 内核二进制不存在: ${spec.binary}`);
      const runtimeConfig = this.prepareCodeArtsConfig(spec);
      return { command: exe, args: ['-config', runtimeConfig], env, cwd: this.root };
    }
    throw new Error(`不支持的内核类型: ${spec.kind}`);
  }

  _attachLogs(child, kernelId) {
    const handle = (stream, level) => {
      if (!stream) return;
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => {
        const prev = this._lineBuffers.get(kernelId) || '';
        const text = prev + chunk;
        const lines = text.split(/\r?\n/);
        this._lineBuffers.set(kernelId, lines.pop() || '');
        for (const line of lines) {
          const clean = line.trimEnd();
          if (clean) this.log(level, clean, kernelId);
        }
      });
    };
    handle(child.stdout, 'INFO');
    handle(child.stderr, 'INFO');
  }

  async _terminateChild(child, pid) {
    if (child) child._aigwExpectedExit = true;
    if (!pid && child) pid = child.pid;
    if (Number.isInteger(pid) && pid > 0) {
      if (process.platform === 'win32') {
        try {
          spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 10000 });
        } catch {}
      } else if (child && child.exitCode === null) {
        try { child.kill('SIGTERM'); } catch {}
      }
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline && isPidAlive(pid)) await sleep(200);
      if (isPidAlive(pid) && process.platform !== 'win32') {
        try { child?.kill('SIGKILL'); } catch {}
        await sleep(300);
      }
    }
    if (child && child.exitCode === null) {
      try { child.kill('SIGKILL'); } catch {}
    }
    return !(Number.isInteger(pid) && pid > 0 && isPidAlive(pid));
  }

  async _spawnKernel(spec) {
    const st = this._states.get(spec.id);
    if (await this.isPortOpen(spec.port)) {
      const pid = this.findPidOnPort(spec.port);
      if (pid && this.verifyKernelProcess(pid, spec.id)) {
        await this.killVerified(pid, spec.id);
        await this.waitPortClosed(spec.port, 8000);
      }
      if (await this.isPortOpen(spec.port)) {
        const err = new Error(`内部端口 127.0.0.1:${spec.port} 已被占用${pid ? `（PID ${pid}）` : ''}，无法启动 ${spec.name}`);
        err.code = 'PORT_IN_USE';
        throw err;
      }
    }
    // 端口检查是 await：检查通过到这里之间可能已经收到停止指令。
    // 不在这里再查一次，stopAll() 之后仍会拉起新进程（实测：启动中 stopAll
    // 立即报成功，但启动任务继续 spawn）。
    if (this._shuttingDown || this._stopping.has(spec.id)) {
      const err = new Error(`${spec.name} 启动被取消（网关正在关闭）`);
      err.code = 'START_CANCELLED';
      st.status = 'stopped';
      st.pid = null;
      st.startedAt = null;
      this._emitState();
      throw err;
    }
    const { command, args, env, cwd } = this.buildCommand(spec);
    this.log('INFO', `启动 ${spec.name} 内核（端口 ${spec.port}）…`, spec.id);
    this._lineBuffers.set(spec.id, '');
    let child;
    try {
      child = spawn(command, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      throw new Error(`无法启动 ${spec.name}: ${err.message}`);
    }
    let spawnError = null;
    child.once('error', (err) => { spawnError = err; });
    this._children.set(spec.id, child);
    st.status = 'starting';
    st.pid = child.pid || null;
    st.startedAt = Date.now();
    st.lastError = null;
    this._attachLogs(child, spec.id);
    child.on('exit', (code, signal) => this._onChildExit(spec.id, child, code, signal));
    this._emitState();

    let exited = false;
    child.once('exit', () => { exited = true; });
    const deadline = Date.now() + this.startTimeoutMs;
    let healthy = false;
    while (Date.now() < deadline) {
      if (this._shuttingDown || this._stopping.has(spec.id)) break;
      if (spawnError) break;
      if (exited || child.exitCode !== null) break;
      if (await this.checkHealth(spec)) { healthy = true; break; }
      await sleep(300);
    }

    if (!healthy) {
      const cancelled = this._shuttingDown || this._stopping.has(spec.id);
      if (cancelled) {
        // Stop requested while the kernel was still starting: this is not a
        // startup failure, so leave a clean stopped state (no error status and
        // no restart backoff).
        try { await this._terminateChild(child, child.pid); } catch {}
        if (this._children.get(spec.id) === child) this._children.delete(spec.id);
        if (!this._stopping.has(spec.id)) {
          st.status = 'stopped';
          st.pid = null;
          st.startedAt = null;
          st.lastError = null;
          this._emitState();
        }
        return;
      }
      const tail = this._logs.filter((l) => l.kernelId === spec.id).slice(-6).map((l) => l.line).join('\n');
      let reason;
      if (spawnError) reason = `启动失败: ${spawnError.message}`;
      else if (exited || child.exitCode !== null) reason = `${spec.name} 进程提前退出（exit=${child.exitCode}）`;
      else reason = `等待 ${spec.name} 健康检查超时（${Math.round(this.startTimeoutMs / 1000)}s）`;
      if (tail) reason += `\n最近日志:\n${tail}`;
      this.log('ERROR', `${spec.name} 启动失败: ${sanitizeLog(reason.split('\n')[0])}`, spec.id);
      try { await this._terminateChild(child, child.pid); } catch {}
      if (this._children.get(spec.id) === child) this._children.delete(spec.id);
      st.status = 'error';
      st.pid = null;
      st.startedAt = null;
      st.lastError = sanitizeLog(reason);
      this._emitState();
      const err = new Error(reason);
      err.code = 'KERNEL_START_FAILED';
      throw err;
    }

    st.status = 'running';
    st.pid = child.pid || st.pid;
    st.startedAt = Date.now();
    st.lastError = null;
    st.restartAttempts = 0;
    st.nextRetryAt = null;
    this._clearRestartTimer(spec.id);
    this._emitState();
    this.log('INFO', `${spec.name} 内核已常驻就绪（PID ${st.pid}，127.0.0.1:${spec.port}）`, spec.id);
  }

  _onChildExit(kernelId, child, code, signal) {
    if (this._children.get(kernelId) === child) this._children.delete(kernelId);
    if (this._stopping.has(kernelId) || child._aigwExpectedExit || this._shuttingDown) return;
    const spec = this.byId.get(kernelId);
    const st = this._states.get(kernelId);
    if (!spec || !st) return;
    if (st.pid && child.pid && st.pid !== child.pid) return;
    this.log('WARN', `${spec.name} 内核进程退出（code=${code}, signal=${signal || '-'}）`, kernelId);
    st.pid = null;
    st.startedAt = null;
    st.lastExit = { code, signal: signal || null, at: nowIso() };
    st.status = 'error';
    st.lastError = `内核进程意外退出（code=${code}${signal ? `, signal=${signal}` : ''}）`;
    this._emitState();
    this._scheduleRestart(kernelId);
  }

  async waitReady(id, { timeoutMs = 8000 } = {}) {
    const spec = this._spec(id);
    if (this._isVirtual(spec)) return spec;
    const st = this._states.get(id);
    if (!st) throw new Error(`未知内核状态: ${id}`);
    if (st.status === 'running') {
      if (await this.checkHealth(spec)) return spec;
      // 运行中但健康检查暂时失败：轮询等待恢复，绝不因一次超时就杀进程重启。
      const deadline = Date.now() + Math.max(0, timeoutMs);
      while (Date.now() < deadline) {
        if (this._shuttingDown || st.status !== 'running') break;
        await sleep(200);
        if (await this.checkHealth(spec)) return spec;
      }
      const err = new Error(`${spec.name} 当前不可用${st.lastError ? `: ${sanitizeLog(st.lastError)}` : '，健康检查未通过'}`);
      err.code = 'PROVIDER_UNAVAILABLE';
      throw err;
    }
    if (this._restartTimers.has(id) && !this._startPromises.has(id)) {
      const err = new Error(`${spec.name} 当前不可用${st.lastError ? `: ${sanitizeLog(st.lastError)}` : '，正在后台重启'}`);
      err.code = 'PROVIDER_UNAVAILABLE';
      throw err;
    }
    let pending = this._startPromises.get(id);
    if (!pending && !this._shuttingDown && st.status !== 'stopping') {
      pending = this._startResident(spec).catch(() => {});
    }
    if (pending) {
      await Promise.race([pending.catch(() => {}), sleep(Math.max(0, timeoutMs))]);
    }
    if (st.status === 'running' && await this.checkHealth(spec)) return spec;
    const err = new Error(`${spec.name} 当前不可用${st.lastError ? `: ${sanitizeLog(st.lastError)}` : '，正在后台重启'}`);
    err.code = 'PROVIDER_UNAVAILABLE';
    throw err;
  }

  // ---- lifecycle commands ------------------------------------------------

  async _stopResident(spec) {
    this._clearRestartTimer(spec.id);
    const st = this._states.get(spec.id);
    if (!st) return;
    // 先把「正在进行的启动」等完：否则在 spawn 之前（还没有 pid、没有 child）
    // 直接按「已停止」返回，而启动任务随后仍会创建子进程。
    this._stopping.add(spec.id);
    const pendingStart = this._startPromises?.get?.(spec.id);
    if (pendingStart) { try { await pendingStart; } catch {} }
    this._stopping.delete(spec.id);
    const child = this._children.get(spec.id) || null;
    const pid = st.pid || (child ? child.pid : null);
    if (!child && !pid) {
      st.status = 'stopped';
      st.pid = null;
      st.startedAt = null;
      st.lastError = null;
      st.restartAttempts = 0;
      this._emitState();
      return;
    }
    this._stopping.add(spec.id);
    st.status = 'stopping';
    this._emitState();
    this.log('INFO', `停止内核 ${spec.name}…`, spec.id);
    try {
      const dead = await this._terminateChild(child, pid);
      // Wait for any in-flight start attempt to settle so a following
      // restartKernel() does not pick up the stale start promise and skip.
      const pendingStart = this._startPromises.get(spec.id);
      if (pendingStart) { try { await pendingStart; } catch {} }
      const closed = await this.waitPortClosed(spec.port, 8000);
      if (!dead || !closed) {
        const err = new Error(`${spec.name} 未能完全停止（进程${dead ? '已退出' : '仍存活'}，端口${closed ? '已释放' : '仍占用'}）`);
        err.code = 'KERNEL_STOP_FAILED';
        st.status = 'error';
        st.lastError = err.message;
        throw err;
      }
      this._children.delete(spec.id);
      st.status = 'stopped';
      st.pid = null;
      st.startedAt = null;
      st.lastError = null;
      st.restartAttempts = 0;
      this.log('INFO', `${spec.name} 已停止`, spec.id);
    } finally {
      this._stopping.delete(spec.id);
      this._emitState();
    }
  }

  async stopKernel(id) {
    const spec = this._spec(id);
    if (this._isVirtual(spec)) return this.snapshot();
    await this._stopResident(spec);
    return this.snapshot();
  }

  async restartKernel(id) {
    const spec = this._spec(id);
    if (this._isVirtual(spec)) return this.snapshot();
    await this._stopResident(spec);
    if (this._shuttingDown) return this.snapshot();
    await this._startResident(spec);
    return this.snapshot();
  }

  /**
   * 停止全部内核，并逐一核验最终状态。
   *
   * 不能用 Promise.allSettled 吞掉结果：某内核停不下来时调用方（server.mjs）
   * 必须能拿到失败清单，据此决定退出码，而不是一律 process.exit(0) 谎报成功。
   * 返回值：
   *   { ok, stopped: [id], failed: [{ id, name, error, pid, port, portInUse }] }
   */
  async stopAll() {
    if (this._stopAllPromise) return this._stopAllPromise;
    this._shuttingDown = true;
    for (const id of [...this._restartTimers.keys()]) this._clearRestartTimer(id);
    this._stopAllPromise = (async () => {
      this.log('INFO', '正在停止全部常驻反代内核…');
      // 先等所有进行中的启动 settled：它们可能在 spawn 之前就返回，
      // 让下面的停止看起来「没有子进程要停」而提前报成功。
      const pendingStarts = this._startPromises ? [...this._startPromises.values()] : [];
      if (pendingStarts.length) {
        await Promise.allSettled(pendingStarts);
      }
      const results = await Promise.allSettled(this.physicalKernels.map((spec) => this._stopResident(spec)));
      const stopped = [];
      const failed = [];
      for (let i = 0; i < results.length; i++) {
        const spec = this.physicalKernels[i];
        const r = results[i];
        const st = this._states.get(spec.id);
        // 不看 Promise 结果，看**最终状态**：_stopResident 可能「成功返回」
        // 但状态仍不是 stopped（并发重启、端口被外部抢走等）。
        const alive = st && st.status !== 'stopped';
        const pidAlive = this.findPidOnPort(spec.port);
        if (r.status === 'rejected' || alive || pidAlive) {
          const reason = r.status === 'rejected' ? sanitizeLog(r.reason?.message || r.reason) : (st?.lastError || '未确认停止');
          const entry = {
            id: spec.id,
            name: spec.name,
            error: reason,
            pid: st?.pid ?? null,
            port: spec.port,
            portInUse: Boolean(pidAlive),
          };
          failed.push(entry);
          this.log('ERROR', `停止 ${spec.name} 失败: ${reason}${pidAlive ? `（端口 ${spec.port} 仍被 pid=${pidAlive} 占用）` : ''}`);
        } else {
          stopped.push(spec.id);
        }
      }
      // 最终复查：上面的判定可能和「刚 spaw 出来还没上报端口」的进程擦肩而过。
      // 再等一拍后核验一次，避免遗留子进程被报成已停止。
      if (failed.length === 0) {
        await sleep(150);
        for (const spec of this.physicalKernels) {
          const pidAlive = this.findPidOnPort(spec.port);
          const st = this._states.get(spec.id);
          if (pidAlive || (st && st.status !== 'stopped')) {
            failed.push({
              id: spec.id, name: spec.name,
              error: st?.lastError || '最终复查发现仍在运行',
              pid: st?.pid ?? pidAlive ?? null,
              port: spec.port, portInUse: Boolean(pidAlive),
            });
            this.log('ERROR', `最终复查：${spec.name} 仍在运行（端口 ${spec.port}${pidAlive ? `, pid=${pidAlive}` : ''}）`);
          }
        }
      }
      if (this.officialSpec) {
        const st = this._states.get(this.officialSpec.id);
        if (st) { st.status = 'stopped'; st.startedAt = null; }
        stopped.push(this.officialSpec.id);
      }
      this._emitState();
      if (failed.length) {
        this.log('ERROR', `内核停止未全部完成：成功 ${stopped.length}，失败 ${failed.length}`);
      } else {
        this.log('INFO', `全部内核已停止（${stopped.length} 个）`);
      }
      return { ok: failed.length === 0, stopped, failed };
    })();
    try {
      return await this._stopAllPromise;
    } finally {
      this._stopAllPromise = null;
    }
  }

  async shutdown() {
    return this.stopAll();
  }

  // ---- model discovery ---------------------------------------------------

  async _fetchRunningModels(spec, timeoutMs = 8000) {
    const url = `http://127.0.0.1:${spec.port}/v1/models`;
    const key = this.kernelApiKey(spec.id);
    let res;
    try {
      res = await fetch(url, {
        method: 'GET',
        headers: {
          accept: 'application/json',
          authorization: key ? `Bearer ${key}` : '',
        },
        signal: AbortSignal.timeout(Math.max(500, Number(timeoutMs) || 8000)),
      });
    } catch (err) {
      const reason = err?.name === 'TimeoutError' ? '请求超时' : (err?.message || String(err));
      throw new Error(`${spec.name} 模型清单读取失败: ${sanitizeLog(reason)}`);
    }
    let text;
    try {
      text = await readTextLimited(res, MODEL_LIST_MAX_BYTES);
    } catch (err) {
      if (err?.code === 'BODY_TOO_LARGE') throw new Error(`${spec.name} 模型清单响应过大`);
      throw new Error(`${spec.name} 模型清单读取中断: ${sanitizeLog(err?.message || err)}`);
    }
    if (!res.ok) {
      let detail = '';
      try { const j = JSON.parse(text); detail = j?.error?.message || j?.message || ''; } catch {}
      throw new Error(`${spec.name} 模型清单返回 HTTP ${res.status}${detail ? `: ${sanitizeLog(detail)}` : ''}`);
    }
    let json;
    try { json = JSON.parse(text || '{}'); } catch { throw new Error(`${spec.name} 模型清单不是合法 JSON`); }
    const list = Array.isArray(json) ? json : (Array.isArray(json.data) ? json.data : (Array.isArray(json.models) ? json.models : []));
    return list.slice(0, 500);
  }

  async getLiveModels(id, { timeoutMs = 8000 } = {}) {
    const spec = this._spec(id);
    if (this._isVirtual(spec)) return [];
    const st = this._states.get(spec.id);
    if (!st || st.status !== 'running' || !(await this.checkHealth(spec))) {
      throw new Error(`${spec.name} 当前不可用`);
    }
    return this._fetchRunningModels(spec, timeoutMs);
  }

  async getCatalogModels({ timeoutMs = 8000 } = {}) {
    return Promise.all(this.physicalKernels.map(async (spec) => {
      try {
        const st = this._states.get(spec.id);
        if (!st || st.status !== 'running' || !(await this.checkHealth(spec))) {
          return { id: spec.id, name: spec.name, ok: false, models: [], code: 'PROVIDER_UNAVAILABLE', error: `${spec.name} 当前不可用` };
        }
        const models = await this._fetchRunningModels(spec, timeoutMs);
        return { id: spec.id, name: spec.name, ok: true, models, error: null, code: null };
      } catch (err) {
        return {
          id: spec.id, name: spec.name, ok: false, models: [],
          code: err?.code || 'KERNEL_MODEL_DISCOVERY_FAILED',
          error: sanitizeLog(err?.message || err),
        };
      }
    }));
  }
}
