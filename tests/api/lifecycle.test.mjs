import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { normalizeConfig } from '../../src/server/config.mjs';
import { Gateway } from '../../src/server/gateway.mjs';
import { isProcessAlive } from '../../src/process/process-identity.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const PY_FIXTURE = path.join(ROOT, 'tests', 'ipc', 'fixtures', 'python_worker.py');
const RUNTIME_FIXTURE = path.join(ROOT, 'tests', 'fixtures', 'local_runtime_fixture.mjs');
const GATEWAY_KEY = 'gw-lifecycle-test-key';
const ADMIN_PASSWORD = 'admin-lifecycle-test-pass';
const CLOUD_SECRET = 'sk-lifecycle-fake-cloud-secret-do-not-leak';
const WORKER_KEYS = { w1: 'wk-lifecycle-w1-secret', w2: 'wk-lifecycle-w2-secret' };

function tempDir(tag) {
  return path.join(ROOT, 'temp', `lifecycle-${tag}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

async function closeServer(server) {
  if (!server) return;
  try { server.closeAllConnections?.(); } catch {}
  await new Promise((resolve) => server.close(() => resolve()));
}

function startCloudMock() {
  return new Promise((resolve) => {
    const calls = [];
    const server = http.createServer(async (req, res) => {
      const raw = await readBody(req);
      let body = null;
      try { body = raw.length ? JSON.parse(raw.toString('utf8')) : null; } catch {}
      const url = new URL(req.url, 'http://127.0.0.1');
      calls.push({ method: req.method, path: url.pathname, body, auth: req.headers.authorization });
      const json = (status, obj) => {
        const b = Buffer.from(JSON.stringify(obj));
        res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(b.length) });
        res.end(b);
      };
      if (url.pathname.startsWith('/fail')) return json(401, { error: { message: 'fail mock auth' } });
      if (url.pathname.endsWith('/models')) {
        if (req.headers.authorization !== `Bearer ${CLOUD_SECRET}`) return json(401, { error: { message: 'bad key' } });
        return json(200, { object: 'list', data: [{ id: 'mock-chat' }, { id: 'ns/mock-model' }] });
      }
      if (url.pathname.endsWith('/chat/completions')) {
        if (req.headers.authorization !== `Bearer ${CLOUD_SECRET}`) return json(401, { error: { message: 'bad key' } });
        return json(200, {
          id: 'chatcmpl-mock', object: 'chat.completion', model: body?.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'cloud lifecycle ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
        });
      }
      return json(404, { error: { message: `mock not found: ${url.pathname}` } });
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}`, calls }));
  });
}

