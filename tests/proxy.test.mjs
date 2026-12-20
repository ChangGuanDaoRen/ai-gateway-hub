import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { forwardKernelJson } from '../src/proxy.mjs';

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

test('内核错误响应脱敏，404 区分模型不存在与普通404', async () => {
  const kernel = http.createServer((req, res) => {
    if (req.url === '/missing-model') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'model_not_found', message: 'model not found' } }));
      return;
    }
    if (req.url === '/missing-path') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'path not found at http://127.0.0.1:18801' } }));
      return;
    }
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'boom Bearer aigw-secret-key-123 at 127.0.0.1:18801' } }));
  });
  const kernelPort = await listen(kernel);
  const results = new Map();
  const gateway = http.createServer((req, res) => {
    forwardKernelJson({
      req, res,
      spec: { id: 'wb', name: 'WorkBuddy', port: kernelPort },
      kernelKey: 'aigw-secret-key',
      upstreamPath: req.url,
      query: '',
      method: 'POST',
      body: { model: 'm' },
    }).then((result) => {
      results.set(req.url, result);
      if (!result.handled) {
        res.writeHead(result.status || 502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: result.code, message: result.message } }));
      }
    });
  });
  const gatewayPort = await listen(gateway);
  const base = `http://127.0.0.1:${gatewayPort}`;
  const post = async (p) => {
    const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"model":"m"}' });
    return { status: r.status, text: await r.text() };
  };
  try {
    const model404 = await post('/missing-model');
    assert.equal(model404.status, 404);
    assert.equal(results.get('/missing-model').code, 'model_not_found');

    const path404 = await post('/missing-path');
    assert.equal(path404.status, 404);
    assert.ok(!path404.text.includes('127.0.0.1'));
    assert.equal(results.get('/missing-path').handled, true);

    const err500 = await post('/boom');
    assert.equal(err500.status, 500);
    assert.ok(!err500.text.includes('aigw-secret'));
    assert.ok(!err500.text.includes('127.0.0.1'));
  } finally {
    await new Promise((r) => gateway.close(r));
    await new Promise((r) => kernel.close(r));
  }
});
