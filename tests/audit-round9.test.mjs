// Round 9 regression tests: runtime bugs verified on 25e8df2.
//
// 全部用真实 HTTP Mock Server + 真实 HTTP 客户端断言客户端实际收到的
// 状态码 / SSE 内容 / 连接终止方式，不只检查函数返回值。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { ModelCatalog } from '../src/model-catalog.mjs';
import { OfficialManager } from '../src/official/manager.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmpDir = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const listen = async (s) => { await new Promise((r) => s.listen(0, '127.0.0.1', r)); return s.address().port; };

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
  } catch (err) { error = err; }
  return { body, error };
}

function newOfficial(root, extra = {}) {
  const m = new OfficialManager({
    root, secretsFile: path.join(root, 's.json'), stateFile: path.join(root, 'o.json'), ...extra,
  });
  m.setLog(() => {});
  return m;
}

// 造一个「客户端不读」的 res：write 永远返回 false，永不 drain
function backpressuredRes() {
  const res = {
    headersSent: false, destroyed: false, writableEnded: false, statusCode: 0,
    writeHead(s) { this.statusCode = s; this.headersSent = true; },
    flushHeaders() {},
    write() { return false; },          // 永远背压，永不 drain
    end() { this.writableEnded = true; },
    destroy() { this.destroyed = true; },
    on() {}, off() {}, once() {}, emit() {}, removeListener() {},
  };
  return res;
}

// ======================================================== P1 背压无法被超时解除

test('P1 客户端不读导致背压：总超时后 tryInference 必须返回，不能永久挂住', async () => {
  const dir = tmpDir('r9p1a-');
  const mock = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const iv = setInterval(() => res.write('data: {"choices":[{"delta":{"content":"x"}}]}\n\n'), 10);
    res.on('close', () => clearInterval(iv));
  });
  const mport = await listen(mock);
  const m = newOfficial(dir, { inferenceTimeoutMs: 500, streamIdleTimeoutMs: 60000 });
  m.createProvider({ presetId: 'openai', name: 'x', id: 'p1', apiKey: 'k', baseUrl: `http://127.0.0.1:${mport}/v1` });

  const res = backpressuredRes();
  const t0 = Date.now();
  const out = await Promise.race([
    m.tryInference({ headers: {} }, res, {
      rawPathname: '/v1/chat/completions', method: 'POST', providerId: 'p1', model: 'gpt-4o',
      body: { model: 'gpt-4o', stream: true, messages: [] },
    }),
    sleep(5000).then(() => 'HANG'),
  ]);
  const elapsed = Date.now() - t0;
  mock.close();
  fs.rmSync(dir, { recursive: true, force: true });

  assert.notEqual(out, 'HANG', '背压时不能被永久挂住');
  assert.ok(elapsed < 3000, `应在总超时附近返回，实际 ${elapsed}ms`);
  assert.equal(out.status, 504, '超时必须记 504');
  assert.equal(out.code, 'upstream_timeout');
});

test('P1 背压 + 总超时：上游连接被中止，不残留定时器', async () => {
  const dir = tmpDir('r9p1b-');
  let upstreamClosed = false;
  const mock = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const iv = setInterval(() => res.write('data: {"choices":[]}\n\n'), 10);
    res.on('close', () => { upstreamClosed = true; clearInterval(iv); });
  });
  const mport = await listen(mock);
  const m = newOfficial(dir, { inferenceTimeoutMs: 400, streamIdleTimeoutMs: 60000 });
  m.createProvider({ presetId: 'openai', name: 'x', id: 'p1', apiKey: 'k', baseUrl: `http://127.0.0.1:${mport}/v1` });

  const before = process.getActiveResourcesInfo().filter((x) => x === 'Timeout').length;
  await m.tryInference({ headers: {} }, backpressuredRes(), {
    rawPathname: '/v1/chat/completions', method: 'POST', providerId: 'p1', model: 'gpt-4o',
    body: { model: 'gpt-4o', stream: true, messages: [] },
  });
  await sleep(300);
  const after = process.getActiveResourcesInfo().filter((x) => x === 'Timeout').length;
  mock.close();
  fs.rmSync(dir, { recursive: true, force: true });

  assert.ok(upstreamClosed, '超时后必须中止上游连接');
  assert.ok(after - before <= 2, `定时器不应泄漏，before=${before} after=${after}`);
});

