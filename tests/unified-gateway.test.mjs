// Unified gateway routing tests: provider + model + reasoning_effort contract.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Gateway } from '../src/gateway.mjs';
import { ModelCatalog } from '../src/model-catalog.mjs';

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function readRequestJson(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { resolve({}); }
    });
  });
}

function makeKernelServer(name, models) {
  const state = { mode: 'ok', requests: [] };
  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: models }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      const body = await readRequestJson(req);
      state.requests.push({ auth: req.headers.authorization || '', body });
      if (state.mode === '404') {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `${name} model not found` } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chat-ok',
        object: 'chat.completion',
        model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });
  return { server, state };
}

let wbServer;
let traeServer;
let wb;
let trae;
let gatewayServer;
let base;
let workbuddyDown = false;
let gateway;
const officialCalls = [];
const officialProvider = {
  id: 'prov1',
  name: '官方服务商一',
  presetId: 'openai',
  protocols: ['chat.completions'],
  hasKey: true,
};

const official = {
  providers: [officialProvider],
  getPublicState() { return { providers: this.providers.map((p) => ({ ...p })) }; },
  async listLiveModels() {
    return [
      { providerId: 'prov1', name: '官方服务商一', protocols: ['chat.completions'], ok: true, models: [{ id: 'official-model' }] },
      { providerId: 'dead', name: '失效服务商', protocols: ['chat.completions'], ok: false, error: '上游不可用', code: 'MODEL_DISCOVERY_FAILED', models: [{ id: 'ghost-model' }] },
    ];
  },
  async tryInference(req, res, opts) {
    officialCalls.push({ providerId: opts.providerId, model: opts.model, body: opts.body });
    if (opts.providerId !== 'prov1') {
      return { handled: false, retryable: false, status: 503, code: 'provider_unavailable', message: 'no provider' };
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chat-official', object: 'chat.completion', model: opts.model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok-official' }, finish_reason: 'stop' }],
    }));
    return { handled: true, status: 200 };
  },
};

const manager = {
  byId: new Map(),
  async waitReady(id) {
    if (id === 'workbuddy' && workbuddyDown) {
      const err = new Error('workbuddy unavailable');
      err.code = 'PROVIDER_UNAVAILABLE';
      throw err;
    }
  },
  async getCatalogModels() {
    return [
      { id: 'workbuddy', name: 'WorkBuddy', ok: !workbuddyDown, models: workbuddyDown ? [] : [
        { id: 'deepseek-v4.1-flash', reasoning: true, reasoning_efforts: ['low', 'high'], reasoning_can_disable: true },
        { id: 'shared-model' },
      ], error: workbuddyDown ? 'workbuddy unavailable' : null, code: workbuddyDown ? 'PROVIDER_UNAVAILABLE' : null },
      { id: 'trae', name: 'Trae', ok: true, models: [
        { id: 'DeepSeek-V4.1-Flash', reasoning: true, reasoning_efforts: ['high'] },
        { id: 'shared-model' },
      ], error: null, code: null },
    ];
  },
  kernelApiKey(id) { return `internal-key-${id}`; },
  snapshot() { return { kernels: [] }; },
};

