// Round 8 regression tests: runtime bugs verified on 6f4ce95.
//
// 全部用真实 HTTP Mock Server + 真实 HTTP 客户端断言「客户端实际收到的
// 状态码 / SSE 数据 / 连接结束方式」，不只检查函数返回值。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { ModelCatalog } from '../src/model-catalog.mjs';
import { OfficialManager } from '../src/official/manager.mjs';
import { KernelManager } from '../src/kernel-manager.mjs';
import { forwardKernelJson } from '../src/proxy.mjs';
import { readTextLimited } from '../src/util.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmpDir = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const listen = async (s) => { await new Promise((r) => s.listen(0, '127.0.0.1', r)); return s.address().port; };

// 读完整响应（含被中断的情况）
async function readAll(res) {
  let body = '';
  let error = null;
  try {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      body += dec.decode(value, { stream: true });
    }
  } catch (err) {
    error = err;
  }
  return { body, error };
}

function newOfficial(root, extra = {}) {
  const m = new OfficialManager({
    root, secretsFile: path.join(root, 's.json'), stateFile: path.join(root, 'o.json'), ...extra,
  });
  m.setLog(() => {});
  return m;
}

// ============================================================ P1 内核推理超时

test('P1 内核永不返回响应头：按 header 超时返回 504，客户端实际收到 504', async () => {
  const mock = http.createServer(() => {});
  const kport = await listen(mock);
  const gw = http.createServer(async (req, res) => {
    const out = await forwardKernelJson({
      req, res, spec: { id: 'k1', port: kport }, kernelKey: 'k',
      upstreamPath: '/v1/chat/completions', query: '', method: 'POST', body: { model: 'm' },
      headerTimeoutMs: 300, totalTimeoutMs: 60000, streamIdleTimeoutMs: 60000,
    });
    if (!out.handled) {
      res.writeHead(out.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: out.message, code: out.code } }));
    }
  });
  const gport = await listen(gw);
  try {
    const t0 = Date.now();
    const res = await fetch(`http://127.0.0.1:${gport}/v1/chat/completions`, { method: 'POST', body: '{}' });
    const { body } = await readAll(res);
    assert.equal(res.status, 504, '客户端必须真的收到 504');
    assert.ok(Date.now() - t0 < 3000, '应在 header 超时附近返回');
    const j = JSON.parse(body);
    assert.equal(j.error.code, 'kernel_header_timeout');
  } finally {
    mock.close(); gw.close();
  }
});

test('P1 内核流式输出后卡住：客户端收到 SSE error 事件，不是静默截断', async () => {
  const mock = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
  });
  const kport = await listen(mock);
  const gw = http.createServer(async (req, res) => {
    await forwardKernelJson({
      req, res, spec: { id: 'k1', port: kport }, kernelKey: 'k',
      upstreamPath: '/v1/chat/completions', query: '', method: 'POST', body: { model: 'm' },
      headerTimeoutMs: 5000, totalTimeoutMs: 60000, streamIdleTimeoutMs: 300,
    });
  });
  const gport = await listen(gw);
  try {
    const res = await fetch(`http://127.0.0.1:${gport}/v1/chat/completions`, { method: 'POST', body: '{}' });
    const { body } = await readAll(res);
    assert.equal(res.status, 200, '流已开始，状态码无法再改');
    assert.ok(body.includes('"content":"hi"'), '已发出的数据块不能丢');
    assert.match(body, /"error"/, '必须有明确的 SSE error 事件');
    assert.match(body, /kernel_stream_idle_timeout/);
    assert.match(body, /\[DONE\]/, '错误事件后要正常收尾');
  } finally {
    mock.close(); gw.close();
  }
});

