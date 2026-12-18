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
const PY_FIXTURE = path.join(ROOT, 'tests', 'ipc', 'fixtures', 'python_worker.py');
const TEMP = path.join(ROOT, 'temp', `gateway-test-${process.pid}-${Date.now()}`);
const GATEWAY_KEY = 'gw-test-key-123456';
const ADMIN_PASSWORD = 'admin-test-password';
const WORKER_KEY = 'worker-test-key-123456';

let gateway;
let base;
let adminCookie;
let adminCsrf = '';
let modelCacheFile;

function rawRequest({ method = 'GET', path: reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const u = new URL(base);
    const req = http.request({ host: u.hostname, port: u.port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function adminFetch(reqPath, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (adminCookie) headers.cookie = adminCookie;
  const method = String(opts.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD' && adminCsrf) headers['x-aigw-csrf'] = adminCsrf;
  if (opts.body && typeof opts.body === 'object') {
    headers['content-type'] = 'application/json';
    opts = { ...opts, body: JSON.stringify(opts.body) };
  }
  return fetch(`${base}${reqPath}`, { ...opts, headers });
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

before(async () => {
  fs.mkdirSync(TEMP, { recursive: true });
  const secretsFile = path.join(TEMP, 'secrets.json');
  fs.writeFileSync(secretsFile, JSON.stringify({
    gatewayApiKey: GATEWAY_KEY,
    adminPassword: ADMIN_PASSWORD,
    workerKeys: { test: WORKER_KEY },
  }), 'utf8');
  modelCacheFile = path.join(TEMP, 'models.json');
  const config = normalizeConfig({
    gateway: { host: '127.0.0.1', port: 0, autoStartWorkers: true },
    security: {
      apiKeyRef: 'local:gatewayApiKey',
      adminAuthRef: 'local:adminPassword',
      localSecretsFile: secretsFile,
    },
    limits: {
      maxRequestBodyBytes: 4 * 1024 * 1024,
      maxAdminHtmlBytes: 1024 * 1024,
      maxLogLines: 200,
    },
    storage: {
      modelCacheFile,
      providersFile: path.join(TEMP, 'providers.json'),
      providerSecretsFile: path.join(TEMP, 'provider-secrets.json'),
    },
    workers: [{
      id: 'test',
      adapter: 'test',
      displayName: 'Test Worker',
      enabled: true,
      command: 'python',
      args: ['-X', 'utf8', '-u', PY_FIXTURE],
      cwd: '.',
      adminPrefix: '/admin/test/',
      apiProtocols: ['chat.completions', 'responses', 'messages'],
      secretRefs: [{ env: 'API_KEY', ref: 'local:workerKeys.test' }],
      dataDir: path.join(TEMP, 'worker-data'),
      env: { PYTHONUTF8: '1' },
    }],
  }, ROOT);
  gateway = new Gateway(config, { root: ROOT });
  await gateway.start();
  base = gateway.url;
  const login = await fetch(`${base}/api/gateway/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: ADMIN_PASSWORD }),
  });
  assert.equal(login.status, 200);
  const setCookie = login.headers.get('set-cookie');
  assert.ok(setCookie && setCookie.includes('aigw_admin_session='));
  adminCookie = setCookie.split(';')[0];
  adminCsrf = (await login.json()).csrfToken;
  assert.ok(adminCsrf && adminCsrf.length > 20);
});

after(async () => {
  try { await gateway?.stop(); } catch {}
  try { fs.rmSync(TEMP, { recursive: true, force: true }); } catch {}
});

test('gateway: single loopback listener, healthz and dashboard assets', async () => {
  assert.equal(gateway.host, '127.0.0.1');
  assert.ok(gateway.port > 0);
  const health = await fetch(`${base}/healthz`);
  assert.equal(health.status, 200);
  const hj = await health.json();
  assert.equal(hj.ok, true);
  assert.equal(hj.service, 'ai-gateway-hub');
  const index = await fetch(`${base}/`);
  assert.equal(index.status, 200);
  const html = await index.text();
  assert.match(html, /AI Gateway Hub/);
  const css = await fetch(`${base}/css/app.css`);
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type'), /text\/css/);
  const js = await fetch(`${base}/js/app.js`);
  assert.equal(js.status, 200);
  assert.match(await js.text(), /\/api\/gateway\/status/);
});

test('gateway: rejects invalid Host, path traversal and unauthenticated admin/API', async () => {
  const badHost = await rawRequest({ path: '/healthz', headers: { Host: 'evil.example' } });
  assert.equal(badHost.status, 421);
  const traversal = await rawRequest({ path: '/%2e%2e/%2e%2e/secret', headers: { Host: new URL(base).host } });
  assert.equal(traversal.status, 400);

  const noAdmin = await fetch(`${base}/api/gateway/status`);
  assert.equal(noAdmin.status, 401);
  const wrongAdmin = await fetch(`${base}/api/gateway/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'wrong' }),
  });
  assert.equal(wrongAdmin.status, 401);

  const noKey = await fetch(`${base}/v1/models`);
  assert.equal(noKey.status, 401);
  const wrongKey = await fetch(`${base}/v1/models`, { headers: { authorization: 'Bearer wrong-key' } });
  assert.equal(wrongKey.status, 401);
  const apiKeyAsAdmin = await fetch(`${base}/api/gateway/status`, { headers: { authorization: `Bearer ${GATEWAY_KEY}` } });
  assert.equal(apiKeyAsAdmin.status, 401);
  const cookieAsApi = await fetch(`${base}/v1/models`, { headers: { cookie: adminCookie } });
  assert.equal(cookieAsApi.status, 401);
});

test('gateway: worker status, models namespace and raw model IDs with slash', async () => {
  const stRes = await adminFetch('/api/gateway/status');
  assert.equal(stRes.status, 200);
  const st = await stRes.json();
  assert.equal(st.gateway.workersOnline, 1);
  assert.equal(st.gateway.modelsCount, 2);
  const w = st.workers.find((x) => x.id === 'test');
  assert.equal(w.process, 'running');
  assert.equal(w.ipc, 'ready');
  assert.equal(w.api, 'ok');
  assert.equal(w.routes.state, 'ok');
  assert.equal(w.routes.modelCount, 2);

  const modelsRes = await apiFetch('/v1/models');
  assert.equal(modelsRes.status, 200);
  const models = await modelsRes.json();
  const ids = models.data.map((m) => m.id).sort();
  assert.deepEqual(ids, ['test/ns/model-x', 'test/test-model']);
  const slashModel = models.data.find((m) => m.id === 'test/ns/model-x');
  assert.equal(slashModel.provider, 'test');
  assert.equal(slashModel.raw_model, 'ns/model-x');
  assert.deepEqual(slashModel.capabilities, { reasoning: 'unknown', vision: 'unknown', tools: 'unknown' });
  assert.equal(slashModel.metadata_source, 'upstream');
  assert.equal(slashModel.stale, false);
});

test('gateway: chat/responses/messages routing rewrites model and injects worker key', async () => {
  for (const [endpoint, expected] of [['/v1/chat/completions', 200], ['/v1/responses', 200], ['/v1/messages', 200]]) {
    const res = await apiFetch(endpoint, {
      method: 'POST',
      body: { model: 'test/test-model', messages: [{ role: 'user', content: 'hi' }] },
    });
    assert.equal(res.status, expected, endpoint);
    const j = await res.json();
    assert.equal(j.model, 'test-model');
    assert.equal(j.authOk, true, `${endpoint} should receive worker key`);
    assert.equal(j.path, endpoint);
  }
  const unknown = await apiFetch('/v1/chat/completions', {
    method: 'POST', body: { model: 'test/missing', messages: [] },
  });
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.json()).error.code, 'model_not_found');
  const badJson = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST', headers: { authorization: `Bearer ${GATEWAY_KEY}`, 'content-type': 'application/json' }, body: '{bad',
  });
  assert.equal(badJson.status, 400);
});

