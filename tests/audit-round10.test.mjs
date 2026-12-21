// Round 10 regression tests: runtime defects found in the gateway-owned code.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ModelCatalog } from '../src/model-catalog.mjs';
import { OfficialManager } from '../src/official/manager.mjs';
import { getPreset } from '../src/official/presets.mjs';
import { KernelManager } from '../src/kernel-manager.mjs';
import { Gateway } from '../src/gateway.mjs';
import { proxyAdminPanel } from '../src/proxy.mjs';
import { sendJson } from '../src/util.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmpDir = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const listen = async (s) => { await new Promise((r) => s.listen(0, '127.0.0.1', r)); return s.address().port; };
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function newOfficial(root, extra = {}) {
  const m = new OfficialManager({
    root, secretsFile: path.join(root, 's.json'), stateFile: path.join(root, 'o.json'), ...extra,
  });
  m.setLog(() => {});
  return m;
}

function partialPost(port, reqPath, headers, partialBody, waitMs = 1500) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (value, err) => {
      if (settled) return;
      settled = true;
      if (err) reject(err); else resolve(value);
    };
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, method: 'POST', headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => { try { req.destroy(); } catch {} finish({ status: res.statusCode, body }); });
    });
    req.on('error', (err) => {
      if (err.code === 'ECONNRESET') finish({ status: 0, error: err.code });
      else finish(null, err);
    });
    req.write(partialBody);
    const timer = setTimeout(() => { try { req.destroy(); } catch {} finish({ status: 0, error: 'HANG' }); }, waitMs);
    timer.unref?.();
  });
}

// ============================================================ B1