test('P1 内核正常持续输出时不被空闲超时误杀', async () => {
  const mock = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    let i = 0;
    const iv = setInterval(() => {
      if (i++ >= 6) { clearInterval(iv); res.end('data: [DONE]\n\n'); return; }
      res.write(`data: {"choices":[{"delta":{"content":"${i}"}}]}\n\n`);
    }, 80);
  });
  const kport = await listen(mock);
  const gw = http.createServer(async (req, res) => {
    await forwardKernelJson({
      req, res, spec: { id: 'k1', port: kport }, kernelKey: 'k',
      upstreamPath: '/v1/chat/completions', query: '', method: 'POST', body: { model: 'm' },
      headerTimeoutMs: 5000, totalTimeoutMs: 30000, streamIdleTimeoutMs: 300,
    });
  });
  const gport = await listen(gw);
  try {
    const res = await fetch(`http://127.0.0.1:${gport}/v1/chat/completions`, { method: 'POST', body: '{}' });
    const { body } = await readAll(res);
    assert.ok(!body.includes('"error"'), `持续输出不应报错，实际：${body.slice(0, 200)}`);
    assert.match(body, /\[DONE\]/);
    const chunks = (body.match(/data: \{"choices"/g) || []).length;
    assert.equal(chunks, 6, '6 个数据块都要送到');
  } finally {
    mock.close(); gw.close();
  }
});

test('P1 客户端取消：上游连接被销毁，返回 499', async () => {
  let upstreamClosed = false;
  const mock = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[]}\n\n');
    res.on('close', () => { upstreamClosed = true; });
  });
  const kport = await listen(mock);
  let observed = null;
  const gw = http.createServer(async (req, res) => {
    observed = await forwardKernelJson({
      req, res, spec: { id: 'k1', port: kport }, kernelKey: 'k',
      upstreamPath: '/v1/chat/completions', query: '', method: 'POST', body: { model: 'm' },
      headerTimeoutMs: 5000, totalTimeoutMs: 30000, streamIdleTimeoutMs: 30000,
    });
  });
  const gport = await listen(gw);
  try {
    const ac = new AbortController();
    const res = await fetch(`http://127.0.0.1:${gport}/v1/chat/completions`, { method: 'POST', body: '{}', signal: ac.signal });
    res.body.getReader().read();
    await sleep(120);
    ac.abort();
    await sleep(400);
    assert.equal(observed?.status, 499, `客户端取消应记 499，实际 ${JSON.stringify(observed)}`);
    assert.ok(upstreamClosed, '客户端取消后必须销毁上游连接');
  } finally {
    mock.close(); gw.close();
  }
});

// ============================================================ P2 官方 SSE 超时

