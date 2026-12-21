#!/usr/bin/env node
// AI Gateway Hub entry: single-port unified dispatch gateway.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AdminAuth } from './src/security.mjs';
import { KernelManager } from './src/kernel-manager.mjs';
import { Gateway } from './src/gateway.mjs';
import { ModelCatalog } from './src/model-catalog.mjs';
import { OfficialManager } from './src/official/manager.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = __dirname;
const VERSION = '1.0.0';

function parseArgs(argv) {
  const out = { config: process.env.AIGW_CONFIG || 'config/gateway.json', port: null, lockFile: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--config' && argv[i + 1]) out.config = argv[++i];
    else if (a.startsWith('--config=')) out.config = a.slice('--config='.length);
    else if (a === '--port' && argv[i + 1]) out.port = Number(argv[++i]);
    else if (a.startsWith('--port=')) out.port = Number(a.slice('--port='.length));
    else if (a === '--lock-file' && argv[i + 1]) out.lockFile = argv[++i];
    else if (a.startsWith('--lock-file=')) out.lockFile = a.slice('--lock-file='.length);
    else if (a === '--help' || a === '-h') {
      console.log('Usage: node server.mjs [--config config/gateway.json] [--port 18787] [--lock-file data/gateway/gateway.lock]');
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }
  return out;
}

function loadConfig(configPath) {
  const full = path.resolve(ROOT, configPath);
  if (!fs.existsSync(full)) throw new Error(`网关配置不存在: ${full}`);
  const cfg = JSON.parse(fs.readFileSync(full, 'utf8'));
  cfg.gateway = { host: '127.0.0.1', port: 18787, ...(cfg.gateway || {}) };
  // 网关端口显式校验：否则非法值要到 listen() 才报一个 Node 内部错误，
  // 用户看不出是配置错了。
  const gwPort = cfg.gateway.port;
  if (!Number.isInteger(gwPort) || gwPort < 1 || gwPort > 65535) {
    throw new Error(`网关端口非法: ${JSON.stringify(gwPort)}（必须是 1-65535 的整数）`);
  }
  cfg.security = { ...(cfg.security || {}) };
  if (!Array.isArray(cfg.kernels) || cfg.kernels.length === 0) throw new Error('配置中缺少 kernels 列表');
  const ids = new Set();
  const ports = new Set();
  const kinds = new Set(['python', 'codearts', 'official']);
  for (const k of cfg.kernels) {
    if (!k.id || !/^[a-z0-9_-]+$/.test(k.id)) throw new Error(`非法的内核 id: ${k.id}`);
    if (ids.has(k.id)) throw new Error(`重复的内核 id: ${k.id}`);
    if (!kinds.has(k.kind)) throw new Error(`不支持的内核类型: ${k.kind}`);
    if (k.kind === 'official') {
      if (k.id !== 'official') throw new Error('官方 API 虚拟内核的 id 必须为 official');
      if (k.port !== undefined && k.port !== null) throw new Error('官方 API 虚拟内核不应配置端口');
    } else {
      if (!Number.isInteger(k.port) || k.port <= 0 || k.port > 65535) throw new Error(`内核 ${k.id} 端口非法`);
      if (ports.has(k.port)) throw new Error(`内核端口重复: ${k.port}`);
      ports.add(k.port);
    }
    ids.add(k.id);
  }
  return cfg;
}

function loadOrCreateSecrets(secretsFile) {
  const full = path.resolve(ROOT, secretsFile || 'data/secrets.json');
  fs.mkdirSync(path.dirname(full), { recursive: true });
  let secrets = null;
  if (fs.existsSync(full)) {
    try { secrets = JSON.parse(fs.readFileSync(full, 'utf8')); } catch (err) {
      throw new Error(`无法解析密钥文件 ${full}: ${err.message}`);
    }
  }
  let changed = false;
  if (!secrets || typeof secrets !== 'object' || Array.isArray(secrets)) { secrets = {}; changed = true; }
  // 凭据策略（按用户明确要求：不自动更换已有凭据）：
  //   - 缺字段时仍补默认值，保证能启动；
  //   - 已有值绝不覆盖，避免把在用配置（pi/my-agent 里配的 sk-local）打成 401；
  //   - 默认值仍在用时在启动日志里明确告警，并给出修改方式。
  if (!secrets.gatewayApiKey) {
    secrets.gatewayApiKey = 'sk-local';
    changed = true;
  }
  if (!secrets.adminPassword) {
    secrets.adminPassword = 'admin';
    changed = true;
  }
  if (!secrets.workerKeys || typeof secrets.workerKeys !== 'object') {
    secrets.workerKeys = {};
    changed = true;
  }
  if (changed) {
    fs.writeFileSync(full, JSON.stringify(secrets, null, 2), { encoding: 'utf8', mode: 0o600 });
  }
  // 尽量收紧密钥文件权限。Windows 上 POSIX 位不生效（实测写 0o600 读回 666），
  // 这里只做能做的部分，不做虚假承诺。
  try { fs.chmodSync(full, 0o600); } catch {}
  if (process.env.AIGW_ADMIN_PASSWORD) secrets.adminPassword = process.env.AIGW_ADMIN_PASSWORD;
  if (process.env.AIGW_API_KEY) secrets.gatewayApiKey = process.env.AIGW_API_KEY;
  // 默认凭据告警（不打印任何完整密钥值）。
  if (secrets.adminPassword === 'admin') {
    console.error('[gateway] 警告：管理密码仍为默认值 admin。改法：编辑 data/secrets.json 的 adminPassword，或设 AIGW_ADMIN_PASSWORD 后重启。');
  }
  if (secrets.gatewayApiKey === 'sk-local') {
    console.error('[gateway] 提示：网关 API Key 仍为默认值 sk-local。改法：编辑 data/secrets.json 的 gatewayApiKey，或设 AIGW_API_KEY（已接入的客户端需同步修改）。');
  }
  return secrets;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return Boolean(err && err.code === 'EPERM'); }
}

