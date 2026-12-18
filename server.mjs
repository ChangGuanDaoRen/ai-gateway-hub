#!/usr/bin/env node
// Entry point for AI Gateway Hub.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfigFile, normalizeConfig } from './src/server/config.mjs';
import { Gateway } from './src/server/gateway.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = __dirname;

function parseArgs(argv) {
  const out = { config: process.env.AIGW_CONFIG || 'config/gateway.json', port: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--config' && argv[i + 1]) { out.config = argv[++i]; }
    else if (a.startsWith('--config=')) out.config = a.slice('--config='.length);
    else if (a === '--port' && argv[i + 1]) out.port = Number(argv[++i]);
    else if (a.startsWith('--port=')) out.port = Number(a.slice('--port='.length));
    else if (a === '--help' || a === '-h') {
      console.log('Usage: node server.mjs [--config config/gateway.json] [--port 18787]');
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
  const gateway = new Gateway(config, { root: ROOT });
  const pidFile = path.join(ROOT, 'data', 'gateway.pid');
  let shutdownFn = null;
  try {
    fs.mkdirSync(path.dirname(pidFile), { recursive: true });
    fs.writeFileSync(pidFile, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), port: config.gateway.port }), 'utf8');
  } catch {}
  let stopping = false;
  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    console.error(`[gateway] stopping (${signal})`);
    try { await gateway.stop(); } catch (err) { console.error(`[gateway] stop error: ${err.message}`); }
    try { fs.unlinkSync(pidFile); } catch {}
    process.exit(0);
  };
  shutdownFn = shutdown;
  gateway.onShutdown = (reason) => { shutdown(reason); };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGHUP', () => shutdown('SIGHUP'));
  process.on('SIGBREAK', () => shutdown('SIGBREAK'));
  process.on('exit', () => { try { gateway.forceStopSync(); } catch {} });
  try {
    await gateway.start();
  } catch (err) {
    try { fs.unlinkSync(pidFile); } catch {}
    if (err.code === 'PORT_IN_USE' || err.code === 'EADDRINUSE') {
      console.error(`[gateway] port conflict on ${config.gateway.host}:${config.gateway.port}: ${err.message}`);
    } else {
      console.error(`[gateway] start failed: ${err.message}`);
    }
    process.exit(1);
  }
  try {
    fs.writeFileSync(pidFile, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), port: gateway.port }), 'utf8');
  } catch {}
  console.error(`[gateway] listening: ${gateway.url}`);
  console.error(`[gateway] dashboard: ${gateway.url}/`);
  console.error(`[gateway] API base : ${gateway.apiBase}`);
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
