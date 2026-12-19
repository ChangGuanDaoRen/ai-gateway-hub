import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { normalizeConfig } from '../../src/server/config.mjs';
import { Gateway } from '../../src/server/gateway.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const GATEWAY_KEY = 'gw-retry-test-key';
const ADMIN_PASSWORD = 'admin-retry-test-pass';

function tempDir(tag) {
  return path.join(ROOT, 'temp', `retry-${tag}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function startMock() {
  const records = [];
  let failModels = false;
  let delayMs = 0;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    records.push({ path: u.pathname, at: Date.now() });
    const json = (status, obj) => {
      const b = Buffer.from(JSON.stringify(obj));
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(b.length) });
      res.end(b);
    };
    const done = () => {
      if (u.pathname.endsWith('/models')) {
        if (failModels && u.pathname === '/v1/models') return json(503, { error: { message: 'mock unavailable' } });
        return json(200, { object: 'list', data: [{ id: 'mock-chat' }] });
      }
      if (u.pathname.endsWith('/chat/completions')) {
        return json(200, {
          id: 'chatcmpl-retry', object: 'chat.completion', model: 'mock-chat',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        });
      }
      return json(404, { error: { message: 'not found' } });
    };
    if (delayMs > 0) setTimeout(done, delayMs); else done();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    server,
    base: `http://127.0.0.1:${server.address().port}`,
    records,
    setFail(v) { failModels = v; },
    setDelay(v) { delayMs = v; },
    modelsCalls() { return records.filter((r) => r.path === '/v1/models').length; },
  };
}

