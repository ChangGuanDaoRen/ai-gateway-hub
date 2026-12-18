import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { normalizeConfig } from '../../src/server/config.mjs';
import { Gateway } from '../../src/server/gateway.mjs';
import { HostedRuntimeProcess } from '../../src/providers/local/runtime-process.mjs';
import { isProcessAlive } from '../../src/process/process-identity.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const PY_FIXTURE = path.join(ROOT, 'tests', 'ipc', 'fixtures', 'python_worker.py');
const RUNTIME_FIXTURE = path.join(ROOT, 'tests', 'fixtures', 'local_runtime_fixture.mjs');
const GATEWAY_KEY = 'gw-process-test-key';
const ADMIN_PASSWORD = 'admin-process-test-pass';

function tempDir(tag) {
  return path.join(ROOT, 'temp', `process-${tag}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
function makeGatewayConfig(dir, { workers = [], gatewayExtra = {} } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const secretsFile = path.join(dir, 'secrets.json');
  fs.writeFileSync(secretsFile, JSON.stringify({
    gatewayApiKey: GATEWAY_KEY, adminPassword: ADMIN_PASSWORD, workerKeys: { w1: 'wk-process-test' },
  }), 'utf8');
  return normalizeConfig({
    gateway: { host: '127.0.0.1', port: 0, autoStartWorkers: false, shutdownDrainTimeoutMs: 1200, ...gatewayExtra },
    security: { apiKeyRef: 'local:gatewayApiKey', adminAuthRef: 'local:adminPassword', localSecretsFile: secretsFile },
    storage: {
      modelCacheFile: path.join(dir, 'models.json'),
      providersFile: path.join(dir, 'providers.json'),
      providerSecretsFile: path.join(dir, 'provider-secrets.json'),
      workerStateFile: path.join(dir, 'worker-state.json'),
    },
    workers,
  }, ROOT);
}
async function loginCtx(ctx) {
  const base = ctx.base;
  const login = await fetch(`${base}/api/gateway/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: ADMIN_PASSWORD }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const csrf = (await login.json()).csrfToken;
  ctx.adminFetch = async (p, opts = {}) => {
    const headers = { ...(opts.headers || {}), cookie };
    const method = String(opts.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') headers['x-aigw-csrf'] = csrf;
    let body = opts.body;
    if (body && typeof body === 'object') { headers['content-type'] = 'application/json'; body = JSON.stringify(body); }
    return fetch(`${base}${p}`, { ...opts, method, headers, body });
  };
  ctx.apiFetch = async (p, opts = {}) => {
    const headers = { authorization: `Bearer ${GATEWAY_KEY}`, ...(opts.headers || {}) };
    let body = opts.body;
    if (body && typeof body === 'object') { headers['content-type'] = 'application/json'; body = JSON.stringify(body); }
    return fetch(`${base}${p}`, { ...opts, headers, body });
  };
}
function workerConfig(id, dir, extra = {}) {
  return {
    id, adapter: 'test', displayName: `Worker ${id}`, enabled: true, autoStart: false,
    command: 'python', args: ['-X', 'utf8', '-u', PY_FIXTURE], cwd: '.',
    adminPrefix: `/admin/${id}/`, apiProtocols: ['chat.completions', 'responses', 'messages'],
    secretRefs: [{ env: 'API_KEY', ref: 'local:workerKeys.w1' }],
    dataDir: path.join(dir, `worker-${id}`),
    ...extra,
  };
}

test('worker lifecycle: start failures return failure status and clean child; identity failure cleans up direct child', async () => {
  const dir = tempDir('worker-fail');
  const missing = workerConfig('w1', dir, { command: path.join(dir, 'definitely-missing.exe'), secretRefs: [] });
  const hangScript = path.join(dir, 'hang.py');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(hangScript, 'import time\nwhile True:\n    time.sleep(1)\n', 'utf8');
  const ipcFail = workerConfig('w2', dir, {
    command: 'python', args: ['-X', 'utf8', '-u', hangScript], secretRefs: [], readyTimeoutMs: 300,
  });
  const ctx = { gateway: null, base: null };
  try {
    const config = makeGatewayConfig(dir, { workers: [missing, ipcFail] });
    ctx.gateway = new Gateway(config, { root: ROOT });
    await ctx.gateway.start();
    ctx.base = ctx.gateway.url;
    await loginCtx(ctx);

    let res = await ctx.adminFetch('/api/gateway/workers/w1/start', { method: 'POST', body: {} });
    const w1Fail = await res.json();
    assert.ok(res.status >= 400, `worker start failure must not be 2xx: ${res.status}`);
    assert.equal(w1Fail.ok, false);
    assert.equal(w1Fail.action, 'start');
    assert.equal(w1Fail.status.process, 'failed');
    assert.ok(w1Fail.error?.code);

    res = await ctx.adminFetch('/api/gateway/workers/w2/start', { method: 'POST', body: {} });
    const w2Fail = await res.json();
    assert.ok(res.status >= 400, `IPC init failure must not be 2xx: ${res.status}`);
    assert.equal(w2Fail.ok, false);
    assert.equal(w2Fail.status.process, 'failed');
    assert.ok(w2Fail.status.ipc === 'error' || w2Fail.status.ipc === 'disconnected');
    // The hung child must have been killed during start failure cleanup.
    assert.equal(ctx.gateway.workers.get('w2').status().pid, null);

    // Identity capture failure on an otherwise healthy worker: cleanup child,
    // mark failed, and return non-2xx from admin API.
    const w3 = workerConfig('w3', dir, { secretRefs: [] });
    const gw3Dir = tempDir('worker-idfail');
    const gw3 = new Gateway(makeGatewayConfig(gw3Dir, { workers: [w3] }), { root: ROOT });
    await gw3.start();
    const worker = gw3.workers.get('w3');
    let capturedPid = null;
    worker._captureIdentity = async (pid) => { capturedPid = pid; throw new Error('mock identity unavailable'); };
    await gw3.stop();
    // Use direct worker start while gateway is stopped (worker lifecycle test).
    const status = await worker.start();
    assert.equal(status.process, 'failed');
    assert.match(status.lastError, /identity capture failed/);
    assert.ok(capturedPid > 0);
    assert.equal(isProcessAlive(capturedPid), false, 'child must be cleaned up after identity capture failure');
    assert.equal(worker.status().pid, null);
    try { fs.rmSync(gw3Dir, { recursive: true, force: true }); } catch {}
  } finally {
    try { await ctx.gateway?.stop(); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('worker lifecycle: stop refusal is reported as failure and retains process ownership; successful stop returns 200', async () => {
  const dir = tempDir('worker-stop');
  const ctx = { gateway: null, base: null };
  try {
    const config = makeGatewayConfig(dir, { gatewayExtra: { shutdownDrainTimeoutMs: 200 }, workers: [workerConfig('w1', dir)] });
    ctx.gateway = new Gateway(config, { root: ROOT });
    await ctx.gateway.start();
    ctx.base = ctx.gateway.url;
    await loginCtx(ctx);
    let res = await ctx.adminFetch('/api/gateway/workers/w1/start', { method: 'POST', body: {} });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).ok, true);
    const worker = ctx.gateway.workers.get('w1');
    const pid = worker.status().pid;
    assert.ok(pid > 0);
    // Simulate a process that refuses to exit: stop must return 500, ok=false,
    // process=failed with PID retained (no false success).
    const realAlive = worker._isAlive.bind(worker);
    const realCheck = worker._checkIdentity.bind(worker);
    const realStop = worker._stopVerified.bind(worker);
    const realClientClose = worker._client.close.bind(worker._client);
    worker._client.close = async () => ({ graceful: false });
    worker._isAlive = () => true;
    worker._checkIdentity = async () => ({ ok: true });
    worker._stopVerified = async () => ({ ok: false, reason: 'still_alive' });
    res = await ctx.adminFetch('/api/gateway/workers/w1/stop', { method: 'POST', body: {} });
    const refused = await res.json();
    assert.equal(res.status, 500);
    assert.equal(refused.ok, false);
    assert.equal(refused.status.process, 'failed');
    assert.equal(refused.status.pid, pid);
    assert.match(refused.error?.code || '', /worker_stop_failed/);

    // Restore real operations and verify the child can still be stopped cleanly.
    worker._client.close = realClientClose;
    worker._isAlive = realAlive;
    worker._checkIdentity = realCheck;
    worker._stopVerified = realStop;
    worker._client?.kill?.('SIGTERM');
    const deadline = Date.now() + 1500;
    while (isProcessAlive(pid) && Date.now() < deadline) await sleep(30);
    res = await ctx.adminFetch('/api/gateway/workers/w1/stop', { method: 'POST', body: {} });
    assert.equal(res.status, 200);
    const stopped = await res.json();
    assert.equal(stopped.ok, true);
    assert.equal(stopped.status.process, 'stopped');
  } finally {
    try { await ctx.gateway?.stop(); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('hosted runtime: identity capture failure cleans real child; cleanup-pending blocks restart and preserves PID', async () => {
  const dir = tempDir('hosted');
  const port = await freePort();
  const config = {
    id: 'rt-1', baseUrl: `http://127.0.0.1:${port}`,
    hosting: {
      enabled: true, command: process.execPath, args: [RUNTIME_FIXTURE, String(port)],
      cwd: '.', env: {}, envRefs: {}, stopTimeoutMs: 600, readyTimeoutMs: 3000,
    },
  };
  try {
    let capturedPid = null;
    const hosted = new HostedRuntimeProcess(config, {
      root: ROOT, secretStore: null, logger: () => {}, onExit: () => {},
      captureIdentity: async (pid) => { capturedPid = pid; throw new Error('mock capture failure'); },
    });
    const err = await hosted.start().catch((e) => e);
    assert.ok(err);
    assert.equal(err.code, 'RUNTIME_START_FAILED');
    assert.ok(capturedPid > 0);
    const deadline = Date.now() + 1200;
    while (isProcessAlive(capturedPid) && Date.now() < deadline) await sleep(30);
    assert.equal(isProcessAlive(capturedPid), false, 'real spawned child should be cleaned up after identity failure');
    assert.equal(hosted.status().cleanupPending, false);
    assert.equal(hosted.status().pid, null);
    assert.equal(hosted.isOwned(), false);

    // Fake child that refuses SIGTERM/SIGKILL: retain cleanupPending + PID and
    // forbid starting the same runtime again until cleanup succeeds.
    class FakeChild extends EventEmitter {
      constructor() {
        super();
        this.pid = 424242;
        this.exitCode = null;
        this.signalCode = null;
        this.stdout = new PassThrough();
        this.stderr = new PassThrough();
        this.kills = [];
      }
      kill(signal) { this.kills.push(signal); return true; }
    }
    const child = new FakeChild();
    const fakePort = await freePort();
    const fakeHosted = new HostedRuntimeProcess({
      ...config, id: 'rt-fake', baseUrl: `http://127.0.0.1:${fakePort}`,
      hosting: { ...config.hosting, args: [] },
    }, {
      root: ROOT, secretStore: null, logger: () => {}, onExit: () => {},
      spawnImpl: () => { setTimeout(() => child.emit('spawn'), 0); return child; },
      captureIdentity: async () => { throw new Error('mock capture failed'); },
      isAlive: () => true,
    });
    fakeHosted._waitForExit = async () => false;
    const fakeErr = await fakeHosted.start().catch((e) => e);
    assert.equal(fakeErr.code, 'RUNTIME_START_FAILED');
    assert.equal(fakeHosted.status().cleanupPending, true);
    assert.equal(fakeHosted.status().pid, 424242);
    assert.equal(fakeHosted.isOwned(), true);
    assert.ok(child.kills.includes('SIGTERM') && child.kills.includes('SIGKILL'));
    const busy = await fakeHosted.start().catch((e) => e);
    assert.equal(busy.code, 'RUNTIME_PROCESS_BUSY');
    assert.equal(busy.status, 409);
    const shutdown = await fakeHosted.shutdown();
    assert.equal(shutdown.ok, false);
    assert.equal(fakeHosted.status().cleanupPending, true);
    assert.equal(fakeHosted.status().pid, 424242);
    forceCleanupFake(fakeHosted);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

function forceCleanupFake(hosted) {
  try { hosted.forceStopSync(); } catch {}
  assert.equal(hosted._child?.pid, 424242);
  assert.equal(hosted.status().cleanupPending, true);
}

test('hosted runtime: external service is never stopped by stop/shutdown', async () => {
  const server = http.createServer((req, res) => { res.writeHead(200); res.end('ok'); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const hosted = new HostedRuntimeProcess({
      id: 'external-rt', baseUrl: `http://127.0.0.1:${port}`,
      hosting: { enabled: true, command: 'not-used', args: [], env: {}, envRefs: {}, stopTimeoutMs: 500 },
    }, { root: ROOT, secretStore: null, logger: () => {}, onExit: () => {} });
    const stop = await hosted.stop();
    assert.equal(stop.ok, false);
    assert.equal(stop.reason, 'not_gateway_owned');
    const shutdown = await hosted.shutdown();
    assert.equal(shutdown.skipped, true);
    const res = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'ok');
  } finally {
    await new Promise((resolve) => server.close(() => resolve()));
  }
});

test('gateway shutdown: drains active request, force-closes long SSE with counts, and is idempotent', async () => {
  const dir = tempDir('shutdown');
  let mockServer;
  try {
    mockServer = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname.endsWith('/chat/completions')) {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          let parsed = {};
          try { parsed = JSON.parse(body); } catch {}
          if (parsed.stream) {
            res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
            let i = 0;
            const timer = setInterval(() => {
              if (res.writableEnded || res.destroyed) { clearInterval(timer); return; }
              res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `c${i}` } }] })}\n\n`);
              i += 1;
            }, 40);
            res.on('close', () => clearInterval(timer));
            return;
          }
          setTimeout(() => {
            const b = Buffer.from(JSON.stringify({
              id: 'chatcmpl-slow', object: 'chat.completion', model: parsed.model,
              choices: [{ index: 0, message: { role: 'assistant', content: 'slow ok' }, finish_reason: 'stop' }],
            }));
            res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(b.length) });
            res.end(b);
          }, 220);
        });
        return;
      }
      if (u.pathname === '/v1/models') {
        const b = Buffer.from(JSON.stringify({ data: [] }));
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(b.length) });
        res.end(b);
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const mockBase = `http://127.0.0.1:${mockServer.address().port}`;
    const gateway = new Gateway(makeGatewayConfig(dir, {
      gatewayExtra: { shutdownDrainTimeoutMs: 1200 },
    }), { root: ROOT });
    gateway.providers.create({
      id: 'slow', preset: 'custom-openai', baseUrl: `${mockBase}/v1`,
      auth: { type: 'none' }, modelDiscovery: { mode: 'manual' },
      manualModels: [{ id: 'slow' }],
    });
    await gateway.providers.refreshModels('slow');
    await gateway.start();
    const base = gateway.url;
    const auth = { authorization: `Bearer ${GATEWAY_KEY}`, 'content-type': 'application/json' };

    // 1) Active normal request completes during drain; no abort count.
    const slowReq = fetch(`${base}/v1/chat/completions`, {
      method: 'POST', headers: auth,
      body: JSON.stringify({ model: 'slow/slow', messages: [] }),
    });
    await sleep(50);
    let workerShutdownCalls = 0;
    const origWorkerShutdown = gateway.workers.shutdown.bind(gateway.workers);
    gateway.workers.shutdown = async () => { workerShutdownCalls += 1; return origWorkerShutdown(); };
    const [stopA, stopB] = await Promise.all([gateway.stop(), gateway.stop()]);
    const slowRes = await slowReq;
    assert.equal(slowRes.status, 200);
    assert.equal((await slowRes.json()).choices[0].message.content, 'slow ok');
    assert.equal(workerShutdownCalls, 1, 'shutdown must execute only once');
    const status1 = gateway.getStatus();
    assert.equal(status1.shutdownStats.drained, true);
    assert.equal(status1.shutdownStats.abortedRequests, 0);
    assert.ok(gateway.events.lines.filter((l) => l.includes('shutdown begin')).length === 1);

    // 2) Active SSE exceeds drain timeout: forced close with counts recorded.
    const gateway2 = new Gateway(makeGatewayConfig(dir, {
      gatewayExtra: { shutdownDrainTimeoutMs: 120 },
    }), { root: ROOT });
    gateway2.providers.create({
      id: 'slow2', preset: 'custom-openai', baseUrl: `${mockBase}/v1`,
      auth: { type: 'none' }, modelDiscovery: { mode: 'manual' },
      manualModels: [{ id: 'slow' }],
    });
    await gateway2.providers.refreshModels('slow2');
    await gateway2.start();
    const base2 = gateway2.url;
    const sse = await fetch(`${base2}/v1/chat/completions`, {
      method: 'POST', headers: auth,
      body: JSON.stringify({ model: 'slow2/slow', stream: true, messages: [] }),
    });
    assert.equal(sse.status, 200);
    const reader = sse.body.getReader();
    const first = await reader.read();
    assert.equal(first.done, false);
    const t0 = Date.now();
    await gateway2.stop();
    const elapsed = Date.now() - t0;
    assert.ok(elapsed >= 100 && elapsed < 1200, `force close should happen around drain timeout: ${elapsed}ms`);
    const status2 = gateway2.getStatus();
    assert.equal(status2.shutdownStats.drained, false);
    assert.ok(status2.shutdownStats.abortedRequests >= 1, `abortedRequests=${status2.shutdownStats.abortedRequests}`);
    assert.ok(status2.shutdownStats.abortedConnections >= 1, `abortedConnections=${status2.shutdownStats.abortedConnections}`);
    assert.ok(gateway2.events.lines.some((l) => l.includes('shutdown drain timeout') && l.includes('activeRequests=')));
    try { await reader.cancel(); } catch {}
  } finally {
    try { await new Promise((resolve) => mockServer?.close(() => resolve())); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('gateway shutdown: requests arriving while shuttingDown return 503 gateway_shutting_down', async () => {
  const dir = tempDir('shutdown-503');
  const gateway = new Gateway(makeGatewayConfig(dir, { workers: [] }), { root: ROOT });
  try {
    await gateway.start();
    const auth = { authorization: `Bearer ${GATEWAY_KEY}` };
    // Simulate the shutdown window before server.close() finishes: the HTTP
    // handler must reject new inference/API requests with 503, not process them.
    gateway._shuttingDown = true;
    const res = await fetch(`${gateway.url}/v1/models`, { headers: auth });
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.error.code, 'gateway_shutting_down');
    const admin = await fetch(`${gateway.url}/api/gateway/status`);
    assert.equal(admin.status, 503);
    gateway._shuttingDown = false;
  } finally {
    try { await gateway.stop(); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('gateway shutdown timeout: aborts active SSE and cleans up Gateway-owned hosted runtime child once', async () => {
  const dir = tempDir('shutdown-hosted');
  let mockServer;
  try {
    mockServer = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/v1/models') {
        const b = Buffer.from(JSON.stringify({ data: [] }));
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(b.length) });
        res.end(b);
        return;
      }
      if (u.pathname.endsWith('/chat/completions')) {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
          let i = 0;
          const timer = setInterval(() => {
            if (res.writableEnded || res.destroyed) { clearInterval(timer); return; }
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `chunk-${i++}` } }] })}\n\n`);
          }, 30);
          res.on('close', () => clearInterval(timer));
        });
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const mockBase = `http://127.0.0.1:${mockServer.address().port}`;
    const rtPort = await freePort();
    const gateway = new Gateway(makeGatewayConfig(dir, {
      gatewayExtra: { shutdownDrainTimeoutMs: 140 },
      workers: [],
    }), { root: ROOT });
    let hostedPid = null;
    try {
      gateway.providers.create({
        id: 'hosted-shutdown', preset: 'vllm', baseUrl: `http://127.0.0.1:${rtPort}`,
        hosting: {
          enabled: true, command: process.execPath, args: [RUNTIME_FIXTURE, String(rtPort)], cwd: '.',
          env: {}, envRefs: {}, readyTimeoutMs: 5000, stopTimeoutMs: 1000,
        },
        modelDiscovery: { mode: 'api', path: '/v1/models' },
      });
      const connect = await gateway.providers.connectRuntime('hosted-shutdown');
      assert.equal(connect.ok, true, JSON.stringify(connect));
      assert.equal(connect.provider.runtimeState, 'connected');
      hostedPid = connect.provider.hosting.pid;
      assert.ok(hostedPid > 0 && isProcessAlive(hostedPid), 'hosted fixture must be running before shutdown');

      gateway.providers.create({
        id: 'stream-shutdown', preset: 'custom-openai', baseUrl: `${mockBase}/v1`,
        auth: { type: 'none' }, modelDiscovery: { mode: 'manual' },
        manualModels: [{ id: 'stream-model' }],
      });
      await gateway.providers.refreshModels('stream-shutdown');
      await gateway.start();
      const auth = { authorization: `Bearer ${GATEWAY_KEY}`, 'content-type': 'application/json' };
      const sse = await fetch(`${gateway.url}/v1/chat/completions`, {
        method: 'POST', headers: auth,
        body: JSON.stringify({ model: 'stream-shutdown/stream-model', stream: true, messages: [] }),
      });
      assert.equal(sse.status, 200);
      const reader = sse.body.getReader();
      const first = await reader.read();
      assert.equal(first.done, false);

      await gateway.stop();
      const stats = gateway.getStatus().shutdownStats;
      assert.equal(stats.drained, false);
      assert.ok(stats.abortedRequests >= 1, `abortedRequests=${stats.abortedRequests}`);
      assert.equal(gateway.events.lines.filter((l) => l.includes('shutdown begin')).length, 1);
      // Second stop must be idempotent and not trigger cleanup twice.
      await gateway.stop();
      assert.equal(gateway.events.lines.filter((l) => l.includes('shutdown begin')).length, 1);
      const deadline = Date.now() + 1500;
      while (isProcessAlive(hostedPid) && Date.now() < deadline) await sleep(30);
      assert.equal(isProcessAlive(hostedPid), false, 'Gateway-owned hosted child must be cleaned up after shutdown');
      assert.equal(gateway.providers.summary(gateway.providers.getEntry('hosted-shutdown')).hosting.owned, false);
      try { await reader.cancel(); } catch {}
    } finally {
      try { await gateway.stop(); } catch {}
      if (hostedPid) {
        const deadline = Date.now() + 1000;
        while (isProcessAlive(hostedPid) && Date.now() < deadline) await sleep(30);
        if (isProcessAlive(hostedPid)) { try { process.kill(hostedPid, 'SIGKILL'); } catch {} }
      }
    }
  } finally {
    try { await new Promise((resolve) => mockServer?.close(() => resolve())); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
