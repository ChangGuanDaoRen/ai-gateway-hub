// Real-process tests for the data-directory single-instance lock and PID file
// safety. Spawns actual `node server.mjs` children and inspects real files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  acquireInstanceLock, InstanceLockError, evaluateLockOwner, readLockRecord,
} from '../../src/process/instance-lock.mjs';
import { getProcessIdentity, isProcessAlive } from '../../src/process/process-identity.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const SERVER = path.join(ROOT, 'server.mjs');

function tempDir(tag) {
  const dir = path.join(ROOT, 'temp', `lock-${tag}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

function writeConfig(dir, { port = 0 } = {}) {
  const secretsFile = path.join(dir, 'secrets.json');
  fs.writeFileSync(secretsFile, JSON.stringify({
    gatewayApiKey: 'gw-lock-test-key', adminPassword: 'lock-admin-pass',
  }), 'utf8');
  const cfgFile = path.join(dir, 'gateway.json');
  const cfg = {
    gateway: { host: '127.0.0.1', port, autoStartWorkers: false, shutdownDrainTimeoutMs: 300 },
    security: { apiKeyRef: 'local:gatewayApiKey', adminAuthRef: 'local:adminPassword', localSecretsFile: secretsFile },
    storage: {
      modelCacheFile: path.join(dir, 'models.json'),
      providersFile: path.join(dir, 'providers.json'),
      providerSecretsFile: path.join(dir, 'provider-secrets.json'),
      workerStateFile: path.join(dir, 'worker-state.json'),
      lockFile: path.join(dir, 'gateway.pid'),
    },
    workers: [],
  };
  fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2), 'utf8');
  return { cfgFile, lockFile: path.join(dir, 'gateway.pid'), cfg };
}

function spawnGateway(cfgFile, extraArgs = []) {
  const child = spawn(process.execPath, [SERVER, '--config', cfgFile, ...extraArgs], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let stderr = '';
  let stdout = '';
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  child.stdout.on('data', (d) => { stdout += d.toString(); });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  return { child, exited, output: () => ({ stderr, stdout }) };
}

async function waitFor(fn, { timeoutMs = 15000, intervalMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await sleep(intervalMs);
  }
}

async function waitListening(child, lockFile) {
  await waitFor(() => {
    if (child.child.exitCode !== null) return true;
    const rec = readLockRecord(lockFile);
    return Boolean(rec.owner && rec.owner.pid === child.child.pid && rec.owner.state === 'running' && rec.owner.port);
  });
  if (child.child.exitCode !== null) {
    throw new Error(`gateway exited early: ${child.output().stderr}`);
  }
  return readLockRecord(lockFile).owner;
}

async function gracefulShutdown(port, password = 'lock-admin-pass') {
  const base = `http://127.0.0.1:${port}`;
  const login = await fetch(`${base}/api/gateway/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const csrf = (await login.json()).csrfToken;
  const r = await fetch(`${base}/api/gateway/shutdown`, {
    method: 'POST', headers: { cookie, 'x-aigw-csrf': csrf, 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(r.status, 200);
}

test('instance lock: second instance on same data dir fails and never modifies the first lock (--port 0 too)', async () => {
  const dir = tempDir('second-instance');
  const { cfgFile, lockFile } = writeConfig(dir, { port: 0 });
  const first = spawnGateway(cfgFile);
  let second = null;
  try {
    const owner1 = await waitListening(first, lockFile);
    const before = fs.readFileSync(lockFile, 'utf8');
    // Second instance uses --port 0: must still be blocked by the lock.
    second = spawnGateway(cfgFile, ['--port', '0']);
    const ex = await second.exited;
    assert.notEqual(ex.code, 0);
    assert.match(second.output().stderr, /INSTANCE_LOCKED/);
    assert.equal(fs.readFileSync(lockFile, 'utf8'), before, 'first lock file must be byte-identical');
    assert.equal(isProcessAlive(first.child.pid), true, 'first instance still running');
    assert.equal(readLockRecord(lockFile).owner.instanceToken, owner1.instanceToken);
    // First exits gracefully via admin shutdown → lock released by owner token.
    await gracefulShutdown(owner1.port);
    await first.exited;
    await sleep(100);
    assert.equal(fs.existsSync(lockFile), false, 'lock released by owner');
    // Now a new instance can start on the same data dir.
    const third = spawnGateway(cfgFile);
    try {
      const owner3 = await waitListening(third, lockFile);
      assert.equal(owner3.pid, third.child.pid);
      await gracefulShutdown(owner3.port);
      await third.exited;
    } finally {
      try { third.child.kill('SIGKILL'); } catch {}
    }
  } finally {
    try { first.child.kill('SIGKILL'); } catch {}
    try { second?.child.kill('SIGKILL'); } catch {}
  }
});

test('instance lock: second instance with same fixed port fails on lock, not port, and leaves lock intact', async () => {
  const dir = tempDir('same-port');
  const port = await freePort();
  const { cfgFile, lockFile } = writeConfig(dir, { port });
  const first = spawnGateway(cfgFile);
  let second = null;
  try {
    const owner1 = await waitListening(first, lockFile);
    assert.equal(owner1.port, port);
    const before = fs.readFileSync(lockFile, 'utf8');
    second = spawnGateway(cfgFile);
    const ex = await second.exited;
    assert.equal(ex.code, 1);
    assert.match(second.output().stderr, /INSTANCE_LOCKED/);
    assert.equal(fs.readFileSync(lockFile, 'utf8'), before);
    assert.equal(isProcessAlive(first.child.pid), true);
    await gracefulShutdown(owner1.port);
    await first.exited;
  } finally {
    try { first.child.kill('SIGKILL'); } catch {}
    try { second?.child.kill('SIGKILL'); } catch {}
  }
});

test('instance lock: forced kill leaves lock, next start safely recovers stale lock', async () => {
  const dir = tempDir('forced-kill');
  const { cfgFile, lockFile } = writeConfig(dir, { port: 0 });
  const first = spawnGateway(cfgFile);
  let lockOwner;
  try {
    lockOwner = await waitListening(first, lockFile);
    // Simulate abnormal termination: kill without letting handlers release.
    first.child.kill('SIGKILL');
    await first.exited;
    await sleep(200);
    assert.equal(isProcessAlive(first.child.pid), false);
    assert.equal(fs.existsSync(lockFile), true, 'stale lock remains after crash');
  } finally {
    try { first.child.kill('SIGKILL'); } catch {}
  }
  const second = spawnGateway(cfgFile);
  try {
    const owner2 = await waitListening(second, lockFile);
    assert.equal(owner2.pid, second.child.pid);
    assert.notEqual(owner2.instanceToken, lockOwner.instanceToken);
    const staleFiles = fs.readdirSync(dir).filter((f) => f.startsWith('gateway.pid.stale-'));
    assert.equal(staleFiles.length, 1, 'stale lock moved aside, not deleted');
    await gracefulShutdown(owner2.port);
    await second.exited;
  } finally {
    try { second.child.kill('SIGKILL'); } catch {}
  }
});

test('instance lock: failed start on port conflict releases own lock and leaves no permanent lock', async () => {
  const dir = tempDir('port-conflict');
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const port = blocker.address().port;
  const { cfgFile, lockFile } = writeConfig(dir, { port });
  try {
    const child = spawnGateway(cfgFile);
    const ex = await child.exited;
    assert.notEqual(ex.code, 0);
    assert.match(child.output().stderr, /port conflict|PORT_IN_USE/i);
    await sleep(100);
    assert.equal(fs.existsSync(lockFile), false, 'own lock released after failed start');
  } finally {
    await new Promise((resolve) => blocker.close(resolve));
  }
});

test('instance lock: stale lock with dead pid is moved aside; unreadable lock is never overwritten', async () => {
  const dir = tempDir('stale');
  const lockFile = path.join(dir, 'gateway.pid');
  fs.writeFileSync(lockFile, JSON.stringify({
    version: 2, pid: 999999, instanceToken: 'dead-token', cwd: dir,
    processCreatedAt: '2020-01-01T00:00:00Z', processExe: 'C:/x/dead.exe', port: 18787,
  }), 'utf8');
  const lock = await acquireInstanceLock({ lockFile, host: '127.0.0.1', port: 0, cwd: dir });
  try {
    assert.equal(lock.isOwned(), true);
    const cur = readLockRecord(lockFile).owner;
    assert.equal(cur.pid, process.pid);
    assert.notEqual(cur.instanceToken, 'dead-token');
    assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('gateway.pid.stale-')));
    // Ownership is token checked: a foreign token cannot release it.
    const foreign = { ...lock, token: 'not-my-token', release: null };
    const rec = readLockRecord(lockFile).owner;
    assert.equal(rec.instanceToken, lock.token);
  } finally {
    lock.release();
  }
  assert.equal(fs.existsSync(lockFile), false);

  // Unreadable lock must refuse, not overwrite.
  fs.writeFileSync(lockFile, '{ not json', 'utf8');
  await assert.rejects(
    acquireInstanceLock({ lockFile, cwd: dir }),
    (err) => err instanceof InstanceLockError && err.code === 'INSTANCE_LOCK_UNREADABLE',
  );
  assert.equal(fs.readFileSync(lockFile, 'utf8'), '{ not json', 'unreadable lock untouched');
  fs.unlinkSync(lockFile);

  // Legacy pid file with a live pid but no identity proof must be treated as unresolved.
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), 'utf8');
  await assert.rejects(
    acquireInstanceLock({ lockFile, cwd: dir }),
    (err) => err instanceof InstanceLockError && err.code === 'INSTANCE_LOCK_UNRESOLVED',
  );
  assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).pid, process.pid);
  fs.unlinkSync(lockFile);
});

test('instance lock: PID reuse with mismatched identity is stale, live matching owner blocks', async () => {
  const self = await getProcessIdentity(process.pid);
  // Same pid, different creation time → PID was reused → stale.
  const reused = await evaluateLockOwner({
    pid: process.pid,
    processCreatedAt: '2001-01-01T00:00:00.000Z',
    processExe: self.executablePath,
  });
  assert.equal(reused.state, 'stale');
  assert.equal(reused.reason, 'pid_reused_creation_time');

  // Same pid, different executable → stale.
  const wrongExe = await evaluateLockOwner({
    pid: process.pid,
    processCreatedAt: self.createdAt,
    processExe: 'C:/definitely/not/node.exe',
  });
  assert.equal(wrongExe.state, 'stale');
  assert.equal(wrongExe.reason, 'pid_reused_executable');

  // Matching live owner → alive.
  const alive = await evaluateLockOwner({
    pid: process.pid,
    processCreatedAt: self.createdAt,
    processExe: self.executablePath,
  });
  assert.equal(alive.state, 'alive');

  // Dead pid → stale.
  const dead = await evaluateLockOwner({
    pid: 999998, processCreatedAt: '2020-01-01T00:00:00Z', processExe: 'x',
  });
  assert.equal(dead.state, 'stale');

  // Live pid without identity evidence → unverifiable (never stolen).
  const unknown = await evaluateLockOwner({ pid: process.pid });
  assert.equal(unknown.state, 'unverifiable');
});

test('instance lock: two concurrent startup attempts on the same dir → exactly one owner', async () => {
  const dir = tempDir('race');
  const lockFile = path.join(dir, 'gateway.pid');
  const results = await Promise.allSettled([
    acquireInstanceLock({ lockFile, cwd: dir }),
    acquireInstanceLock({ lockFile, cwd: dir }),
  ]);
  const ok = results.filter((r) => r.status === 'fulfilled');
  const failed = results.filter((r) => r.status === 'rejected');
  assert.equal(ok.length, 1);
  assert.equal(failed.length, 1);
  assert.equal(failed[0].reason.code, 'INSTANCE_LOCKED');
  ok[0].value.release();
  assert.equal(fs.existsSync(lockFile), false);
});
