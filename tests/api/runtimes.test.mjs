import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { normalizeConfig } from '../../src/server/config.mjs';
import { Gateway } from '../../src/server/gateway.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const TEMP = path.join(ROOT, 'temp', `runtimes-test-${process.pid}-${Date.now()}`);

const GATEWAY_KEY = 'gw-runtime-test-key';
const ADMIN_PASSWORD = 'admin-runtime-test-pass';
const VLLM_KEY = 'sk-vllm-local-fake';

let mockServer;
let mockPort;
let mockBase;
let gateway;
let base;
let adminCookie = '';
let adminCsrf = '';
let slowStreamClosed = false;
const recorded = [];

function readReqBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

function createHandler() {
  return async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const raw = await readReqBody(req);
    let body = null;
    try { body = raw.length ? JSON.parse(raw.toString('utf8')) : null; } catch {}
    recorded.push({ method: req.method, path: u.pathname, query: u.search, headers: req.headers, body });
    const json = (status, obj, extra = {}) => {
      const b = Buffer.from(JSON.stringify(obj));
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(b.length), ...extra });
      res.end(b);
    };
    const text = (status, s) => {
      const b = Buffer.from(s);
      res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'content-length': String(b.length) });
      res.end(b);
    };
    const p = u.pathname;
    const segments = p.split('/').filter(Boolean);
    const prefix = segments.shift();
    const rest = '/' + segments.join('/');
    if (!['ollama', 'lmstudio', 'vllm', 'llamacpp'].includes(prefix)) return json(404, { error: 'unknown runtime prefix' });

    if (prefix === 'vllm') {
      if (req.headers.authorization !== `Bearer ${VLLM_KEY}`) return json(401, { error: { message: 'vllm bearer required' } });
    }

    // ---- health ----
    if (rest === '/health' && (prefix === 'vllm' || prefix === 'llamacpp')) return text(200, 'ok');

    // ---- model discovery ----
    if (rest === '/api/tags' && prefix === 'ollama') {
      return json(200, { models: [{ name: 'llama3:latest', model: 'llama3:latest' }, { name: 'qwen2.5:7b', model: 'qwen2.5:7b' }] });
    }
    if (rest === '/v1/models') {
      return json(200, { object: 'list', data: [{ id: 'local-model' }, { id: 'org/model-v1' }] });
    }
    if (rest === '/api/show' && req.method === 'POST' && prefix === 'ollama') {
      return json(200, { model: body?.name, details: { family: 'llama' }, template: 'mock' });
    }
    if (prefix === 'lmstudio' && rest === '/api/v0/models' && req.method === 'GET') {
      return json(200, { data: [{ id: 'local-model', state: 'loaded' }, { id: 'org/model-v1', state: 'not-loaded' }] });
    }
    if (prefix === 'lmstudio' && rest.startsWith('/api/v0/models/') && req.method === 'GET') {
      const id = decodeURIComponent(rest.slice('/api/v0/models/'.length));
      return json(200, { id, state: 'loaded' });
    }
    if (prefix === 'lmstudio' && rest === '/api/v0/models/load' && req.method === 'POST') {
      return json(200, { ok: true, loaded: body?.model });
    }
    if (prefix === 'lmstudio' && rest === '/api/v0/models/unload' && req.method === 'POST') {
      return json(200, { ok: true, unloaded: body?.model });
    }

    // ---- inference ----
    if (rest === '/v1/chat/completions') {
      if (body?.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
        const model = body.model;
        if (model === 'slow-model') {
          res.on('close', () => { if (!res.writableEnded) slowStreamClosed = true; });
          let i = 0;
          const timer = setInterval(() => {
            if (res.writableEnded) { clearInterval(timer); return; }
            res.write(`data: ${JSON.stringify({ id: 'chatcmpl-local-slow', choices: [{ index: 0, delta: { content: `l${i}` } }] })}\n\n`);
            i += 1;
            if (i >= 40) { clearInterval(timer); res.write('data: [DONE]\n\n'); res.end(); }
          }, 60);
          res.on('close', () => clearInterval(timer));
          return;
        }
        res.write(`data: ${JSON.stringify({ id: 'chatcmpl-local', model, choices: [{ index: 0, delta: { content: 'L' } }] })}\n\n`);
        setTimeout(() => {
          res.write(`data: ${JSON.stringify({ id: 'chatcmpl-local', model, choices: [{ index: 0, delta: { content: 'M' } }] })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
        }, 80);
        return;
      }
      return json(200, {
        id: 'chatcmpl-local',
        object: 'chat.completion',
        model: body?.model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'local chat ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
      });
    }
    if (rest === '/v1/responses') {
      return json(200, { id: 'resp_local', object: 'response', model: body?.model, output_text: 'local responses ok' });
    }
    if (rest === '/v1/messages') {
      return json(200, {
        id: 'msg_local', type: 'message', role: 'assistant', model: body?.model,
        content: [{ type: 'text', text: 'local anthropic ok' }], stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    }
    return json(404, { error: { message: `mock runtime not found: ${p}` } });
  };
}

function startMock(port = 0) {
  return new Promise((resolve, reject) => {
    mockServer = http.createServer(createHandler());
    mockServer.once('error', reject);
    mockServer.listen(port, '127.0.0.1', () => {
      mockPort = mockServer.address().port;
      mockBase = `http://127.0.0.1:${mockPort}`;
      resolve();
    });
  });
}

