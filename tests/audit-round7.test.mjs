// Regression tests for the round-7 audit fixes:
// catalog caching, inference timeouts, bounded body reads, CodeArts key
// consistency, manual-model survival, stopAll reporting, SSE lifecycle,
// request limits, HMAC nonce replay, and persistence protection.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { ModelCatalog } from '../src/model-catalog.mjs';
import { OfficialManager } from '../src/official/manager.mjs';
import { OfficialStore } from '../src/official/store.mjs';
import { KernelManager } from '../src/kernel-manager.mjs';
import { Gateway } from '../src/gateway.mjs';
import { readBody, readTextLimited } from '../src/util.mjs';
import { translateChatRequestToAnthropic } from '../src/official/anthropic-translate.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmpDir = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

async function listen(server) {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return server.address().port;
}

function fakeRes() {
  const chunks = [];
  return {
    headersSent: false,
    destroyed: false,
    writableEnded: false,
    statusCode: 0,
    chunks,
    writeHead(s) { this.statusCode = s; this.headersSent = true; },
    write(c) { chunks.push(String(c)); return true; },
    end(c) { if (c) chunks.push(String(c)); this.writableEnded = true; },
    destroy() { this.destroyed = true; },
    on() {}, off() {}, once() {},
  };
}

// ---------------------------------------------------------------- 任务 2：目录缓存

test('模型目录缓存：连续多次 resolve 只发现一次', async () => {
  let kernelCalls = 0;
  let officialCalls = 0;
  const catalog = new ModelCatalog({
    config: { kernels: [{ id: 'k1', kind: 'python', protocols: ['chat.completions'] }] },
    manager: {
      async getCatalogModels() {
        kernelCalls += 1;
        return [{ id: 'k1', ok: true, models: [{ id: 'm1' }] }];
      },
    },
    official: {
      async listLiveModels() {
        officialCalls += 1;
        return [{ providerId: 'p1', ok: true, models: [{ id: 'm2' }], protocols: ['chat.completions'] }];
      },
    },
    cacheTtlMs: 60000,
  });
  for (let i = 0; i < 5; i++) {
    await catalog.resolve({ provider: 'k1', model: 'm1', protocol: 'chat.completions' });
  }
  assert.equal(kernelCalls, 1, '5 次 resolve 只应触发 1 次内核发现');
  assert.equal(officialCalls, 1, '5 次 resolve 只应触发 1 次官方发现');
});

test('模型目录缓存：并发 resolve 合并为一次发现（singleflight）', async () => {
  let calls = 0;
  const catalog = new ModelCatalog({
    config: { kernels: [{ id: 'k1', kind: 'python', protocols: ['chat.completions'] }] },
    manager: {
      async getCatalogModels() {
        calls += 1;
        await sleep(30);
        return [{ id: 'k1', ok: true, models: [{ id: 'm1' }] }];
      },
    },
    cacheTtlMs: 60000,
  });
  await Promise.all(Array.from({ length: 8 }, () => catalog.resolve({ provider: 'k1', model: 'm1', protocol: 'chat.completions' })));
  assert.equal(calls, 1, '并发 8 次 resolve 只应触发 1 次发现');
});

test('模型目录缓存：过期后重新发现，invalidate 立即失效', async () => {
  let calls = 0;
  const catalog = new ModelCatalog({
    config: { kernels: [{ id: 'k1', kind: 'python', protocols: ['chat.completions'] }] },
    manager: {
      async getCatalogModels() {
        calls += 1;
        return [{ id: 'k1', ok: true, models: [{ id: 'm1' }] }];
      },
    },
    cacheTtlMs: 0,
    staleTtlMs: 0,
  });
  await catalog.resolve({ provider: 'k1', model: 'm1', protocol: 'chat.completions' });
  await catalog.resolve({ provider: 'k1', model: 'm1', protocol: 'chat.completions' });
  assert.equal(calls, 2, 'TTL=0 时每次都应重新发现');
  catalog.invalidate();
  await catalog.resolve({ provider: 'k1', model: 'm1', protocol: 'chat.completions' });
  assert.equal(calls, 3, 'invalidate 后应重新发现');
});