test('gateway: SSE streams incrementally and keeps worker model mapping', async () => {
  const t0 = Date.now();
  const res = await apiFetch('/v1/chat/completions', {
    method: 'POST',
    body: { model: 'test/test-model', stream: true, messages: [{ role: 'user', content: 'stream' }] },
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const reader = res.body.getReader();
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
  assert.ok(total >= 60, `SSE should take time: ${total}ms`);
  assert.ok(firstAt < total - 30, `first SSE chunk should arrive before stream end: firstAt=${firstAt}ms total=${total}ms`);
  assert.match(text, /"model": "test-model"/);
  assert.match(text, /data: \[DONE\]/);
});

test('gateway: model toggle disables routing and is persisted in registry', async () => {
  const off = await adminFetch('/api/gateway/models/toggle', {
    method: 'POST', body: { publicModelId: 'test/test-model', enabled: false },
  });
  assert.equal(off.status, 200);
  const list = await (await apiFetch('/v1/models')).json();
  assert.equal(list.data.some((m) => m.id === 'test/test-model'), false);
  const blocked = await apiFetch('/v1/chat/completions', {
    method: 'POST', body: { model: 'test/test-model', messages: [] },
  });
  assert.equal(blocked.status, 409);
  assert.equal((await blocked.json()).error.code, 'model_disabled');
  const on = await adminFetch('/api/gateway/models/toggle', {
    method: 'POST', body: { publicModelId: 'test/test-model', enabled: true },
  });
  assert.equal(on.status, 200);
});

test('gateway: admin panel proxy requires SSO, injects shim and forwards trusted admin without second login', async () => {
  const unauthNav = await fetch(`${base}/admin/test/`, { headers: { accept: 'text/html' }, redirect: 'manual' });
  assert.equal(unauthNav.status, 302);
  assert.match(unauthNav.headers.get('location'), /^\/login\?returnTo=%2Fadmin%2Ftest%2F/);
  const unauthApi = await fetch(`${base}/admin/test/panel/status`);
  assert.equal(unauthApi.status, 401);
  assert.equal((await unauthApi.json()).error.code, 'no_session');

  const page = await adminFetch('/admin/test/', { headers: { accept: 'text/html' } });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Test Worker Panel/);
  assert.match(html, /__AIGW_ADMIN_PREFIX__/);
  assert.match(html, /__AIGW_SSO__/);
  assert.match(html, /__AIGW_CSRF__/);
  assert.match(html, /\/admin\/test\//);
  assert.ok(html.indexOf('__AIGW_ADMIN_PREFIX__') < html.indexOf('Test Worker Panel</h1>'));

  const status = await adminFetch('/admin/test/panel/status');
  assert.equal(status.status, 200);
  const statusJson = await status.json();
  assert.equal(statusJson.authenticated, true);
  assert.equal(statusJson.managed, true);

  const protectedOk = await adminFetch('/admin/test/panel/protected');
  assert.equal(protectedOk.status, 200);
  const protectedJson = await protectedOk.json();
  assert.equal(protectedJson.secret, 'protected-data');
  assert.equal(protectedJson.trusted, true);

  // Client-supplied internal/panel headers must be stripped before the worker.
  const forged = await fetch(`${base}/admin/test/panel/protected`, {
    headers: { 'x-aigw-admin': '1', 'x-aigw-internal-auth': 'forged', 'x-panel-token': 'forged' },
  });
  assert.equal(forged.status, 401);
  const headerRes = await adminFetch('/admin/test/headers', {
    headers: { 'x-aigw-admin': '1', 'x-aigw-internal-auth': 'forged', 'x-panel-token': 'client-token' },
  });
  assert.equal(headerRes.status, 200);
  const headerJson = await headerRes.json();
  assert.equal(headerJson.headers['x-aigw-admin'], undefined);
  assert.equal(headerJson.headers['x-panel-token'], undefined);
  assert.notEqual(headerJson.headers['x-aigw-internal-auth'], 'forged');

  const redir = await adminFetch('/admin/test/redirect', { redirect: 'manual' });
  assert.equal(redir.status, 302);
  assert.equal(redir.headers.get('location'), '/admin/test/panel/status');
  const redirLocal = await adminFetch('/admin/test/redirect-local', { redirect: 'manual' });
  assert.equal(redirLocal.status, 302);
  assert.equal(redirLocal.headers.get('location'), `${base}/admin/test/panel/status`);

  const cookieRes = await adminFetch('/admin/test/panel/cookie');
  assert.equal(cookieRes.status, 200);
  const cookies = cookieRes.headers.getSetCookie();
  assert.ok(cookies.length >= 2);
  assert.match(cookies[0], /Path=\/admin\/test\//);
  assert.match(cookies[0], /HttpOnly/);
  assert.doesNotMatch(cookies[0], /Domain=/);
  assert.match(cookies[1], /Path=\/admin\/test\/panel/);
  assert.doesNotMatch(cookies[1], /Domain=/);
});

test('gateway: stop marks models stale, blocks inference, restart recovers; logs available', async () => {
  const stop = await adminFetch('/api/gateway/workers/test/stop', { method: 'POST', body: {} });
  assert.equal(stop.status, 200);
  const stopJ = await stop.json();
  assert.equal(stopJ.worker.process, 'stopped');
  const blocked = await apiFetch('/v1/chat/completions', {
    method: 'POST', body: { model: 'test/test-model', messages: [] },
  });
  assert.equal(blocked.status, 503);
  assert.equal((await blocked.json()).error.code, 'worker_unavailable');
  const list = await (await apiFetch('/v1/models')).json();
  assert.equal(list.data.length, 0, 'stopped worker models must not be advertised as available');
  const adminList = await (await adminFetch('/api/gateway/models')).json();
  assert.ok(adminList.models.length > 0 && adminList.models.every((m) => m.stale === true && m.available === false));

  const start = await adminFetch('/api/gateway/workers/test/start', { method: 'POST', body: {} });
  assert.equal(start.status, 200);
  const startJ = await start.json();
  assert.equal(startJ.worker.process, 'running');
  assert.equal(startJ.worker.ipc, 'ready');
  const ok = await apiFetch('/v1/chat/completions', {
    method: 'POST', body: { model: 'test/test-model', messages: [] },
  });
  assert.equal(ok.status, 200);

  const logs = await adminFetch('/api/gateway/workers/test/logs?lines=50');
  assert.equal(logs.status, 200);
  const lj = await logs.json();
  assert.ok(Array.isArray(lj.lines) && lj.lines.some((l) => l.includes('started')));
  assert.ok(lj.lines.every((l) => !l.includes(WORKER_KEY)));
});

test('gateway: restart action keeps one worker and API usable', async () => {
  const r = await adminFetch('/api/gateway/workers/test/restart', { method: 'POST', body: {} });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.worker.process, 'running');
  assert.equal(j.worker.ipc, 'ready');
  const st = await (await adminFetch('/api/gateway/status')).json();
  assert.equal(st.gateway.workersOnline, 1);
});
