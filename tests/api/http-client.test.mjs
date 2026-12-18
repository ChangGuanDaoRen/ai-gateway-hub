import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { fetchJson, openUpstreamStream, ProviderError } from '../../src/providers/http-client.mjs';

let server;
let base;
let closedSlow = false;
let largeBodyClosed = false;

function listen() {
  return new Promise((resolve) => {
    server = http.createServer(async (req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      const p = u.pathname;
      if (p === '/json') {
        const body = Buffer.from(JSON.stringify({ ok: true, hello: 'world' }));
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(body.length) });
        res.end(body);
        return;
      }
      if (p === '/exact') {
        const body = Buffer.from(JSON.stringify({ pad: 'x'.repeat(200) }));
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(body.length) });
        res.end(body);
        return;
      }
      if (p === '/big') {
        res.writeHead(200, { 'content-type': 'application/json' });
        let n = 0;
        const timer = setInterval(() => {
          if (res.writableEnded || res.destroyed) { clearInterval(timer); return; }
          res.write('x'.repeat(512));
          n += 1;
          if (n >= 100) { clearInterval(timer); res.end(); }
        }, 10);
        res.on('close', () => { largeBodyClosed = true; clearInterval(timer); });
        return;
      }
      if (p === '/chunked') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"object":"list",');
        setTimeout(() => {
          res.write('"data":[');
          setTimeout(() => { res.end('{"id":"a"}]}'); }, 20);
        }, 20);
        return;
      }
      if (p === '/slow-headers') {
        setTimeout(() => {
          if (!res.writableEnded) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); }
        }, 400);
        return;
      }
      if (p === '/slow-body') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"start":');
        closedSlow = false;
        const timer = setTimeout(() => {
          if (!res.writableEnded) { res.end('"late"}'); }
        }, 400);
        res.on('close', () => { clearTimeout(timer); closedSlow = true; });
        return;
      }
      if (p === '/error-big') {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end('error '.repeat(2000));
        return;
      }
      if (p === '/error-json') {
        const body = Buffer.from(JSON.stringify({ error: { message: 'upstream rejected' } }));
        res.writeHead(429, { 'content-type': 'application/json', 'content-length': String(body.length) });
        res.end(body);
        return;
      }
      if (p === '/invalid-json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{not-json');
        return;
      }
      if (p === '/sse-long') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
        let i = 0;
        const timer = setInterval(() => {
          if (res.writableEnded || res.destroyed) { clearInterval(timer); return; }
          res.write(`data: ${i}\n\n`);
          i += 1;
          if (i >= 12) { clearInterval(timer); res.end('data: [DONE]\n\n'); }
        }, 30);
        res.on('close', () => clearInterval(timer));
        return;
      }
      if (p === '/sse-idle') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
        res.write('data: first\n\n');
        setTimeout(() => { if (!res.writableEnded) res.end('data: late\n\n'); }, 600);
        return;
      }
      if (p === '/sse-slow-consumer') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
        let i = 0;
        const timer = setInterval(() => {
          if (res.writableEnded || res.destroyed) { clearInterval(timer); return; }
          res.write(`data: chunk-${i}\n\n`);
          i += 1;
          if (i >= 10) { clearInterval(timer); res.end('data: [DONE]\n\n'); }
        }, 10);
        res.on('close', () => clearInterval(timer));
        return;
      }
      if (p === '/sse-error-big') {
        res.writeHead(502, { 'content-type': 'text/plain' });
        res.end('bad '.repeat(1000));
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    });
    server.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
}

before(async () => { await listen(); });
after(async () => {
  await new Promise((resolve) => {
    try { server.closeAllConnections?.(); } catch {}
    server.close(() => resolve());
  });
});

test('http client: small, chunked and exact-limit JSON responses succeed', async () => {
  const small = await fetchJson(`${base}/json`, { providerId: 'p' });
  assert.equal(small.json.ok, true);
  assert.equal(small.json.hello, 'world');
  const chunked = await fetchJson(`${base}/chunked`, { providerId: 'p' });
  assert.equal(chunked.json.data[0].id, 'a');
  const exactLen = Buffer.byteLength(JSON.stringify({ pad: 'x'.repeat(200) }));
  const exact = await fetchJson(`${base}/exact`, { providerId: 'p', maxResponseBytes: exactLen });
  assert.equal(exact.json.pad.length, 200);
  const tooSmall = await fetchJson(`${base}/exact`, { providerId: 'p', maxResponseBytes: exactLen - 1 }).catch((e) => e);
  assert.ok(tooSmall instanceof ProviderError);
  assert.equal(tooSmall.code, 'provider_response_too_large');
});