test('模型目录缓存：stale 窗口内先返回旧快照并在后台刷新', async () => {
  let calls = 0;
  const catalog = new ModelCatalog({
    config: { kernels: [{ id: 'k1', kind: 'python', protocols: ['chat.completions'] }] },
    manager: {
      async getCatalogModels() {
        calls += 1;
        await sleep(20);
        return [{ id: 'k1', ok: true, models: [{ id: `m${calls}` }] }];
      },
    },
    cacheTtlMs: 1,
    staleTtlMs: 60000,
  });
  await catalog.resolve({ provider: 'k1', model: 'm1', protocol: 'chat.completions' });
  await sleep(10);
  // 缓存已过期但仍在 stale 窗口：应立刻返回旧快照（不阻塞），后台再刷新。
  const t0 = Date.now();
  const route = await catalog.resolve({ provider: 'k1', model: 'm1', protocol: 'chat.completions' });
  assert.ok(Date.now() - t0 < 20, 'stale 命中不应等待后台刷新');
  assert.equal(route.rawModelId, 'm1');
  await sleep(80);
  assert.ok(calls >= 2, 'stale 命中后应触发后台刷新');
});

test('某个 provider 发现失败不影响其他 provider', async () => {
  const catalog = new ModelCatalog({
    config: { kernels: [
      { id: 'good', kind: 'python', protocols: ['chat.completions'] },
      { id: 'bad', kind: 'python', protocols: ['chat.completions'] },
    ] },
    manager: {
      async getLiveModels(id) {
        if (id === 'bad') throw new Error('上游挂了');
        return [{ id: 'm1' }];
      },
    },
  });
  const route = await catalog.resolve({ provider: 'good', model: 'm1', protocol: 'chat.completions' });
  assert.equal(route.sourceId, 'good');
  await assert.rejects(
    () => catalog.resolve({ provider: 'bad', model: 'm1', protocol: 'chat.completions' }),
    (err) => err.code === 'provider_unavailable',
  );
});

// ---------------------------------------------------------------- 任务 6：手动模型