test('P1 背压时网关并发名额必须归还', async () => {
  const dir = tmpDir('r9p1c-');
  const mock = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const iv = setInterval(() => res.write('data: {"choices":[]}\n\n'), 10);
    res.on('close', () => clearInterval(iv));
  });
  const mport = await listen(mock);
  const m = newOfficial(dir, { inferenceTimeoutMs: 300, streamIdleTimeoutMs: 60000 });
  m.createProvider({ presetId: 'openai', name: 'x', id: 'p1', apiKey: 'k', baseUrl: `http://127.0.0.1:${mport}/v1` });

  // 连做 5 次背压请求：每次都必须能返回，否则累计会卡死
  const t0 = Date.now();
  for (let i = 0; i < 5; i++) {
    await m.tryInference({ headers: {} }, backpressuredRes(), {
      rawPathname: '/v1/chat/completions', method: 'POST', providerId: 'p1', model: 'gpt-4o',
      body: { model: 'gpt-4o', stream: true, messages: [] },
    });
  }
  const elapsed = Date.now() - t0;
  mock.close();
  fs.rmSync(dir, { recursive: true, force: true });
  assert.ok(elapsed < 6000, `5 次背压请求应各自在超时后结束，实际 ${elapsed}ms`);
});

// ======================================================== P2 心跳导致的误判超时

