import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { startWorker, readResponse, makeRequest, waitForEvent, sleep } from './helpers.mjs';

test('python worker: ready handshake and health', async () => {
  const w = await startWorker();
  try {
    assert.equal(w.ready.type, 'worker.ready');
    assert.equal(w.ready.protocolVersion, 1);
    assert.equal(w.ready.name, 'python-fixture');
    const res = await readResponse(w.manager, { method: 'GET', path: '/health' });
    assert.equal(res.statusCode, 200);
    const json = JSON.parse(res.body.toString());
    assert.equal(json.ok, true);
    assert.equal(json.worker, 'python-fixture');
  } finally {
    await w.close();
  }
});

test('python worker: headers, query and binary-ish echo', async () => {
  const w = await startWorker();
  try {
    const res = await readResponse(w.manager, {
      method: 'POST',
      path: '/headers',
      query: 'a=1&b=two',
      headers: { 'content-type': 'text/plain', 'x-test': 'yes' },
      body: Buffer.from('hello'),
    });
    assert.equal(res.statusCode, 200);
    const json = JSON.parse(res.body.toString());
    assert.equal(json.method, 'POST');
    assert.equal(json.path, '/headers');
    assert.equal(json.query, 'a=1&b=two');
    assert.equal(json.headers['x-test'], 'yes');
    assert.equal(json.bodyLength, 5);
  } finally {
    await w.close();
  }
});

test('python worker: 20 concurrent requests do not cross-talk', async () => {
  const w = await startWorker();
  try {
    const t0 = Date.now();
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => readResponse(w.manager, {
      method: 'GET',
      path: `/delay?ms=80&i=${i}`,
    })));
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 1500, `expected concurrent execution, elapsed=${elapsed}`);
    for (const r of results) assert.equal(r.statusCode, 200);
    assert.equal(w.manager.activeCount, 0);
  } finally {
    await w.close();
  }
});

test('python worker: large request body is chunked and hashed correctly', async () => {
  const w = await startWorker();
  try {
    const payload = crypto.randomBytes(5 * 1024 * 1024 + 123);
    const expected = crypto.createHash('sha256').update(payload).digest('hex');
    const res = await readResponse(w.manager, {
      method: 'POST',
      path: '/echo',
      headers: { 'content-type': 'application/octet-stream' },
      body: payload,
    });
    assert.equal(res.statusCode, 200);
    const json = JSON.parse(res.body.toString());
    assert.equal(json.bytes, payload.length);
    assert.equal(json.sha256, expected);
    assert.ok(json.chunks > 1, `expected multiple chunks, got ${json.chunks}`);
    assert.ok(json.maxChunk <= 64 * 1024, `maxChunk=${json.maxChunk}`);
  } finally {
    await w.close();
  }
});

test('python worker: slow body consumer with backpressure succeeds', async () => {
  const w = await startWorker();
  try {
    const payload = crypto.randomBytes(3 * 1024 * 1024);
    const expected = crypto.createHash('sha256').update(payload).digest('hex');
    const res = await readResponse(w.manager, {
      method: 'POST',
      path: '/upload?delay=0.001',
      body: payload,
    });
    assert.equal(res.statusCode, 200);
    const json = JSON.parse(res.body.toString());
    assert.equal(json.bytes, payload.length);
    assert.equal(json.sha256, expected);
  } finally {
    await w.close();
  }
});