before(async () => {
  wb = makeKernelServer('workbuddy', [
    { id: 'deepseek-v4.1-flash', reasoning: true, reasoning_efforts: ['low', 'high'] },
    { id: 'shared-model' },
  ]);
  trae = makeKernelServer('trae', [
    { id: 'DeepSeek-V4.1-Flash', reasoning: true, reasoning_efforts: ['high'] },
    { id: 'shared-model' },
  ]);
  wbServer = wb.server;
  traeServer = trae.server;
  const wbPort = await listen(wbServer);
  const traePort = await listen(traeServer);
  const config = {
    gateway: { host: '127.0.0.1' },
    security: { modelDiscoveryTimeoutMs: 2000 },
    kernels: [
      { id: 'workbuddy', name: 'WorkBuddy', kind: 'python', port: wbPort, protocols: ['chat.completions'] },
      { id: 'trae', name: 'Trae', kind: 'python', port: traePort, protocols: ['chat.completions'] },
    ],
  };
  manager.byId = new Map([
    ['workbuddy', { id: 'workbuddy', name: 'WorkBuddy', kind: 'python', port: wbPort, protocols: ['chat.completions'] }],
    ['trae', { id: 'trae', name: 'Trae', kind: 'python', port: traePort, protocols: ['chat.completions'] }],
  ]);
  const catalog = new ModelCatalog({ config, manager, official });
  gateway = new Gateway({
    root: process.cwd(),
    config,
    secrets: { gatewayApiKey: 'sk-local', adminPassword: 'x' },
    adminAuth: { verify: () => ({ ok: false }) },
    manager,
    official,
    catalog,
  });
  gatewayServer = http.createServer((req, res) => {
    gateway.handle(req, res).catch((err) => { res.writeHead(500); res.end(String(err)); });
  });
  const port = await listen(gatewayServer);
  gateway.port = port;
  base = `http://127.0.0.1:${port}`;
});

after(async () => {
  await new Promise((r) => gatewayServer.close(r));
  await new Promise((r) => wbServer.close(r));
  await new Promise((r) => traeServer.close(r));
});