test('P2 Anthropic 纯注释心跳维持连接活性，不被误判空闲超时', async () => {
  const dir = tmpDir('r9p2a-');
  const mock = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    let n = 0;
    const iv = setInterval(() => {
      if (n++ < 25) { res.write(': keepalive\n\n'); return; }   // 每 100ms 心跳，共 2.5s
      clearInterval(iv);
      res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"claude-x"}}\n\n');
      res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n');
      res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
      res.end();
    }, 100);
  });
  const mport = await listen(mock);
  const m = newOfficial(dir, { inferenceTimeoutMs: 30000, streamIdleTimeoutMs: 500 });
  m.createProvider({ presetId: 'anthropic', name: 'a', id: 'p1', apiKey: 'k', baseUrl: `http://127.0.0.1:${mport}` });

  const gw = http.createServer(async (req, res) => {
    await m.tryInference(req, res, {
      rawPathname: '/v1/chat/completions', method: 'POST', providerId: 'p1', model: 'claude-x',
      body: { model: 'claude-x', stream: true, messages: [{ role: 'user', content: 'hi' }] },
    });
  });
  const gport = await listen(gw);
  try {
    const res = await fetch(`http://127.0.0.1:${gport}/v1/chat/completions`, { method: 'POST', body: '{}' });
    const { body } = await readAll(res);
    assert.ok(!body.includes('upstream_idle_timeout'), `心跳期间不能误判空闲超时，实际：${body.slice(0, 200)}`);
    assert.ok(body.includes('"hi"'), '心跳之后的有效内容要送达');
    assert.ok(body.includes('[DONE]'), '正常结束要有 [DONE]');
  } finally {
    mock.close(); gw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P2 SSE 事件被拆成多个网络数据块，不因转换输出延迟而误判超时', async () => {
  const dir = tmpDir('r9p2b-');
  const mock = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    // 一个完整事件拆成 6 块发送，每块间隔 150ms（< idle 400ms，但整个事件 900ms）
    const pieces = [
      'event: message_start\n',
      'data: {"type":"message_start","message":',
      '{"id":"msg_1","model":"claude-x"}}\n',
      '\n',
      'event: content_block_delta\n',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ];
    let i = 0;
    const iv = setInterval(() => {
      if (i >= pieces.length) { clearInterval(iv); res.end(); return; }
      res.write(pieces[i++]);
    }, 150);
  });
  const mport = await listen(mock);
  const m = newOfficial(dir, { inferenceTimeoutMs: 30000, streamIdleTimeoutMs: 400 });
  m.createProvider({ presetId: 'anthropic', name: 'a', id: 'p1', apiKey: 'k', baseUrl: `http://127.0.0.1:${mport}` });

  const gw = http.createServer(async (req, res) => {
    await m.tryInference(req, res, {
      rawPathname: '/v1/chat/completions', method: 'POST', providerId: 'p1', model: 'claude-x',
      body: { model: 'claude-x', stream: true, messages: [{ role: 'user', content: 'hi' }] },
    });
  });
  const gport = await listen(gw);
  try {
    const res = await fetch(`http://127.0.0.1:${gport}/v1/chat/completions`, { method: 'POST', body: '{}' });
    const { body } = await readAll(res);
    assert.ok(!body.includes('upstream_idle_timeout'), `分段数据不能被误判超时，实际：${body.slice(0, 200)}`);
    assert.ok(body.includes('"ok"'), '拆包后的内容要送达');
    assert.ok(body.includes('[DONE]'));
  } finally {
    mock.close(); gw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P2 上游彻底不再发数据时，空闲超时仍然生效', async () => {
  const dir = tmpDir('r9p2c-');
  const mock = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"claude-x"}}\n\n');
    // 之后彻底不发
  });
  const mport = await listen(mock);
  const m = newOfficial(dir, { inferenceTimeoutMs: 30000, streamIdleTimeoutMs: 300 });
  m.createProvider({ presetId: 'anthropic', name: 'a', id: 'p1', apiKey: 'k', baseUrl: `http://127.0.0.1:${mport}` });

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
    assert.ok(elapsed < 5000, `空闲超时应尽快触发，实际 ${elapsed}ms`);
    assert.match(body, /upstream_idle_timeout/);
    assert.ok(body.includes('[DONE]'), '超时也要有明确结束标志');
  } finally {
    mock.close(); gw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ======================================================== P3 提前 EOF 伪装成功

test('P3 Anthropic 收到 message_stop：正常结束，有 [DONE] 无 error', async () => {
  const dir = tmpDir('r9p3a-');
  const mock = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"claude-x"}}\n\n');
    res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"完整"}}\n\n');
    res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    res.end();
  });
  const mport = await listen(mock);
  const m = newOfficial(dir, { inferenceTimeoutMs: 20000, streamIdleTimeoutMs: 20000 });
  m.createProvider({ presetId: 'anthropic', name: 'a', id: 'p1', apiKey: 'k', baseUrl: `http://127.0.0.1:${mport}` });

  const gw = http.createServer(async (req, res) => {
    await m.tryInference(req, res, {
      rawPathname: '/v1/chat/completions', method: 'POST', providerId: 'p1', model: 'claude-x',
      body: { model: 'claude-x', stream: true, messages: [{ role: 'user', content: 'hi' }] },
    });
  });
  const gport = await listen(gw);
  try {
    const res = await fetch(`http://127.0.0.1:${gport}/v1/chat/completions`, { method: 'POST', body: '{}' });
    const { body } = await readAll(res);
    assert.ok(body.includes('完整'), '内容要送达');
    assert.ok(body.includes('[DONE]'), '正常完成要有 [DONE]');
    assert.ok(!/"error"/.test(body), '正常完成不能有 error');
  } finally {
    mock.close(); gw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P3 Anthropic 上游 EOF 但没有 message_stop：必须识别为不完整', async () => {
  const dir = tmpDir('r9p3b-');
  const mock = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"claude-x"}}\n\n');
    res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"半截"}}\n\n');
    res.end();   // 正常 EOF，但没有 message_stop
  });
  const mport = await listen(mock);
  const m = newOfficial(dir, { inferenceTimeoutMs: 20000, streamIdleTimeoutMs: 20000 });
  m.createProvider({ presetId: 'anthropic', name: 'a', id: 'p1', apiKey: 'k', baseUrl: `http://127.0.0.1:${mport}` });

  let result = null;
  const gw = http.createServer(async (req, res) => {
    result = await m.tryInference(req, res, {
      rawPathname: '/v1/chat/completions', method: 'POST', providerId: 'p1', model: 'claude-x',
      body: { model: 'claude-x', stream: true, messages: [{ role: 'user', content: 'hi' }] },
    });
  });
  const gport = await listen(gw);
  try {
    const res = await fetch(`http://127.0.0.1:${gport}/v1/chat/completions`, { method: 'POST', body: '{}' });
    const { body } = await readAll(res);
    assert.match(body, /incomplete_upstream_stream/, `必须报不完整，实际：${body.slice(-200)}`);
    assert.ok(body.includes('[DONE]'), '错误后要有 [DONE] 收尾');
    assert.notEqual(result?.status, 200, '不完整响应不能记成 200');
  } finally {
    mock.close(); gw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P3 空闲超时的 Anthropic 流：error 事件后必须补 [DONE]', async () => {
  const dir = tmpDir('r9p3c-');
  const mock = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"claude-x"}}\n\n');
  });
  const mport = await listen(mock);
  const m = newOfficial(dir, { inferenceTimeoutMs: 30000, streamIdleTimeoutMs: 300 });
  m.createProvider({ presetId: 'anthropic', name: 'a', id: 'p1', apiKey: 'k', baseUrl: `http://127.0.0.1:${mport}` });

  const gw = http.createServer(async (req, res) => {
    await m.tryInference(req, res, {
      rawPathname: '/v1/chat/completions', method: 'POST', providerId: 'p1', model: 'claude-x',
      body: { model: 'claude-x', stream: true, messages: [{ role: 'user', content: 'hi' }] },
    });
  });
  const gport = await listen(gw);
  try {
    const res = await fetch(`http://127.0.0.1:${gport}/v1/chat/completions`, { method: 'POST', body: '{}' });
    const { body } = await readAll(res);
    assert.match(body, /upstream_idle_timeout/);
    assert.ok(body.includes('[DONE]'), '超时错误后必须补 [DONE]，否则客户端一直等结束');
  } finally {
    mock.close(); gw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P3 已收到 message_stop 后上游异常关闭：不能追加超时 error', async () => {
  const dir = tmpDir('r9p3d-');
  const mock = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"claude-x"}}\n\n');
    res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"done"}}\n\n');
    res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    // 故意不 end()，也不发数据；转换器收到 message_stop 后应主动停止消费
    setTimeout(() => { try { res.destroy(); } catch {} }, 200);
  });
  const mport = await listen(mock);
  const m = newOfficial(dir, { inferenceTimeoutMs: 30000, streamIdleTimeoutMs: 400 });
  m.createProvider({ presetId: 'anthropic', name: 'a', id: 'p1', apiKey: 'k', baseUrl: `http://127.0.0.1:${mport}` });

  const gw = http.createServer(async (req, res) => {
    await m.tryInference(req, res, {
      rawPathname: '/v1/chat/completions', method: 'POST', providerId: 'p1', model: 'claude-x',
      body: { model: 'claude-x', stream: true, messages: [{ role: 'user', content: 'hi' }] },
    });
  });
  const gport = await listen(gw);
  try {
    const res = await fetch(`http://127.0.0.1:${gport}/v1/chat/completions`, { method: 'POST', body: '{}' });
    const { body } = await readAll(res);
    assert.ok(body.includes('[DONE]'), '正常完成要有 [DONE]');
    assert.ok(!/"error"/.test(body), `[DONE] 之后不能追加 error，实际：${body.slice(-200)}`);
    assert.equal((body.match(/\[DONE\]/g) || []).length, 1, '[DONE] 只应出现一次');
  } finally {
    mock.close(); gw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ======================================================== P5 lastGood 跨配置复用

test('P5 改 baseUrl 后不能复用旧地址的模型目录', async () => {
  const dir = tmpDir('r9p5a-');
  const oldSrv = http.createServer((req, res) => {
    if (req.url.endsWith('/models')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[{"id":"m-old"}]}'); return; }
    res.writeHead(404); res.end('{}');
  });
  const newSrv = http.createServer((req, res) => { res.writeHead(503); res.end('{"error":"down"}'); });
  const oldPort = await listen(oldSrv);
  const newPort = await listen(newSrv);
  try {
    const m = newOfficial(dir);
    m.createProvider({ presetId: 'openai', name: 'x', id: 'p1', apiKey: 'k', baseUrl: `http://127.0.0.1:${oldPort}/v1` });
    const cat = new ModelCatalog({ config: { kernels: [] }, manager: {}, official: m, cacheTtlMs: 0, staleTtlMs: 300000 });
    await cat.resolve({ provider: 'p1', model: 'm-old', protocol: 'chat.completions' });

    m.updateProvider('p1', { baseUrl: `http://127.0.0.1:${newPort}/v1` });
    cat.invalidate();

    const snap = await cat.refresh({ force: true });
    const src = snap.sources.find((s) => s.sourceId === 'p1');
    assert.equal(src.models.some((x) => x.rawId === 'm-old'), false,
      '改了 baseUrl 就不能再暴露旧地址的模型（实际请求会打到新地址 404）');

    const pub = await cat.listPublic();
    assert.equal(pub.data.length, 0, '/v1/models 不应列出旧配置的模型');
  } finally {
    oldSrv.close(); newSrv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P5 删除后用相同 ID 重建，不能继承被删服务商的模型', async () => {
  const dir = tmpDir('r9p5b-');
  const oldSrv = http.createServer((req, res) => {
    if (req.url.endsWith('/models')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[{"id":"m-old"}]}'); return; }
    res.writeHead(404); res.end('{}');
  });
  const newSrv = http.createServer((req, res) => { res.writeHead(503); res.end('{"error":"down"}'); });
  const oldPort = await listen(oldSrv);
  const newPort = await listen(newSrv);
  try {
    const m = newOfficial(dir);
    m.createProvider({ presetId: 'openai', name: 'x', id: 'p1', apiKey: 'k', baseUrl: `http://127.0.0.1:${oldPort}/v1` });
    const cat = new ModelCatalog({ config: { kernels: [] }, manager: {}, official: m, cacheTtlMs: 0, staleTtlMs: 300000 });
    await cat.resolve({ provider: 'p1', model: 'm-old', protocol: 'chat.completions' });

    // 删除后**不刷新**，立即用同 ID 重建（这正是原测试没覆盖的路径）
    m.deleteProvider('p1');
    cat.invalidate();
    m.createProvider({ presetId: 'openai', name: 'y', id: 'p1', apiKey: 'k', baseUrl: `http://127.0.0.1:${newPort}/v1` });
    cat.invalidate();

    const snap = await cat.refresh({ force: true });
    const src = snap.sources.find((s) => s.sourceId === 'p1');
    assert.equal(src.models.some((x) => x.rawId === 'm-old'), false,
      '新服务商不能继承被删除服务商的模型目录');
  } finally {
    oldSrv.close(); newSrv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P5 同一配置下上游临时失败：仍保留 lastGood 并标记 stale', async () => {
  const dir = tmpDir('r9p5c-');
  let mode = 'ok';
  const srv = http.createServer((req, res) => {
    if (req.url.endsWith('/models')) {
      if (mode === 'ok') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[{"id":"m1"},{"id":"m2"}]}'); }
      else { res.writeHead(503); res.end('{"error":"down"}'); }
      return;
    }
    res.writeHead(404); res.end('{}');
  });
  const port = await listen(srv);
  try {
    const m = newOfficial(dir);
    m.createProvider({ presetId: 'openai', name: 'x', id: 'p1', apiKey: 'k', baseUrl: `http://127.0.0.1:${port}/v1` });
    const cat = new ModelCatalog({ config: { kernels: [] }, manager: {}, official: m, cacheTtlMs: 0, staleTtlMs: 300000 });
    await cat.resolve({ provider: 'p1', model: 'm1', protocol: 'chat.completions' });

    mode = 'fail';
    const snap = await cat.refresh({ force: true });
    const src = snap.sources.find((s) => s.sourceId === 'p1');
    assert.equal(src.ok, true, '同配置抖动时仍应可用');
    assert.equal(src.stale, true, '要标记为 stale，让面板能看出是旧数据');
    assert.deepEqual(src.models.map((x) => x.rawId).sort(), ['m1', 'm2'], '必须保留 lastGood');

    mode = 'ok';
    const snap2 = await cat.refresh({ force: true });
    const src2 = snap2.sources.find((s) => s.sourceId === 'p1');
    assert.equal(src2.ok, true);
    assert.equal(src2.stale, false, '上游恢复后 stale 标记要清掉');
  } finally {
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P5 配置指纹不含 API Key（换 Key 不应让目录失效）', async () => {
  const dir = tmpDir('r9p5d-');
  let hits = 0;
  const srv = http.createServer((req, res) => {
    if (req.url.endsWith('/models')) { hits += 1; res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[{"id":"m1"}]}'); return; }
    res.writeHead(404); res.end('{}');
  });
  const port = await listen(srv);
  try {
    const m = newOfficial(dir);
    m.createProvider({ presetId: 'openai', name: 'x', id: 'p1', apiKey: 'k1', baseUrl: `http://127.0.0.1:${port}/v1` });
    const cat = new ModelCatalog({ config: { kernels: [] }, manager: {}, official: m, cacheTtlMs: 0, staleTtlMs: 300000 });
    const snap1 = await cat.refresh({ force: true });
    const fp1 = snap1.sources.find((s) => s.sourceId === 'p1').configFingerprint;
    assert.ok(fp1 && fp1.length >= 8, '应有配置指纹');

    // 换 Key：指纹不应改变
    m.updateProvider('p1', { apiKey: 'k2' });
    const snap2 = await cat.refresh({ force: true });
    const fp2 = snap2.sources.find((s) => s.sourceId === 'p1').configFingerprint;
    assert.equal(fp2, fp1, '换 API Key 不应改变配置指纹（否则目录会被无谓作废）');

    // 指纹里不能出现 Key 内容
    assert.equal(fp1.includes('k1'), false, '指纹不能泄露凭据');
    assert.equal(fp1.includes('k2'), false, '指纹不能泄露凭据');
    assert.ok(hits >= 1);
  } finally {
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