test('P2 官方 SSE 超时：客户端收到 error 事件而不是被截断的流', async () => {
  const dir = tmpDir('r8p2-');
  const mock = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
  });
  const mport = await listen(mock);
  const m = newOfficial(dir, { inferenceTimeoutMs: 20000, streamIdleTimeoutMs: 300 });
  m.createProvider({ presetId: 'openai', name: 'x', id: 'p1', apiKey: 'k', baseUrl: `http://127.0.0.1:${mport}/v1` });
  const gw = http.createServer(async (req, res) => {
    await m.tryInference(req, res, {
      rawPathname: '/v1/chat/completions', method: 'POST', providerId: 'p1', model: 'gpt-4o',
      body: { model: 'gpt-4o', stream: true, messages: [] },
    });
  });
  const gport = await listen(gw);
  try {
    const res = await fetch(`http://127.0.0.1:${gport}/v1/chat/completions`, { method: 'POST', body: '{}' });
    const { body } = await readAll(res);
    assert.equal(res.status, 200);
    assert.ok(body.includes('"content":"hi"'));
    assert.match(body, /"error"/, '必须有 SSE error 事件，不能静默截断');
    assert.match(body, /upstream_idle_timeout/);
  } finally {
    mock.close(); gw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P2 官方非流式已发头后超时：连接被中断，客户端识别为不完整', async () => {
  const dir = tmpDir('r8p2b-');
  const mock = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"partial":');   // 发一半就卡住
  });
  const mport = await listen(mock);
  const m = newOfficial(dir, { inferenceTimeoutMs: 400, streamIdleTimeoutMs: 400 });
  m.createProvider({ presetId: 'openai', name: 'x', id: 'p1', apiKey: 'k', baseUrl: `http://127.0.0.1:${mport}/v1` });
  const gw = http.createServer(async (req, res) => {
    await m.tryInference(req, res, {
      rawPathname: '/v1/chat/completions', method: 'POST', providerId: 'p1', model: 'gpt-4o',
      body: { model: 'gpt-4o', messages: [] },
    });
  });
  const gport = await listen(gw);
  try {
    const res = await fetch(`http://127.0.0.1:${gport}/v1/chat/completions`, { method: 'POST', body: '{}' });
    const { body, error } = await readAll(res);
    // 关键：不能伪装成完整的成功响应
    const looksComplete = !error && body.trim().startsWith('{') && body.trim().endsWith('}');
    assert.ok(!looksComplete, `不能伪装成完整 JSON，实际 body=${body.slice(0, 80)} error=${error?.message}`);
  } finally {
    mock.close(); gw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================ P3/P4 readErrorBody

test('P3 模型发现：HTTP 200 完整 JSON → 成功', async () => {
  const dir = tmpDir('r8p3a-');
  const mock = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"data":[{"id":"m1"},{"id":"m2"}]}');
  });
  const port = await listen(mock);
  try {
    const m = newOfficial(dir);
    m.createProvider({ presetId: 'openai', name: 'x', id: 'p1', apiKey: 'k', baseUrl: `http://127.0.0.1:${port}/v1` });
    const list = await m.listLiveModels({ timeoutMs: 3000 });
    const e = list.find((x) => x.providerId === 'p1');
    assert.equal(e.ok, true);
    assert.deepEqual(e.models.map((x) => x.id), ['m1', 'm2']);
  } finally {
    mock.close(); fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P3 模型发现：HTTP 200 但响应体只写一半 → 明确失败，不能当空目录', async () => {
  const dir = tmpDir('r8p3b-');
  const mock = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"data":[{"id":"m1"},');
  });
  const port = await listen(mock);
  try {
    const m = newOfficial(dir);
    m.createProvider({ presetId: 'openai', name: 'x', id: 'p1', apiKey: 'k', baseUrl: `http://127.0.0.1:${port}/v1` });
    const list = await m.listLiveModels({ timeoutMs: 500 });
    const e = list.find((x) => x.providerId === 'p1');
    assert.equal(e.ok, false, '残缺响应体必须报失败，不能 ok=true');
    assert.equal(e.code, 'MODEL_DISCOVERY_FAILED');
    assert.match(e.error, /未完整读取|BODY_READ/);
  } finally {
    mock.close(); fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P3 模型发现：HTTP 200 响应体超过 2MB → 明确失败', async () => {
  const dir = tmpDir('r8p3c-');
  const big = `{"data":[${Array.from({ length: 140000 }, (_, i) => `{"id":"model-${i}"}`).join(',')}]}`;
  const mock = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(big);
  });
  const port = await listen(mock);
  try {
    const m = newOfficial(dir);
    m.createProvider({ presetId: 'openai', name: 'x', id: 'p1', apiKey: 'k', baseUrl: `http://127.0.0.1:${port}/v1` });
    const list = await m.listLiveModels({ timeoutMs: 5000 });
    const e = list.find((x) => x.providerId === 'p1');
    assert.ok(big.length > 2 * 1024 * 1024, `测试数据要超过 2MB，实际 ${big.length}`);
    assert.equal(e.ok, false, '超过 2MB 的错误页要报失败');
  } finally {
    mock.close(); fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P3 模型发现：HTTP 503 正常错误 JSON → 失败但带上游信息', async () => {
  const dir = tmpDir('r8p3d-');
  const mock = http.createServer((req, res) => {
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end('{"error":{"message":"service unavailable"}}');
  });
  const port = await listen(mock);
  try {
    const m = newOfficial(dir);
    m.createProvider({ presetId: 'openai', name: 'x', id: 'p1', apiKey: 'k', baseUrl: `http://127.0.0.1:${port}/v1` });
    const list = await m.listLiveModels({ timeoutMs: 3000 });
    const e = list.find((x) => x.providerId === 'p1');
    assert.equal(e.ok, false);
    assert.match(e.error, /503/);
    assert.match(e.error, /service unavailable/);
  } finally {
    mock.close(); fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P3 模型发现：HTTP 503 且错误体读取中途中断 → 仍报 503，不被读取失败盖掉', async () => {
  const dir = tmpDir('r8p3e-');
  const mock = http.createServer((req, res) => {
    res.writeHead(503, { 'content-type': 'application/json' });
    res.write('{"error":{"message":"half');
  });
  const port = await listen(mock);
  try {
    const m = newOfficial(dir);
    m.createProvider({ presetId: 'openai', name: 'x', id: 'p1', apiKey: 'k', baseUrl: `http://127.0.0.1:${port}/v1` });
    const list = await m.listLiveModels({ timeoutMs: 500 });
    const e = list.find((x) => x.providerId === 'p1');
    assert.equal(e.ok, false);
    assert.match(e.error, /503/, '状态码结论不能被读取失败带走');
  } finally {
    mock.close(); fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P3 readTextLimited：读取中断抛错而不是返回空字符串', async () => {
  const mock = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"partial":');
  });
  const port = await listen(mock);
  try {
    const ac = new AbortController();
    const res = await fetch(`http://127.0.0.1:${port}/`, { signal: ac.signal });
    setTimeout(() => ac.abort(), 120);
    await assert.rejects(
      () => readTextLimited(res, 1024 * 1024),
      (err) => ['BODY_READ_ABORTED', 'BODY_READ_TIMEOUT', 'BODY_READ_FAILED'].includes(err.code),
    );
  } finally {
    mock.close();
  }
});

