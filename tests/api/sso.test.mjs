import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeConfig } from '../../src/server/config.mjs';
import { Gateway } from '../../src/server/gateway.mjs';
import { RpcClient } from '../../src/ipc/rpc-client.mjs';
import { RequestManager } from '../../src/ipc/request-manager.mjs';
import { createInternalAuthHeader } from '../../src/security/internal-auth.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const PY_FIXTURE = path.join(ROOT, 'tests', 'ipc', 'fixtures', 'python_worker.py');
const TEMP = path.join(ROOT, 'temp', `sso-test-${process.pid}-${Date.now()}`);

const GATEWAY_KEY = 'gw-sso-test-key';
const ADMIN_PASSWORD = 'admin-sso-test-pass';
const WORKER_KEY = 'worker-sso-test-key';

let gateway;
let base;
let adminCookie = '';
let adminCsrf = '';

async function startWorkerWithEnv(env) {
  const client = new RpcClient({
    command: 'python',
    args: ['-X', 'utf8', '-u', PY_FIXTURE],
    cwd: ROOT,
    env,
    name: 'sso-fixture',
    readyTimeoutMs: 15000,
  });
  const ready = await client.start();
  const manager = new RequestManager(client, { maxConcurrent: 16, maxResponseBufferBytes: 4 * 1024 * 1024 });
  return {
    client,
    manager,
    ready,
    async close() {
      try { await manager.close(); } catch {}
      try { await client.close(); } catch {}
    },
  };
}

async function rpcRequest(manager, opts) {
  const req = manager.request(opts);
  const startedPromise = req.started;
  startedPromise.catch(() => {});
  req.completed.catch(() => {});
  const started = await startedPromise;
  const chunks = [];
  for await (const c of req.body) chunks.push(c);
  await req.completed;
  const body = Buffer.concat(chunks);
  let json = null;
  try { json = body.length ? JSON.parse(body.toString('utf8')) : null; } catch {}
  return { statusCode: started.statusCode, headers: started.headers, body, json };
}