test('B1 官方 api 模式：上游删除的模型不会因历史持久化模型而残留', async () => {
  const dir = tmpDir('r10b1-');
  let ids = ['m1', 'm2'];
  const mock = http.createServer((req, res) => {
    if (req.url.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: ids.map((id) => ({ id })) }));
      return;
    }
    res.writeHead(404); res.end('{}');
  });
  const port = await listen(mock);
  try {
    const m = newOfficial(dir);
    m.createProvider({ presetId: 'openai', name: 'x', id: 'p1', apiKey: 'k', baseUrl: `http://127.0.0.1:${port}/v1` });
    await m.refreshModels('p1');
    assert.deepEqual(m.getPublicState().providers[0].discoveredModels.sort(), ['m1', 'm2']);
    ids = ['m1'];
    const entry = (await m.listLiveModels()).find((x) => x.providerId === 'p1');
    assert.equal(entry.ok, true);
    assert.deepEqual(entry.models.map((x) => x.id), ['m1'], '上游已删除的 m2 不能继续出现在目录里');
  } finally {
    await new Promise((r) => mock.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================ B2

test('B2 official.json 加载：原型预设与非法 baseUrl 被跳过，空协议回退预设', () => {
  const dir = tmpDir('r10b2-');
  try {
    const stateFile = path.join(dir, 'official.json');
    fs.writeFileSync(stateFile, JSON.stringify({
      version: 2,
      providers: [
        { id: 'proto', name: 'x', presetId: '__proto__', baseUrl: 'https://api.openai.com/v1' },
        { id: 'http', name: 'x', presetId: 'openai', baseUrl: 'http://example.com/v1' },
        { id: 'good', name: 'x', presetId: 'openai', baseUrl: 'https://api.openai.com/v1', protocols: ['bogus'] },
      ],
    }));
    const logs = [];
    const m = new OfficialManager({ root: dir, secretsFile: path.join(dir, 'secrets.json'), stateFile });
    m.setLog((level, message) => logs.push([level, message]));
    assert.equal(getPreset('__proto__'), null);
    assert.equal(getPreset('constructor'), null);
    const state = m.getPublicState();
    assert.deepEqual(state.providers.map((p) => p.id), ['good']);
    assert.deepEqual(state.providers[0].protocols, ['chat.completions', 'responses']);
    assert.ok(logs.some(([level, msg]) => level === 'WARN' && /已跳过 2 个非法服务商配置/.test(msg)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================ B3

test('B3 官方模块整体失败：保留上一份目录并标 stale，错误已脱敏', async () => {
  const dir = tmpDir('r10b3a-');
  let mode = 'ok';
  const official = {
    async listLiveModels() {
      if (mode === 'ok') {
        return [{ providerId: 'p1', name: 'P1', ok: true, models: [{ id: 'm1' }], protocols: ['chat.completions'], configFingerprint: 'fp1' }];
      }
      throw new Error('官方模块炸了 http://127.0.0.1:18801');
    },
  };
  try {
    const cat = new ModelCatalog({
      config: { kernels: [] }, manager: {}, official,
      cacheTtlMs: 60000, staleTtlMs: 300000, failureRetryMs: 20,
    });
    await cat.resolve({ provider: 'p1', model: 'm1', protocol: 'chat.completions' });
    mode = 'reject';
    const snap = await cat.refresh({ force: true });
    const src = snap.sources.find((s) => s.sourceId === 'p1');
    assert.ok(src, '官方整体失败不能把服务商从快照里抹掉');
    assert.equal(src.ok, true);
    assert.equal(src.stale, true);
    assert.deepEqual(src.models.map((m) => m.rawId), ['m1']);
    assert.ok(!String(src.error || '').includes('127.0.0.1'), '错误信息必须脱敏');
    const route = await cat.resolve({ provider: 'p1', model: 'm1', protocol: 'chat.completions' });
    assert.equal(route.sourceId, 'p1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('B3 lastGood 不覆盖当前 protocols；删除手动模型后旧目录不复活', async () => {
  const dir = tmpDir('r10b3b-');
  let mode = 'ok';
  const mock = http.createServer((req, res) => {
    if (req.url.endsWith('/models')) {
      if (mode === 'ok') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[{"id":"m1"}]}'); }
      else { res.writeHead(503); res.end('{}'); }
      return;
    }
    res.writeHead(404); res.end('{}');
  });
  const port = await listen(mock);
  try {
    const m = newOfficial(dir);
    m.createProvider({
      presetId: 'openai', name: 'x', id: 'p1', apiKey: 'k',
      baseUrl: `http://127.0.0.1:${port}/v1`, manualModels: ['manual-1'], protocols: ['chat.completions'],
    });
    const cat = new ModelCatalog({ config: { kernels: [] }, manager: {}, official: m, cacheTtlMs: 0, staleTtlMs: 300000 });
    await cat.resolve({ provider: 'p1', model: 'manual-1', protocol: 'chat.completions' });

    // 删除手动模型后上游失败：指纹已变，不能再用旧 lastGood 复活 manual-1。
    m.updateProvider('p1', { manualModels: [] });
    cat.invalidate();
    mode = 'fail';
    const snap = await cat.refresh({ force: true });
    const src = snap.sources.find((s) => s.sourceId === 'p1');
    assert.equal(src.ok, false);
    assert.equal(src.models.some((x) => x.rawId === 'manual-1'), false, '已删除的手动模型不能复活');

    // lastGood 命中时必须沿用当前配置的 protocols，而不是旧快照里的协议。
    const official = {
      async listLiveModels() {
        if (mode === 'ok') return [{ providerId: 'p1', name: 'P1', ok: true, models: [{ id: 'm1' }], protocols: ['chat.completions', 'responses'], configFingerprint: 'fp1' }];
        return [{ providerId: 'p1', name: 'P1', ok: false, models: [], protocols: ['chat.completions'], configFingerprint: 'fp1', code: 'MODEL_DISCOVERY_FAILED', error: 'down' }];
      },
    };
    mode = 'ok';
    const cat2 = new ModelCatalog({ config: { kernels: [] }, manager: {}, official, cacheTtlMs: 0, staleTtlMs: 300000 });
    await cat2.refresh({ force: true });
    mode = 'fail';
    const snap2 = await cat2.refresh({ force: true });
    const src2 = snap2.sources.find((s) => s.sourceId === 'p1');
    assert.equal(src2.stale, true);
    assert.deepEqual(src2.protocols, ['chat.completions'], '应使用当前协议而不是 lastGood 里的旧协议');
  } finally {
    await new Promise((r) => mock.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================ B4

test('B4 目录来源错误脱敏：内部地址、路径、密钥不返回给 API 调用方', async () => {
  const cat = new ModelCatalog({
    config: { kernels: [{ id: 'k1', name: 'K1', kind: 'python', protocols: ['chat.completions'] }] },
    manager: {
      async getCatalogModels() {
        return [{
          id: 'k1', ok: false,
          error: '失败 http://127.0.0.1:18801 C:\\tools\\ai-gateway-hub\\kernels\\launch_kernel.py sk-secret1234 Bearer aigw-abc123-xyz',
        }];
      },
    },
    cacheTtlMs: 0, staleTtlMs: 0,
  });
  await assert.rejects(
    () => cat.resolve({ provider: 'k1', model: 'm1', protocol: 'chat.completions' }),
    (err) => {
      assert.equal(err.code, 'provider_unavailable');
      assert.ok(!/127\.0\.0\.1|launch_kernel\.py|sk-secret1234|aigw-abc123/.test(err.message), err.message);
      assert.ok(err.message.includes('[internal-url]'), err.message);
      assert.ok(err.message.includes('[internal-path]'), err.message);
      assert.ok(err.message.includes('[key]'), err.message);
      return true;
    },
  );
});

// ============================================================ B5

test('B5 stale 来源按 failureRetryMs 重试，上游恢复后不必等满 cacheTtlMs', async () => {
  let calls = 0;
  let mode = 'ok';
  const cat = new ModelCatalog({
    config: { kernels: [{ id: 'k1', kind: 'python', protocols: ['chat.completions'] }] },
    manager: {
      async getCatalogModels() {
        calls += 1;
        if (mode === 'fail') throw new Error('down');
        return [{ id: 'k1', ok: true, models: [{ id: calls === 1 ? 'm1' : 'm2' }] }];
      },
    },
    cacheTtlMs: 60000, staleTtlMs: 300000, failureRetryMs: 20,
  });
  await cat.refresh({ force: true });
  mode = 'fail';
  const staleSnap = await cat.refresh({ force: true });
  assert.equal(staleSnap.sources[0].stale, true);
  mode = 'ok';
  await sleep(60);
  const staleReturn = await cat.refresh();
  assert.equal(staleReturn.sources[0].stale, true, 'stale-while-revalidate 立即返回旧快照');
  await sleep(120);
  const freshSnap = await cat.refresh();
  assert.equal(freshSnap.sources[0].stale, false, '后台刷新后应恢复新鲜');
  assert.equal(freshSnap.sources[0].models[0].rawId, 'm2');
  assert.ok(calls >= 3);
});

// ============================================================ B6

test('B6 已销毁响应：sendJson 不写头不抛错；官方转发写头前检查 destroyed', async () => {
  const fakeRes = {
    destroyed: true, writableEnded: false, headersSent: false,
    writeHead() { throw new Error('writeHead should not be called'); },
    end() { throw new Error('end should not be called'); },
  };
  assert.doesNotThrow(() => sendJson(fakeRes, 500, { error: 'x' }));

  const dir = tmpDir('r10b6-');
  try {
    const m = newOfficial(dir);
    const logCtx = { status: 0 };
    await m._forwardPassthrough({
      req: {}, res: fakeRes,
      upstream: { ok: true, status: 200, headers: new Headers(), body: null },
      ac: new AbortController(), logCtx, armIdle: null, timeoutInfo: {},
    });
    assert.equal(logCtx.status, 499);
    const logCtx2 = { status: 0 };
    await m._forwardTranslatedAnthropicChat({
      req: {}, res: fakeRes,
      upstream: { ok: true, status: 200, headers: new Headers(), body: null },
      ac: new AbortController(), body: {}, model: 'm', provider: { id: 'p' }, logCtx: logCtx2, armIdle: null, timeoutInfo: {},
    });
    assert.equal(logCtx2.status, 499);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('B6 客户端中途断开面板 HTML 响应：代理安全收尾不抛错', async () => {
  const mock = http.createServer((req, res) => {
    res.on('error', () => {});
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.write('<html><body>');
    setTimeout(() => { try { res.end('</body></html>'); } catch {} }, 250);
  });
  const kport = await listen(mock);
  let proxyDone = false;
  let gwPort = 0;
  const gw = http.createServer((req, res) => {
    proxyAdminPanel({
      req, res, spec: { id: 'k', name: 'K', port: kport }, upstreamPath: '/', query: '',
      internalKey: 'internal-test-key', gatewayHost: `127.0.0.1:${gwPort}`, gatewayPort: gwPort,
    }).then(() => { proxyDone = true; });
  });
  await new Promise((r) => gw.listen(0, '127.0.0.1', r));
  gwPort = gw.address().port;
  try {
    const req = http.request({ host: '127.0.0.1', port: gwPort, path: '/admin/k/', method: 'GET' });
    req.on('error', () => {});
    req.end();
    await sleep(60);
    req.destroy();
    await sleep(400);
    assert.equal(proxyDone, true, '客户端断开后代理 Promise 必须收尾');
  } finally {
    gw.closeAllConnections?.();
    mock.closeAllConnections?.();
    await new Promise((r) => gw.close(r));
    await new Promise((r) => mock.close(r));
  }
});

// ============================================================ B7

test('B7 登录与管理接口读取请求体超时返回 408，不永久挂起', async () => {
  const config = { gateway: { host: '127.0.0.1', port: 0 }, security: { bodyReadTimeoutMs: 150 }, kernels: [] };
  const manager = {
    byId: new Map(),
    snapshot() { return { kernels: [] }; },
    getLogs() { return []; },
  };
  const adminAuth = { verify: () => ({ ok: true }), verifyCsrf: () => true };
  const official = { getPublicState: () => ({ providers: [] }), listPresets: () => ({ presets: [] }) };
  const gw = new Gateway({
    root: ROOT, config, secrets: { gatewayApiKey: 'sk-local' },
    adminAuth, manager, official, catalog: null,
  });
  gw.log = () => {};
  const srv = http.createServer((req, res) => { gw.handle(req, res); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  gw.port = srv.address().port;
  try {
    const login = await partialPost(gw.port, '/api/gateway/login', {
      'content-type': 'application/json', 'content-length': '100',
    }, '{"password":"');
    assert.equal(login.status, 408, `登录接口应 408，实际 ${login.status} ${login.body || ''}`);

    const officialPost = await partialPost(gw.port, '/api/gateway/official/providers', {
      'content-type': 'application/json', 'content-length': '100',
    }, '{"name":');
    assert.equal(officialPost.status, 408, `官方服务商接口应 408，实际 ${officialPost.status} ${officialPost.body || ''}`);
    const parsed = JSON.parse(officialPost.body);
    assert.equal(parsed.error.code, 'BODY_READ_TIMEOUT');
  } finally {
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
  }
});

// ============================================================ B8

class ToggleHealthManager extends KernelManager {
  constructor(root) {
    super({
      root,
      kernels: [{ id: 'k1', name: 'K1', kind: 'python', port: 19941 }],
      secrets: { workerKeys: { k1: 'k' } },
      options: { kernelStartTimeoutMs: 3000 },
    });
    this.healthMode = 'ok';
    this.flakyLeft = 0;
  }
  async cleanupOrphans() {}
  async isPortOpen() { return false; }
  async checkHealth() {
    if (this.healthMode === 'flaky') {
      if (this.flakyLeft > 0) { this.flakyLeft -= 1; return false; }
      return true;
    }
    return this.healthMode === 'ok';
  }
  buildCommand() {
    return { command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], env: process.env, cwd: this.root };
  }
}

test('B8 运行中内核健康检查瞬时失败：不杀进程重启，轮询等待恢复', async () => {
  const dir = tmpDir('r10b8-');
  const m = new ToggleHealthManager(dir);
  try {
    await m.startAll();
    const before = m.snapshot().kernels[0];
    assert.equal(before.status, 'running');
    m.healthMode = 'flaky';
    m.flakyLeft = 2;
    const spec = await m.waitReady('k1', { timeoutMs: 3000 });
    assert.equal(spec.id, 'k1');
    const after = m.snapshot().kernels[0];
    assert.equal(after.status, 'running');
    assert.equal(after.pid, before.pid, '健康检查瞬时失败不能杀掉并重启运行中的内核');
  } finally {
    try { await m.stopAll(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================ B9

test('B9 内核子进程不继承网关 API Key / 管理密码', () => {
  const dir = tmpDir('r10b9-');
  const saved = {
    AIGW_API_KEY: process.env.AIGW_API_KEY,
    AIGW_ADMIN_PASSWORD: process.env.AIGW_ADMIN_PASSWORD,
    AIGW_KERNEL_API_KEY: process.env.AIGW_KERNEL_API_KEY,
  };
  process.env.AIGW_API_KEY = 'sk-gw-secret';
  process.env.AIGW_ADMIN_PASSWORD = 'admin-secret';
  process.env.AIGW_KERNEL_API_KEY = 'leak-from-parent';
  try {
    const m = new KernelManager({
      root: dir,
      kernels: [{ id: 'k1', name: 'K1', kind: 'python', appDir: 'app', dataDir: 'data', port: 19942 }],
      secrets: { workerKeys: { k1: 'kernel-key-1' } },
      options: {},
    });
    const cmd = m.buildCommand(m.byId.get('k1'));
    assert.equal(cmd.env.AIGW_API_KEY, undefined);
    assert.equal(cmd.env.AIGW_ADMIN_PASSWORD, undefined);
    assert.equal(cmd.env.AIGW_KERNEL_API_KEY, 'kernel-key-1');
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================ B10

test('B10 内核模型清单超过 4MB 时按字节中止读取，不先整包读入内存', async () => {
  const big = 'x'.repeat(4 * 1024 * 1024 + 64);
  const mock = http.createServer((req, res) => {
    res.on('error', () => {});
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(big)) });
    res.end(big);
  });
  const port = await listen(mock);
  const dir = tmpDir('r10b10-');
  try {
    const m = new KernelManager({
      root: dir,
      kernels: [{ id: 'k1', name: 'K1', kind: 'python', port }],
      secrets: { workerKeys: { k1: 'k' } },
      options: {},
    });
    await assert.rejects(
      () => m._fetchRunningModels({ id: 'k1', name: 'K1', port }, 3000),
      /模型清单响应过大/,
    );
  } finally {
    mock.closeAllConnections?.();
    await new Promise((r) => mock.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================ B11

test('B11 损坏的 official.json 告警会通过日志输出', () => {
  const dir = tmpDir('r10b11-');
  try {
    const stateFile = path.join(dir, 'official.json');
    fs.writeFileSync(stateFile, '{ broken');
    const logs = [];
    const m = new OfficialManager({ root: dir, secretsFile: path.join(dir, 'secrets.json'), stateFile });
    m.setLog((level, message) => logs.push([level, message]));
    assert.ok(logs.some(([level, msg]) => level === 'WARN' && /损坏/.test(msg)), JSON.stringify(logs));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================ B13

test('B13 stop.mjs 清理失效锁；对存活非网关进程不误杀、不删锁', async () => {
  const dir = tmpDir('r10b13-');
  const script = path.join(ROOT, 'scripts', 'stop.mjs');
  try {
    const staleLock = path.join(dir, 'stale.lock');
    fs.writeFileSync(staleLock, JSON.stringify({ pid: 999999, port: 1 }));
    const stale = spawnSync(process.execPath, [script, staleLock], { encoding: 'utf8', timeout: 15000 });
    assert.equal(stale.status, 0, stale.stderr);
    assert.ok(/未在运行/.test(stale.stdout), stale.stdout);
    assert.equal(fs.existsSync(staleLock), false, '失效锁应被清理');

    const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
    try {
      await sleep(200);
      const liveLock = path.join(dir, 'live.lock');
      fs.writeFileSync(liveLock, JSON.stringify({ pid: child.pid, port: 1 }));
      const live = spawnSync(process.execPath, [script, liveLock], { encoding: 'utf8', timeout: 15000 });
      assert.equal(live.status, 1, `非网关进程必须中止，stdout=${live.stdout} stderr=${live.stderr}`);
      assert.equal(fs.existsSync(liveLock), true, '核验失败时不能删锁');
      let alive = true;
      try { process.kill(child.pid, 0); } catch { alive = false; }
      assert.equal(alive, true, '不能结束非网关进程');
    } finally {
      try { child.kill(); } catch {}
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