function startRuntimeMock() {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const json = (status, obj) => {
        const b = Buffer.from(JSON.stringify(obj));
        res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(b.length) });
        res.end(b);
      };
      if (url.pathname.endsWith('/health')) return json(200, { ok: true });
      if (url.pathname.endsWith('/api/tags')) {
        return json(200, { models: [{ name: 'llama3:latest' }, { name: 'org/model-v1' }] });
      }
      if (url.pathname.endsWith('/v1/models')) {
        return json(200, { object: 'list', data: [{ id: 'local-chat' }, { id: 'org/model-v1' }] });
      }
      if (url.pathname.endsWith('/v1/chat/completions')) {
        return json(200, {
          id: 'chatcmpl-local', object: 'chat.completion', model: bodyModel(req),
          choices: [{ index: 0, message: { role: 'assistant', content: 'runtime lifecycle ok' }, finish_reason: 'stop' }],
        });
      }
      if (url.pathname.endsWith('/v1/messages')) return json(200, { type: 'message', content: [{ type: 'text', text: 'ok' }] });
      return json(404, { error: { message: `runtime mock not found: ${url.pathname}` } });
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` }));
  });
}
function bodyModel() { return 'mock'; }

function makeSecrets(file) {
  fs.writeFileSync(file, JSON.stringify({
    gatewayApiKey: GATEWAY_KEY,
    adminPassword: ADMIN_PASSWORD,
    cloudKey: CLOUD_SECRET,
    workerKeys: WORKER_KEYS,
  }), 'utf8');
}

function workerConfig(id, dir, autoStart = false, index = 0) {
  return {
    id,
    adapter: 'test',
    displayName: `Worker ${id}`,
    enabled: true,
    autoStart,
    command: 'python',
    args: ['-X', 'utf8', '-u', PY_FIXTURE],
    cwd: '.',
    adminPrefix: `/admin/${id}/`,
    apiProtocols: ['chat.completions', 'responses', 'messages'],
    secretRefs: [{ env: 'API_KEY', ref: `local:workerKeys.${id}` }],
    dataDir: path.join(dir, `worker-${id}-${index}`),
  };
}

async function startGateway({ dir, workers = [], autoStartWorkers = false, port = 0 }) {
  fs.mkdirSync(dir, { recursive: true });
  const secretsFile = path.join(dir, 'secrets.json');
  if (!fs.existsSync(secretsFile)) makeSecrets(secretsFile);
  const config = normalizeConfig({
    gateway: { host: '127.0.0.1', port, autoStartWorkers },
    security: {
      apiKeyRef: 'local:gatewayApiKey',
      adminAuthRef: 'local:adminPassword',
      localSecretsFile: secretsFile,
    },
    storage: {
      modelCacheFile: path.join(dir, 'models.json'),
      providersFile: path.join(dir, 'providers.json'),
      providerSecretsFile: path.join(dir, 'provider-secrets.json'),
      workerStateFile: path.join(dir, 'worker-state.json'),
    },
    workers,
  }, ROOT);
  const gateway = new Gateway(config, { root: ROOT });
  await gateway.start();
  const base = gateway.url;
  const login = await fetch(`${base}/api/gateway/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: ADMIN_PASSWORD }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const csrf = (await login.json()).csrfToken;
  const adminFetch = async (reqPath, opts = {}) => {
    const headers = { ...(opts.headers || {}), cookie };
    const method = String(opts.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') headers['x-aigw-csrf'] = csrf;
    let body = opts.body;
    if (body && typeof body === 'object') { headers['content-type'] = 'application/json'; body = JSON.stringify(body); }
    return fetch(`${base}${reqPath}`, { ...opts, method, headers, body });
  };
  const apiFetch = async (reqPath, opts = {}) => {
    const headers = { authorization: `Bearer ${GATEWAY_KEY}`, ...(opts.headers || {}) };
    let body = opts.body;
    if (body && typeof body === 'object') { headers['content-type'] = 'application/json'; body = JSON.stringify(body); }
    return fetch(`${base}${reqPath}`, { ...opts, headers, body });
  };
  return { gateway, base, cookie, csrf, adminFetch, apiFetch };
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}

