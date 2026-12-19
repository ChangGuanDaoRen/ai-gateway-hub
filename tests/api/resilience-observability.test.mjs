// Scheduler, discovery/inference decoupling, overload isolation, HTTP
// hardening, outbound network policy, Operation API and metrics.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { normalizeConfig } from '../../src/server/config.mjs';
import { Gateway } from '../../src/server/gateway.mjs';
import { ModelRefreshScheduler, classifyRefreshError } from '../../src/routing/refresh-scheduler.mjs';
import { InferenceGate } from '../../src/server/concurrency.mjs';
import {
  validateUrlSyntax, enforceOutboundPolicy, classifyIp, NetworkPolicyError,
} from '../../src/providers/network-policy.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const GATEWAY_KEY = 'gw-resilience-test-key';
const ADMIN_PASSWORD = 'admin-resilience-pass';

function tempDir(tag) {
  return path.join(ROOT, 'temp', `res-${tag}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function deferred() { let resolve; let reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; }

async function startMock() {
  const records = [];
  let failModels = false;
  let hangModels = false;
  let hangChat = null;
  let chatDelayMs = 0;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    records.push({ path: url.pathname, method: req.method });
    if (url.pathname.endsWith('/models')) {
      if (hangModels) return; // keep connection open
      if (failModels) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'mock unavailable' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'mock-chat' }] }));
      return;
    }
    if (url.pathname.endsWith('/chat/completions')) {
      let body = '';
      for await (const c of req) body += c;
      const parsed = JSON.parse(body || '{}');
      if (hangChat && parsed.model !== 'free-model') await hangChat.promise;
      if (chatDelayMs) await sleep(chatDelayMs);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-test', object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base, records,
    modelsCalls: () => records.filter((r) => r.path.endsWith('/models')).length,
    setFailModels(v) { failModels = v; },
    setHangModels(v) { hangModels = v; },
    setHangChat(d) { hangChat = d; },
    setChatDelay(ms) { chatDelayMs = ms; },
    close: () => new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    }),
  };
}

function makeConfig(dir, dirOverrides = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const secretsFile = path.join(dir, 'secrets.json');
  fs.writeFileSync(secretsFile, JSON.stringify({
    gatewayApiKey: GATEWAY_KEY, adminPassword: ADMIN_PASSWORD, workerKeys: {},
  }), 'utf8');
  return normalizeConfig({
    gateway: { host: '127.0.0.1', port: 0, autoStartWorkers: false, shutdownDrainTimeoutMs: 500, ...(dirOverrides.gateway || {}) },
    security: { apiKeyRef: 'local:gatewayApiKey', adminAuthRef: 'local:adminPassword', localSecretsFile: secretsFile },
    storage: {
      modelCacheFile: path.join(dir, 'models.json'),
      providersFile: path.join(dir, 'providers.json'),
      providerSecretsFile: path.join(dir, 'provider-secrets.json'),
      workerStateFile: path.join(dir, 'worker-state.json'),
    },
    workers: [],
    ...(dirOverrides.limits ? { limits: dirOverrides.limits } : {}),
    ...(dirOverrides.providerRetry ? { providerRetry: dirOverrides.providerRetry } : {}),
  }, ROOT);
}

async function startGateway(dir, overrides = {}) {
  const config = makeConfig(dir, overrides);
  const gateway = new Gateway(config, { root: ROOT });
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

test('refresh scheduler: bounded concurrency, dedupe, queue cap, manual priority, permanent/429/backoff/budget', async () => {
  const gate = deferred();
  const active = new Map();
  let peak = 0;
  let activeNow = 0;
  const calls = [];
  const sched = new ModelRefreshScheduler({
    ttlMs: 1000,
    maxConcurrent: 1,
    queueMax: 3,
    retryBudget: 2,
    retryBudgetWindowMs: 60000,
    retryPolicy: { baseDelayMs: 10, maxDelayMs: 100, jitterRatio: 0, failureThreshold: 3 },
    refreshFn: async (id, { auto }) => {
      calls.push({ id, auto });
      activeNow += 1;
      if (activeNow > peak) peak = activeNow;
      try {
        if (id === 'slow') { await gate.promise; return { ok: true }; }
        if (id === 'perm') { const e = new Error('bad config'); e.code = 'PROVIDER_CONFIG_INVALID'; e.status = 400; throw e; }
        if (id === 'limited') { const e = new Error('rate limited'); e.code = 'provider_rate_limited'; e.status = 429; e.retryAfterMs = 3000; throw e; }
        if (id === 'flaky') { const e = new Error('upstream down'); e.code = 'provider_upstream_error'; e.status = 502; throw e; }
        return { ok: true, id };
      } finally {
        activeNow -= 1;
      }
    },
  });
  // In-flight dedupe.
  const a1 = sched.scheduleManual('slow');
  const dup = sched.scheduleAuto('slow');
  assert.equal(dup.deduped, true);
  assert.equal(sched.scheduleAuto('slow').deduped, true);
  // Manual queued while auto waiting; bounded queue rejects beyond queueMax.
  const results = [];
  results.push(sched.scheduleManual('m1'));
  results.push(sched.scheduleAuto('a1'));
  results.push(sched.scheduleManual('m2'));
  const rejected = sched.scheduleAuto('a2'); // queue size is 3 → rejected
  assert.equal(rejected.rejected, true);
  assert.equal(rejected.reason, 'queue_full');
  gate.resolve();
  await Promise.all([a1, ...results]);
  assert.equal(peak, 1, 'global max concurrency respected');
  // Manual priority: after slow finishes, manual entries run before auto.
  const order = calls.map((c) => c.id);
  assert.ok(order.indexOf('m1') < order.indexOf('a1'));
  assert.ok(order.indexOf('m2') < order.indexOf('a1'));

  // Permanent error: auto retry is skipped afterwards.
  await assert.rejects(() => sched.scheduleManual('perm'), (e) => e.code === 'PROVIDER_CONFIG_INVALID');
  const permAuto = sched.scheduleAuto('perm');
  assert.equal(permAuto.skipped, true);
  assert.equal(permAuto.reason, 'permanent_error');

  // 429 Retry-After honored.
  await assert.rejects(() => sched.scheduleManual('limited'), (e) => e.code === 'provider_rate_limited');
  const st = sched.stats().sources.limited;
  assert.ok(Date.parse(st.nextAttemptAt) - Date.now() > 1000, 'Retry-After respected (3s)');
  assert.equal(sched.scheduleAuto('limited').reason, 'backoff');

  // Retry budget: two auto failures exhaust budget for further auto attempts.
  sched.scheduleAuto('flaky');
  await sleep(30);
  // flaky's first auto attempt consumed 1 budget; force second after backoff.
  sched.states.get('flaky').nextAttemptAt = 0;
  sched.scheduleAuto('flaky');
  await sleep(30);
  const budgetBlocked = sched.scheduleAuto('new-source');
  assert.equal(budgetBlocked.skipped, true);
  assert.equal(budgetBlocked.reason, 'retry_budget_exhausted');
  assert.equal(classifyRefreshError({ code: 'provider_rate_limited', status: 429 }).rateLimited, true);
  assert.equal(classifyRefreshError({ status: 401 }).permanent, true);
});

test('discovery does not block /v1/models or inference; slow/broken provider isolated, healthy provider serves', async () => {
  const dir = tempDir('isolation');
  const mockSlow = await startMock();
  const mockFast = await startMock();
  mockSlow.setHangModels(true);
  const ctx = await startGateway(dir, { limits: { modelCacheTtlMs: 50 } });
  try {
    for (const [id, mock] of [['slowp', mockSlow], ['fastp', mockFast]]) {
      const r = await ctx.adminFetch('/api/gateway/providers', {
        method: 'POST',
        body: { id, preset: 'custom-openai', baseUrl: `${mock.base}/v1`, auth: { type: 'none' }, modelDiscovery: { mode: 'api', path: '/models' }, timeoutMs: 30000 },
      });
      assert.equal(r.status, 201);
    }
    // Seed fastp manually (slowp refresh hangs in background).
    const seed = await ctx.adminFetch('/api/gateway/providers/fastp/refresh-models', { method: 'POST', body: {} });
    assert.equal(seed.status, 200);
    // Trigger background refresh of slowp (hanging upstream).
    ctx.gateway.scheduleBackgroundModelRefresh();
    await sleep(30);
    assert.equal(ctx.gateway.refreshScheduler.stats().inFlight.includes('slowp'), true, 'slow refresh running in background');
    const t0 = Date.now();
    const list = await ctx.apiFetch('/v1/models');
    const listMs = Date.now() - t0;
    assert.equal(list.status, 200);
    const data = await list.json();
    assert.ok(data.data.some((m) => m.id === 'fastp/mock-chat'), 'fast provider models available');
    assert.ok(listMs < 500, `/v1/models should not wait for slow refresh (took ${listMs}ms)`);
    // Inference to fastp is not blocked by slowp refresh.
    const t1 = Date.now();
    const chat = await ctx.apiFetch('/v1/chat/completions', {
      method: 'POST', body: { model: 'fastp/mock-chat', messages: [{ role: 'user', content: 'hi' }] },
    });
    const chatMs = Date.now() - t1;
    assert.equal(chat.status, 200);
    assert.ok(chatMs < 1000, `inference should not wait for unrelated refresh (took ${chatMs}ms)`);
    assert.equal(ctx.gateway.refreshScheduler.stats().inFlight.includes('slowp'), true);
  } finally {
    await ctx.gateway.stop();
    await mockSlow.close();
    await mockFast.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('refresh failure keeps last known catalog as stale (not routable) and admin still sees diagnostics', async () => {
  const dir = tempDir('stale-catalog');
  const mock = await startMock();
  const ctx = await startGateway(dir, { limits: { modelCacheTtlMs: 50 } });
  try {
    const r = await ctx.adminFetch('/api/gateway/providers', {
      method: 'POST', body: { id: 'p1', preset: 'custom-openai', baseUrl: `${mock.base}/v1`, auth: { type: 'none' }, modelDiscovery: { mode: 'api', path: '/models' } },
    });
    assert.equal(r.status, 201);
    const seed = await ctx.adminFetch('/api/gateway/providers/p1/refresh-models', { method: 'POST', body: {} });
    assert.equal(seed.status, 200);
    mock.setFailModels(true);
    const failed = await ctx.adminFetch('/api/gateway/providers/p1/refresh-models', { method: 'POST', body: {} });
    assert.equal(failed.status, 502);
    const admin = await (await ctx.adminFetch('/api/gateway/models?provider=p1')).json();
    assert.equal(admin.models.length, 1, 'last known model catalog retained');
    assert.equal(admin.models[0].stale, true);
    assert.equal(admin.models[0].available, false);
    const list = await (await ctx.apiFetch('/v1/models')).json();
    assert.equal(list.data.some((m) => m.id === 'p1/mock-chat'), false, 'stale models are not advertised to agents');
  } finally {
    await ctx.gateway.stop();
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('per-provider overload returns 429 with Retry-After while other provider and admin API stay responsive', async () => {
  const dir = tempDir('overload');
  const mockA = await startMock();
  const mockB = await startMock();
  const gate = deferred();
  mockA.setHangChat(gate);
  const ctx = await startGateway(dir, {
    limits: {
      providerMaxConcurrentRequests: 1, providerMaxConcurrentSse: 1,
      providerQueueMax: 1, providerQueueWaitMs: 5000, maxConcurrentSse: 8,
    },
  });
  try {
    for (const [id, mock] of [['pa', mockA], ['pb', mockB]]) {
      const r = await ctx.adminFetch('/api/gateway/providers', {
        method: 'POST', body: { id, preset: 'custom-openai', baseUrl: `${mock.base}/v1`, auth: { type: 'none' }, modelDiscovery: { mode: 'api', path: '/models' } },
      });
      assert.equal(r.status, 201);
      const ref = await ctx.adminFetch(`/api/gateway/providers/${id}/refresh-models`, { method: 'POST', body: {} });
      assert.equal(ref.status, 200);
    }
    const first = ctx.apiFetch('/v1/chat/completions', { method: 'POST', body: { model: 'pa/mock-chat', messages: [] } });
    await sleep(30);
    const queued = ctx.apiFetch('/v1/chat/completions', { method: 'POST', body: { model: 'pa/mock-chat', messages: [] } });
    await sleep(20);
    const overloaded = await ctx.apiFetch('/v1/chat/completions', { method: 'POST', body: { model: 'pa/mock-chat', messages: [] } });
    assert.equal(overloaded.status, 429);
    assert.equal(overloaded.headers.get('retry-after'), '1');
    const oj = await overloaded.json();
    assert.equal(oj.error.code, 'provider_overloaded');
    // Another provider is unaffected.
    const other = await ctx.apiFetch('/v1/chat/completions', { method: 'POST', body: { model: 'pb/mock-chat', messages: [] } });
    assert.equal(other.status, 200);
    // Admin API remains responsive while pa is saturated.
    const t0 = Date.now();
    const statusRes = await ctx.adminFetch('/api/gateway/status');
    assert.equal(statusRes.status, 200);
    assert.ok(Date.now() - t0 < 500);
    gate.resolve();
    assert.equal((await first).status, 200);
    assert.equal((await queued).status, 200);
    const m = ctx.gateway.getMetrics();
    assert.equal(m.inferenceGate.providers.pa.totalRejected >= 1, true);
  } finally {
    await ctx.gateway.stop();
    await mockA.close(); await mockB.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('inference gate: queue wait timeout and global SSE cap reject with explicit errors; release restores capacity', async () => {
  const gate2 = new InferenceGate({ perProviderMax: 1, perProviderSseMax: 1, queueMax: 5, queueWaitMs: 40, maxConcurrentSse: 1 });
  const rel = await gate2.acquire('x', { sse: true });
  const waiting = gate2.acquire('x', { sse: false });
  await assert.rejects(() => waiting, (e) => e.code === 'provider_queue_timeout' && e.status === 503);
  // Global SSE saturation: another provider SSE rejected with 503.
  await assert.rejects(() => gate2.acquire('y', { sse: true }), (e) => e.code === 'provider_overloaded' && e.status === 503);
  // Non-SSE on other provider still allowed.
  const relY = await gate2.acquire('y', { sse: false });
  relY();
  rel();
  const after = await gate2.acquire('x', { sse: true });
  after();
  assert.equal(gate2.stats().sseActive, 0);
});

test('HTTP hardening: nonzero timeouts, slow headers dropped, concurrency overload 503 + request id + readyz/metrics', async () => {
  const dir = tempDir('http-hardening');
  const ctx = await startGateway(dir, {
    gateway: { requestTimeoutMs: 1500, headersTimeoutMs: 1000, keepAliveTimeoutMs: 500, maxHeadersCount: 100, maxRequestsPerSocket: 10 },
    limits: { maxConcurrentRequests: 1, maxAdminConcurrentRequests: 8 },
  });
  try {
    const s = ctx.gateway.httpServer;
    assert.equal(s.requestTimeout, 1500);
    assert.equal(s.headersTimeout, 1000);
    assert.equal(s.keepAliveTimeout, 500);
    assert.equal(s.maxHeadersCount, 100);
    assert.equal(s.maxRequestsPerSocket, 10);
    const h = await fetch(`${ctx.base}/healthz`);
    assert.equal(h.status, 200);
    assert.ok(h.headers.get('x-request-id'), 'request id header present');
    const h2 = await fetch(`${ctx.base}/readyz`);
    assert.equal(h2.status, 200);
    assert.equal((await h2.json()).ready, true);

    // Slow headers: open raw socket, send partial header, expect server closes/408 within timeout.
    const port = ctx.gateway.port;
    const closed = await new Promise((resolve) => {
      const sock = net.connect(port, '127.0.0.1', () => {
        sock.write('GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Slow: ');
      });
      let data = '';
      const timer = setTimeout(() => { sock.destroy(); resolve({ closed: false, data }); }, 3000);
      sock.on('data', (d) => { data += d.toString(); });
      sock.on('close', () => { clearTimeout(timer); resolve({ closed: true, data }); });
      sock.on('error', () => { clearTimeout(timer); resolve({ closed: true, data }); });
    });
    assert.equal(closed.closed, true, 'slow header connection was closed by server');
    assert.ok(closed.data.includes('408') || closed.data === '' || closed.data.includes('400'), `unexpected slow-header response: ${closed.data.slice(0, 60)}`);

    // Global concurrency cap=1: hold one inference request open then a second /v1 request gets 503 overloaded.
    const mock = await startMock();
    const hold = deferred();
    mock.setHangChat(hold);
    const r = await ctx.adminFetch('/api/gateway/providers', {
      method: 'POST', body: { id: 'p1', preset: 'custom-openai', baseUrl: `${mock.base}/v1`, auth: { type: 'none' }, modelDiscovery: { mode: 'api', path: '/models' } },
    });
    assert.equal(r.status, 201);
    await ctx.adminFetch('/api/gateway/providers/p1/refresh-models', { method: 'POST', body: {} });
    const inflight = ctx.apiFetch('/v1/chat/completions', { method: 'POST', body: { model: 'p1/mock-chat', messages: [] } });
    await sleep(40);
    const over = await ctx.apiFetch('/v1/chat/completions', { method: 'POST', body: { model: 'p1/mock-chat', messages: [] } });
    assert.equal(over.status, 503);
    assert.equal(over.headers.get('retry-after'), '1');
    assert.equal((await over.json()).error.code, 'overloaded');
    // Admin API has its own concurrency pool and is still served.
    const admin = await ctx.adminFetch('/api/gateway/status');
    assert.equal(admin.status, 200);
    hold.resolve();
    assert.equal((await inflight).status, 200);
    await mock.close();

    // Metrics reflect requests, status classes and bounded labels.
    const metrics = await (await ctx.adminFetch('/api/gateway/metrics')).json();
    assert.ok(metrics.http.counters.some((c) => c.name === 'http_requests_total'));
    assert.ok(metrics.http.histograms.some((h) => h.name === 'http_request_duration_ms'));
    assert.ok(Array.isArray(metrics.refresh.inFlight));
    assert.ok(metrics.process.memory.rss > 0);
  } finally {
    await ctx.gateway.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('operation API: server-side records, details, cancel refusal and readiness after stop', async () => {
  const dir = tempDir('ops-api');
  const mock = await startMock();
  const ctx = await startGateway(dir);
  try {
    const r = await ctx.adminFetch('/api/gateway/providers', {
      method: 'POST', body: { id: 'p1', preset: 'custom-openai', baseUrl: `${mock.base}/v1`, auth: { type: 'none' }, modelDiscovery: { mode: 'api', path: '/models' } },
    });
    assert.equal(r.status, 201);
    const opRes = await ctx.adminFetch('/api/gateway/operations', {
      method: 'POST', body: { resourceType: 'provider', resourceId: 'p1', action: 'refresh-models' },
    });
    assert.equal(opRes.status, 200);
    const opBody = await opRes.json();
    assert.equal(opBody.ok, true);
    assert.match(opBody.operationId, /^op_/);
    assert.equal(opBody.operation.resourceId, 'p1');
    assert.equal(opBody.operation.action, 'refresh-models');
    assert.equal(opBody.operation.status, 'succeeded');
    assert.ok(opBody.operation.endedAt);
    const list = await (await ctx.adminFetch('/api/gateway/operations?resourceId=p1')).json();
    assert.ok(list.operations.some((o) => o.operationId === opBody.operationId));
    const detail = await ctx.adminFetch(`/api/gateway/operations/${opBody.operationId}`);
    assert.equal(detail.status, 200);
    assert.equal((await detail.json()).operation.operationId, opBody.operationId);
    // Finished operation cannot be cancelled (explicit error, not fake success).
    const cancel = await ctx.adminFetch(`/api/gateway/operations/${opBody.operationId}/cancel`, { method: 'POST', body: {} });
    assert.equal(cancel.status, 409);
    assert.equal((await cancel.json()).code, 'operation_already_finished');
    const missing = await ctx.adminFetch('/api/gateway/operations/op_00000000-0000-0000-0000-000000000000');
    assert.equal(missing.status, 404);
    // Provider summary exposes lifecycle fields and last operation id.
    const detailP = await (await ctx.adminFetch('/api/gateway/providers/p1')).json();
    assert.equal(detailP.provider.desiredState, 'running');
    assert.equal(detailP.provider.observedState, 'running');
    assert.equal(detailP.provider.lastOperation.operationId, opBody.operationId);
    // Readiness becomes false after stop.
    await ctx.gateway.stop();
    const ready = ctx.gateway.getReadiness();
    assert.equal(ready.ready, false);
    assert.ok(ready.reasons.includes('not_started') || ready.reasons.includes('shutting_down'));
  } finally {
    try { await ctx.gateway.stop(); } catch {}
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('outbound network policy: syntax, loopback, private opt-in, special ranges, DNS resolution and IPv4/IPv6', async () => {
  assert.throws(() => validateUrlSyntax('https://user:pass@example.com/v1'), (e) => e.code === 'PROVIDER_CONFIG_INVALID');
  assert.throws(() => validateUrlSyntax('http://example.com/v1'), (e) => e.code === 'PROVIDER_CONFIG_INVALID');
  assert.equal(validateUrlSyntax('https://example.com/v1').host, 'example.com');
  assert.equal(validateUrlSyntax('http://127.0.0.1:9999/v1').addressKind, 'loopback');
  assert.equal(validateUrlSyntax('https://[::1]:8443/v1').addressKind, 'loopback');
  // Private literal requires explicit opt-in for cloud.
  assert.throws(() => validateUrlSyntax('https://10.0.0.5/v1', { kind: 'cloud-api' }), (e) => e.code === 'provider_address_blocked');
  assert.equal(validateUrlSyntax('https://10.0.0.5/v1', { kind: 'cloud-api', allowPrivateAddresses: true }).addressKind, 'private');
  assert.throws(() => validateUrlSyntax('https://192.168.1.10/v1', { kind: 'local-runtime' }), (e) => e.code === 'LOCAL_RUNTIME_LOOPBACK_ONLY');
  assert.equal(validateUrlSyntax('https://192.168.1.10/v1', { kind: 'cloud-api', allowPrivateAddresses: true }).addressKind, 'private');
  // Special-purpose ranges blocked even with private opt-in.
  for (const bad of ['https://169.254.169.254/latest', 'https://0.0.0.0/v1', 'https://224.0.0.1/v1', 'https://[fe80::1]/v1', 'https://[ff02::1]/v1']) {
    assert.throws(() => validateUrlSyntax(bad, { kind: 'cloud-api', allowPrivateAddresses: true }),
      (e) => e instanceof NetworkPolicyError && e.code === 'provider_address_blocked', bad);
  }
  assert.equal(validateUrlSyntax('https://[fc00::1]/v1', { kind: 'cloud-api', allowPrivateAddresses: true }).addressKind, 'private');
  assert.throws(() => validateUrlSyntax('https://[fc00::1]/v1', { kind: 'cloud-api' }), (e) => e.code === 'provider_address_blocked');
  // classifyIp IPv4-mapped IPv6.
  assert.equal(classifyIp('::ffff:10.0.0.1').kind, 'private');
  assert.equal(classifyIp('::ffff:8.8.8.8').kind, 'public');

  // DNS resolution: private answer rejected unless allowed; public passes; DNS failure tolerated.
  const lookupPrivate = async () => [{ address: '10.1.2.3', family: 4 }];
  await assert.rejects(
    () => enforceOutboundPolicy('https://internal.example/v1', { kind: 'cloud-api', lookup: lookupPrivate }),
    (e) => e.code === 'provider_address_blocked',
  );
  const allowed = await enforceOutboundPolicy('https://internal.example/v1', { kind: 'cloud-api', allowPrivateAddresses: true, lookup: lookupPrivate });
  assert.equal(allowed.addresses[0].address, '10.1.2.3');
  const publicRes = await enforceOutboundPolicy('https://api.example.com/v1', { kind: 'cloud-api', lookup: async () => [{ address: '93.184.216.34', family: 4 }] });
  assert.equal(publicRes.addresses[0].address, '93.184.216.34');
  const dnsFail = await enforceOutboundPolicy('https://offline.invalid/v1', { kind: 'cloud-api', lookup: async () => { throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }); } });
  assert.equal(dnsFail.dnsError, 'ENOTFOUND');
  // Provider config rejects private literal without opt-in and accepts with opt-in.
  const dir = tempDir('net-policy');
  try {
    const gw = new Gateway(makeConfig(dir), { root: ROOT });
    assert.throws(() => gw.providers.create({
      id: 'priv1', preset: 'custom-openai', baseUrl: 'https://10.9.8.7/v1', auth: { type: 'none' }, modelDiscovery: { mode: 'manual' }, manualModels: ['m'],
    }), (e) => e.code === 'provider_address_blocked');
    const ok = gw.providers.create({
      id: 'priv2', preset: 'custom-openai', baseUrl: 'https://10.9.8.7/v1', auth: { type: 'none' },
      modelDiscovery: { mode: 'manual' }, manualModels: ['m'], networkPolicy: { allowPrivateAddresses: true },
    });
    assert.equal(ok.networkPolicy.allowPrivateAddresses, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('logs and operation records are redacted', async () => {
  const dir = tempDir('redact');
  const mock = await startMock();
  const ctx = await startGateway(dir);
  try {
    const secret = 'sk-super-secret-value-1234567890';
    const r = await ctx.adminFetch('/api/gateway/providers', {
      method: 'POST', body: { id: 'p1', preset: 'custom-openai', baseUrl: `${mock.base}/v1`, apiKey: secret, modelDiscovery: { mode: 'api', path: '/models' } },
    });
    assert.equal(r.status, 201);
    const body = await r.text();
    assert.equal(body.includes(secret), false, 'secret never echoed by API');
    // Force an upstream error whose message contains a token-like string.
    mock.setFailModels(true);
    await ctx.adminFetch('/api/gateway/providers/p1/refresh-models', { method: 'POST', body: {} }).catch(() => {});
    const events = ctx.gateway.events.tail(200).join('\n');
    assert.equal(events.includes(secret), false);
    const ops = JSON.stringify(ctx.gateway.operations.list());
    assert.equal(ops.includes(secret), false);
    const metrics = JSON.stringify(ctx.gateway.getMetrics());
    assert.equal(metrics.includes(secret), false);
    // Metrics labels are bounded ('_other' after 64 distinct values).
    const mreg = ctx.gateway.metrics;
    for (let i = 0; i < 100; i += 1) mreg.inc('cardinality_probe_total', { probe: `v${i}` });
    const snap = mreg.snapshot();
    assert.ok(snap.cardinality.labelValues.probe <= 64);
    assert.ok(snap.counters.some((c) => c.labels.probe === '_other'));
  } finally {
    await ctx.gateway.stop();
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('adaptive poller: faster when active, exponential backoff on failure, pauses hidden, immediate resume', async () => {
  const src = fs.readFileSync(path.join(ROOT, 'public/js/core/poller.js'), 'utf8');
  // Import the browser module in Node (it has no DOM-at-import-time deps).
  const mod = await import(`data:text/javascript;base64,${Buffer.from(src).toString('base64')}`);
  const timers = [];
  let nextId = 1;
  const doc = {
    hidden: false, listeners: {},
    addEventListener(e, f) { (this.listeners[e] ||= []).push(f); },
    removeEventListener(e, f) { this.listeners[e] = (this.listeners[e] || []).filter((x) => x !== f); },
    emit(e) { for (const f of [...(this.listeners[e] || [])]) f(); },
  };
  const win = {
    listeners: {},
    addEventListener(e, f) { (this.listeners[e] ||= []).push(f); },
    removeEventListener(e, f) { this.listeners[e] = (this.listeners[e] || []).filter((x) => x !== f); },
    emit(e) { for (const f of [...(this.listeners[e] || [])]) f(); },
  };
  const setTimeoutFn = (fn, ms) => { const t = { id: nextId++, fn, ms, cleared: false }; timers.push(t); return t; };
  const clearTimeoutFn = (t) => { if (t) t.cleared = true; };
  let active = false; let failNext = false; let ticks = 0;
  const poller = new mod.AdaptivePoller({
    tick: async () => { ticks += 1; return !failNext; },
    idleMs: 5000, activeMs: 2000, maxBackoffMs: 8000,
    isActive: () => active, documentRef: doc, windowRef: win, setTimeoutFn, clearTimeoutFn,
  });
  const liveTimer = () => [...timers].reverse().find((t) => !t.cleared);
  const flush = async (ms) => {
    const t = liveTimer();
    assert.ok(t, 'a scheduled timer exists');
    if (ms !== undefined) assert.equal(t.ms, ms);
    t.cleared = true;
    t.fn();
    await sleep(0);
  };
  poller.start();
  await flush(0);
  assert.equal(ticks, 1);
  assert.equal(liveTimer().ms, 5000, 'idle interval');
  active = true;
  await flush(5000);
  assert.equal(liveTimer().ms, 2000, 'active interval is faster');
  failNext = true;
  await flush(2000);
  assert.equal(liveTimer().ms, 5000, 'first failure backs off');
  await flush(5000); // fail again → failures=2
  assert.ok(liveTimer().ms >= 8000, `backoff grows (got ${liveTimer().ms})`);
  failNext = false;
  // Hidden tab pauses; visible triggers immediate tick.
  doc.hidden = true;
  doc.emit('visibilitychange');
  assert.equal(liveTimer(), undefined, 'paused while hidden');
  doc.hidden = false;
  doc.emit('visibilitychange');
  assert.equal(liveTimer().ms, 0, 'immediate sync when visible again');
  await flush(0);
  // Network recovery triggers immediate sync.
  win.emit('online');
  assert.equal(liveTimer().ms, 0, 'immediate sync on online');
  poller.stop();
  assert.equal(liveTimer(), undefined, 'stopped poller leaves no timer');
});