async function startGateway(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const secretsFile = path.join(dir, 'secrets.json');
  fs.writeFileSync(secretsFile, JSON.stringify({
    gatewayApiKey: GATEWAY_KEY, adminPassword: ADMIN_PASSWORD, workerKeys: {},
  }), 'utf8');
  const config = normalizeConfig({
    gateway: { host: '127.0.0.1', port: 0, autoStartWorkers: false },
    security: {
      apiKeyRef: 'local:gatewayApiKey', adminAuthRef: 'local:adminPassword', localSecretsFile: secretsFile,
    },
    storage: {
      modelCacheFile: path.join(dir, 'models.json'),
      providersFile: path.join(dir, 'providers.json'),
      providerSecretsFile: path.join(dir, 'provider-secrets.json'),
      workerStateFile: path.join(dir, 'worker-state.json'),
    },
    workers: [],
    limits: { modelCacheTtlMs: 50 },
  }, ROOT);
  const gateway = new Gateway(config, { root: ROOT });
  gateway.providers._retryPolicy = {
    failureThreshold: 2,
    baseDelayMs: 120,
    maxDelayMs: 600,
    jitterRatio: 0,
    maxAutoRetries: 3,
    budgetWindowMs: 60000,
  };
  gateway.providers._retryRandom = () => 0;
  await gateway.start();
  const base = gateway.url;
  const login = await fetch(`${base}/api/gateway/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: ADMIN_PASSWORD }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const csrf = (await login.json()).csrfToken;
  const adminFetch = async (p, opts = {}) => {
    const headers = { ...(opts.headers || {}), cookie };
    const method = String(opts.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') headers['x-aigw-csrf'] = csrf;
    let body = opts.body;
    if (body && typeof body === 'object') { headers['content-type'] = 'application/json'; body = JSON.stringify(body); }
    return fetch(`${base}${p}`, { ...opts, method, headers, body });
  };
  const apiFetch = async (p, opts = {}) => {
    const headers = { authorization: `Bearer ${GATEWAY_KEY}`, ...(opts.headers || {}) };
    let body = opts.body;
    if (body && typeof body === 'object') { headers['content-type'] = 'application/json'; body = JSON.stringify(body); }
    return fetch(`${base}${p}`, { ...opts, headers, body });
  };
  return { gateway, base, adminFetch, apiFetch };
}

test('provider retry: failed refresh is cooled down per instance; /v1/models and inference do not storm upstream', async () => {
  const dir = tempDir('cooldown');
  const mock = await startMock();
  const ctx = await startGateway(dir);
  try {
    const create = async (body) => {
      const r = await ctx.adminFetch('/api/gateway/providers', { method: 'POST', body });
      const text = await r.text();
      assert.equal(r.status, 201, text);
      return JSON.parse(text).provider;
    };
    await create({
      id: 'p1', preset: 'custom-openai', baseUrl: `${mock.base}/v1`,
      auth: { type: 'none' }, modelDiscovery: { mode: 'api', path: '/models' },
    });
    await create({
      id: 'p2', preset: 'custom-openai', baseUrl: `${mock.base}/v1b`,
      auth: { type: 'none' }, modelDiscovery: { mode: 'api', path: '/models' },
    });
    // Initial sync for both succeeds.
    let r = await ctx.adminFetch('/api/gateway/providers/p1/refresh-models', { method: 'POST', body: {} });
    assert.equal(r.status, 200);
    r = await ctx.adminFetch('/api/gateway/providers/p2/refresh-models', { method: 'POST', body: {} });
    assert.equal(r.status, 200);
    let models = await (await ctx.apiFetch('/v1/models')).json();
    assert.ok(models.data.some((m) => m.id === 'p1/mock-chat'));
    assert.ok(models.data.some((m) => m.id === 'p2/mock-chat'));

    // p1 fails; p2 stays available.
    mock.setFail(true);
    const beforeFail = mock.modelsCalls();
    r = await ctx.adminFetch('/api/gateway/providers/p1/refresh-models', { method: 'POST', body: {} });
    assert.equal(r.status, 502);
    assert.equal(mock.modelsCalls(), beforeFail + 1);
    const detail = (await (await ctx.adminFetch('/api/gateway/providers/p1')).json()).provider;
    assert.equal(detail.consecutiveFailures, 1);
    assert.equal(detail.circuitState, 'closed');
    assert.ok(detail.lastRefreshAttempt);
    assert.ok(detail.nextRetryAt);
    assert.equal(detail.health.ok, false);
    assert.equal(detail.lastError.startsWith('provider_upstream_error'), true);

    // Agent /v1/models and inference must not probe p1 during cooldown.
    const callsAfterFail = mock.modelsCalls();
    for (let i = 0; i < 5; i += 1) {
      const list = await ctx.apiFetch('/v1/models');
      assert.equal(list.status, 200);
      const data = await list.json();
      assert.ok(data.data.some((m) => m.id === 'p2/mock-chat'));
      assert.equal(data.data.some((m) => m.id === 'p1/mock-chat'), false);
    }
    const staleCall = await ctx.apiFetch('/v1/chat/completions', {
      method: 'POST', body: { model: 'p1/mock-chat', messages: [] },
    });
    assert.equal(staleCall.status, 503);
    assert.equal((await staleCall.json()).error.code, 'model_stale');
    assert.equal(mock.modelsCalls(), callsAfterFail, 'cooldown must stop repeated automatic network probes');

    // Admin model cache keeps stale diagnostics.
    const adminModels = await (await ctx.adminFetch('/api/gateway/models?provider=p1')).json();
    assert.equal(adminModels.models.length, 1);
    assert.equal(adminModels.models[0].stale, true);
    assert.equal(adminModels.models[0].available, false);

    // Exponential backoff: second failure waits longer and opens circuit at threshold 2.
    await sleep(160);
    const callsBeforeRetry = mock.modelsCalls();
    await ctx.apiFetch('/v1/models');
    // Discovery is background (stale-while-revalidate): /v1/models returns
    // immediately and the probe completes asynchronously.
    for (let i = 0; i < 80 && mock.modelsCalls() === callsBeforeRetry; i += 1) await sleep(25);
    assert.equal(mock.modelsCalls(), callsBeforeRetry + 1, 'automatic probe after cooldown');
    const detail2 = (await (await ctx.adminFetch('/api/gateway/providers/p1')).json()).provider;
    assert.equal(detail2.consecutiveFailures, 2);
    assert.equal(detail2.circuitState, 'open');
    const delay1 = Date.parse(detail.nextRetryAt) - Date.parse(detail.lastErrorAt);
    const delay2 = Date.parse(detail2.nextRetryAt) - Date.parse(detail2.lastErrorAt);
    assert.ok(delay2 > delay1, `expected backoff growth: ${delay1} -> ${delay2}`);

    // While circuit is open no automatic request probes.
    const openCalls = mock.modelsCalls();
    for (let i = 0; i < 3; i += 1) await ctx.apiFetch('/v1/models');
    assert.equal(mock.modelsCalls(), openCalls);

    // Manual sync bypasses cooldown and recovers, closing circuit.
    mock.setFail(false);
    r = await ctx.adminFetch('/api/gateway/providers/p1/refresh-models', { method: 'POST', body: {} });
    assert.equal(r.status, 200);
    assert.equal(mock.modelsCalls(), openCalls + 1);
    const recovered = (await (await ctx.adminFetch('/api/gateway/providers/p1')).json()).provider;
    assert.equal(recovered.consecutiveFailures, 0);
    assert.equal(recovered.circuitState, 'closed');
    assert.equal(recovered.nextRetryAt, null);
    assert.equal(recovered.health.ok, true);
    models = await (await ctx.apiFetch('/v1/models')).json();
    assert.ok(models.data.some((m) => m.id === 'p1/mock-chat'));
    const chat = await ctx.apiFetch('/v1/chat/completions', {
      method: 'POST', body: { model: 'p1/mock-chat', messages: [] },
    });
    assert.equal(chat.status, 200);
  } finally {
    try { await ctx.gateway.stop(); } catch {}
    await new Promise((resolve) => mock.server.close(() => resolve()));
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('provider retry: manual concurrent refresh is deduplicated and manual test bypasses cooldown', async () => {
  const dir = tempDir('manual');
  const mock = await startMock();
  const ctx = await startGateway(dir);
  try {
    const r = await ctx.adminFetch('/api/gateway/providers', {
      method: 'POST',
      body: {
        id: 'p1', preset: 'custom-openai', baseUrl: `${mock.base}/v1`,
        auth: { type: 'none' }, modelDiscovery: { mode: 'api', path: '/models' },
      },
    });
    assert.equal(r.status, 201);
    mock.setFail(true);
    // First failure.
    let res = await ctx.adminFetch('/api/gateway/providers/p1/refresh-models', { method: 'POST', body: {} });
    assert.equal(res.status, 502);
    const before = mock.modelsCalls();
    // Manual test bypasses cooldown and does not get cached as duplicate for
    // different actions; mock remains failed but call must happen.
    res = await ctx.adminFetch('/api/gateway/providers/p1/test', { method: 'POST', body: {} });
    assert.equal(res.status, 502);
    assert.equal(mock.modelsCalls(), before + 1);
    // Manual refresh during cooldown bypasses cooldown too.
    const beforeRefresh = mock.modelsCalls();
    res = await ctx.adminFetch('/api/gateway/providers/p1/refresh-models', { method: 'POST', body: {} });
    assert.equal(res.status, 502);
    assert.equal(mock.modelsCalls(), beforeRefresh + 1);

    // Concurrent manual refresh deduplicates network work for one instance.
    mock.setFail(false);
    mock.setDelay(120);
    const beforeDup = mock.modelsCalls();
    const [a, b] = await Promise.all([
      ctx.adminFetch('/api/gateway/providers/p1/refresh-models', { method: 'POST', body: {} }),
      ctx.adminFetch('/api/gateway/providers/p1/refresh-models', { method: 'POST', body: {} }),
    ]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal(mock.modelsCalls() - beforeDup, 1, 'same-instance concurrent refresh must share one in-flight call');
  } finally {
    try { await ctx.gateway.stop(); } catch {}
    await new Promise((resolve) => mock.server.close(() => resolve()));
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