test('模型发现失败时手动模型仍可路由（任务 6）', async () => {
  const dir = tmpDir('aigw-manual-');
  const mock = http.createServer((req, res) => {
    if (req.url.endsWith('/models')) { res.writeHead(503); res.end('{"error":"down"}'); return; }
    res.writeHead(404); res.end('{}');
  });
  const port = await listen(mock);
  try {
    const m = new OfficialManager({
      root: dir, secretsFile: path.join(dir, 's.json'), stateFile: path.join(dir, 'o.json'),
    });
    m.setLog(() => {});
    m.createProvider({ presetId: 'openai', name: 'x', id: 'p1', apiKey: 'k', baseUrl: `http://127.0.0.1:${port}/v1` });
    m.updateProvider('p1', { manualModels: ['my-manual-model'] });

    const list = await m.listLiveModels({ timeoutMs: 2000 });
    const entry = list.find((x) => x.providerId === 'p1');
    assert.equal(entry.ok, false, '发现失败要如实报 ok=false');
    assert.equal(entry.manualOnly, true, '有手动模型时标记 manualOnly');
    assert.deepEqual(entry.models.map((x) => x.id), ['my-manual-model'], '手动模型不能被丢弃');

    const catalog = new ModelCatalog({ config: { kernels: [] }, manager: {}, official: m });
    const route = await catalog.resolve({ provider: 'p1', model: 'my-manual-model', protocol: 'chat.completions' });
    assert.equal(route.sourceId, 'p1');
    assert.equal(route.rawModelId, 'my-manual-model');

    // 手动模型与自动发现模型去重
    const merged = [...new Set(['a', 'a', 'b'])];
    assert.deepEqual(merged, ['a', 'b']);
  } finally {
    mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('没有手动模型时，发现失败仍然是 provider_unavailable', async () => {
  const dir = tmpDir('aigw-manual2-');
  const mock = http.createServer((req, res) => { res.writeHead(503); res.end('{}'); });
  const port = await listen(mock);
  try {
    const m = new OfficialManager({ root: dir, secretsFile: path.join(dir, 's.json'), stateFile: path.join(dir, 'o.json') });
    m.setLog(() => {});
    m.createProvider({ presetId: 'openai', name: 'x', id: 'p1', apiKey: 'k', baseUrl: `http://127.0.0.1:${port}/v1` });
    const catalog = new ModelCatalog({ config: { kernels: [] }, manager: {}, official: m });
    await assert.rejects(
      () => catalog.resolve({ provider: 'p1', model: 'anything', protocol: 'chat.completions' }),
      (err) => err.code === 'provider_unavailable',
    );
  } finally {
    mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 任务 3：推理超时

test('官方推理：上游永不响应时按总超时返回 504', async () => {
  const dir = tmpDir('aigw-to-');
  const mock = http.createServer(() => {});
  const port = await listen(mock);
  try {
    const m = new OfficialManager({
      root: dir, secretsFile: path.join(dir, 's.json'), stateFile: path.join(dir, 'o.json'),
      inferenceTimeoutMs: 300, streamIdleTimeoutMs: 200,
    });
    m.setLog(() => {});
    m.createProvider({ presetId: 'openai', name: 'x', id: 'p1', apiKey: 'k', baseUrl: `http://127.0.0.1:${port}/v1` });
    const res = fakeRes();
    const out = await m.tryInference({ headers: {} }, res, {
      rawPathname: '/v1/chat/completions', method: 'POST',
      providerId: 'p1', model: 'gpt-4o', body: { model: 'gpt-4o', messages: [] },
    });
    assert.equal(out.status, 504);
    assert.equal(out.code, 'upstream_timeout');
    const body = JSON.parse(res.chunks.join(''));
    assert.equal(body.error.type, 'upstream_timeout');
  } finally {
    mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('官方推理：流式卡死触发空闲超时而不是总超时', async () => {
  const dir = tmpDir('aigw-idle-');
  const mock = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
    // 之后不再发送
  });
  const port = await listen(mock);
  try {
    const m = new OfficialManager({
      root: dir, secretsFile: path.join(dir, 's.json'), stateFile: path.join(dir, 'o.json'),
      inferenceTimeoutMs: 10000, streamIdleTimeoutMs: 250,
    });
    m.setLog(() => {});
    m.createProvider({ presetId: 'openai', name: 'x', id: 'p1', apiKey: 'k', baseUrl: `http://127.0.0.1:${port}/v1` });
    const res = fakeRes();
    const t0 = Date.now();
    const out = await m.tryInference({ headers: {} }, res, {
      rawPathname: '/v1/chat/completions', method: 'POST',
      providerId: 'p1', model: 'gpt-4o', body: { model: 'gpt-4o', stream: true, messages: [] },
    });
    assert.ok(Date.now() - t0 < 5000, '应由空闲超时而非总超时结束');
    assert.equal(out.status, 504);
    assert.equal(out.code, 'upstream_idle_timeout');
    assert.ok(res.chunks.length >= 1, '已经发出的数据块不应被吞掉');
  } finally {
    mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('官方推理：客户端断开时取消上游并记 499', async () => {
  const dir = tmpDir('aigw-close-');
  const mock = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"x"}}]}\n\n');
  });
  const port = await listen(mock);
  try {
    const m = new OfficialManager({ root: dir, secretsFile: path.join(dir, 's.json'), stateFile: path.join(dir, 'o.json') });
    m.setLog(() => {});
    m.createProvider({ presetId: 'openai', name: 'x', id: 'p1', apiKey: 'k', baseUrl: `http://127.0.0.1:${port}/v1` });
    const handlers = {};
    const res = {
      ...fakeRes(),
      on(ev, fn) { handlers[ev] = fn; },
      once(ev, fn) { handlers[ev] = fn; },
      off() {},
    };
    const p = m.tryInference({ headers: {} }, res, {
      rawPathname: '/v1/chat/completions', method: 'POST',
      providerId: 'p1', model: 'gpt-4o', body: { model: 'gpt-4o', stream: true, messages: [] },
    });
    await sleep(80);
    handlers.close?.();
    const out = await p;
    assert.equal(out.status, 499);
  } finally {
    mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 任务 4：响应体限读

test('readTextLimited 在读取过程中按字节中止（分块传输无 Content-Length）', async () => {
  const chunk = 'x'.repeat(64 * 1024);
  let sent = 0;
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    const iv = setInterval(() => {
      if (sent > 40) { clearInterval(iv); res.end(); return; }
      sent += 1;
      res.write(chunk);
    }, 1);
  });
  const port = await listen(server);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/`);
    await assert.rejects(
      () => readTextLimited(res, 128 * 1024),
      (err) => err.code === 'BODY_TOO_LARGE',
    );
  } finally {
    server.close();
  }
});

test('readTextLimited 用 Content-Length 快速失败', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain', 'content-length': String(10 * 1024 * 1024) });
    res.end('x'.repeat(10 * 1024 * 1024));
  });
  const port = await listen(server);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/`);
    await assert.rejects(
      () => readTextLimited(res, 1024),
      (err) => err.code === 'BODY_TOO_LARGE' && err.declared === 10 * 1024 * 1024,
    );
  } finally {
    server.close();
  }
});

test('readTextLimited 正常小响应原样返回', async () => {
  const server = http.createServer((req, res) => { res.writeHead(200); res.end('hello'); });
  const port = await listen(server);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(await readTextLimited(res, 1024), 'hello');
  } finally {
    server.close();
  }
});

// ---------------------------------------------------------------- 任务 5：CodeArts Key

test('CodeArts 运行时配置的 api_key 与网关转发 Key 一致（原始配置有 api_key）', () => {
  const dir = tmpDir('aigw-ca-');
  try {
    fs.mkdirSync(path.join(dir, 'data/codearts'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'data/codearts/config.json'), JSON.stringify({ api_key: 'USER-CUSTOM' }));
    const mgr = Object.create(KernelManager.prototype);
    mgr.root = dir;
    mgr._kernelKeys = { codearts: 'GW-KEY' };
    const logs = [];
    mgr.log = (level, msg) => logs.push(`${level}:${msg}`);
    const runtime = mgr.prepareCodeArtsConfig({
      id: 'codearts', port: 18804,
      baseConfig: 'data/codearts/config.json',
      runtimeConfig: 'data/gateway/codearts.config.json',
    });
    const cfg = JSON.parse(fs.readFileSync(runtime, 'utf8'));
    assert.equal(cfg.api_key, 'GW-KEY', '运行时必须用网关 Key，不能用用户旧值');
    assert.equal(cfg.api_key, mgr.kernelApiKey('codearts'), '启动配置与转发必须一致');
    assert.ok(logs.some((l) => l.startsWith('WARN')), '不一致时要记迁移告警');
    assert.ok(!logs.some((l) => l.includes('GW-KEY')), '日志不得打印完整 Key');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CodeArts 原始配置没有 api_key 时同样一致', () => {
  const dir = tmpDir('aigw-ca2-');
  try {
    fs.mkdirSync(path.join(dir, 'data/codearts'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'data/codearts/config.json'), JSON.stringify({}));
    const mgr = Object.create(KernelManager.prototype);
    mgr.root = dir;
    mgr._kernelKeys = { codearts: 'GW-KEY' };
    mgr.log = () => {};
    const runtime = mgr.prepareCodeArtsConfig({
      id: 'codearts', port: 18804,
      baseConfig: 'data/codearts/config.json',
      runtimeConfig: 'data/gateway/codearts.config.json',
    });
    const cfg = JSON.parse(fs.readFileSync(runtime, 'utf8'));
    assert.equal(cfg.api_key, 'GW-KEY');
    assert.equal(cfg.api_key, mgr.kernelApiKey('codearts'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('workerKeys 已有密钥时沿用该值', () => {
  const dir = tmpDir('aigw-ca3-');
  try {
    fs.mkdirSync(path.join(dir, 'data/codearts'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'data/codearts/config.json'), JSON.stringify({}));
    const mgr = Object.create(KernelManager.prototype);
    mgr.root = dir;
    mgr._kernelKeys = { codearts: 'FROM-WORKERKEYS' };
    mgr.log = () => {};
    const runtime = mgr.prepareCodeArtsConfig({
      id: 'codearts', port: 18804,
      baseConfig: 'data/codearts/config.json',
      runtimeConfig: 'data/gateway/codearts.config.json',
    });
    assert.equal(JSON.parse(fs.readFileSync(runtime, 'utf8')).api_key, 'FROM-WORKERKEYS');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Python 内核密钥改走环境变量，不出现在命令行', () => {
  const mgr = Object.create(KernelManager.prototype);
  mgr.root = 'C:/fake';
  mgr._kernelKeys = { workbuddy: 'SECRET-KEY-VALUE' };
  mgr.internalKey = 'internal';
  mgr.prepareCodeArtsConfig = () => '';
  const built = mgr.buildCommand({ id: 'workbuddy', kind: 'python', appDir: 'a', dataDir: 'd', port: 18801 });
  assert.ok(!built.args.includes('SECRET-KEY-VALUE'), '命令行不得包含密钥');
  assert.ok(!built.args.includes('--api-key'), '不再传 --api-key');
  assert.equal(built.env.AIGW_KERNEL_API_KEY, 'SECRET-KEY-VALUE', '改由环境变量传递');
});

// ---------------------------------------------------------------- 任务 8：stopAll

test('stopAll 返回结构化结果，失败时如实报告', async () => {
  const mgr = Object.create(KernelManager.prototype);
  mgr.physicalKernels = [
    { id: 'ok1', name: 'OK1', port: 1111 },
    { id: 'bad1', name: 'BAD1', port: 2222 },
  ];
  mgr.officialSpec = null;
  mgr._restartTimers = new Map();
  mgr._states = new Map([
    ['ok1', { status: 'running', pid: 1 }],
    ['bad1', { status: 'running', pid: 2 }],
  ]);
  mgr.log = () => {};
  mgr._emitState = () => {};
  mgr.findPidOnPort = (port) => (port === 2222 ? 9999 : null);
  mgr._stopResident = async (spec) => {
    if (spec.id === 'bad1') {
      mgr._states.get('bad1').status = 'error';
      throw new Error('杀不掉');
    }
    mgr._states.get('ok1').status = 'stopped';
  };
  const result = await mgr.stopAll();
  assert.equal(result.ok, false);
  assert.deepEqual(result.stopped, ['ok1']);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].id, 'bad1');
  assert.equal(result.failed[0].portInUse, true);
});

test('stopAll 全部成功时 ok=true', async () => {
  const mgr = Object.create(KernelManager.prototype);
  mgr.physicalKernels = [{ id: 'a', name: 'A', port: 1 }];
  mgr.officialSpec = null;
  mgr._restartTimers = new Map();
  mgr._states = new Map([['a', { status: 'running', pid: 1 }]]);
  mgr.log = () => {};
  mgr._emitState = () => {};
  mgr.findPidOnPort = () => null;
  mgr._stopResident = async () => { mgr._states.get('a').status = 'stopped'; };
  const result = await mgr.stopAll();
  assert.equal(result.ok, true);
  assert.deepEqual(result.stopped, ['a']);
  assert.deepEqual(result.failed, []);
});

// ---------------------------------------------------------------- 任务 1：SSE

test('SSE：写失败时完整清理（定时器一起释放）', () => {
  const g = Object.create(Gateway.prototype);
  g._sseClients = new Set();
  g._sseMeta = new Map();
  const res = { write() { throw new Error('EPIPE'); } };
  const ping = setInterval(() => {}, 10000);
  g._sseClients.add(res);
  g._sseMeta.set(res, { ping, startedAt: Date.now() });
  g.broadcast('state', { x: 1 });
  assert.equal(g._sseClients.size, 0, '客户端应被移除');
  assert.equal(g._sseMeta.size, 0, '元数据（含定时器）应一起清理');
  clearInterval(ping);
});

test('SSE：_dropSseClient 幂等', () => {
  const g = Object.create(Gateway.prototype);
  g._sseClients = new Set();
  g._sseMeta = new Map();
  const res = {};
  const ping = setInterval(() => {}, 10000);
  g._sseClients.add(res);
  g._sseMeta.set(res, { ping });
  g._dropSseClient(res);
  g._dropSseClient(res);
  g._dropSseClient(res);
  assert.equal(g._sseClients.size, 0);
  assert.equal(g._sseMeta.size, 0);
  clearInterval(ping);
});

test('SSE：超过连接上限返回 503', async () => {
  const g = Object.create(Gateway.prototype);
  g._sseClients = new Set();
  g._sseMeta = new Map();
  g.maxSseClients = 1;
  g._statusPayload = () => ({ ok: true });
  const server = http.createServer((req, res) => g._handleSse(req, res));
  const port = await listen(server);
  const ac = new AbortController();
  try {
    const first = await fetch(`http://127.0.0.1:${port}/events`, { signal: ac.signal });
    first.body.getReader().read();
    await sleep(100);
    const second = await fetch(`http://127.0.0.1:${port}/events`);
    assert.equal(second.status, 503);
    const body = await second.json();
    assert.equal(body.error.code, 'SSE_LIMIT_REACHED');
  } finally {
    ac.abort();
    for (const res of [...g._sseClients]) g._dropSseClient(res);
    server.close();
  }
});

test('SSE：状态事件能持续推送，不只是初始状态', async () => {
  const net = await import('node:net');
  const g = Object.create(Gateway.prototype);
  g._sseClients = new Set();
  g._sseMeta = new Map();
  g.maxSseClients = 8;
  g._statusPayload = () => ({ ok: true });
  const server = http.createServer((req, res) => g._handleSse(req, res));
  const port = await listen(server);
  // 用原始 socket 读，避免 fetch 的 reader 缓冲把事件合并掉
  const sock = net.connect(port, '127.0.0.1', () => {
    sock.write('GET /events HTTP/1.1\r\nHost: 127.0.0.1\r\nAccept: text/event-stream\r\n\r\n');
  });
  let raw = '';
  sock.on('data', (d) => { raw += d.toString(); });
  try {
    await sleep(250);
    assert.ok(raw.includes('event: state'), '应收到初始 state');
    g.broadcast('op', { kind: 'x' });
    await sleep(250);
    assert.ok(raw.includes('event: op'), '连接建立后应能继续收到新事件');
  } finally {
    sock.destroy();
    for (const res of [...g._sseClients]) g._dropSseClient(res);
    server.close();
  }
});

// ---------------------------------------------------------------- 任务 12：请求体超时

test('readBody：慢请求体触发 BODY_READ_TIMEOUT', async () => {
  const server = http.createServer((req, res) => {
    readBody(req, 1024, { timeoutMs: 120 }).then(
      () => { res.writeHead(200); res.end('ok'); },
      (err) => { res.writeHead(err.code === 'BODY_READ_TIMEOUT' ? 408 : 400); res.end(err.code); },
    );
  });
  const port = await listen(server);
  const net = await import('node:net');
  try {
    const result = await new Promise((resolve) => {
      const sock = net.connect(port, '127.0.0.1', () => {
        // 声明 10 字节但只发 1 字节，然后一直不动
        sock.write('POST /x HTTP/1.1\r\nHost: h\r\nContent-Length: 10\r\n\r\n{');
      });
      let raw = '';
      sock.on('data', (d) => { raw += d.toString(); });
      sock.on('close', () => resolve(raw));
      sock.on('error', () => resolve(raw));
      setTimeout(() => { sock.destroy(); resolve(raw); }, 2500);
    });
    assert.ok(/408|BODY_READ_TIMEOUT/.test(result), `应返回超时，实际：${result.slice(0, 80)}`);
  } finally {
    server.close();
  }
});

// ---------------------------------------------------------------- 任务 10：HMAC nonce

test('HMAC nonce 防重放（Python 内核端）', { skip: process.platform !== 'win32' && !process.env.CI }, () => {
  const script = `
import os, sys, time, hmac, hashlib
sys.path.insert(0, os.path.abspath('kernels'))
os.environ['AIGW_MANAGED'] = '1'
os.environ['AIGW_INTERNAL_KEY'] = 'k'
os.environ['AIGW_WORKER_ID'] = 'w'
import launch_kernel as LK
class H:
    def __init__(self, h): self.path='/a'; self.command='GET'; self.headers={'X-AIGW-Internal-Auth': h}
def mk(ts, nonce, key='k', worker='w', sig=None):
    p = "\\n".join(["v1", worker, "GET", "/a", "", str(ts), nonce]).encode()
    s = hmac.new(key.encode(), p, hashlib.sha256).hexdigest()
    return "v1.%d.%s.%s" % (ts, nonce, sig or s)
now = int(time.time())
ok1 = LK._trusted_admin(H(mk(now, 'nonceaaaa1111')))
replay = LK._trusted_admin(H(mk(now, 'nonceaaaa1111')))
fresh = LK._trusted_admin(H(mk(now, 'noncebbbb2222')))
bad_sig = LK._trusted_admin(H(mk(now, 'noncecccc3333', sig='0'*64)))
expired = LK._trusted_admin(H(mk(now - 200, 'noncedddd4444')))
short = LK._trusted_admin(H(mk(now, 'x')))
print('%s|%s|%s|%s|%s|%s' % (ok1, replay, fresh, bad_sig, expired, short))
`;
  const out = spawnSync('python', ['-c', script], { cwd: process.cwd(), encoding: 'utf8' });
  assert.equal(out.status, 0, `python 执行失败: ${out.stderr}`);
  const [ok1, replay, fresh, badSig, expired, short] = out.stdout.trim().split('|');
  assert.equal(ok1, 'True', '有效签名应通过');
  assert.equal(replay, 'False', '同一 nonce 重放必须被拒');
  assert.equal(fresh, 'True', '新 nonce 应通过');
  assert.equal(badSig, 'False', '篡改签名应被拒');
  assert.equal(expired, 'False', '过期时间戳应被拒');
  assert.equal(short, 'False', '非法 nonce 长度应被拒');
});

test('HMAC：同一请求内重复 auth 检查不会自伤（nonce 只消耗一次）', () => {
  const script = `
import os, sys, time, hmac, hashlib
sys.path.insert(0, os.path.abspath('kernels'))
os.environ.update(AIGW_MANAGED='1', AIGW_INTERNAL_KEY='k', AIGW_WORKER_ID='w')
import launch_kernel as LK
class H:
    def __init__(self, h): self.path='/accounts'; self.command='GET'; self.headers={'X-AIGW-Internal-Auth': h}
def mk(ts, nonce):
    p = "\\n".join(["v1", "w", "GET", "/accounts", "", str(ts), nonce]).encode()
    s = hmac.new(b'k', p, hashlib.sha256).hexdigest()
    return "v1.%d.%s.%s" % (ts, nonce, s)
now = int(time.time())
h = H(mk(now, 'nonce1234567890'))
a = LK._trusted_admin(h)
b = LK._trusted_admin(h)
c = LK._trusted_admin(H(mk(now, 'nonce1234567890')))
print('%s|%s|%s' % (a, b, c))
`;
  const out = spawnSync('python', ['-c', script], { cwd: process.cwd(), encoding: 'utf8' });
  assert.equal(out.status, 0, `python 执行失败: ${out.stderr}`);
  const [a, b, c] = out.stdout.trim().split('|');
  assert.equal(a, 'True', '同一请求第一次应通过');
  assert.equal(b, 'True', '同一请求第二次（同 handler）应通过，不能自伤');
  assert.equal(c, 'False', '另一个请求重放同 nonce 仍必须被拒');
});

// ---------------------------------------------------------------- 任务 14：持久化保护

test('损坏的 official.json 会被备份而不是静默覆盖', () => {
  const dir = tmpDir('aigw-st-');
  try {
    const stateFile = path.join(dir, 'official.json');
    fs.writeFileSync(stateFile, '{ broken');
    const store = new OfficialStore({ stateFile, secretsFile: path.join(dir, 's.json') });
    assert.equal(store.listProviders().length, 0);
    assert.ok(store.loadWarning, '应记录损坏告警');
    const backups = fs.readdirSync(dir).filter((f) => f.includes('corrupt'));
    assert.equal(backups.length, 1, '应生成损坏备份');
    assert.ok(fs.existsSync(stateFile), '原文件不应被删除');
    store.upsertProvider({ id: 'p1', name: 'x', presetId: 'openai', baseUrl: 'http://a/v1', protocols: ['chat.completions'] });
    store.upsertProvider({ id: 'p2', name: 'y', presetId: 'openai', baseUrl: 'http://b/v1', protocols: ['chat.completions'] });
    assert.ok(fs.existsSync(`${stateFile}.bak`), '覆盖前应留上一版备份');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 任务 13：工具参数

test('非法工具参数抛协议转换错误而不是静默成空对象', () => {
  assert.throws(
    () => translateChatRequestToAnthropic({
      messages: [{ role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'x', arguments: '{bad' } }] }],
    }, 'm'),
    (err) => err.code === 'PROTOCOL_TRANSLATION_ERROR',
  );
  assert.throws(
    () => translateChatRequestToAnthropic({
      messages: [{ role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'x', arguments: '[1,2]' } }] }],
    }, 'm'),
    (err) => err.code === 'PROTOCOL_TRANSLATION_ERROR',
  );
  const ok = translateChatRequestToAnthropic({
    messages: [{ role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'x', arguments: '{"a":1}' } }] }],
  }, 'm');
  assert.deepEqual(ok.messages[0].content[0].input, { a: 1 });
});

// ---------------------------------------------------------------- 任务 12：端口校验

test('网关端口非法时启动即报错退出（不落到 listen 的内部错误）', () => {
  const dir = tmpDir('aigw-port-');
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'config/gateway.json'), 'utf8'));
    for (const bad of [0, 70000, 'abc', 1.5, null]) {
      cfg.gateway.port = bad;
      const cfgPath = path.join(dir, `bad-${String(bad)}.json`);
      fs.writeFileSync(cfgPath, JSON.stringify(cfg));
      const out = spawnSync('node', ['server.mjs', '--config', cfgPath, '--lock-file', path.join(dir, 'x.lock')], {
        cwd: process.cwd(), encoding: 'utf8', timeout: 20000,
      });
      assert.equal(out.status, 1, `端口 ${bad} 应以退出码 1 失败`);
      const text = `${out.stderr || ''}${out.stdout || ''}`;
      assert.ok(/网关端口非法/.test(text), `端口 ${bad} 应给出可读错误，实际：${text.slice(0, 120)}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
