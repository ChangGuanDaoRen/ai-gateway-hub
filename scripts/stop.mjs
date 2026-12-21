#!/usr/bin/env node
// Stop the running gateway after verifying process identity (never kill
// unknown processes).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const lockFile = path.resolve(ROOT, process.argv[2] || 'data/gateway/gateway.lock');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function isPidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function readConfiguredPort() {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'gateway.json'), 'utf8'));
    const p = Number(cfg?.gateway?.port);
    if (Number.isInteger(p) && p > 0 && p < 65536) return p;
  } catch {}
  return 18787;
}

if (!fs.existsSync(lockFile)) {
  console.log('未找到网关锁文件，网关可能未在运行。');
  process.exit(0);
}
let info;
try { info = JSON.parse(fs.readFileSync(lockFile, 'utf8')); } catch { info = null; }
const pid = info && Number(info.pid);
if (!Number.isInteger(pid) || pid <= 0) {
  console.error('锁文件内容无法识别，已中止（不会结束任何进程）。');
  process.exit(1);
}
if (!isPidAlive(pid)) {
  try { fs.unlinkSync(lockFile); } catch {}
  console.log(`网关未在运行（PID ${pid} 已退出），已清理失效锁文件。`);
  process.exit(0);
}
let cmd = '';
try {
  const script = `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue).CommandLine`;
  cmd = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout: 9000 }).trim();
} catch {}
const norm = cmd.toLowerCase().replace(/\\/g, '/');
const rootNorm = ROOT.toLowerCase().replace(/\\/g, '/');
const cmdIsNodeServer = /(^|[\s/"'])node(\.exe)?["']?\s+["']?[^"']*server\.mjs/.test(norm) || norm.includes('server.mjs');
const verifiedByPath = norm.includes('server.mjs') && norm.includes(rootNorm);

let verifiedByHealth = false;
if (cmdIsNodeServer) {
  const port = Number(info.port) > 0 ? Number(info.port) : readConfiguredPort();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(2500) });
    const data = await res.json();
    verifiedByHealth = res.ok && data && data.ok === true && data.name === 'ai-gateway-hub' && Number(data.pid) === pid;
  } catch {}
}

if (!verifiedByPath && !verifiedByHealth) {
  console.error(`PID ${pid} 不是此目录的网关进程（命令行与健康检查均无法核验），已中止，不会结束任何进程。`);
  process.exit(1);
}

console.log(`正在停止 AI Gateway Hub 网关（PID ${pid}）…`);
spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'inherit' });
const deadline = Date.now() + 3000;
while (Date.now() < deadline && isPidAlive(pid)) await sleep(100);
if (isPidAlive(pid)) {
  console.error(`停止失败：PID ${pid} 仍在运行，锁文件已保留。`);
  process.exit(1);
}
try {
  const cur = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  if (cur && Number(cur.pid) === pid) fs.unlinkSync(lockFile);
} catch {}
console.log('网关已停止。');
