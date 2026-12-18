// Safe process identity checks (PID + executable path + creation time) before
// terminating a worker. Only processes started and tracked by Gateway are stopped.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function execFileP(command, args, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
      } else resolve(stdout);
    });
  });
}

function normalizeWinPath(p) {
  if (!p) return '';
  try {
    return path.resolve(String(p)).replace(/\//g, '\\').toLowerCase();
  } catch {
    return String(p).toLowerCase();
  }
}

export async function getProcessIdentity(pid) {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`invalid pid: ${pid}`);
  if (process.platform === 'win32') {
    const script = `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" | Select-Object ProcessId,ExecutablePath,CommandLine,CreationDate; if ($p) { $p | ConvertTo-Json -Compress }`;
    const out = await execFileP('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
    const text = String(out || '').trim();
    if (!text) throw new Error(`process ${pid} not found`);
    const obj = JSON.parse(text);
    return {
      pid: Number(obj.ProcessId),
      executablePath: obj.ExecutablePath || '',
      commandLine: obj.CommandLine || '',
      createdAt: obj.CreationDate || null,
    };
  }
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  const exe = fs.readlinkSync(`/proc/${pid}/exe`);
  const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim();
  const closeParen = stat.lastIndexOf(')');
  const fields = stat.slice(closeParen + 2).split(' ');
  return { pid, executablePath: exe, commandLine: cmdline, createdAt: fields[19] || null };
}

export async function captureProcessIdentity(pid, { retries = 3, delayMs = 120 } = {}) {
  let lastErr;
  for (let i = 0; i < retries; i++) {
    try {
      const identity = await getProcessIdentity(pid);
      if (identity && identity.pid === pid) return identity;
    } catch (err) {
      lastErr = err;
    }
    if (i < retries - 1) await new Promise((r) => setTimeout(r, delayMs));
  }
  throw new Error(`could not capture identity for pid ${pid}: ${lastErr?.message || 'not found'}`);
}

export async function verifyProcessIdentity(expected, { requireExe = true } = {}) {
  if (!expected || !Number.isInteger(expected.pid)) return { ok: false, reason: 'no_expected_identity' };
  let current;
  try {
    current = await getProcessIdentity(expected.pid);
  } catch (err) {
    return { ok: false, reason: 'process_not_found', error: err.message };
  }
  if (current.pid !== expected.pid) return { ok: false, reason: 'pid_mismatch' };
  if (requireExe && expected.executablePath && current.executablePath) {
    if (normalizeWinPath(current.executablePath) !== normalizeWinPath(expected.executablePath)) {
      return { ok: false, reason: 'executable_mismatch', expected: expected.executablePath, actual: current.executablePath };
    }
  }
  if (expected.createdAt && current.createdAt && String(expected.createdAt) !== String(current.createdAt)) {
    return { ok: false, reason: 'creation_time_mismatch', expected: expected.createdAt, actual: current.createdAt };
  }
  return { ok: true, identity: current };
}

export function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function terminateVerifiedProcess(expectedIdentity, { signal = 'SIGTERM', timeoutMs = 5000 } = {}) {
  const check = await verifyProcessIdentity(expectedIdentity);
  if (!check.ok) {
    return { ok: false, killed: false, reason: check.reason, details: check };
  }
  try {
    process.kill(expectedIdentity.pid, signal);
  } catch (err) {
    return { ok: false, killed: false, reason: 'kill_failed', error: err.message };
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(expectedIdentity.pid)) return { ok: true, killed: true };
    await new Promise((r) => setTimeout(r, 100));
  }
  return { ok: false, killed: true, reason: 'still_alive' };
}