async function login() {
  const res = await fetch(`${base}/api/gateway/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: ADMIN_PASSWORD }),
  });
  assert.equal(res.status, 200);
  const setCookie = res.headers.get('set-cookie');
  assert.ok(setCookie);
  adminCookie = setCookie.split(';')[0];
  adminCsrf = (await res.json()).csrfToken;
  return setCookie;
}

before(async () => {
  fs.mkdirSync(TEMP, { recursive: true });
  const secretsFile = path.join(TEMP, 'secrets.json');
  fs.writeFileSync(secretsFile, JSON.stringify({
    gatewayApiKey: GATEWAY_KEY,
    adminPassword: ADMIN_PASSWORD,
    workerKeys: { test: WORKER_KEY },
  }), 'utf8');
  const config = normalizeConfig({
    gateway: { host: '127.0.0.1', port: 0, autoStartWorkers: true },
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
});

after(async () => {
  try { await gateway?.stop(); } catch {}
  try { fs.rmSync(TEMP, { recursive: true, force: true }); } catch {}
});

test('sso: login cookie, returnTo redirect, global protection and CSRF/origin enforcement', async () => {
  // Login page is public and includes returnTo handling.
  const loginPage = await fetch(`${base}/login?returnTo=%2Fadmin%2Ftest%2F`);
  assert.equal(loginPage.status, 200);
  const loginHtml = await loginPage.text();
  assert.match(loginHtml, /returnTo/);
  assert.match(loginHtml, /\/api\/gateway\/login/);

  // Protected management routes: browser navigation redirects, API returns 401 JSON.
  for (const p of ['/admin/test/', '/providers/openai']) {
    const nav = await fetch(`${base}${p}`, { headers: { accept: 'text/html' }, redirect: 'manual' });
    assert.equal(nav.status, 302, p);
    assert.match(nav.headers.get('location'), /^\/login\?returnTo=/);
  }
  for (const p of ['/api/gateway/status', '/api/providers', '/api/runtime', '/api/models/manage', '/admin/test/panel/status']) {
    const res = await fetch(`${base}${p}`);
    assert.equal(res.status, 401, p);
    assert.match(res.headers.get('content-type'), /application\/json/);
  }
  const navApi = await fetch(`${base}/admin/test/`, { headers: { accept: 'application/json' }, redirect: 'manual' });
  assert.equal(navApi.status, 401);

  // Login cookie flags and session endpoint.
  const setCookie = await login();
  assert.match(setCookie, /Path=\//);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  const session = await fetch(`${base}/api/gateway/session`, { headers: { cookie: adminCookie } });
  assert.equal(session.status, 200);
  const sj = await session.json();
  assert.equal(sj.authenticated, true);
  assert.equal(sj.csrfToken, adminCsrf);
  const unauthSession = await fetch(`${base}/api/gateway/session`);
  assert.equal((await unauthSession.json()).authenticated, false);

  // Same cookie reaches the panel and provider page.
  const panel = await fetch(`${base}/admin/test/`, { headers: { cookie: adminCookie } });
  assert.equal(panel.status, 200);
  const html = await panel.text();
  assert.match(html, /__AIGW_SSO__/);
  assert.match(html, /__AIGW_CSRF__/);
  const providersPage = await fetch(`${base}/providers/openai`, { headers: { cookie: adminCookie } });
  assert.equal(providersPage.status, 200);
  assert.match(await providersPage.text(), /AI Gateway Hub/);
  const status = await fetch(`${base}/api/gateway/status`, { headers: { cookie: adminCookie } });
  assert.equal(status.status, 200);

  // CSRF required on state-changing admin requests.
  const noCsrf = await fetch(`${base}/api/gateway/workers/test/restart`, {
    method: 'POST', headers: { cookie: adminCookie, 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(noCsrf.status, 403);
  assert.equal((await noCsrf.json()).error.code, 'csrf_invalid');
  const wrongCsrf = await fetch(`${base}/api/gateway/workers/test/restart`, {
    method: 'POST', headers: { cookie: adminCookie, 'x-aigw-csrf': 'wrong', 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(wrongCsrf.status, 403);
  const badOrigin = await fetch(`${base}/api/gateway/workers/test/restart`, {
    method: 'POST',
    headers: { cookie: adminCookie, 'x-aigw-csrf': adminCsrf, origin: 'http://evil.example', 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(badOrigin.status, 403);
  assert.equal((await badOrigin.json()).error.code, 'invalid_origin');
  const crossSite = await fetch(`${base}/api/gateway/workers/test/restart`, {
    method: 'POST',
    headers: { cookie: adminCookie, 'x-aigw-csrf': adminCsrf, 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(crossSite.status, 403);
  const good = await fetch(`${base}/api/gateway/workers/test/restart`, {
    method: 'POST',
    headers: { cookie: adminCookie, 'x-aigw-csrf': adminCsrf, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(good.status, 200);

  // Panel proxy POST also requires CSRF.
  const panelNoCsrf = await fetch(`${base}/admin/test/panel/login`, {
    method: 'POST', headers: { cookie: adminCookie, 'content-type': 'application/json' }, body: JSON.stringify({ password: 'testpass' }),
  });
  assert.equal(panelNoCsrf.status, 403);
  const panelOk = await fetch(`${base}/admin/test/panel/status`, { headers: { cookie: adminCookie } });
  assert.equal(panelOk.status, 200);
  assert.equal((await panelOk.json()).authenticated, true);

  // Logout requires CSRF, then invalidates the entire admin scope.
  const logoutNoCsrf = await fetch(`${base}/api/gateway/logout`, {
    method: 'POST', headers: { cookie: adminCookie, 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(logoutNoCsrf.status, 403);
  const logout = await fetch(`${base}/api/gateway/logout`, {
    method: 'POST',
    headers: { cookie: adminCookie, 'x-aigw-csrf': adminCsrf, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get('set-cookie') || '', /Max-Age=0/);
  const afterLogoutStatus = await fetch(`${base}/api/gateway/status`, { headers: { cookie: adminCookie } });
  assert.equal(afterLogoutStatus.status, 401);
  const afterLogoutNav = await fetch(`${base}/admin/test/`, {
    headers: { cookie: adminCookie, accept: 'text/html' }, redirect: 'manual',
  });
  assert.equal(afterLogoutNav.status, 302);
  const afterLogoutPanel = await fetch(`${base}/admin/test/panel/status`, { headers: { cookie: adminCookie } });
  assert.equal(afterLogoutPanel.status, 401);
  // Login again for any later tests.
  await login();
});

test('sso: native standalone worker auth is preserved when AIGW_MANAGED is absent', async () => {
  const env = { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' };
  delete env.AIGW_MANAGED;
  delete env.AIGW_WORKER_ID;
  delete env.AIGW_INTERNAL_KEY;
  const w = await startWorkerWithEnv(env);
  try {
    let res = await rpcRequest(w.manager, { method: 'GET', path: '/panel/status' });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json.authenticated, false);
    assert.equal(res.json.managed, false);
    res = await rpcRequest(w.manager, { method: 'GET', path: '/panel/protected' });
    assert.equal(res.statusCode, 401);
    res = await rpcRequest(w.manager, {
      method: 'POST', path: '/panel/login', headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ password: 'testpass' })),
    });
    assert.equal(res.statusCode, 200);
    const token = res.json.token;
    res = await rpcRequest(w.manager, {
      method: 'GET', path: '/panel/protected', headers: { 'x-panel-token': token },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json.trusted, false);
  } finally {
    await w.close();
  }
});

test('sso: managed worker rejects forged/spoofed internal headers and binds HMAC to path', async () => {
  const internalKey = 'sso-internal-test-key-0123456789';
  const env = {
    ...process.env,
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    AIGW_MANAGED: '1',
    AIGW_WORKER_ID: 'test',
    AIGW_INTERNAL_KEY: internalKey,
  };
  const w = await startWorkerWithEnv(env);
  try {
    // Spoofed marker / forged signature / client panel token are rejected.
    let res = await rpcRequest(w.manager, {
      method: 'GET', path: '/panel/protected',
      headers: {
        'x-aigw-trusted-admin': '1',
        'x-aigw-internal-auth': 'v1.9999999999.fake.deadbeef',
        'x-panel-token': 'local-panel',
      },
    });
    assert.equal(res.statusCode, 401);
    // Valid signature for a different path must not authorize this request.
    const wrongPathHeader = createInternalAuthHeader({
      key: internalKey, workerId: 'test', method: 'GET', path: '/panel/status', query: '',
    });
    res = await rpcRequest(w.manager, {
      method: 'GET', path: '/panel/protected', headers: { 'x-aigw-internal-auth': wrongPathHeader },
    });
    assert.equal(res.statusCode, 401);
    // Valid signature for this method/path/query authorizes as trusted admin.
    const header = createInternalAuthHeader({
      key: internalKey, workerId: 'test', method: 'GET', path: '/panel/protected', query: '',
    });
    res = await rpcRequest(w.manager, {
      method: 'GET', path: '/panel/protected', headers: { 'x-aigw-internal-auth': header },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json.trusted, true);
    res = await rpcRequest(w.manager, { method: 'GET', path: '/panel/status' });
    assert.equal(res.json.authenticated, false, 'untrusted request remains unauthenticated');
    const statusHeader = createInternalAuthHeader({
      key: internalKey, workerId: 'test', method: 'GET', path: '/panel/status', query: '',
    });
    res = await rpcRequest(w.manager, {
      method: 'GET', path: '/panel/status', headers: { 'x-aigw-internal-auth': statusHeader },
    });
    assert.equal(res.json.authenticated, true);
  } finally {
    await w.close();
  }
});