test('lifecycle: default on-demand startup, independent worker start/stop, autoStart persistence', async () => {
  const dir = tempDir('workers');
  const workers = [workerConfig('w1', dir, false), workerConfig('w2', dir, false)];
  let ctx = await startGateway({ dir, workers });
  try {
    let st = await (await ctx.adminFetch('/api/gateway/status')).json();
    assert.equal(st.gateway.workersRunning, 0);
    assert.equal(st.gateway.workersTotal, 2);
    assert.ok(st.workers.every((w) => w.process === 'stopped' && w.runtimeState === 'stopped' && w.desiredState === 'stopped' && w.autoStart === false));
    let models = await (await ctx.apiFetch('/v1/models')).json();
    assert.equal(models.data.length, 0, 'default Gateway start must not start or advertise stopped workers');

    let res = await ctx.adminFetch('/api/gateway/workers/w1/start', { method: 'POST', body: {} });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).worker.process, 'running');
    st = await (await ctx.adminFetch('/api/gateway/status')).json();
    assert.equal(st.workers.find((w) => w.id === 'w1').process, 'running');
    assert.equal(st.workers.find((w) => w.id === 'w2').process, 'stopped');
    models = await (await ctx.apiFetch('/v1/models')).json();
    assert.ok(models.data.some((m) => m.id === 'w1/test-model'));
    assert.equal(models.data.some((m) => m.id.startsWith('w2/')), false);

    res = await ctx.adminFetch('/api/gateway/workers/w2/start', { method: 'POST', body: {} });
    assert.equal(res.status, 200);
    res = await ctx.adminFetch('/api/gateway/workers/w1/stop', { method: 'POST', body: {} });
    assert.equal(res.status, 200);
    st = await (await ctx.adminFetch('/api/gateway/status')).json();
    assert.equal(st.workers.find((w) => w.id === 'w1').process, 'stopped');
    assert.equal(st.workers.find((w) => w.id === 'w2').process, 'running', 'stopping w1 must not stop w2');
    models = await (await ctx.apiFetch('/v1/models')).json();
    assert.equal(models.data.some((m) => m.id.startsWith('w1/')), false);
    assert.ok(models.data.some((m) => m.id.startsWith('w2/')));
    res = await ctx.adminFetch('/api/gateway/workers/w2/refresh-models', { method: 'POST', body: {} });
    assert.equal(res.status, 200);
    assert.ok((await res.json()).models.some((m) => m.rawModelId === 'test-model'));

    res = await ctx.adminFetch('/api/gateway/workers/w1/auto-start', { method: 'POST', body: { autoStart: true } });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).worker.autoStart, true);
    await ctx.gateway.stop();
    ctx = await startGateway({ dir, workers });
    st = await (await ctx.adminFetch('/api/gateway/status')).json();
    assert.equal(st.workers.find((w) => w.id === 'w1').process, 'running', 'persisted autoStart=true restored on Gateway restart');
    assert.equal(st.workers.find((w) => w.id === 'w2').process, 'stopped');
  } finally {
    try { await ctx.gateway.stop(); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('lifecycle: explicit worker autoStart=true starts only that worker', async () => {
  const dir = tempDir('worker-auto');
  const workers = [workerConfig('w1', dir, false), workerConfig('w2', dir, true)];
  const ctx = await startGateway({ dir, workers });
  try {
    const st = await (await ctx.adminFetch('/api/gateway/status')).json();
    assert.equal(st.workers.find((w) => w.id === 'w1').process, 'stopped');
    assert.equal(st.workers.find((w) => w.id === 'w2').process, 'running');
    assert.equal(st.gateway.workersRunning, 1);
  } finally {
    try { await ctx.gateway.stop(); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('lifecycle: cloud provider logical start/stop, enable/disable, failure isolation, autoStart restart', async () => {
  const dir = tempDir('cloud');
  const mock = await startCloudMock();
  let ctx = await startGateway({ dir, workers: [] });
  try {
    const create = async (payload) => {
      const res = await ctx.adminFetch('/api/gateway/providers', { method: 'POST', body: payload });
      const text = await res.text();
      assert.equal(res.status, 201, text);
      return JSON.parse(text).provider;
    };
    await create({ id: 'cloud-a', preset: 'custom-openai', baseUrl: `${mock.base}/a`, auth: { type: 'bearer', secretRef: 'local:cloudKey' } });
    await create({ id: 'cloud-b', preset: 'custom-openai', baseUrl: `${mock.base}/b`, auth: { type: 'bearer', secretRef: 'local:cloudKey' } });
    for (const id of ['cloud-a', 'cloud-b']) {
      const r = await ctx.adminFetch(`/api/gateway/providers/${id}/refresh-models`, { method: 'POST', body: {} });
      assert.equal(r.status, 200);
    }
    let models = await (await ctx.apiFetch('/v1/models')).json();
    assert.ok(models.data.some((m) => m.id === 'cloud-a/mock-chat'));
    assert.ok(models.data.some((m) => m.id === 'cloud-b/mock-chat'));

    let res = await ctx.adminFetch('/api/gateway/providers/cloud-a/stop', { method: 'POST', body: {} });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).provider.runtimeState, 'stopped');
    let blocked = await ctx.apiFetch('/v1/chat/completions', { method: 'POST', body: { model: 'cloud-a/mock-chat', messages: [] } });
    assert.equal(blocked.status, 503);
    assert.equal((await blocked.json()).error.code, 'provider_stopped');
    models = await (await ctx.apiFetch('/v1/models')).json();
    assert.equal(models.data.some((m) => m.id === 'cloud-a/mock-chat'), false);
    assert.ok(models.data.some((m) => m.id === 'cloud-b/mock-chat'));
    const okB = await ctx.apiFetch('/v1/chat/completions', { method: 'POST', body: { model: 'cloud-b/mock-chat', messages: [] } });
    assert.equal(okB.status, 200);

    res = await ctx.adminFetch('/api/gateway/providers/cloud-a/start', { method: 'POST', body: {} });
    assert.equal(res.status, 200);
    const started = await res.json();
    assert.equal(started.ok, true);
    assert.equal(started.provider.runtimeState, 'running');
    let okA = await ctx.apiFetch('/v1/chat/completions', { method: 'POST', body: { model: 'cloud-a/mock-chat', messages: [] } });
    assert.equal(okA.status, 200);

    res = await ctx.adminFetch('/api/gateway/providers/cloud-a/disable', { method: 'POST', body: {} });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).provider.enabled, false);
    blocked = await ctx.apiFetch('/v1/chat/completions', { method: 'POST', body: { model: 'cloud-a/mock-chat', messages: [] } });
    assert.equal(blocked.status, 503);
    assert.equal((await blocked.json()).error.code, 'provider_disabled');
    models = await (await ctx.apiFetch('/v1/models')).json();
    assert.equal(models.data.some((m) => m.id === 'cloud-a/mock-chat'), false);
    res = await ctx.adminFetch('/api/gateway/providers/cloud-a/enable', { method: 'POST', body: {} });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).provider.runtimeState, 'running');
    okA = await ctx.apiFetch('/v1/chat/completions', { method: 'POST', body: { model: 'cloud-a/mock-chat', messages: [] } });
    assert.equal(okA.status, 200);

    await create({ id: 'bad-cloud', preset: 'custom-openai', baseUrl: `${mock.base}/fail`, auth: { type: 'bearer', secretRef: 'local:cloudKey' }, modelDiscovery: { mode: 'api' } });
    res = await ctx.adminFetch('/api/gateway/providers/bad-cloud/start', { method: 'POST', body: {} });
    assert.equal(res.status, 502);
    const badStart = await res.json();
    assert.equal(badStart.ok, false);
    assert.ok(badStart.error?.code);
    assert.equal(badStart.provider.runtimeState, 'failed');
    okA = await ctx.apiFetch('/v1/chat/completions', { method: 'POST', body: { model: 'cloud-a/mock-chat', messages: [] } });
    assert.equal(okA.status, 200, 'one failed provider must not affect another');

    res = await ctx.adminFetch('/api/gateway/providers/cloud-b/auto-start', { method: 'POST', body: { autoStart: true } });
    assert.equal(res.status, 200);
    const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'providers.json'), 'utf8'));
    assert.equal(persisted.providers.find((p) => p.id === 'cloud-b').autoStart, true);
    assert.equal(persisted.providers.find((p) => p.id === 'cloud-a').autoStart, false);
    await ctx.gateway.stop();
    ctx = await startGateway({ dir, workers: [] });
    let providerA = (await (await ctx.adminFetch('/api/gateway/providers/cloud-a')).json()).provider;
    let providerB = (await (await ctx.adminFetch('/api/gateway/providers/cloud-b')).json()).provider;
    assert.equal(providerA.runtimeState, 'stopped');
    assert.equal(providerB.runtimeState, 'running');
    models = await (await ctx.apiFetch('/v1/models')).json();
    assert.ok(models.data.some((m) => m.id === 'cloud-b/mock-chat'));
    assert.equal(models.data.some((m) => m.id === 'cloud-a/mock-chat'), false);
  } finally {
    try { await ctx.gateway.stop(); } catch {}
    try { await closeServer(mock.server); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('lifecycle: local runtime connect/disconnect, model catalog real availability, aliases and autoStart', async () => {
  const dir = tempDir('runtimes');
  const cloudMock = await startCloudMock();
  const rtMock = await startRuntimeMock();
  let ctx = await startGateway({ dir, workers: [workerConfig('w1', dir, true)] });
  try {
    const createProvider = async (payload) => {
      const res = await ctx.adminFetch('/api/gateway/providers', { method: 'POST', body: payload });
      const text = await res.text();
      assert.equal(res.status, 201, text);
      return JSON.parse(text).provider;
    };
    await createProvider({ id: 'cloud-a', preset: 'custom-openai', baseUrl: `${cloudMock.base}/a`, auth: { type: 'bearer', secretRef: 'local:cloudKey' } });
    await createProvider({ id: 'cloud-b', preset: 'custom-openai', baseUrl: `${cloudMock.base}/b`, auth: { type: 'bearer', secretRef: 'local:cloudKey' } });
    await createProvider({ id: 'rt-a', preset: 'ollama', baseUrl: `${rtMock.base}/a` });
    await createProvider({ id: 'rt-b', preset: 'llamacpp', baseUrl: `${rtMock.base}/b` });
    for (const id of ['cloud-a', 'cloud-b']) {
      assert.equal((await ctx.adminFetch(`/api/gateway/providers/${id}/refresh-models`, { method: 'POST', body: {} })).status, 200);
    }
    for (const id of ['rt-a', 'rt-b']) {
      const r = await ctx.adminFetch(`/api/gateway/runtimes/${id}/connect`, { method: 'POST', body: {} });
      assert.equal(r.status, 200);
      assert.equal((await r.json()).ok, true);
    }

    let models = await (await ctx.apiFetch('/v1/models')).json();
    const ids = models.data.map((m) => m.id);
    assert.ok(ids.includes('w1/test-model'));
    assert.ok(ids.includes('cloud-a/mock-chat') && ids.includes('cloud-b/mock-chat'), 'same raw ID on different providers stays namespaced');
    assert.ok(ids.includes('rt-a/org/model-v1') && ids.includes('rt-b/org/model-v1'));
    const slashModel = models.data.find((m) => m.id === 'rt-b/org/model-v1');
    assert.equal(slashModel.raw_model, 'org/model-v1');
    assert.equal(slashModel.provider, 'rt-b');

    let res = await ctx.adminFetch('/api/gateway/models/alias', { method: 'POST', body: { publicModelId: 'rt-b/org/model-v1', alias: '本地斜杠模型' } });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).model.alias, '本地斜杠模型');
    models = await (await ctx.apiFetch('/v1/models')).json();
    assert.equal(models.data.find((m) => m.id === 'rt-b/org/model-v1').alias, '本地斜杠模型');
    assert.doesNotMatch(JSON.stringify(models), new RegExp(`${CLOUD_SECRET}|${WORKER_KEYS.w1}`), 'Agent model list must not leak secrets');

    res = await ctx.adminFetch('/api/gateway/models/toggle', { method: 'POST', body: { publicModelId: 'rt-b/org/model-v1', enabled: false } });
    assert.equal(res.status, 200);
    let disabled = await ctx.apiFetch('/v1/chat/completions', { method: 'POST', body: { model: 'rt-b/org/model-v1', messages: [] } });
    assert.equal(disabled.status, 409);
    assert.equal((await disabled.json()).error.code, 'model_disabled');
    models = await (await ctx.apiFetch('/v1/models')).json();
    assert.equal(models.data.some((m) => m.id === 'rt-b/org/model-v1'), false);
    await ctx.adminFetch('/api/gateway/models/toggle', { method: 'POST', body: { publicModelId: 'rt-b/org/model-v1', enabled: true } });

    const unsupported = await ctx.apiFetch('/v1/messages', { method: 'POST', body: { model: 'rt-b/local-chat', messages: [] } });
    assert.equal(unsupported.status, 400);
    assert.equal((await unsupported.json()).error.code, 'protocol_not_supported');

    const disconnect = await ctx.adminFetch('/api/gateway/runtimes/rt-a/disconnect', { method: 'POST', body: {} });
    assert.equal(disconnect.status, 200);
    assert.equal((await disconnect.json()).provider.runtimeConnected, false);
    const blocked = await ctx.apiFetch('/v1/chat/completions', { method: 'POST', body: { model: 'rt-a/llama3:latest', messages: [] } });
    assert.equal(blocked.status, 503);
    assert.equal((await blocked.json()).error.code, 'runtime_disconnected');
    models = await (await ctx.apiFetch('/v1/models')).json();
    assert.equal(models.data.some((m) => m.id.startsWith('rt-a/')), false);
    assert.ok(models.data.some((m) => m.id.startsWith('rt-b/')));
    const adminModels = await (await ctx.adminFetch('/api/gateway/models?provider=rt-a')).json();
    assert.ok(adminModels.models.length > 0);
    assert.ok(adminModels.models.every((m) => m.available === false && m.stale === true));

    let reconnect = await ctx.adminFetch('/api/gateway/runtimes/rt-a/connect', { method: 'POST', body: {} });
    assert.equal(reconnect.status, 200);
    assert.equal((await reconnect.json()).ok, true);
    models = await (await ctx.apiFetch('/v1/models')).json();
    assert.ok(models.data.some((m) => m.id.startsWith('rt-a/')));

    res = await ctx.adminFetch('/api/gateway/providers/cloud-b/stop', { method: 'POST', body: {} });
    assert.equal(res.status, 200);
    const cloudBlocked = await ctx.apiFetch('/v1/chat/completions', { method: 'POST', body: { model: 'cloud-b/mock-chat', messages: [] } });
    assert.equal(cloudBlocked.status, 503);
    assert.equal((await cloudBlocked.json()).error.code, 'provider_stopped');

    res = await ctx.adminFetch('/api/gateway/providers/rt-b/disable', { method: 'POST', body: {} });
    assert.equal(res.status, 200);
    const rtDisabled = await ctx.apiFetch('/v1/chat/completions', { method: 'POST', body: { model: 'rt-b/local-chat', messages: [] } });
    assert.equal(rtDisabled.status, 503);
    assert.equal((await rtDisabled.json()).error.code, 'provider_disabled');
    res = await ctx.adminFetch('/api/gateway/providers/rt-b/enable', { method: 'POST', body: {} });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).provider.runtimeState, 'disconnected');
    res = await ctx.adminFetch('/api/gateway/runtimes/rt-b/connect', { method: 'POST', body: {} });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).ok, true);

    res = await ctx.adminFetch('/api/gateway/providers/rt-b/auto-start', { method: 'POST', body: { autoStart: true } });
    assert.equal(res.status, 200);
    await ctx.gateway.stop();
    ctx = await startGateway({ dir, workers: [workerConfig('w1', dir, true)] });
    const rtA = (await (await ctx.adminFetch('/api/gateway/runtimes/rt-a')).json()).runtime;
    const rtB = (await (await ctx.adminFetch('/api/gateway/runtimes/rt-b')).json()).runtime;
    assert.equal(rtA.runtimeState, 'disconnected');
    assert.equal(rtB.runtimeState, 'connected');
    models = await (await ctx.apiFetch('/v1/models')).json();
    assert.ok(models.data.some((m) => m.id.startsWith('rt-b/')));
    assert.equal(models.data.some((m) => m.id.startsWith('rt-a/')), false);
  } finally {
    try { await ctx.gateway.stop(); } catch {}
    try { await closeServer(cloudMock.server); } catch {}
    try { await closeServer(rtMock.server); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('lifecycle: managed local runtime process start/stop, ownership and port conflict guards', async () => {
  const dir = tempDir('hosting');
  const rtMock = await startRuntimeMock();
  const ctx = await startGateway({ dir, workers: [] });
  try {
    const port = await freePort();
    const create = async (payload) => {
      const res = await ctx.adminFetch('/api/gateway/providers', { method: 'POST', body: payload });
      return { status: res.status, body: await res.json() };
    };
    let created = await create({
      id: 'managed-rt', preset: 'vllm', baseUrl: `http://127.0.0.1:${port}`,
      hosting: {
        enabled: true, command: process.execPath, args: [RUNTIME_FIXTURE, String(port)], cwd: '.',
        readyTimeoutMs: 10000, stopTimeoutMs: 4000,
      },
      modelDiscovery: { mode: 'api', path: '/v1/models' },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));

    let res = await ctx.adminFetch('/api/gateway/runtimes/managed-rt/connect', { method: 'POST', body: {} });
    assert.equal(res.status, 200);
    let body = await res.json();
    assert.equal(body.ok, true, JSON.stringify(body));
    assert.equal(body.provider.runtimeState, 'connected');
    assert.equal(body.provider.hosting.owned, true);
    assert.ok(body.provider.hosting.pid > 0);
    const managedPid = body.provider.hosting.pid;
    const chat = await ctx.apiFetch('/v1/chat/completions', { method: 'POST', body: { model: 'managed-rt/managed-model', messages: [] } });
    assert.equal(chat.status, 200);
    assert.equal((await chat.json()).choices[0].message.content, 'managed runtime ok');

    const logs = await (await ctx.adminFetch('/api/gateway/runtimes/managed-rt/logs?lines=100')).json();
    assert.ok(Array.isArray(logs.lines) && logs.lines.some((l) => l.includes('started')));

    res = await ctx.adminFetch('/api/gateway/runtimes/managed-rt/host/stop', { method: 'POST', body: {} });
    assert.equal(res.status, 200);
    body = await res.json();
    assert.equal(body.provider.runtimeConnected, false);
    for (let i = 0; i < 20 && isProcessAlive(managedPid); i += 1) await sleep(50);
    assert.equal(isProcessAlive(managedPid), false, 'Gateway must stop only its own verified hosted process');

    // External runtime: host/stop must refuse and never kill the existing service.
    created = await create({ id: 'external-rt', preset: 'llamacpp', baseUrl: `${rtMock.base}/ext` });
    assert.equal(created.status, 201);
    res = await ctx.adminFetch('/api/gateway/runtimes/external-rt/connect', { method: 'POST', body: {} });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).ok, true);
    res = await ctx.adminFetch('/api/gateway/runtimes/external-rt/host/stop', { method: 'POST', body: {} });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error.code, 'RUNTIME_PROCESS_NOT_OWNED');
    const extHealth = await fetch(`${rtMock.base}/ext/health`);
    assert.equal(extHealth.status, 200, 'external runtime must remain alive');
    res = await ctx.adminFetch('/api/gateway/runtimes/external-rt/disconnect', { method: 'POST', body: {} });
    assert.equal(res.status, 200);
    assert.equal((await fetch(`${rtMock.base}/ext/health`)).status, 200);

    // Port conflict: clear error, occupying process untouched.
    const occupied = net.createServer();
    await new Promise((resolve, reject) => {
      occupied.once('error', reject);
      occupied.listen(0, '127.0.0.1', resolve);
    });
    const busyPort = occupied.address().port;
    try {
      created = await create({
        id: 'conflict-rt', preset: 'vllm', baseUrl: `http://127.0.0.1:${busyPort}`,
        hosting: { enabled: true, command: process.execPath, args: [RUNTIME_FIXTURE, String(busyPort)], cwd: '.' },
        modelDiscovery: { mode: 'api', path: '/v1/models' },
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      res = await ctx.adminFetch('/api/gateway/runtimes/conflict-rt/connect', { method: 'POST', body: {} });
      assert.equal(res.status, 409);
      const conflictBody = await res.json();
      assert.equal(conflictBody.ok, false);
      assert.equal(conflictBody.error.code, 'RUNTIME_PORT_IN_USE');
      assert.equal(conflictBody.provider.hosting.owned, false);
    } finally {
      await new Promise((resolve) => occupied.close(() => resolve()));
    }

    // Hosting env plaintext secret-like values are rejected.
    created = await create({
      id: 'bad-host-env', preset: 'vllm', baseUrl: `http://127.0.0.1:${await freePort()}`,
      hosting: { enabled: true, command: process.execPath, args: [], env: { API_KEY: 'plaintext-not-allowed' } },
    });
    assert.equal(created.status, 400);
    assert.equal(created.body.error.code, 'PLAINTEXT_SECRET_FORBIDDEN');
  } finally {
    try { await ctx.gateway.stop(); } catch {}
    try { await closeServer(rtMock.server); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('lifecycle: detail routes SSO/CSRF, unified logout, nav structure and no legacy default port residue', async () => {
  const dir = tempDir('ui');
  const rtMock = await startRuntimeMock();
  const ctx = await startGateway({ dir, workers: [workerConfig('w1', dir, true)] });
  try {
    const create = async (payload) => {
      const res = await ctx.adminFetch('/api/gateway/providers', { method: 'POST', body: payload });
      const text = await res.text();
      assert.equal(res.status, 201, text);
      return JSON.parse(text).provider;
    };
    await create({ id: 'cloud-a', preset: 'custom-openai', baseUrl: `${rtMock.base}/cloud`, auth: { type: 'bearer', secretRef: 'local:cloudKey' } });
    await create({ id: 'rt-a', preset: 'llamacpp', baseUrl: `${rtMock.base}/rt` });
    await ctx.adminFetch('/api/gateway/runtimes/rt-a/connect', { method: 'POST', body: {} });

    const detailPaths = ['/kernels/w1/', '/providers/cloud-a/', '/runtimes/rt-a/'];
    for (const p of detailPaths) {
      const nav = await fetch(`${ctx.base}${p}`, { headers: { accept: 'text/html' }, redirect: 'manual' });
      assert.equal(nav.status, 302, `unauth navigation ${p}`);
      assert.match(nav.headers.get('location'), /^\/login\?returnTo=/);
      const ajax = await fetch(`${ctx.base}${p}`);
      assert.ok([302, 401].includes(ajax.status), `unauth non-html ${p} got ${ajax.status}`);
    }
    const unauthApi = await fetch(`${ctx.base}/api/gateway/workers/w1/auto-start`, { method: 'POST', body: '{}' });
    assert.equal(unauthApi.status, 401);

    for (const p of detailPaths) {
      const res = await ctx.adminFetch(p, { headers: { accept: 'text/html' } });
      assert.equal(res.status, 200, `one login opens ${p}`);
      const html = await res.text();
      assert.match(html, /AI Gateway Hub/);
      assert.match(html, /\/js\/app\.js/);
    }
    const indexHtml = await (await ctx.adminFetch('/', { headers: { accept: 'text/html' } })).text();
    for (const label of ['总览', '内核管理', '官方 API', '本地模型', '模型目录', 'API 接入', '日志与诊断', '系统设置']) {
      assert.match(indexHtml, new RegExp(label));
    }
    assert.match(indexHtml, /id="tab-detail"/);
    assert.match(indexHtml, /provider-hosting-fields/);
    assert.match(indexHtml, /provider-auto-start/);

    for (const p of ['/api/gateway/workers/w1', '/api/gateway/providers/cloud-a', '/api/gateway/runtimes/rt-a']) {
      const res = await ctx.adminFetch(p);
      assert.equal(res.status, 200, p);
    }

    // New write operations require CSRF.
    for (const [p, body] of [
      ['/api/gateway/workers/w1/auto-start', { autoStart: true }],
      ['/api/gateway/providers/cloud-a/auto-start', { autoStart: true }],
      ['/api/gateway/providers/rt-a/auto-start', { autoStart: true }],
      ['/api/gateway/models/alias', { publicModelId: 'rt-a/local-chat', alias: 'x' }],
    ]) {
      const res = await fetch(`${ctx.base}${p}`, {
        method: 'POST', headers: { cookie: ctx.cookie, 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      assert.equal(res.status, 403, `CSRF ${p}`);
      assert.equal((await res.json()).error.code, 'csrf_invalid');
    }

    const logout = await ctx.adminFetch('/api/gateway/logout', { method: 'POST', body: {} });
    assert.equal(logout.status, 200);
    for (const p of detailPaths) {
      const res = await fetch(`${ctx.base}${p}`, { headers: { accept: 'text/html', cookie: ctx.cookie }, redirect: 'manual' });
      assert.equal(res.status, 302, `logout invalidates ${p}`);
    }
    for (const p of ['/api/gateway/status', '/api/gateway/workers/w1', '/api/gateway/providers/cloud-a']) {
      const res = await fetch(`${ctx.base}${p}`, { headers: { cookie: ctx.cookie } });
      assert.equal(res.status, 401, `logout invalidates ${p}`);
    }

    const runtimeFiles = ['src/server/config.mjs', 'server.mjs', 'scripts/init-local.mjs', 'public/index.html', 'public/js/app.js'];
    for (const rel of runtimeFiles) {
      const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      const legacyDefault = ['87', '88'].join('');
      assert.equal(text.includes(legacyDefault), false, `${rel} must not keep the legacy default port`);
    }
    const example = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'gateway.example.json'), 'utf8'));
    assert.equal(example.gateway.port, 18787);
    assert.equal(example.gateway.autoStartWorkers, false);
  } finally {
    try { await ctx.gateway.stop(); } catch {}
    try { await closeServer(rtMock.server); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('lifecycle: port conflict fails clearly without killing the occupying process or changing ports', async () => {
  const dir = tempDir('port');
  fs.mkdirSync(dir, { recursive: true });
  const secretsFile = path.join(dir, 'secrets.json');
  makeSecrets(secretsFile);
  const occupied = http.createServer((req, res) => { res.writeHead(200); res.end('occupied'); });
  await new Promise((resolve, reject) => {
    occupied.once('error', reject);
    occupied.listen(0, '127.0.0.1', resolve);
  });
  const port = occupied.address().port;
  const customPortConfig = normalizeConfig({ gateway: { port: 19999 } }, ROOT);
  assert.equal(customPortConfig.gateway.port, 19999);
  const zeroPortConfig = normalizeConfig({ gateway: { port: 0 } }, ROOT);
  assert.equal(zeroPortConfig.gateway.port, 0);
  const config = normalizeConfig({
    gateway: { host: '127.0.0.1', port, autoStartWorkers: false },
    security: { apiKeyRef: 'local:gatewayApiKey', adminAuthRef: 'local:adminPassword', localSecretsFile: secretsFile },
    storage: {
      modelCacheFile: path.join(dir, 'models.json'),
      providersFile: path.join(dir, 'providers.json'),
      providerSecretsFile: path.join(dir, 'provider-secrets.json'),
      workerStateFile: path.join(dir, 'worker-state.json'),
    },
    workers: [],
  }, ROOT);
  const gateway = new Gateway(config, { root: ROOT });
  try {
    await assert.rejects(() => gateway.start(), (err) => {
      assert.equal(err.code, 'PORT_IN_USE');
      assert.match(err.message, new RegExp(`127\\.0\\.0\\.1:${port}`));
      assert.match(err.message, /already in use|EADDRINUSE/i);
      return true;
    });
    const res = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'occupied');
  } finally {
    try { await gateway.stop(); } catch {}
    await new Promise((resolve) => occupied.close(() => resolve()));
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
