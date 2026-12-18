// Worker environment whitelist and process lifecycle helpers.
import path from 'node:path';
import { captureProcessIdentity, verifyProcessIdentity, terminateVerifiedProcess } from './process-identity.mjs';

const BASE_ENV_KEYS = [
  'PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'ComSpec', 'COMSPEC', 'PATHEXT', 'PATHEXT',
  'TEMP', 'TMP', 'USERPROFILE', 'HOME', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA',
  'WINDIR', 'OS', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS',
  'PYTHONUTF8', 'PYTHONIOENCODING', 'PYTHONUNBUFFERED', 'LANG', 'LC_ALL',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
];

export function buildWorkerEnv({ baseEnv = process.env, extraEnv = {}, secretEnv = {}, root }) {
  const out = {};
  for (const key of BASE_ENV_KEYS) {
    if (baseEnv[key] !== undefined) out[key] = baseEnv[key];
  }
  // Windows env names are case-insensitive; normalize Path/PATH duplication is fine.
  for (const [k, v] of Object.entries(extraEnv || {})) {
    if (v !== undefined && v !== null) out[k] = String(v);
  }
  for (const [k, v] of Object.entries(secretEnv || {})) {
    if (v !== undefined && v !== null) out[k] = String(v);
  }
  if (root) out.AIGW_PROJECT_ROOT = root;
  return out;
}

export function resolveWorkerCommand(command, root) {
  if (!command || typeof command !== 'string') throw new Error('worker command is required');
  if (path.isAbsolute(command)) return command;
  if (command.includes('/') || command.includes('\\')) return path.resolve(root, command);
  return command; // bare command resolved via PATH
}

export async function captureWorkerIdentity(pid) {
  return captureProcessIdentity(pid);
}

export async function stopVerifiedWorker(identity, { signal = 'SIGTERM', timeoutMs = 5000 } = {}) {
  if (!identity) return { ok: false, killed: false, reason: 'missing_identity' };
  return terminateVerifiedProcess(identity, { signal, timeoutMs });
}

export async function checkWorkerIdentity(identity) {
  return verifyProcessIdentity(identity);
}