test('python worker: SSE chunks arrive incrementally and in order', async () => {
  const w = await startWorker();
  try {
    const r = makeRequest(w.manager, { method: 'GET', path: '/stream?chunks=5&delay=0.06' });
    const started = await r.startPromise;
    assert.equal(started.statusCode, 200);
    assert.equal(started.headers['content-type'], 'text/event-stream');
    const t0 = Date.now();
    const chunks = [];
    let firstAt = null;
    for await (const c of r.req.body) {
      if (firstAt === null) firstAt = Date.now() - t0;
      chunks.push(c.toString());
    }
    await r.completed;
    const total = Date.now() - t0;
    const text = chunks.join('');
    assert.match(text, /data: \{"seq":0\}/);
    assert.match(text, /data: \{"seq":4\}/);
    assert.ok(text.endsWith('data: [DONE]\n\n'));
    assert.ok(total >= 250, `stream should take time, total=${total}`);
    assert.ok(firstAt < total - 100, `first chunk should arrive before stream end, firstAt=${firstAt} total=${total}`);
    assert.ok(chunks.length >= 6, `expected chunked events, got ${chunks.length}`);
  } finally {
    await w.close();
  }
});

test('python worker: cancel mid-stream notifies worker and stops data', async () => {
  const w = await startWorker();
  try {
    const eventPromise = waitForEvent(w.manager, (h) => h.event === 'cancelled');
    const r = makeRequest(w.manager, { method: 'GET', path: '/cancel' });
    await r.startPromise;
    const it = r.req.body[Symbol.asyncIterator]();
    const first = await it.next();
    assert.equal(first.done, false);
    assert.match(first.value.toString(), /data: tick/);
    r.req.cancel('test cancel');
    await assert.rejects(r.completed, (err) => err.code === 'REQUEST_CANCELLED');
    const ev = await eventPromise;
    assert.equal(ev.event, 'cancelled');
    await sleep(100);
    assert.equal(w.manager.activeCount, 0);
  } finally {
    await w.close();
  }
});

test('python worker: response buffer limit fails fast instead of unbounded buffering', async () => {
  const w = await startWorker({ limits: { maxResponseBufferBytes: 4096 } });
  try {
    const r = makeRequest(w.manager, { method: 'GET', path: '/big?size=200000' });
    await r.startPromise;
    // Do not consume body; worker keeps sending until buffer limit trips.
    await assert.rejects(r.completed, (err) => err.code === 'RESPONSE_BUFFER_LIMIT');
  } finally {
    await w.close();
  }
});

test('python worker: crash rejects all pending requests and new session recovers', async () => {
  const w = await startWorker();
  try {
    const r1 = makeRequest(w.manager, { method: 'GET', path: '/delay?ms=5000' });
    const r2 = makeRequest(w.manager, { method: 'GET', path: '/crash' });
    await r1.startPromise.catch(() => {});
    await assert.rejects(r2.completed, (err) => err.code === 'WORKER_EXITED');
    await assert.rejects(r1.completed, (err) => err.code === 'WORKER_EXITED');
    assert.equal(w.manager.activeCount, 0);
  } finally {
    await w.close();
  }
  const w2 = await startWorker();
  try {
    const res = await readResponse(w2.manager, { method: 'GET', path: '/health' });
    assert.equal(res.statusCode, 200);
  } finally {
    await w2.close();
  }
});

test('python worker: crash mid-stream ends body with error', async () => {
  const w = await startWorker();
  try {
    const r = makeRequest(w.manager, { method: 'GET', path: '/crash-stream' });
    await r.startPromise;
    const chunks = [];
    await assert.rejects(async () => {
      for await (const c of r.req.body) chunks.push(c.toString());
    }, (err) => err.code === 'WORKER_EXITED');
    assert.match(chunks.join(''), /before-crash/);
    await assert.rejects(r.completed, (err) => err.code === 'WORKER_EXITED');
  } finally {
    await w.close();
  }
});

test('python worker: startup failure gives actionable error', async () => {
  const { RpcClient } = await import('../../src/ipc/rpc-client.mjs');
  const client = new RpcClient({
    command: 'python',
    args: ['-c', 'import sys; sys.stderr.write("boom\\n"); sys.exit(3)'],
    cwd: process.cwd(),
    env: process.env,
    name: 'bad-worker',
    readyTimeoutMs: 5000,
  });
  await assert.rejects(client.start(), (err) => err.code === 'WORKER_EXITED');
  assert.ok(client.stderrTail.some((l) => l.includes('boom')));
});