async function api(path, { method = 'GET', key = 'sk-local', body } = {}) {
  const headers = {};
  if (key) headers.authorization = `Bearer ${key}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}

test('实时模型清单按 provider 列出模型与思考档位，无内部字段', async () => {
  const res = await api('/v1/models');
  assert.equal(res.status, 200, res.text);
  const data = res.json.data;
  const wbModel = data.find((m) => m.provider === 'workbuddy' && m.id === 'deepseek-v4.1-flash');
  assert.ok(wbModel);
  assert.deepEqual(wbModel.reasoning_efforts, ['low', 'high']);
  assert.equal(wbModel.owned_by, 'ai-gateway-hub');
  const shared = data.filter((m) => m.id === 'shared-model');
  assert.equal(shared.length, 2);
  assert.deepEqual(new Set(shared.map((m) => m.provider)), new Set(['workbuddy', 'trae']));
  assert.ok(!data.some((m) => m.id === 'ghost-model'));
  for (const m of data) {
    assert.equal(m.provider, m.provider.toLowerCase());
    assert.equal(m.raw_model, undefined);
    assert.equal(m.source, undefined);
    assert.ok(!String(m.id).includes('/'));
  }
});

test('网关只接受统一 Key sk-local', async () => {
  assert.equal((await api('/v1/models', { key: '' })).status, 401);
  assert.equal((await api('/v1/models', { key: 'wrong-key' })).status, 401);
  assert.equal((await api('/v1/models', { key: 'sk-local' })).status, 200);
});

test('provider + model + reasoning_effort 精确路由并转发思考强度', async () => {
  workbuddyDown = false;
  wb.state.requests.length = 0;
  trae.state.requests.length = 0;
  const res = await api('/v1/chat/completions', {
    method: 'POST',
    body: { provider: 'workbuddy', model: 'deepseek-v4.1-flash', reasoning_effort: 'high', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(wb.state.requests.length, 1);
  assert.equal(trae.state.requests.length, 0);
  assert.equal(wb.state.requests[0].body.model, 'deepseek-v4.1-flash');
  assert.equal(wb.state.requests[0].body.reasoning_effort, 'high');
  assert.equal(wb.state.requests[0].body.provider, undefined);
  assert.equal(wb.state.requests[0].auth, 'Bearer internal-key-workbuddy');
});

test('reasoning_can_disable 模型允许 reasoning_effort=none 关闭思考并转发', async () => {
  wb.state.requests.length = 0;
  const res = await api('/v1/chat/completions', {
    method: 'POST',
    body: { provider: 'workbuddy', model: 'deepseek-v4.1-flash', reasoning_effort: 'none', messages: [] },
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(wb.state.requests[0].body.reasoning_effort, 'none');
});

test('缺少或非法 provider/model/reasoning_effort 返回明确错误且不跨提供者回退', async () => {
  const noProvider = await api('/v1/chat/completions', {
    method: 'POST', body: { model: 'deepseek-v4.1-flash', messages: [] },
  });
  assert.equal(noProvider.status, 400);
  assert.equal(noProvider.json.error.code, 'provider_required');

  const unknownProvider = await api('/v1/chat/completions', {
    method: 'POST', body: { provider: 'nope', model: 'x', messages: [] },
  });
  assert.equal(unknownProvider.status, 404);
  assert.equal(unknownProvider.json.error.code, 'provider_not_found');

  const wrongModel = await api('/v1/chat/completions', {
    method: 'POST', body: { provider: 'workbuddy', model: 'DeepSeek-V4.1-Flash', messages: [] },
  });
  assert.equal(wrongModel.status, 404);
  assert.equal(wrongModel.json.error.code, 'model_not_found');

  const badEffort = await api('/v1/chat/completions', {
    method: 'POST', body: { provider: 'workbuddy', model: 'deepseek-v4.1-flash', reasoning_effort: 'max', messages: [] },
  });
  assert.equal(badEffort.status, 400);
  assert.equal(badEffort.json.error.code, 'invalid_reasoning_effort');

  workbuddyDown = true;
  trae.state.requests.length = 0;
  const down = await api('/v1/chat/completions', {
    method: 'POST', body: { provider: 'workbuddy', model: 'deepseek-v4.1-flash', messages: [] },
  });
  assert.equal(down.status, 503);
  assert.equal(down.json.error.code, 'provider_unavailable');
  assert.equal(trae.state.requests.length, 0);
  workbuddyDown = false;
});

test('显式 provider 下模型存在但上游 404 时不换到其他提供者', async () => {
  wb.state.mode = '404';
  trae.state.requests.length = 0;
  const res = await api('/v1/chat/completions', {
    method: 'POST', body: { provider: 'workbuddy', model: 'deepseek-v4.1-flash', messages: [] },
  });
  assert.equal(res.status, 404);
  assert.equal(res.json.error.code, 'model_not_found');
  assert.equal(trae.state.requests.length, 0);
  wb.state.mode = 'ok';
});

test('官方服务商按显式 provider 路由并保留 reasoning_effort', async () => {
  officialCalls.length = 0;
  const res = await api('/v1/chat/completions', {
    method: 'POST', body: { provider: 'prov1', model: 'official-model', reasoning_effort: 'medium', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(res.status, 200, res.text);
  assert.match(res.text, /ok-official/);
  assert.equal(officialCalls.length, 1);
  assert.equal(officialCalls[0].providerId, 'prov1');
  assert.equal(officialCalls[0].model, 'official-model');
  assert.equal(officialCalls[0].body.reasoning_effort, 'medium');
  assert.equal(officialCalls[0].body.provider, undefined);
});

test('协议不支持、缺少 model、官方提供者不可用返回正确错误码', async () => {
  const wrongProtocol = await api('/v1/responses', {
    method: 'POST', body: { provider: 'workbuddy', model: 'deepseek-v4.1-flash', input: 'hi' },
  });
  assert.equal(wrongProtocol.status, 400);
  assert.equal(wrongProtocol.json.error.code, 'protocol_not_supported');

  const missingModel = await api('/v1/chat/completions', {
    method: 'POST', body: { provider: 'workbuddy' },
  });
  assert.equal(missingModel.status, 400);
  assert.equal(missingModel.json.error.code, 'model_required');

  const deadProvider = await api('/v1/chat/completions', {
    method: 'POST', body: { provider: 'dead', model: 'ghost-model', messages: [] },
  });
  assert.equal(deadProvider.status, 503);
  assert.equal(deadProvider.json.error.code, 'provider_unavailable');
});