// ============================================================ P5 缓存失败覆盖

test('P5 provider 上游暂时失败：保留上一次成功目录，模型仍可路由', async () => {
  let mode = 'ok';
  const mock = http.createServer((req, res) => {
    if (req.url.endsWith('/models')) {
      if (mode === 'ok') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[{"id":"m1"},{"id":"m2"}]}'); }
      else { res.writeHead(503); res.end('{"error":"down"}'); }
      return;
    }
    res.writeHead(404); res.end('{}');
  });
  const port = await listen(mock);
  const dir = tmpDir('r8p5-');
  try {
    const m = newOfficial(dir);
    m.createProvider({ presetId: 'openai', name: 'x', id: 'p1', apiKey: 'k', baseUrl: `http://127.0.0.1:${port}/v1` });
    const cat = new ModelCatalog({ config: { kernels: [] }, manager: {}, official: m, cacheTtlMs: 0, staleTtlMs: 300000 });

    await cat.resolve({ provider: 'p1', model: 'm1', protocol: 'chat.completions' });

    mode = 'fail';
    const route = await cat.resolve({ provider: 'p1', model: 'm1', protocol: 'chat.completions' });
    assert.equal(route.sourceId, 'p1', '上游抖动时旧目录仍应可路由');

    const pub = await cat.listPublic();
    const ids = pub.data.map((x) => x.id).sort();
    assert.deepEqual(ids, ['m1', 'm2'], '/v1/models 仍应列出上次成功的模型');

    mode = 'ok';
    const snap = await cat.refresh({ force: true });
    const src = snap.sources.find((s) => s.sourceId === 'p1');
    assert.equal(src.ok, true);
    assert.equal(src.stale, false, '上游恢复后 stale 标记要清掉');
  } finally {
    mock.close(); fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P5 已删除的 provider 不保留旧目录', async () => {
  const dir = tmpDir('r8p5b-');
  const mock = http.createServer((req, res) => {
    if (req.url.endsWith('/models')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[{"id":"m1"}]}'); return; }
    res.writeHead(404); res.end('{}');
  });
  const port = await listen(mock);
  try {
    const m = newOfficial(dir);
    m.createProvider({ presetId: 'openai', name: 'x', id: 'p1', apiKey: 'k', baseUrl: `http://127.0.0.1:${port}/v1` });
    const cat = new ModelCatalog({ config: { kernels: [] }, manager: {}, official: m, cacheTtlMs: 0, staleTtlMs: 300000 });
    await cat.resolve({ provider: 'p1', model: 'm1', protocol: 'chat.completions' });
    assert.equal(cat._lastGood.size, 1);

    m.deleteProvider('p1');
    cat.invalidate();
    await cat.refresh({ force: true });
    assert.equal(cat._lastGood.size, 0, '删除后不能保留旧目录');
    const pub = await cat.listPublic();
    assert.equal(pub.data.length, 0);
  } finally {
    mock.close(); fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================ P6 invalidate 竞态

test('P6 慢刷新期间 invalidate：旧结果不能覆盖新状态', async () => {
  let calls = 0;
  const cat = new ModelCatalog({
    config: { kernels: [{ id: 'k1', kind: 'python', protocols: ['chat.completions'] }] },
    manager: {
      async getCatalogModels() {
        calls += 1;
        const n = calls;
        await sleep(120);
        return [{ id: 'k1', ok: true, models: [{ id: `gen${n}` }] }];
      },
    },
    cacheTtlMs: 60000,
  });
  const p1 = cat.refresh();
  await sleep(20);
  cat.invalidate();
  const p2 = cat.refresh();
  await Promise.all([p1, p2]);
  await sleep(250);
  const snap = await cat.refresh();
  assert.deepEqual(snap.sources[0].models.map((m) => m.rawId), ['gen2'], '最终必须是新版本的数据');
});

test('P6 新建 provider 后不出现陈旧 provider_not_found', async () => {
  const dir = tmpDir('r8p6-');
  const mock = http.createServer((req, res) => {
    if (req.url.endsWith('/models')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[{"id":"m1"}]}'); return; }
    res.writeHead(404); res.end('{}');
  });
  const port = await listen(mock);
  try {
    const m = newOfficial(dir);
    const cat = new ModelCatalog({ config: { kernels: [] }, manager: {}, official: m, cacheTtlMs: 60000, staleTtlMs: 60000 });
    await cat.refresh({ force: true });
    // 冷缓存里没有 p1
    await assert.rejects(() => cat.resolve({ provider: 'p1', model: 'm1', protocol: 'chat.completions' }), (e) => e.code === 'provider_not_found');
    // 新建后（server.mjs 会挂 official 'state' → invalidate）
    m.createProvider({ presetId: 'openai', name: 'x', id: 'p1', apiKey: 'k', baseUrl: `http://127.0.0.1:${port}/v1` });
    cat.invalidate();
    const route = await cat.resolve({ provider: 'p1', model: 'm1', protocol: 'chat.completions' });
    assert.equal(route.sourceId, 'p1');
  } finally {
    mock.close(); fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================ P7 stopAll 竞争

test('P7 stopAll 等待进行中的启动，不提前报成功', async () => {
  const mgr = Object.create(KernelManager.prototype);
  mgr.physicalKernels = [{ id: 'k1', name: 'K1', port: 59997 }];
  mgr.officialSpec = null;
  mgr._restartTimers = new Map();
  mgr._states = new Map([['k1', { status: 'starting', pid: null, startedAt: Date.now(), lastError: null, restartAttempts: 0 }]]);
  mgr._children = new Map();
  mgr._stopping = new Set();
  mgr._startPromises = new Map();
  mgr._shuttingDown = false;
  mgr.log = () => {}; mgr._emitState = () => {};
  mgr.findPidOnPort = () => null;
  mgr._clearRestartTimer = () => {};

  let startDone = false;
  mgr._startPromises.set('k1', new Promise((r) => setTimeout(() => { startDone = true; r(); }, 300)));

  const t0 = Date.now();
  const r = await mgr.stopAll();
  const elapsed = Date.now() - t0;
  assert.ok(startDone, 'stopAll 返回时必须已经等完启动');
  assert.ok(elapsed >= 250, `stopAll 不能提前返回，实际 ${elapsed}ms`);
  assert.equal(r.ok, true);
});

test('P7 关闭中的启动被取消，不创建新进程', async () => {
  const mgr = Object.create(KernelManager.prototype);
  const st = { status: 'stopped', pid: null, startedAt: null, lastError: null, restartAttempts: 0 };
  mgr._states = new Map([['k1', st]]);
  mgr._stopping = new Set();
  mgr._shuttingDown = true;          // 已经在关闭
  mgr.log = () => {}; mgr._emitState = () => {};
  mgr.isPortOpen = async () => false;
  mgr.buildCommand = () => { throw new Error('不应该走到 buildCommand'); };
  await assert.rejects(
    () => mgr._spawnKernel({ id: 'k1', name: 'K1', port: 59996 }),
    (err) => err.code === 'START_CANCELLED',
  );
});

// ============================================================ P8 定时器生命周期

test('P8 大量非 2xx 官方请求不残留定时器', async () => {
  const dir = tmpDir('r8p8-');
  const mock = http.createServer((req, res) => { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{"error":"boom"}'); });
  const port = await listen(mock);
  try {
    const m = newOfficial(dir, { inferenceTimeoutMs: 60000, streamIdleTimeoutMs: 60000 });
    m.createProvider({ presetId: 'openai', name: 'x', id: 'p1', apiKey: 'k', baseUrl: `http://127.0.0.1:${port}/v1` });
    const fakeRes = () => {
      const c = [];
      return {
        headersSent: false, destroyed: false, writableEnded: false, statusCode: 0, chunks: c,
        writeHead(s) { this.statusCode = s; this.headersSent = true; },
        write(x) { c.push(String(x)); return true; },
        end(x) { if (x) c.push(String(x)); this.writableEnded = true; },
        destroy() { this.destroyed = true; },
        on() {}, off() {}, once() {},
      };
    };
    const before = process.getActiveResourcesInfo().filter((x) => x === 'Timeout').length;
    for (let i = 0; i < 20; i++) {
      await m.tryInference({ headers: {} }, fakeRes(), {
        rawPathname: '/v1/chat/completions', method: 'POST', providerId: 'p1', model: 'gpt-4o',
        body: { model: 'gpt-4o', messages: [] },
      });
    }
    await sleep(200);
    const after = process.getActiveResourcesInfo().filter((x) => x === 'Timeout').length;
    assert.ok(after - before <= 2, `不应残留定时器，before=${before} after=${after}`);
  } finally {
    mock.close(); fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================ P9 Anthropic idle

test('P9 Anthropic 上游只发注释行不发有效事件：空闲超时生效', async () => {
  const dir = tmpDir('r8p9-');
  const mock = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(': keepalive\n\n');   // 只有注释，没有 message_start
  });
  const port = await listen(mock);
  const m = newOfficial(dir, { inferenceTimeoutMs: 30000, streamIdleTimeoutMs: 300 });
  m.createProvider({ presetId: 'anthropic', name: 'a', id: 'p1', apiKey: 'k', baseUrl: `http://127.0.0.1:${port}` });
  const gw = http.createServer(async (req, res) => {
    await m.tryInference(req, res, {
      rawPathname: '/v1/chat/completions', method: 'POST', providerId: 'p1', model: 'claude-x',
      body: { model: 'claude-x', stream: true, messages: [{ role: 'user', content: 'hi' }] },
    });
  });
  const gport = await listen(gw);
  try {
    const t0 = Date.now();
    const res = await fetch(`http://127.0.0.1:${gport}/v1/chat/completions`, { method: 'POST', body: '{}' });
    const { body } = await readAll(res);
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 5000, `空闲超时应在 streamIdleTimeoutMs 附近触发，实际 ${elapsed}ms`);
    assert.match(body, /upstream_idle_timeout/, `应收到空闲超时错误事件，实际 ${body.slice(0, 150)}`);
  } finally {
    mock.close(); gw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================ P10 取消竞态

test('P10 客户端在目录解析期间断开：不向官方上游发推理请求', async () => {
  const dir = tmpDir('r8p10-');
  let upstreamHits = 0;
  const mock = http.createServer((req, res) => {
    if (req.url.endsWith('/models')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[{"id":"gpt-4o"}]}'); return; }
    upstreamHits += 1;
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":1}');
  });
  const port = await listen(mock);
  try {
    const m = newOfficial(dir);
    m.createProvider({ presetId: 'openai', name: 'x', id: 'p1', apiKey: 'k', baseUrl: `http://127.0.0.1:${port}/v1` });
    const res = {
      headersSent: false, destroyed: true, writableEnded: false, statusCode: 0, chunks: [],
      writeHead(s) { this.statusCode = s; this.headersSent = true; },
      write(x) { this.chunks.push(String(x)); return true; },
      end(x) { if (x) this.chunks.push(String(x)); this.writableEnded = true; },
      destroy() { this.destroyed = true; },
      on() {}, off() {}, once() {},
    };
    const out = await m.tryInference({ headers: {} }, res, {
      rawPathname: '/v1/chat/completions', method: 'POST', providerId: 'p1', model: 'gpt-4o',
      body: { model: 'gpt-4o', messages: [] },
    });
    assert.equal(out.status, 499, '客户端已断开应记 499，不能记成 502');
    assert.equal(upstreamHits, 0, '客户端已断开时不得向上游发推理请求');
  } finally {
    mock.close(); fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================ P11 重启后 503 粘住
// 现场故障：网关重启时内核尚未就绪，目录发现失败被按 cacheTtlMs 缓存 60 秒，
// 内核几秒后就绪了，但之后一分钟的请求全部拿到 provider_unavailable。

test('P11 内核启动中失败一次后，就绪立刻恢复（不被缓存粘住）', async () => {
  let running = false;
  let discoveryCalls = 0;
  const cat = new ModelCatalog({
    config: { kernels: [{ id: 'trae', kind: 'python', protocols: ['chat.completions'] }] },
    manager: {
      async getCatalogModels() {
        discoveryCalls += 1;
        if (!running) {
          return [{ id: 'trae', name: 'Trae', ok: false, models: [], code: 'PROVIDER_UNAVAILABLE', error: 'Trae 当前不可用' }];
        }
        return [{ id: 'trae', name: 'Trae', ok: true, models: [{ id: 'DeepSeek-V4.1-Flash' }], error: null, code: null }];
      },
    },
    cacheTtlMs: 60000,
    staleTtlMs: 300000,
    failureRetryMs: 100,
  });

  await assert.rejects(
    () => cat.resolve({ provider: 'trae', model: 'DeepSeek-V4.1-Flash', protocol: 'chat.completions' }),
    (e) => e.code === 'provider_unavailable',
  );

  running = true;
  const route = await cat.resolve({ provider: 'trae', model: 'DeepSeek-V4.1-Flash', protocol: 'chat.completions' });
  assert.equal(route.sourceId, 'trae', '内核就绪后必须立刻能路由，不能等 TTL 到期');
});

test('P11 失败快照只按 failureRetryMs 新鲜，成功快照按完整 cacheTtlMs', async () => {
  let mode = 'fail';
  let calls = 0;
  const cat = new ModelCatalog({
    config: { kernels: [{ id: 'k1', kind: 'python', protocols: ['chat.completions'] }] },
    manager: {
      async getCatalogModels() {
        calls += 1;
        if (mode === 'fail') return [{ id: 'k1', ok: false, models: [], code: 'PROVIDER_UNAVAILABLE', error: '不可用' }];
        return [{ id: 'k1', ok: true, models: [{ id: 'm1' }] }];
      },
    },
    cacheTtlMs: 400,
    staleTtlMs: 0,
    failureRetryMs: 60,
  });

  await cat.refresh({ force: true });
  assert.equal(cat._isFresh(), true, 'failureRetryMs 内失败快照算新鲜');
  await sleep(120);
  assert.equal(cat._isFresh(), false, '超过 failureRetryMs 后失败快照不再算新鲜');

  mode = 'ok';
  await cat.refresh({ force: true });
  assert.equal(cat._isFresh(), true, '成功快照算新鲜');
  await sleep(120);
  assert.equal(cat._isFresh(), true, '成功快照按完整 cacheTtlMs 缓存，不受 failureRetryMs 影响');
  const before = calls;
  await cat.refresh();
  assert.equal(calls, before, '命中缓存时不应再发起发现');
});
