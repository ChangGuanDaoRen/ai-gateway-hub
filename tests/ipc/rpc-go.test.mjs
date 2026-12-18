import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ROOT, GO_FIXTURE_DIR, GO_FIXTURE, startWorker, readResponse, makeRequest, waitForEvent } from './helpers.mjs';

function ensureGoFixture() {
  if (!fs.existsSync(GO_FIXTURE)) {
    fs.mkdirSync(path.dirname(GO_FIXTURE), { recursive: true });
    execFileSync('go', ['build', '-buildvcs=false', '-o', GO_FIXTURE, '.'], {
      cwd: GO_FIXTURE_DIR,
      stdio: 'pipe',
      windowsHide: true,
    });
  }
  return GO_FIXTURE;
}

async function startGo(opts = {}) {
  ensureGoFixture();
  return startWorker({
    command: GO_FIXTURE,
    args: [],
    name: 'go-fixture',
    ...opts,
  });
}

test('go worker: ready, health, headers', async () => {
  const w = await startGo();
  try {
    assert.equal(w.ready.name, 'go-fixture');
    assert.equal(w.ready.protocolVersion, 1);
    const res = await readResponse(w.manager, { method: 'GET', path: '/health' });
    assert.equal(res.statusCode, 200);
    assert.equal(JSON.parse(res.body.toString()).worker, 'go-fixture');
    const h = await readResponse(w.manager, {
      method: 'POST', path: '/headers', query: 'x=1',
      headers: { 'x-test': 'go' }, body: Buffer.from('abc'),
    });
    const j = JSON.parse(h.body.toString());
    assert.equal(j.headers['x-test'], 'go');
    assert.equal(j.bodyLength, 3);
  } finally {
    await w.close();
  }
});

test('go worker: concurrent requests and large echo', async () => {
  const w = await startGo();
  try {
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => readResponse(w.manager, {
      method: 'GET', path: `/delay?ms=60&i=${i}`,
    })));
    for (const r of results) assert.equal(r.statusCode, 200);
    const payload = Buffer.alloc(2 * 1024 * 1024 + 7, 0xab);
    const res = await readResponse(w.manager, { method: 'POST', path: '/echo', body: payload });
    const j = JSON.parse(res.body.toString());
    assert.equal(j.bytes, payload.length);
    assert.ok(j.chunks > 1);
  } finally {
    await w.close();
  }
});

test('go worker: SSE stream, cancel, crash and recovery', async () => {
  const w = await startGo();
  try {
    const r = makeRequest(w.manager, { method: 'GET', path: '/stream?chunks=4&delay=40ms' });
    const started = await r.startPromise;
    const ct = started.headers['content-type'];
    assert.equal(Array.isArray(ct) ? ct[0] : ct, 'text/event-stream');
    const t0 = Date.now();
    const chunks = [];
    let firstAt = null;
    for await (const c of r.req.body) {
      if (firstAt === null) firstAt = Date.now() - t0;
      chunks.push(c.toString());
    }
    await r.completed;
    const total = Date.now() - t0;
    assert.ok(total >= 100, `stream should take time, total=${total}`);
    assert.ok(firstAt < total - 50, `first chunk should arrive before stream end, firstAt=${firstAt} total=${total}`);
    assert.ok(chunks.join('').includes('data: [DONE]'));

    const ev = waitForEvent(w.manager, (h) => h.event === 'cancelled');
    const c = makeRequest(w.manager, { method: 'GET', path: '/cancel' });
    await c.startPromise;
    const it = c.req.body[Symbol.asyncIterator]();
    await it.next();
    c.req.cancel('go cancel');
    await ev;
    await assert.rejects(c.completed, (err) => err.code === 'REQUEST_CANCELLED');

    const crash = makeRequest(w.manager, { method: 'GET', path: '/crash' });
    await assert.rejects(crash.completed, (err) => err.code === 'WORKER_EXITED');
  } finally {
    await w.close();
  }
  const w2 = await startGo();
  try {
    const res = await readResponse(w2.manager, { method: 'GET', path: '/health' });
    assert.equal(res.statusCode, 200);
  } finally {
    await w2.close();
  }
});
