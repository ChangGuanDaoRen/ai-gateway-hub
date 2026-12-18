import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { normalizeConfig } from '../../src/server/config.mjs';
import { Gateway } from '../../src/server/gateway.mjs';
import { ProviderSecrets } from '../../src/security/provider-secrets.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const TEMP = path.join(ROOT, 'temp', `providers-test-${process.pid}-${Date.now()}`);

const GATEWAY_KEY = 'gw-provider-test-key';
const ADMIN_PASSWORD = 'admin-provider-test-pass';
const SECRETS = {
  custom: 'sk-custom-fake-secret-0001',
  custom2: 'sk-custom-fake-secret-0002',
  header: 'sk-header-fake-secret-0003',
  anthropic: 'sk-ant-fake-secret-0004',
  azure: 'sk-azure-fake-secret-0005',
  dashscope: 'sk-dash-fake-secret-0006',
  gemini: 'sk-gemini-fake-secret-0007',
  deepseek: 'sk-deepseek-fake-secret-0008',
};

let mockServer;
let mockBase;
let mockPort;
let gateway;
let base;
let adminCookie = '';
let adminCsrf = '';
const recorded = [];
let slowStreamClosed = false;
const slowRequests = new Map();

function readReqBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

function startMockServer() {
  return new Promise((resolve) => {
    mockServer = http.createServer(async (req, res) => {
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
      const pathname = u.pathname;

      // ---- model discovery ----
      if (pathname === '/v1/models' || pathname === '/deepseek/models' || pathname === '/gemini/models') {
        if (pathname === '/v1/models' && req.headers.authorization !== `Bearer ${SECRETS.custom}` && req.headers.authorization !== `Bearer ${SECRETS.custom2}`) {
          return json(401, { error: { message: 'bad bearer' } });
        }
        if (pathname === '/deepseek/models' && req.headers.authorization !== `Bearer ${SECRETS.deepseek}`) {
          return json(401, { error: { message: 'bad deepseek key' } });
        }
        if (pathname === '/gemini/models' && req.headers.authorization !== `Bearer ${SECRETS.gemini}`) {
          return json(401, { error: { message: 'bad gemini key' } });
        }
        if (pathname === '/deepseek/models') return json(200, { data: [{ id: 'deepseek-mock' }] });
        if (pathname === '/gemini/models') return json(200, { data: [{ id: 'gemini-mock' }] });
        return json(200, { object: 'list', data: [{ id: 'mock-chat' }, { id: 'ns/mock-model' }] });
      }
      if (pathname === '/anthropic/v1/models') {
        if (req.headers['x-api-key'] !== SECRETS.anthropic || !req.headers['anthropic-version']) {
          return json(401, { error: { message: 'bad anthropic headers' } });
        }
        return json(200, { data: [{ id: 'claude-mock' }] });
      }
      if (pathname === '/azure/openai/models') {
        if (req.headers['api-key'] !== SECRETS.azure || !u.searchParams.get('api-version')) {
          return json(401, { error: { message: 'bad azure headers' } });
        }
        return json(200, { data: [{ id: 'dep1' }] });
      }
      if (pathname === '/dashscope/models') {
        if (req.headers.authorization !== `Bearer ${SECRETS.dashscope}` || req.headers['x-dashscope-workspace'] !== 'ws-mock') {
          return json(401, { error: { message: 'bad dashscope headers' } });
        }
        return json(200, { data: [{ id: 'qwen-mock' }] });
      }
      if (pathname === '/header/models') {
        if (req.headers['x-custom-key'] !== SECRETS.header) return json(401, { error: { message: 'bad custom header' } });
        return json(200, { data: [{ id: 'header-model' }] });
      }

      // ---- error classification routes ----
      if (pathname.startsWith('/err')) {
        const code = Number(pathname.slice(4).split('/')[0]) || 500;
        return json(code, { error: { message: `mock upstream ${code}` } });
      }
      if (pathname.startsWith('/slow/')) {
        const key = pathname;
        slowRequests.set(key, req);
        req.on('close', () => slowRequests.delete(key));
        await new Promise((r) => setTimeout(r, 1500));
        if (!res.writableEnded) json(200, { ok: true });
        return;
      }

      // ---- chat / responses ----
      if (pathname.endsWith('/chat/completions')) {
        if (pathname.startsWith('/azure/')) {
          if (req.headers['api-key'] !== SECRETS.azure) return json(401, { error: { message: 'bad azure key' } });
        } else if (pathname.startsWith('/dashscope/')) {
          if (req.headers.authorization !== `Bearer ${SECRETS.dashscope}` || req.headers['x-dashscope-workspace'] !== 'ws-mock') {
            return json(401, { error: { message: 'bad dashscope key/workspace' } });
          }
        } else if (pathname.startsWith('/header/')) {
          if (req.headers['x-custom-key'] !== SECRETS.header) return json(401, { error: { message: 'bad custom header' } });
        } else if (pathname.startsWith('/deepseek/')) {
          if (req.headers.authorization !== `Bearer ${SECRETS.deepseek}`) return json(401, { error: { message: 'bad deepseek key' } });
        } else if (pathname.startsWith('/gemini/')) {
          if (req.headers.authorization !== `Bearer ${SECRETS.gemini}`) return json(401, { error: { message: 'bad gemini key' } });
        } else if (req.headers.authorization !== `Bearer ${SECRETS.custom}` && req.headers.authorization !== `Bearer ${SECRETS.custom2}`) {
          return json(401, { error: { message: 'bad custom bearer' } });
        }
        if (body?.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
          const model = body.model;
          if (model === 'slow-stream') {
            res.on('close', () => {
              if (!res.writableEnded) slowStreamClosed = true;
            });
            let i = 0;
            const timer = setInterval(() => {
              if (res.writableEnded) { clearInterval(timer); return; }
              res.write(`data: ${JSON.stringify({ id: 'chatcmpl-slow', choices: [{ index: 0, delta: { content: `c${i}` } }] })}\n\n`);
              i += 1;
              if (i >= 50) { clearInterval(timer); res.write('data: [DONE]\n\n'); res.end(); }
            }, 60);
            res.on('close', () => clearInterval(timer));
            return;
          }
          res.write(`data: ${JSON.stringify({ id: 'chatcmpl-mock', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: { content: 'A' } }] })}\n\n`);
          setTimeout(() => {
            res.write(`data: ${JSON.stringify({ id: 'chatcmpl-mock', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: { content: 'B' } }] })}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
          }, 90);
          return;
        }
        return json(200, {
          id: 'chatcmpl-mock',
          object: 'chat.completion',
          model: body?.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'hello from mock' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
        });
      }
      if (pathname.endsWith('/responses')) {
        if (req.headers.authorization !== `Bearer ${SECRETS.custom}` && req.headers.authorization !== `Bearer ${SECRETS.custom2}`) {
          return json(401, { error: { message: 'bad custom bearer' } });
        }
        return json(200, { id: 'resp_mock', object: 'response', model: body?.model, output_text: 'responses ok' });
      }

      // ---- Anthropic native / translated ----
      if (pathname === '/anthropic/v1/messages') {
        if (req.headers['x-api-key'] !== SECRETS.anthropic || !req.headers['anthropic-version']) {
          return json(401, { error: { message: 'bad anthropic headers' } });
        }
        if (body?.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
          const events = [
            ['message_start', { type: 'message_start', message: { id: 'msg_mock', model: body.model, usage: { input_tokens: 3 } } }],
            ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
            ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello ' } }],
            ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Anthropic' } }],
            ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' } }],
            ['message_stop', { type: 'message_stop' }],
          ];
          let i = 0;
          const writeNext = () => {
            if (res.writableEnded) return;
            if (i >= events.length) { res.end(); return; }
            const [name, data] = events[i++];
            res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
            setTimeout(writeNext, 35);
          };
          writeNext();
          return;
        }
        return json(200, {
          id: 'msg_mock',
          type: 'message',
          role: 'assistant',
          model: body?.model,
          content: [{ type: 'text', text: 'Hello Anthropic' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 5, output_tokens: 2 },
        });
      }
      json(404, { error: { message: `mock not found: ${pathname}` } });
    });
    mockServer.listen(0, '127.0.0.1', () => {
      mockPort = mockServer.address().port;
      mockBase = `http://127.0.0.1:${mockPort}`;
      resolve();
    });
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
  assert.equal(res.status, 201, `create provider failed: ${JSON.stringify(j)}`);
  return j.provider;
}

before(async () => {
  await startMockServer();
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
  try { mockServer?.close(); } catch {}
  try { fs.rmSync(TEMP, { recursive: true, force: true }); } catch {}
});

test('providers: presets and auth types are exposed; config rejects plaintext keys and non-loopback runtimes', async () => {
  const presetsRes = await adminFetch('/api/gateway/provider-presets');
  assert.equal(presetsRes.status, 200);
  const pj = await presetsRes.json();
  const ids = pj.presets.map((p) => p.id);
  for (const id of ['openai', 'anthropic', 'gemini', 'deepseek', 'dashscope', 'zhipu', 'moonshot', 'minimax', 'azure-openai', 'custom-openai', 'ollama', 'lmstudio', 'vllm', 'llamacpp']) {
    assert.ok(ids.includes(id), `missing preset ${id}`);
  }
  assert.ok(pj.authTypes.includes('bearer') && pj.authTypes.includes('x-api-key') && pj.authTypes.includes('header'));

  // CSRF is required for provider mutations.
  const noCsrf = await fetch(`${base}/api/gateway/providers`, {
    method: 'POST',
    headers: { cookie: adminCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ preset: 'custom-openai', baseUrl: `${mockBase}/v1` }),
  });
  assert.equal(noCsrf.status, 403);
  assert.equal((await noCsrf.json()).error.code, 'csrf_invalid');

  // Plaintext key field in persisted config is forbidden.
  const bad = await adminFetch('/api/gateway/providers', {
    method: 'POST',
    body: { id: 'bad-plain', preset: 'custom-openai', baseUrl: `${mockBase}/v1`, apiKey: 'should-be-extracted', auth: { type: 'bearer' } },
  });
  // apiKey is accepted as an input field and stored encrypted, never persisted.
  assert.equal(bad.status, 201);
  const badJson = await bad.json();
  assert.equal(badJson.provider.auth.secretConfigured, true);
  assert.doesNotMatch(JSON.stringify(badJson), /should-be-extracted/);
  const del = await adminFetch('/api/gateway/providers/bad-plain', { method: 'DELETE' });
  assert.equal(del.status, 200);

  const localBad = await adminFetch('/api/gateway/providers', {
    method: 'POST',
    body: { id: 'bad-local', preset: 'ollama', baseUrl: 'http://192.168.1.20:11434' },
  });
  assert.equal(localBad.status, 400);
  assert.equal((await localBad.json()).error.code, 'LOCAL_RUNTIME_LOOPBACK_ONLY');

  const dashBad = await adminFetch('/api/gateway/providers', {
    method: 'POST',
    body: { id: 'bad-dash', preset: 'dashscope', region: 'intl', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
  });
  assert.equal(dashBad.status, 400);
  assert.equal((await dashBad.json()).error.code, 'PROVIDER_CONFIG_CONFLICT');

  const dup = await adminFetch('/api/gateway/providers', {
    method: 'POST',
    body: { id: 'bad-dash', preset: 'dashscope', region: 'cn' },
  });
  assert.equal(dup.status, 201);
  const dup2 = await adminFetch('/api/gateway/providers', {
    method: 'POST',
    body: { id: 'bad-dash', preset: 'dashscope', region: 'cn' },
  });
  assert.equal(dup2.status, 409);
  await adminFetch('/api/gateway/providers/bad-dash', { method: 'DELETE' });
});

test('providers: encrypted secrets, bearer auth, model discovery, routing, manual models and SSE', async () => {
  const custom = await createProvider({
    id: 'custom-main',
    preset: 'custom-openai',
    displayName: 'Custom Main',
    baseUrl: `${mockBase}/v1`,
    apiKey: SECRETS.custom,
  });
  assert.equal(custom.auth.type, 'bearer');
  assert.equal(custom.auth.secretConfigured, true);
  assert.equal(custom.vendor, 'custom');
  // Plaintext must not appear in API response, config file, or encrypted store.
  const listRes = await adminFetch('/api/gateway/providers');
  const listText = await listRes.text();
  assert.doesNotMatch(listText, new RegExp(SECRETS.custom));
  const providerConfigText = fs.readFileSync(path.join(TEMP, 'providers.json'), 'utf8');
  assert.doesNotMatch(providerConfigText, new RegExp(SECRETS.custom));
  assert.match(providerConfigText, /vault:providerKeys\.custom-main/);
  const encryptedText = fs.readFileSync(path.join(TEMP, 'provider-secrets.json'), 'utf8');
  assert.doesNotMatch(encryptedText, new RegExp(SECRETS.custom));
  assert.match(encryptedText, /dpapi:|aes256gcm:/);

  // Test connection uses the non-billing models endpoint.
  const testRes = await adminFetch('/api/gateway/providers/custom-main/test', { method: 'POST', body: {} });
  assert.equal(testRes.status, 200);
  const tj = await testRes.json();
  assert.equal(tj.ok, true);
  assert.equal(tj.modelCount, 2);

  const refresh = await adminFetch('/api/gateway/providers/custom-main/refresh-models', { method: 'POST', body: {} });
  assert.equal(refresh.status, 200);
  const rj = await refresh.json();
  assert.equal(rj.ok, true);
  assert.equal(rj.modelCount, 2);

  // Manual model add (used for slow-stream and cancellation).
  const addManual = await adminFetch('/api/gateway/providers/custom-main/models', {
    method: 'POST', body: { id: 'slow-stream' },
  });
  assert.equal(addManual.status, 200);

  let models = await (await apiFetch('/v1/models')).json();
  const ids = models.data.map((m) => m.id);
  assert.ok(ids.includes('custom-main/mock-chat'));
  assert.ok(ids.includes('custom-main/ns/mock-model'));
  assert.ok(ids.includes('custom-main/slow-stream'));
  const rec = models.data.find((m) => m.id === 'custom-main/ns/mock-model');
  assert.equal(rec.raw_model, 'ns/mock-model');
  assert.equal(rec.provider_type, 'cloud-api');
  assert.equal(rec.vendor, 'custom');
  assert.equal(rec.metadata_source, 'provider-api');
  assert.equal(rec.capabilities.reasoning, 'unknown');

  // Raw ID containing '/' is routed without splitting.
  const chat = await apiFetch('/v1/chat/completions', {
    method: 'POST', body: { model: 'custom-main/ns/mock-model', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(chat.status, 200);
  const cj = await chat.json();
  assert.equal(cj.model, 'ns/mock-model');
  const lastReq = recorded.filter((r) => r.path === '/v1/chat/completions').at(-1);
  assert.equal(lastReq.body.model, 'ns/mock-model');
  assert.equal(lastReq.headers.authorization, `Bearer ${SECRETS.custom}`);

  // Responses passthrough for a provider that advertises responses.
  const resp = await apiFetch('/v1/responses', {
    method: 'POST', body: { model: 'custom-main/mock-chat', input: 'hi' },
  });
  assert.equal(resp.status, 200);
  assert.equal((await resp.json()).output_text, 'responses ok');

  // SSE arrives incrementally in order and ends with [DONE].
  const t0 = Date.now();
  const stream = await apiFetch('/v1/chat/completions', {
    method: 'POST', body: { model: 'custom-main/mock-chat', stream: true, messages: [{ role: 'user', content: 'stream' }] },
  });
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get('content-type'), /text\/event-stream/);
  const reader = stream.body.getReader();
  const dec = new TextDecoder();
  let text = '';
  let firstAt = null;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (firstAt === null) firstAt = Date.now() - t0;
    text += dec.decode(value, { stream: true });
  }
  const total = Date.now() - t0;
  assert.ok(total >= 70, `SSE should take time: ${total}`);
  assert.ok(firstAt < total - 40, `first SSE chunk should arrive before stream end: firstAt=${firstAt} total=${total}`);
  assert.match(text, /"content":"A"/);
  assert.match(text, /"content":"B"/);
  assert.ok(text.endsWith('data: [DONE]\n\n'));

  // Client cancellation propagates to the upstream request.
  const ac = new AbortController();
  const slow = await apiFetch('/v1/chat/completions', {
    method: 'POST', signal: ac.signal,
    body: { model: 'custom-main/slow-stream', stream: true, messages: [{ role: 'user', content: 'slow' }] },
  });
  assert.equal(slow.status, 200);
  const sreader = slow.body.getReader();
  await sreader.read();
  ac.abort();
  try { await sreader.cancel(); } catch {}
  const deadline = Date.now() + 1500;
  while (!slowStreamClosed && Date.now() < deadline) await new Promise((r) => setTimeout(r, 30));
  assert.equal(slowStreamClosed, true, 'upstream request should be closed after client abort');

  // Provider key rotation keeps plaintext out of config and updates the secret.
  const upd = await adminFetch('/api/gateway/providers/custom-main', {
    method: 'PUT', body: { apiKey: SECRETS.custom2 },
  });
  assert.equal(upd.status, 200);
  const updText = await upd.text();
  assert.doesNotMatch(updText, new RegExp(SECRETS.custom2));
  const chat2 = await apiFetch('/v1/chat/completions', {
    method: 'POST', body: { model: 'custom-main/mock-chat', messages: [] },
  });
  assert.equal(chat2.status, 200);
  assert.equal(recorded.filter((r) => r.path === '/v1/chat/completions').at(-1).headers.authorization, `Bearer ${SECRETS.custom2}`);

  // Model catalog filters.
  const filtered = await (await adminFetch('/api/gateway/models?type=cloud-api&vendor=custom&q=custom-main')).json();
  assert.ok(filtered.models.length >= 3);
  const toggle = await adminFetch('/api/gateway/models/toggle', {
    method: 'POST', body: { publicModelId: 'custom-main/mock-chat', enabled: false },
  });
  assert.equal(toggle.status, 200);
  const blocked = await apiFetch('/v1/chat/completions', {
    method: 'POST', body: { model: 'custom-main/mock-chat', messages: [] },
  });
  assert.equal(blocked.status, 409);
  assert.equal((await blocked.json()).error.code, 'model_disabled');
  await adminFetch('/api/gateway/models/toggle', {
    method: 'POST', body: { publicModelId: 'custom-main/mock-chat', enabled: true },
  });
});

test('providers: Anthropic x-api-key, native messages, chat translation and SSE bridge', async () => {
  const anthropic = await createProvider({
    id: 'anthropic-main',
    preset: 'anthropic',
    baseUrl: `${mockBase}/anthropic`,
    apiKey: SECRETS.anthropic,
  });
  assert.equal(anthropic.auth.type, 'x-api-key');
  const testRes = await adminFetch('/api/gateway/providers/anthropic-main/test', { method: 'POST', body: {} });
  assert.equal(testRes.status, 200);
  assert.equal((await testRes.json()).ok, true);
  const refresh = await adminFetch('/api/gateway/providers/anthropic-main/refresh-models', { method: 'POST', body: {} });
  assert.equal(refresh.status, 200);
  const models = await (await apiFetch('/v1/models')).json();
  assert.ok(models.data.some((m) => m.id === 'anthropic-main/claude-mock' && m.protocols.includes('messages')));

  // Native /v1/messages passthrough.
  const native = await apiFetch('/v1/messages', {
    method: 'POST', body: { model: 'anthropic-main/claude-mock', max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(native.status, 200);
  const nj = await native.json();
  assert.equal(nj.type, 'message');
  assert.equal(nj.content[0].text, 'Hello Anthropic');
  const nativeReq = recorded.filter((r) => r.path === '/anthropic/v1/messages').at(-1);
  assert.equal(nativeReq.headers['x-api-key'], SECRETS.anthropic);
  assert.equal(nativeReq.headers['anthropic-version'], '2023-06-01');

  // Chat Completions -> Anthropic translation (non-stream).
  const chat = await apiFetch('/v1/chat/completions', {
    method: 'POST',
    body: {
      model: 'anthropic-main/claude-mock',
      messages: [{ role: 'system', content: 'be brief' }, { role: 'user', content: 'hi' }],
      max_tokens: 64,
    },
  });
  assert.equal(chat.status, 200);
  const cj = await chat.json();
  assert.equal(cj.object, 'chat.completion');
  assert.equal(cj.model, 'claude-mock');
  assert.equal(cj.choices[0].message.content, 'Hello Anthropic');
  assert.equal(cj.choices[0].finish_reason, 'stop');
  assert.equal(cj.usage.total_tokens, 7);
  const trReq = recorded.filter((r) => r.path === '/anthropic/v1/messages').at(-1);
  assert.equal(trReq.body.system, 'be brief');
  assert.equal(trReq.body.max_tokens, 64);
  assert.equal(trReq.body.messages[0].role, 'user');

  // Chat Completions -> Anthropic SSE bridge.
  const stream = await apiFetch('/v1/chat/completions', {
    method: 'POST',
    body: { model: 'anthropic-main/claude-mock', stream: true, messages: [{ role: 'user', content: 'hi' }], max_tokens: 64 },
  });
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get('content-type'), /text\/event-stream/);
  const text = await stream.text();
  const chunks = text.split('\n\n').filter((x) => x.startsWith('data: ')).map((x) => x.slice(6));
  assert.ok(chunks.some((x) => x.includes('"role":"assistant"')));
  assert.ok(chunks.some((x) => x.includes('"content":"Hello "')));
  assert.ok(chunks.some((x) => x.includes('"content":"Anthropic"')));
  assert.ok(chunks.some((x) => x.includes('"finish_reason":"stop"')));
  assert.equal(chunks.at(-1), '[DONE]');
});

test('providers: custom header auth, Gemini, DeepSeek, DashScope region/workspace and Azure', async () => {
  const header = await createProvider({
    id: 'header-main', preset: 'custom-openai', baseUrl: `${mockBase}/header`,
    auth: { type: 'header', headerName: 'X-Custom-Key' }, apiKey: SECRETS.header,
    protocols: ['chat.completions'],
  });
  assert.equal(header.auth.type, 'header');
  assert.equal(header.auth.headerName, 'X-Custom-Key');
  await adminFetch('/api/gateway/providers/header-main/refresh-models', { method: 'POST', body: {} });
  const hc = await apiFetch('/v1/chat/completions', {
    method: 'POST', body: { model: 'header-main/header-model', messages: [] },
  });
  assert.equal(hc.status, 200);
  assert.equal(recorded.filter((r) => r.path === '/header/chat/completions').at(-1).headers['x-custom-key'], SECRETS.header);

  const gemini = await createProvider({
    id: 'gemini-main', preset: 'gemini', baseUrl: `${mockBase}/gemini`, apiKey: SECRETS.gemini,
  });
  assert.equal(gemini.auth.type, 'bearer');
  await adminFetch('/api/gateway/providers/gemini-main/refresh-models', { method: 'POST', body: {} });
  const gc = await apiFetch('/v1/chat/completions', {
    method: 'POST', body: { model: 'gemini-main/gemini-mock', messages: [] },
  });
  assert.equal(gc.status, 200);
  assert.equal(recorded.filter((r) => r.path === '/gemini/chat/completions').at(-1).headers.authorization, `Bearer ${SECRETS.gemini}`);

  const deepseek = await createProvider({
    id: 'deepseek-main', preset: 'deepseek', baseUrl: `${mockBase}/deepseek`, apiKey: SECRETS.deepseek,
  });
  await adminFetch('/api/gateway/providers/deepseek-main/refresh-models', { method: 'POST', body: {} });
  const unsupported = await apiFetch('/v1/messages', {
    method: 'POST', body: { model: 'deepseek-main/deepseek-mock', messages: [] },
  });
  assert.equal(unsupported.status, 400);
  assert.equal((await unsupported.json()).error.code, 'protocol_not_supported');
  const dc = await apiFetch('/v1/chat/completions', {
    method: 'POST', body: { model: 'deepseek-main/deepseek-mock', messages: [] },
  });
  assert.equal(dc.status, 200);

  const dash = await createProvider({
    id: 'dashscope-main', preset: 'dashscope', baseUrl: `${mockBase}/dashscope`,
    region: 'cn', workspaceId: 'ws-mock', billingPlan: 'free', apiKey: SECRETS.dashscope,
  });
  assert.equal(dash.region, 'cn');
  assert.equal(dash.workspaceId, 'ws-mock');
  assert.equal(dash.billingPlan, 'free');
  await adminFetch('/api/gateway/providers/dashscope-main/refresh-models', { method: 'POST', body: {} });
  const dchat = await apiFetch('/v1/chat/completions', {
    method: 'POST', body: { model: 'dashscope-main/qwen-mock', messages: [] },
  });
  assert.equal(dchat.status, 200);
  assert.equal(recorded.filter((r) => r.path === '/dashscope/chat/completions').at(-1).headers['x-dashscope-workspace'], 'ws-mock');

  const azure = await createProvider({
    id: 'azure-main', preset: 'azure-openai', endpoint: `${mockBase}/azure`,
    apiVersion: '2024-10-21', deployment: 'dep1', apiKey: SECRETS.azure,
    manualModels: [{ id: 'dep1' }],
  });
  assert.equal(azure.auth.type, 'api-key');
  const azTest = await adminFetch('/api/gateway/providers/azure-main/test', { method: 'POST', body: {} });
  assert.equal(azTest.status, 200);
  assert.equal((await azTest.json()).ok, true);
  const azRefresh = await adminFetch('/api/gateway/providers/azure-main/refresh-models', { method: 'POST', body: {} });
  assert.equal(azRefresh.status, 200);
  const ac = await apiFetch('/v1/chat/completions', {
    method: 'POST', body: { model: 'azure-main/dep1', messages: [] },
  });
  assert.equal(ac.status, 200);
  const azReq = recorded.filter((r) => r.path === '/azure/openai/deployments/dep1/chat/completions').at(-1);
  assert.ok(azReq);
  assert.equal(azReq.headers['api-key'], SECRETS.azure);
  assert.equal(azReq.query, '?api-version=2024-10-21');
});

test('providers: timeout, HTTP error classification and provider deletion', async () => {
  const slow = await createProvider({
    id: 'slow-main', preset: 'custom-openai', baseUrl: `${mockBase}/slow`,
    apiKey: SECRETS.custom, modelDiscovery: { mode: 'manual' },
    manualModels: [{ id: 'slow-model' }], timeoutMs: 1000,
  });
  assert.ok(slow.id);
  await adminFetch('/api/gateway/providers/slow-main/refresh-models', { method: 'POST', body: {} });
  const slowRes = await apiFetch('/v1/chat/completions', {
    method: 'POST', body: { model: 'slow-main/slow-model', messages: [] },
  });
  assert.equal(slowRes.status, 504);
  assert.equal((await slowRes.json()).error.code, 'provider_timeout');

  const cases = [
    ['err401', 502, 'provider_auth_error'],
    ['err429', 429, 'provider_rate_limited'],
    ['err500', 502, 'provider_upstream_error'],
    ['err400', 400, 'provider_bad_request'],
  ];
  for (const [prefix, expectedStatus, expectedCode] of cases) {
    const id = `${prefix}-main`;
    await createProvider({
      id, preset: 'custom-openai', baseUrl: `${mockBase}/${prefix}`, apiKey: SECRETS.custom,
      modelDiscovery: { mode: 'manual' }, manualModels: [{ id: 'm' }],
    });
    await adminFetch(`/api/gateway/providers/${id}/refresh-models`, { method: 'POST', body: {} });
    const res = await apiFetch('/v1/chat/completions', { method: 'POST', body: { model: `${id}/m`, messages: [] } });
    assert.equal(res.status, expectedStatus, `${prefix} status`);
    assert.equal((await res.json()).error.code, expectedCode, `${prefix} code`);
  }

  // Delete provider removes its models and its encrypted key entry.
  const del = await adminFetch('/api/gateway/providers/custom-main', { method: 'DELETE' });
  assert.equal(del.status, 200);
  const afterDel = await (await apiFetch('/v1/models')).json();
  assert.equal(afterDel.data.some((m) => m.id.startsWith('custom-main/')), false);
  const secretsText = fs.readFileSync(path.join(TEMP, 'provider-secrets.json'), 'utf8');
  const parsed = JSON.parse(secretsText);
  assert.equal(Object.prototype.hasOwnProperty.call(parsed.entries, 'providerKeys.custom-main'), false);
});

test('provider secrets: non-destructive plaintext migration with backup and no plaintext output', () => {
  const dir = path.join(TEMP, 'migration');
  fs.mkdirSync(dir, { recursive: true });
  const encryptedFile = path.join(dir, 'provider-secrets.json');
  const old = new ProviderSecrets({ root: dir, file: 'provider-secrets.json' });
  old.set('providerKeys.existing', 'existing-value');
  const store = new ProviderSecrets({ root: dir, file: 'provider-secrets.json' });
  const plain = { providerKeys: { migratedOne: 'migrated-secret-value' }, workerKeys: { wb: 'wb-secret-value' } };
  const dry = store.importPlaintext(plain, { apply: false });
  assert.equal(dry.applied, false);
  assert.equal(dry.count, 2);
  assert.equal(JSON.stringify(dry).includes('migrated-secret-value'), false);
  const applied = store.importPlaintext(plain, { apply: true });
  assert.equal(applied.applied, true);
  assert.ok(applied.backupPath && fs.existsSync(applied.backupPath));
  const text = fs.readFileSync(encryptedFile, 'utf8');
  assert.doesNotMatch(text, /migrated-secret-value|wb-secret-value/);
  assert.equal(store.resolve('migrated.providerKeys.migratedOne'), 'migrated-secret-value');
  assert.equal(store.resolve('migrated.workerKeys.wb'), 'wb-secret-value');
  assert.equal(store.resolve('providerKeys.existing'), 'existing-value');
});