function acquireLock(lockFile, port) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const payload = JSON.stringify({ pid: process.pid, port, startedAt: new Date().toISOString(), root: ROOT });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockFile, 'wx');
      fs.writeSync(fd, payload);
      fs.closeSync(fd);
      return {
        file: lockFile,
        release() {
          try {
            const cur = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
            if (cur && cur.pid === process.pid) fs.unlinkSync(lockFile);
          } catch {}
        },
      };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let existing = null;
      try { existing = JSON.parse(fs.readFileSync(lockFile, 'utf8')); } catch {}
      if (existing && Number.isInteger(existing.pid) && existing.pid !== process.pid && isPidAlive(existing.pid)) {
        const err = new Error(`网关已在运行（PID ${existing.pid}，锁文件 ${lockFile}）。`);
        err.code = 'ALREADY_RUNNING';
        err.existing = existing;
        throw err;
      }
      try { fs.unlinkSync(lockFile); } catch {}
    }
  }
  throw new Error(`无法获取网关单实例锁: ${lockFile}`);
}

async function verifyRunningGateway(existing, fallbackPort) {
  const pid = Number(existing?.pid);
  const lockPort = Number(existing?.port);
  const port = Number.isInteger(lockPort) && lockPort > 0 && lockPort <= 65535 ? lockPort : fallbackPort;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(2500) });
    const data = await res.json();
    return Boolean(res.ok && data && data.ok === true && data.name === 'ai-gateway-hub' && Number(data.pid) === pid);
  } catch {
    return false;
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig(args.config);
  if (args.port !== null) {
    if (!Number.isInteger(args.port) || args.port < 1 || args.port > 65535) throw new Error(`invalid --port: ${args.port}`);
    config.gateway.port = args.port;
  }
  if (config.gateway.host !== '127.0.0.1') {
    throw new Error('统一网关仅允许监听回环地址 127.0.0.1（安全边界要求）');
  }
  for (const k of config.kernels) {
    if (k.kind !== 'official' && k.port === config.gateway.port) {
      throw new Error(`内核 ${k.id} 的端口 ${k.port} 与网关端口相同`);
    }
  }
  const secrets = loadOrCreateSecrets(config.security?.secretsFile);
  const lockFile = path.resolve(ROOT, args.lockFile || config.security?.lockFile || 'data/gateway/gateway.lock');

  let lock;
  try {
    lock = acquireLock(lockFile, config.gateway.port);
  } catch (err) {
    if (err.code === 'ALREADY_RUNNING' && await verifyRunningGateway(err.existing, config.gateway.port)) {
      const existingPort = Number(err.existing?.port) > 0 && Number(err.existing?.port) <= 65535
        ? Number(err.existing.port) : config.gateway.port;
      const url = `http://127.0.0.1:${existingPort}/`;
      console.error(`[gateway] 网关已在运行（PID ${err.existing.pid}），管理面板: ${url}`);
      process.exit(0);
    }
    console.error(`[gateway] ${err.message}`);
    process.exit(1);
  }

  const official = new OfficialManager({
    root: ROOT,
    secretsFile: path.resolve(ROOT, config.security?.secretsFile || 'data/secrets.json'),
    stateFile: path.join(ROOT, 'data', 'gateway', 'official.json'),
    maxRequestBodyBytes: config.security?.maxRequestBodyBytes,
    reservedIds: config.kernels.map((k) => k.id),
  });

  const manager = new KernelManager({
    root: ROOT,
    kernels: config.kernels,
    secrets,
    virtualHandlers: { official },
    options: {
      kernelStartTimeoutMs: config.security?.kernelStartTimeoutMs || 45000,
    },
  });
  official.setLog((level, message) => manager.log(level, message, 'official'));

  const catalog = new ModelCatalog({
    config,
    manager,
    official,
    discoveryTimeoutMs: config.security?.modelDiscoveryTimeoutMs || 8000,
    cacheTtlMs: config.security?.modelCacheTtlMs ?? 60000,
    staleTtlMs: config.security?.modelCacheStaleTtlMs ?? 300000,
    failureRetryMs: config.security?.modelCacheFailureRetryMs ?? 3000,
    logger: (level, message) => manager.log(level, message),
  });
  // 服务商增/删/改、模型清单刷新都会改变目录内容，缓存必须跟着失效，
  // 否则刚加的服务商要等 TTL 到期才能路由。
  const invalidateCatalog = () => { try { catalog.invalidate(); } catch {} };
  official.on('state', invalidateCatalog);

  const adminAuth = new AdminAuth({
    password: secrets.adminPassword,
    sessionTtlMs: (Number(config.security?.sessionTtlHours) || 12) * 3600 * 1000,
  });

  const gateway = new Gateway({
    root: ROOT,
    config,
    secrets,
    adminAuth,
    manager,
    official,
    catalog,
    version: VERSION,
  });

  let stopping = false;
  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    console.error(`[gateway] 正在退出 (${signal})…`);
    let stopFailed = false;
    try { await gateway.stop(); } catch (err) { stopFailed = true; console.error(`[gateway] 关闭监听失败: ${err.message}`); }
    let result = null;
    try { result = await manager.shutdown(); } catch (err) { stopFailed = true; console.error(`[gateway] 停止内核失败: ${err.message}`); }
    lock.release();
    // 退出码要反映真实停止结果：全部停止才 0，有内核停不下来就非 0，
    // 否则外部脚本/服务管理器会把「进程泄漏」当成正常退出。
    if (result && !result.ok) {
      for (const f of result.failed) {
        console.error(`[gateway] 内核 ${f.name}(${f.id}) 未停止：${f.error}${f.portInUse ? `；端口 ${f.port} 仍被 pid=${f.pid ?? '?'} 占用` : ''}`);
      }
      console.error(`[gateway] 停止未全部成功：成功 ${result.stopped.length}，失败 ${result.failed.length}`);
      process.exit(1);
    }
    if (stopFailed) {
      console.error('[gateway] 停止过程中出现异常，以非 0 退出码结束。');
      process.exit(1);
    }
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGHUP', () => shutdown('SIGHUP'));
  process.on('SIGBREAK', () => shutdown('SIGBREAK'));
  process.on('exit', () => { try { lock.release(); } catch {} });

  try {
    await gateway.start();
  } catch (err) {
    if (err.code === 'EADDRINUSE') {
      console.error(`[gateway] 启动失败: 端口 ${config.gateway.host}:${config.gateway.port} 已被占用（${err.message}）`);
      console.error('[gateway] 不会自动切换端口，也不会停止任何正在运行的内核；请先释放端口。');
    } else {
      console.error(`[gateway] 启动失败: ${err.message}`);
    }
    lock.release();
    process.exit(1);
  }
  try { await manager.startAll(); } catch (err) { console.error(`[gateway] 内核常驻启动失败: ${err.message}`); }
  manager.log('INFO', `统一网关已就绪: ${gateway.url}  (PID ${process.pid})`);
  manager.log('INFO', `管理面板: ${gateway.url}/  |  API: ${gateway.url}/v1  |  单实例锁: ${lockFile}`);
  manager.log('INFO', `已注册 ${manager.kernels.length} 个内核（全部反代内核随网关常驻启停）: ${manager.kernels.map((k) => k.id).join(', ')}`);
}

main().catch((err) => {
  console.error(`[gateway] fatal: ${err.stack || err.message}`);
  process.exit(1);
});
