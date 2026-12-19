// Data-directory single-instance lock.
// The lock file doubles as data/gateway.pid: it is created atomically with
// O_EXCL, carries owner identity (pid + token + process creation time), and is
// only ever removed by the token that created it. A stale lock (owner proven
// dead or PID reused) is moved aside and recreated; an unreadable or
// unverifiable lock is never overwritten.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { getProcessIdentity, isProcessAlive } from './process-identity.mjs';

export class InstanceLockError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'InstanceLockError';
    this.code = code;
    this.details = details;
  }
}

export function generateInstanceToken() {
  return crypto.randomBytes(16).toString('hex');
}

function normPath(p) {
  if (!p) return '';
  try {
    return path.resolve(String(p)).replace(/[\\/]+/g, '/').toLowerCase();
  } catch {
    return String(p).toLowerCase();
  }
}

export function readLockRecord(lockFile, { fsImpl = fs } = {}) {
  let raw;
  try {
    raw = fsImpl.readFileSync(lockFile, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { exists: false, owner: null, raw: null, error: null };
    return { exists: true, owner: null, raw: null, error: { code: 'read_failed', message: err.message } };
  }
  try {
    const owner = JSON.parse(raw);
    if (!owner || typeof owner !== 'object' || Array.isArray(owner)) {
      return { exists: true, owner: null, raw, error: { code: 'invalid_owner', message: 'lock file is not a JSON object' } };
    }
    return { exists: true, owner, raw, error: null };
  } catch (err) {
    return { exists: true, owner: null, raw, error: { code: 'invalid_json', message: err.message } };
  }
}

export function writeLockExclusive(lockFile, owner, { fsImpl = fs } = {}) {
  const text = JSON.stringify(owner, null, 2);
  let fd;
  try {
    fd = fsImpl.openSync(lockFile, 'wx', 0o600);
    fsImpl.writeFileSync(fd, text, 'utf8');
    fsImpl.fsyncSync?.(fd);
    return { ok: true };
  } catch (err) {
    if (err.code === 'EEXIST') return { ok: false, exists: true };
    throw err;
  } finally {
    if (fd !== undefined) {
      try { fsImpl.closeSync(fd); } catch {}
    }
  }
}

export async function evaluateLockOwner(owner, {
  identityFn = getProcessIdentity,
  aliveFn = isProcessAlive,
} = {}) {
  if (!owner || typeof owner !== 'object' || !Number.isInteger(owner.pid) || owner.pid <= 0) {
    return { state: 'unverifiable', reason: 'owner_missing_pid' };
  }
  const alive = aliveFn(owner.pid);
  if (!alive) return { state: 'stale', reason: 'owner_not_alive' };
  if (!owner.processCreatedAt && !owner.processExe) {
    // Legacy pid file ({pid, startedAt}) or owner without identity data:
    // the PID is alive but we cannot prove it is the same process.
    return { state: 'unverifiable', reason: 'owner_identity_missing' };
  }
  let current;
  try {
    current = await identityFn(owner.pid);
  } catch (err) {
    return { state: 'unverifiable', reason: 'identity_query_failed', error: err.message };
  }
  if (!current || current.pid !== owner.pid) return { state: 'unverifiable', reason: 'identity_mismatch_query' };
  if (owner.processCreatedAt && current.createdAt && String(owner.processCreatedAt) !== String(current.createdAt)) {
    return { state: 'stale', reason: 'pid_reused_creation_time' };
  }
  if (owner.processExe && current.executablePath
      && normPath(owner.processExe) !== normPath(current.executablePath)) {
    return { state: 'stale', reason: 'pid_reused_executable' };
  }
  return { state: 'alive', reason: 'owner_verified' };
}

function ownerSummary(owner) {
  return {
    pid: owner?.pid ?? null,
    instanceToken: owner?.instanceToken ?? null,
    cwd: owner?.cwd ?? null,
    port: owner?.port ?? null,
    host: owner?.host ?? null,
    acquiredAt: owner?.acquiredAt ?? null,
    state: owner?.state ?? null,
  };
}

export async function acquireInstanceLock({
  lockFile,
  host = null,
  port = null,
  cwd = process.cwd(),
  fsImpl = fs,
  identityFn = getProcessIdentity,
  aliveFn = isProcessAlive,
  token = generateInstanceToken(),
  now = () => new Date(),
} = {}) {
  if (!lockFile || typeof lockFile !== 'string') throw new InstanceLockError('INSTANCE_LOCK_INVALID', 'lockFile is required');
  const resolved = path.resolve(lockFile);
  fsImpl.mkdirSync(path.dirname(resolved), { recursive: true });

  let ownIdentity = null;
  try { ownIdentity = await identityFn(process.pid); } catch { ownIdentity = null; }

  const maxAttempts = 4;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const acquiredAt = now().toISOString();
    const owner = {
      version: 2,
      pid: process.pid,
      instanceToken: token,
      cwd: path.resolve(cwd),
      processCreatedAt: ownIdentity?.createdAt ?? null,
      processExe: ownIdentity?.executablePath ?? null,
      acquiredAt,
      host,
      port,
      state: 'starting',
    };
    let created;
    try {
      created = writeLockExclusive(resolved, owner, { fsImpl });
    } catch (err) {
      throw new InstanceLockError('INSTANCE_LOCK_WRITE_FAILED',
        `cannot create instance lock ${resolved}: ${err.message}`, { lockFile: resolved });
    }
    if (created.ok) {
      return makeLockHandle({ lockFile: resolved, token, fsImpl });
    }
    // Lock exists: inspect the current owner.
    const rec = readLockRecord(resolved, { fsImpl });
    if (!rec.exists) continue; // raced with a release; retry exclusive create
    if (rec.error || !rec.owner) {
      throw new InstanceLockError('INSTANCE_LOCK_UNREADABLE',
        `instance lock ${resolved} exists but cannot be read (${rec.error?.code || 'invalid'}: ${rec.error?.message || 'invalid'}); refusing to overwrite it. Inspect the file and remove it manually only after confirming no Gateway is running.`,
        { lockFile: resolved });
    }
    const verdict = await evaluateLockOwner(rec.owner, { identityFn, aliveFn });
    if (verdict.state === 'alive') {
      throw new InstanceLockError('INSTANCE_LOCKED',
        `another AI Gateway Hub instance is already using this data directory (pid=${rec.owner.pid} port=${rec.owner.port ?? 'unknown'} cwd=${rec.owner.cwd || 'unknown'} acquiredAt=${rec.owner.acquiredAt || 'unknown'}); refusing to start.`,
        { lockFile: resolved, owner: ownerSummary(rec.owner), verdict });
    }
    if (verdict.state === 'unverifiable') {
      throw new InstanceLockError('INSTANCE_LOCK_UNRESOLVED',
        `instance lock ${resolved} belongs to pid=${rec.owner.pid ?? 'unknown'} but liveness/identity could not be verified (${verdict.reason}${verdict.error ? `: ${verdict.error}` : ''}); refusing to overwrite it. Confirm no Gateway is running and remove the lock file manually.`,
        { lockFile: resolved, owner: ownerSummary(rec.owner), verdict });
    }
    // Confirmed stale (owner dead or PID reused): move aside, keep evidence.
    const staleSuffix = `${now().toISOString().replace(/[:.]/g, '-')}-${attempt}`;
    const stalePath = `${resolved}.stale-${staleSuffix}`;
    try {
      fsImpl.renameSync(resolved, stalePath);
    } catch (err) {
      if (err.code === 'ENOENT') continue; // another starter won or released
      throw new InstanceLockError('INSTANCE_LOCK_STALE_MOVE_FAILED',
        `cannot move stale instance lock ${resolved} aside: ${err.message}`, { lockFile: resolved, stalePath });
    }
    continue;
  }
  throw new InstanceLockError('INSTANCE_LOCK_CONTENDED',
    `could not acquire instance lock ${resolved} after ${maxAttempts} attempts (concurrent starters)`, { lockFile: resolved });
}