test('http client: response body limit is enforced while streaming and oversized error bodies are capped', async () => {
  largeBodyClosed = false;
  const err = await fetchJson(`${base}/big`, { providerId: 'p', maxResponseBytes: 1024, timeoutMs: 3000 }).catch((e) => e);
  assert.ok(err instanceof ProviderError);
  assert.equal(err.code, 'provider_response_too_large');
  const deadline = Date.now() + 1200;
  while (!largeBodyClosed && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  assert.equal(largeBodyClosed, true, 'oversized response stream should be closed early');
  const errBig = await fetchJson(`${base}/error-big`, { providerId: 'p', maxResponseBytes: 512 }).catch((e) => e);
  assert.equal(errBig.code, 'provider_response_too_large');
  assert.match(errBig.message, /error response/i);
  const httpErr = await fetchJson(`${base}/error-json`, { providerId: 'p' }).catch((e) => e);
  assert.equal(httpErr.code, 'provider_rate_limited');
  assert.equal(httpErr.upstreamStatus, 429);
  const badJson = await fetchJson(`${base}/invalid-json`, { providerId: 'p' }).catch((e) => e);
  assert.equal(badJson.code, 'provider_invalid_json');
});

test('http client: timeout covers response body reading, not just response headers', async () => {
  const started = Date.now();
  const err = await fetchJson(`${base}/slow-body`, { providerId: 'p', timeoutMs: 100 }).catch((e) => e);
  const elapsed = Date.now() - started;
  assert.ok(err instanceof ProviderError);
  assert.equal(err.code, 'provider_timeout');
  assert.ok(elapsed < 350, `body timeout should fire promptly, got ${elapsed}ms`);
  const hdr = await fetchJson(`${base}/slow-headers`, { providerId: 'p', timeoutMs: 100 }).catch((e) => e);
  assert.equal(hdr.code, 'provider_timeout');
  const deadline = Date.now() + 500;
  while (!closedSlow && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  assert.equal(closedSlow, true, 'timed-out body connection should be closed');
});

test('http client: long SSE stream uses idle timeout, not total timeout; idle stall times out', async () => {
  const stream = await openUpstreamStream(`${base}/sse-long`, {
    method: 'GET', providerId: 'p', timeoutMs: 80, streamIdleTimeoutMs: 180,
  });
  assert.equal(stream.statusCode, 200);
  const chunks = [];
  for await (const c of stream.body) chunks.push(Buffer.from(c).toString('utf8'));
  const text = chunks.join('');
  assert.match(text, /data: 0/);
  assert.match(text, /data: 11/);
  assert.match(text, /data: \[DONE\]/);

  const idle = await openUpstreamStream(`${base}/sse-idle`, {
    method: 'GET', providerId: 'p', timeoutMs: 500, streamIdleTimeoutMs: 80,
  });
  const started = Date.now();
  const err = await (async () => {
    for await (const _ of idle.body) { /* consume */ }
    return null;
  })().catch((e) => e);
  assert.ok(err instanceof ProviderError);
  assert.equal(err.code, 'provider_timeout');
  assert.ok(Date.now() - started < 500);
});

test('http client: client cancellation reports client_cancelled and closes upstream stream', async () => {
  const ac = new AbortController();
  const stream = await openUpstreamStream(`${base}/sse-idle`, {
    method: 'GET', providerId: 'p', timeoutMs: 1000, streamIdleTimeoutMs: 1000, signal: ac.signal,
  });
  const iter = stream.body[Symbol.asyncIterator]();
  const first = await iter.next();
  assert.equal(first.done, false);
  ac.abort();
  const err = await iter.next().catch((e) => e);
  assert.ok(err instanceof ProviderError);
  assert.equal(err.code, 'client_cancelled');
});

test('http client: slow consumer preserves stream order/backpressure', async () => {
  const stream = await openUpstreamStream(`${base}/sse-slow-consumer`, {
    method: 'GET', providerId: 'p', timeoutMs: 1000, streamIdleTimeoutMs: 500,
  });
  const lines = [];
  for await (const chunk of stream.body) {
    lines.push(Buffer.from(chunk).toString('utf8'));
    await new Promise((r) => setTimeout(r, 12));
  }
  const text = lines.join('');
  assert.equal((text.match(/data: chunk-/g) || []).length, 10);
  assert.match(text, /data: \[DONE\]/);
});

test('http client: non-2xx streaming error body also capped; auth header not leaked', async () => {
  const secret = 'sk-httpclient-fake-secret-do-not-leak';
  const err = await openUpstreamStream(`${base}/sse-error-big`, {
    method: 'GET', providerId: 'p', headers: { authorization: `Bearer ${secret}` }, maxResponseBytes: 256,
  }).catch((e) => e);
  assert.ok(err instanceof ProviderError);
  assert.equal(err.code, 'provider_response_too_large');
  assert.equal(String(err.message).includes(secret), false);
});
