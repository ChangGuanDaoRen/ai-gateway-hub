#!/usr/bin/env node
// Entry point for AI Gateway Hub.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfigFile, normalizeConfig } from './src/server/config.mjs';
import { Gateway } from './src/server/gateway.mjs';
import { acquireInstanceLock, InstanceLockError } from './src/process/instance-lock.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = __dirname;

function parseArgs(argv) {
  const out = { config: process.env.AIGW_CONFIG || 'config/gateway.json', port: null, lockFile: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--config' && argv[i + 1]) { out.config = argv[++i]; }
    else if (a.startsWith('--config=')) out.config = a.slice('--config='.length);
    else if (a === '--port' && argv[i + 1]) out.port = Number(argv[++i]);
    else if (a.startsWith('--port=')) out.port = Number(a.slice('--port='.length));
    else if (a === '--lock-file' && argv[i + 1]) { out.lockFile = argv[++i]; }
    else if (a.startsWith('--lock-file=')) out.lockFile = a.slice('--lock-file='.length);
    else if (a === '--help' || a === '-h') {
      console.log('Usage: node server.mjs [--config config/gateway.json] [--port 18787] [--lock-file data/gateway.pid]');
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  let config;
  if (fs.existsSync(path.resolve(ROOT, args.config))) {
    config = loadConfigFile(args.config, ROOT);
  } else if (process.env.AIGW_CONFIG_JSON) {
    config = normalizeConfig(JSON.parse(process.env.AIGW_CONFIG_JSON), ROOT);
  } else {
    throw new Error(`gateway config not found: ${path.resolve(ROOT, args.config)} (copy config/gateway.example.json to config/gateway.json and configure secrets)`);
  }
  if (args.port !== null) {
    if (!Number.isInteger(args.port) || args.port < 0 || args.port > 65535) throw new Error(`invalid --port: ${args.port}`);
    config = { ...config, gateway: { ...config.gateway, port: args.port } };
  }
  const lockFile = path.resolve(ROOT,
    args.lockFile || process.env.AIGW_LOCK_FILE || config.storage?.lockFile || 'data/gateway.pid');

  // Acquire the data-directory single-instance lock BEFORE touching any
  // runtime state. A failed acquire never writes/deletes another instance's
  // lock or PID file.
  let lock;
  try {
    lock = await acquireInstanceLock({
      lockFile,
      host: config.gateway.host,
      port: config.gateway.port,
      cwd: ROOT,
    });
  } catch (err) {
    if (err instanceof InstanceLockError) {
      console.error(`[gateway] ${err.code}: ${err.message}`);
    } else {
      console.error(`[gateway] cannot acquire instance lock ${lockFile}: ${err.message}`);
    }
    process.exit(1);
  }

  const gateway = new Gateway(config, { root: ROOT });
  let stopping = false;
  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    console.error(`[gateway] stopping (${signal})`);
    try { lock.updateState?.('stopping', { stopReason: signal }); } catch {}
    try { await gateway.stop(); } catch (err) { console.error(`[gateway] stop error: ${err.message}`); }
    // Only the lock token that created the file can remove it.
    try { lock.release(); } catch {}
    process.exit(0);
  };
  gateway.onShutdown = (reason) => { shutdown(reason); };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGHUP', () => shutdown('SIGHUP'));
  process.on('SIGBREAK', () => shutdown('SIGBREAK'));
  process.on('exit', () => {
    try { gateway.forceStopSync(); } catch {}
    try { lock.release(); } catch {}
  });
  try {
    await gateway.start();
  } catch (err) {
    if (err.code === 'PORT_IN_USE' || err.code === 'EADDRINUSE') {
      console.error(`[gateway] port conflict on ${config.gateway.host}:${config.gateway.port}: ${err.message}`);
    } else {
      console.error(`[gateway] start failed: ${err.message}`);
    }
    // Release only our own lock (token-checked); never touch another
    // instance's PID/lock file.
    try { lock.release(); } catch {}
    process.exit(1);
  }
  try { lock.updatePort(gateway.port, gateway.host); } catch {}
  console.error(`[gateway] listening: ${gateway.url}`);
  console.error(`[gateway] dashboard: ${gateway.url}/`);
  console.error(`[gateway] API base : ${gateway.apiBase}`);
  console.error(`[gateway] instance lock: ${lockFile} pid=${process.pid}`);
  console.error('[gateway] window lifecycle: keep this console window open; close it to stop the service.');
  const status = gateway.getStatus();
  for (const w of status.workers) {
    console.error(`[gateway] worker ${w.id}: process=${w.process} ipc=${w.ipc} api=${w.api} version=${w.version}${w.lastError ? ` error=${w.lastError}` : ''}`);
  }
}

main().catch((err) => {
  console.error(`[gateway] fatal: ${err.stack || err.message}`);
  process.exit(1);
});