function stopMock() {
  return new Promise((resolve) => {
    if (!mockServer) return resolve();
    mockServer.close(() => { mockServer = null; resolve(); });
  });
}

async function adminFetch(reqPath, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (adminCookie) headers.cookie = adminCookie;
  const method = String(opts.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD' && adminCsrf) headers['x-aigw-csrf'] = adminCsrf;
  let body = opts.body;
  if (body && typeof body === 'object') {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(body);
  }
  return fetch(`${base}${reqPath}`, { ...opts, headers, body });
}

async function apiFetch(reqPath, opts = {}) {
  const headers = { authorization: `Bearer ${GATEWAY_KEY}`, ...(opts.headers || {}) };
  let body = opts.body;
  if (body && typeof body === 'object') {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(body);
  }
  return fetch(`${base}${reqPath}`, { ...opts, headers, body });
}

async function createProvider(payload) {
  const res = await adminFetch('/api/gateway/providers', { method: 'POST', body: payload });
  const j = await res.json();
  assert.equal(res.status, 201, `create runtime failed: ${JSON.stringify(j)}`);
  return j.provider;
}

before(async () => {
  await startMock();
  fs.mkdirSync(TEMP, { recursive: true });
  const secretsFile = path.join(TEMP, 'secrets.json');
  fs.writeFileSync(secretsFile, JSON.stringify({
    gatewayApiKey: GATEWAY_KEY,
    adminPassword: ADMIN_PASSWORD,
    workerKeys: {},
  }), 'utf8');
  const config = normalizeConfig({
    gateway: { host: '127.0.0.1', port: 0, autoStartWorkers: false },
    security: {
      apiKeyRef: 'local:gatewayApiKey',
      adminAuthRef: 'local:adminPassword',
      localSecretsFile: secretsFile,
    },
    storage: {
      modelCacheFile: path.join(TEMP, 'models.json'),
      providersFile: path.join(TEMP, 'providers.json'),
      providerSecretsFile: path.join(TEMP, 'provider-secrets.json'),
    },
    workers: [],
  }, ROOT);
  gateway = new Gateway(config, { root: ROOT });
  await gateway.start();
  base = gateway.url;
  const login = await fetch(`${base}/api/gateway/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: ADMIN_PASSWORD }),
  });
  assert.equal(login.status, 200);
  adminCookie = login.headers.get('set-cookie').split(';')[0];
  adminCsrf = (await login.json()).csrfToken;
});

after(async () => {
  try { await gateway?.stop(); } catch {}
  try { await stopMock(); } catch {}
  try { fs.rmSync(TEMP, { recursive: true, force: true }); } catch {}
});

test('runtimes: Ollama connect, model discovery/info, chat and streaming', async () => {
  const p = await createProvider({
    id: 'ollama-local', preset: 'ollama', baseUrl: `${mockBase}/ollama`,
  });
  assert.equal(p.kind, 'local-runtime');
  assert.equal(p.auth.type, 'none');
  const connect = await adminFetch('/api/gateway/runtimes/ollama-local/connect', { method: 'POST', body: {} });
  assert.equal(connect.status, 200);
  const cj = await connect.json();
  assert.equal(cj.ok, true);
  assert.equal(cj.provider.runtimeConnected, true);
  assert.equal(cj.provider.capabilities.modelManagement.load, false);
  assert.equal(cj.provider.capabilities.modelManagement.unload, false);

  const models = await (await apiFetch('/v1/models')).json();
  const ids = models.data.map((m) => m.id);
  assert.ok(ids.includes('ollama-local/llama3:latest'));
  assert.ok(ids.includes('ollama-local/qwen2.5:7b'));
  const rec = models.data.find((m) => m.id === 'ollama-local/llama3:latest');
  assert.equal(rec.provider_type, 'local-runtime');
  assert.equal(rec.vendor, 'ollama');
  assert.equal(rec.metadata_source, 'runtime-api');
  assert.deepEqual(rec.protocols, ['chat.completions']);
  assert.equal(rec.capabilities.reasoning, 'unknown');

  const chat = await apiFetch('/v1/chat/completions', {
    method: 'POST', body: { model: 'ollama-local/llama3:latest', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(chat.status, 200);
  assert.equal((await chat.json()).choices[0].message.content, 'local chat ok');
  assert.equal(recorded.filter((r) => r.path === '/ollama/v1/chat/completions').at(-1).body.model, 'llama3:latest');

  const info = await adminFetch('/api/gateway/runtimes/ollama-local/models/info', {
    method: 'POST', body: { model: 'llama3:latest' },
  });
  assert.equal(info.status, 200);
  assert.equal((await info.json()).info.details.family, 'llama');
  const load = await adminFetch('/api/gateway/runtimes/ollama-local/models/load', {
    method: 'POST', body: { model: 'llama3:latest' },
  });
  assert.equal(load.status, 400);
  assert.equal((await load.json()).error.code, 'RUNTIME_ACTION_UNSUPPORTED');

  const stream = await apiFetch('/v1/chat/completions', {
    method: 'POST', body: { model: 'ollama-local/llama3:latest', stream: true, messages: [] },
  });
  assert.equal(stream.status, 200);
  const text = await stream.text();
  assert.match(text, /"content":"L"/);
  assert.match(text, /"content":"M"/);
  assert.ok(text.endsWith('data: [DONE]\n\n'));
});

test('runtimes: LM Studio model state/load/unload and optional Anthropic-compatible messages', async () => {
  const p = await createProvider({
    id: 'lmstudio-local', preset: 'lmstudio', baseUrl: `${mockBase}/lmstudio`,
    protocols: ['chat.completions', 'messages'],
  });
  assert.equal(p.capabilities.modelManagement.load, true);
  assert.equal(p.capabilities.modelManagement.unload, true);
  const connect = await adminFetch('/api/gateway/runtimes/lmstudio-local/connect', { method: 'POST', body: {} });
  assert.equal(connect.status, 200);
  assert.equal((await connect.json()).ok, true);

  const models = await (await apiFetch('/v1/models')).json();
  const rec = models.data.find((m) => m.id === 'lmstudio-local/org/model-v1');
  assert.ok(rec, 'raw model id containing slash present');
  assert.ok(rec.protocols.includes('messages'));

  const info = await adminFetch('/api/gateway/runtimes/lmstudio-local/models/info', {
    method: 'POST', body: { model: 'org/model-v1' },
  });
  assert.equal(info.status, 200);
  assert.equal((await info.json()).info.id, 'org/model-v1');
  const load = await adminFetch('/api/gateway/runtimes/lmstudio-local/models/load', {
    method: 'POST', body: { model: 'org/model-v1' },
  });
  assert.equal(load.status, 200);
  assert.equal((await load.json()).result.loaded, 'org/model-v1');
  const unload = await adminFetch('/api/gateway/runtimes/lmstudio-local/models/unload', {
    method: 'POST', body: { model: 'org/model-v1' },
  });
  assert.equal(unload.status, 200);
  assert.equal((await unload.json()).result.unloaded, 'org/model-v1');

  const msg = await apiFetch('/v1/messages', {
    method: 'POST', body: { model: 'lmstudio-local/local-model', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(msg.status, 200);
  assert.equal((await msg.json()).content[0].text, 'local anthropic ok');

  const states = await gateway.providers.getAdapter('lmstudio-local').listModelStates();
  assert.ok(states.some((s) => s.id === 'local-model' && s.state === 'loaded'));
});

test('runtimes: vLLM optional bearer auth and Responses protocol', async () => {
  const p = await createProvider({
    id: 'vllm-local', preset: 'vllm', baseUrl: `${mockBase}/vllm`, apiKey: VLLM_KEY,
  });
  assert.equal(p.auth.type, 'bearer');
  assert.equal(p.auth.secretConfigured, true);
  assert.deepEqual(p.protocols, ['chat.completions']);
  const connect = await adminFetch('/api/gateway/runtimes/vllm-local/connect', { method: 'POST', body: {} });
  assert.equal(connect.status, 200);
  assert.equal((await connect.json()).ok, true);

  const unsupported = await apiFetch('/v1/responses', {
    method: 'POST', body: { model: 'vllm-local/local-model', input: 'hi' },
  });
  assert.equal(unsupported.status, 400);
  assert.equal((await unsupported.json()).error.code, 'protocol_not_supported');

  const upd = await adminFetch('/api/gateway/providers/vllm-local', {
    method: 'PUT', body: { protocols: ['chat.completions', 'responses'] },
  });
  assert.equal(upd.status, 200);
  const refresh = await adminFetch('/api/gateway/runtimes/vllm-local/refresh-models', { method: 'POST', body: {} });
  assert.equal(refresh.status, 200);
  const resp = await apiFetch('/v1/responses', {
    method: 'POST', body: { model: 'vllm-local/local-model', input: 'hi' },
  });
  assert.equal(resp.status, 200);
  assert.equal((await resp.json()).output_text, 'local responses ok');
  const chat = await apiFetch('/v1/chat/completions', {
    method: 'POST', body: { model: 'vllm-local/local-model', messages: [] },
  });
  assert.equal(chat.status, 200);
  const req = recorded.filter((r) => r.path === '/vllm/v1/chat/completions').at(-1);
  assert.equal(req.headers.authorization, `Bearer ${VLLM_KEY}`);
});

test('runtimes: llama.cpp chat/responses/messages and SSE cancellation', async () => {
  await createProvider({
    id: 'llamacpp-local', preset: 'llamacpp', baseUrl: `${mockBase}/llamacpp`,
    protocols: ['chat.completions', 'responses', 'messages'],
  });
  const connect = await adminFetch('/api/gateway/runtimes/llamacpp-local/connect', { method: 'POST', body: {} });
  assert.equal(connect.status, 200);
  assert.equal((await connect.json()).ok, true);
  const chat = await apiFetch('/v1/chat/completions', {
    method: 'POST', body: { model: 'llamacpp-local/local-model', messages: [] },
  });
  assert.equal(chat.status, 200);
  const resp = await apiFetch('/v1/responses', {
    method: 'POST', body: { model: 'llamacpp-local/local-model', input: 'hi' },
  });
  assert.equal(resp.status, 200);
  const msg = await apiFetch('/v1/messages', {
    method: 'POST', body: { model: 'llamacpp-local/local-model', messages: [] },
  });
  assert.equal(msg.status, 200);
  assert.equal((await msg.json()).content[0].text, 'local anthropic ok');

  // Manual slow model added for cancellation check.
  const add = await adminFetch('/api/gateway/providers/llamacpp-local/models', {
    method: 'POST', body: { id: 'slow-model' },
  });
  assert.equal(add.status, 200);
  const ac = new AbortController();
  const stream = await apiFetch('/v1/chat/completions', {
    method: 'POST', signal: ac.signal,
    body: { model: 'llamacpp-local/slow-model', stream: true, messages: [] },
  });
  assert.equal(stream.status, 200);
  const reader = stream.body.getReader();
  await reader.read();
  ac.abort();
  try { await reader.cancel(); } catch {}
  const deadline = Date.now() + 1500;
  while (!slowStreamClosed && Date.now() < deadline) await new Promise((r) => setTimeout(r, 30));
  assert.equal(slowStreamClosed, true, 'runtime upstream request should be closed after client abort');
});

test('runtimes: offline disconnect, failed reconnect and recovery after server restart', async () => {
  const runtimes = await (await adminFetch('/api/gateway/runtimes')).json();
  const ids = runtimes.runtimes.map((r) => r.id);
  assert.ok(ids.includes('ollama-local') && ids.includes('lmstudio-local') && ids.includes('vllm-local') && ids.includes('llamacpp-local'));
  // Alias /api/runtime is protected and maps to the same view.
  const alias = await adminFetch('/api/runtime');
  assert.equal(alias.status, 200);
  assert.ok((await alias.json()).runtimes.length >= 4);

  const disconnect = await adminFetch('/api/gateway/runtimes/ollama-local/disconnect', { method: 'POST', body: {} });
  assert.equal(disconnect.status, 200);
  assert.equal((await disconnect.json()).provider.runtimeConnected, false);
  const blocked = await apiFetch('/v1/chat/completions', {
    method: 'POST', body: { model: 'ollama-local/llama3:latest', messages: [] },
  });
  assert.equal(blocked.status, 503);
  assert.equal((await blocked.json()).error.code, 'runtime_disconnected');

  const port = mockPort;
  await stopMock();
  const fail = await adminFetch('/api/gateway/runtimes/ollama-local/connect', { method: 'POST', body: {} });
  assert.equal(fail.status, 200);
  const fj = await fail.json();
  assert.equal(fj.ok, false);
  assert.equal(fj.provider.runtimeConnected, false);
  assert.ok(fj.error?.code);

  await startMock(port);
  const recovered = await adminFetch('/api/gateway/runtimes/ollama-local/connect', { method: 'POST', body: {} });
  assert.equal(recovered.status, 200);
  const rj = await recovered.json();
  assert.equal(rj.ok, true);
  assert.equal(rj.provider.runtimeConnected, true);
  const chat = await apiFetch('/v1/chat/completions', {
    method: 'POST', body: { model: 'ollama-local/llama3:latest', messages: [] },
  });
  assert.equal(chat.status, 200);
  assert.equal((await chat.json()).choices[0].message.content, 'local chat ok');
});