function makeLockHandle({ lockFile, token, fsImpl }) {
  const updateOwner = (patch) => {
    const rec = readLockRecord(lockFile, { fsImpl });
    if (!rec.exists || !rec.owner || rec.owner.instanceToken !== token) return false;
    const next = { ...rec.owner, ...patch };
    const tmp = `${lockFile}.own-${process.pid}-${Date.now()}`;
    fsImpl.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
    fsImpl.renameSync(tmp, lockFile);
    return true;
  };
  const handle = {
    lockFile,
    token,
    isOwned() {
      const rec = readLockRecord(lockFile, { fsImpl });
      return Boolean(rec.exists && rec.owner && rec.owner.instanceToken === token);
    },
    readOwner() {
      const rec = readLockRecord(lockFile, { fsImpl });
      return rec.owner;
    },
    updatePort(port, host) {
      return updateOwner({ port, ...(host !== undefined ? { host } : {}), state: 'running' });
    },
    updateState(state, patch = {}) {
      return updateOwner({ state, ...patch });
    },
    release() {
      // Only the token that created the lock may remove it.
      try {
        const rec = readLockRecord(lockFile, { fsImpl });
        if (!rec.exists || !rec.owner) return false;
        if (rec.owner.instanceToken !== token || rec.owner.pid !== process.pid) return false;
        fsImpl.unlinkSync(lockFile);
        return true;
      } catch {
        return false;
      }
    },
  };
  return handle;
}
