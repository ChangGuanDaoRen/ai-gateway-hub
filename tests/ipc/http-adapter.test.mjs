import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT, startWorker, makeRequest, readResponse, waitForEvent } from './helpers.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(ROOT, 'tests', 'ipc', 'fixtures', 'python_http_worker.py');

async function startHttpFixture() {
  return startWorker({
    command: 'python',
    args: ['-X', 'utf8', '-u', FIXTURE],
    name: 'python-http-fixture',
  });
}

test('http adapter: BaseHTTPRequestHandler JSON/POST/headers work over socketpair', async () => {
  const w = await startHttpFixture();
  try {
    const res = await readResponse(w.manager, {
      method: 'GET', path: '/json', query: 'a=1', headers: { 'x-panel-token': 'tok-1' },
    });
    assert.equal(res.statusCode, 200);
    const j = JSON.parse(res.body.toString());
    assert.equal(j.path, '/json?a=1');
    assert.equal(j.token, 'tok-1');

    const payload = Buffer.from('hello-http-adapter');
    const post = await readResponse(w.manager, {
      method: 'POST', path: '/post', headers: { 'content-type': 'application/octet-stream' }, body: payload,
    });
    assert.equal(post.statusCode, 200);
    const pj = JSON.parse(post.body.toString());
    assert.equal(pj.bytes, payload.length);
    assert.equal(pj.sha256, (await import('node:crypto')).createHash('sha256').update(payload).digest('hex'));
  } finally {
    await w.close();
  }
});

test('http adapter: SSE close-delimited stream arrives incrementally', async () => {
  const w = await startHttpFixture();
  try {
    const t0 = Date.now();
    const r = makeRequest(w.manager, { method: 'GET', path: '/stream' });
    const started = await r.startPromise;
    assert.equal(started.statusCode, 200);
    assert.equal(started.headers['content-type'], 'text/event-stream');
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
    assert.match(text, /data: \[DONE\]/);
    assert.ok(total >= 150, `total=${total}`);
    assert.ok(firstAt < total - 100, `firstAt=${firstAt} total=${total} (stream should not be buffered until end)`);
  } finally {
    await w.close();
  }
});

test('http adapter: chunked transfer-encoding is decoded', async () => {
  const w = await startHttpFixture();
  try {
    const res = await readResponse(w.manager, { method: 'GET', path: '/chunked' });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.toString(), 'abcdefg');
  } finally {
    await w.close();
  }
});

test('http adapter: cancel closes socket and worker remains usable', async () => {
  const w = await startHttpFixture();
  try {
    const ev = waitForEvent(w.manager, (h) => h.event === 'cancelled');
    const r = makeRequest(w.manager, { method: 'GET', path: '/cancel' });
    await r.startPromise;
    const it = r.req.body[Symbol.asyncIterator]();
    const first = await it.next();
    assert.equal(first.done, false);
    assert.match(first.value.toString(), /data: tick/);
    r.req.cancel('adapter cancel');
    await ev;
    await assert.rejects(r.completed, (err) => err.code === 'REQUEST_CANCELLED');
    const ok = await readResponse(w.manager, { method: 'GET', path: '/json' });
    assert.equal(ok.statusCode, 200);
  } finally {
    await w.close();
  }
});
