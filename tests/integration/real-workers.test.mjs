import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { normalizeConfig } from '../../src/server/config.mjs';
import { Gateway } from '../../src/server/gateway.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const TEMP = path.join(ROOT, 'temp', `real-workers-test-${process.pid}-${Date.now()}`);
const CODEARTS_BIN = path.join(ROOT, 'data', 'codearts', 'bin', 'codearts2api.exe');
const CODEARTS_SRC = path.join(ROOT, 'third_party', 'upstream', 'codearts2api');

const GATEWAY_KEY = 'gw-real-test-key';
const ADMIN_PASSWORD = 'admin-real-test-pass';
const KEYS = {
  workbuddy: 'wb-real-test-key',
  qoder: 'qd-real-test-key',
  trae: 'tr-real-test-key',
  codearts: 'ca2a-real-test-key',
};
const QODER_PANEL_PASSWORD = 'qoder-panel-test-pass';

let gateway;
let base;
let adminCookie;

function ensureCodeArtsBinary() {
  if (fs.existsSync(CODEARTS_BIN)) return;
  fs.mkdirSync(path.dirname(CODEARTS_BIN), { recursive: true });
  execFileSync('go', ['build', '-buildvcs=false', '-o', CODEARTS_BIN, './cmd/server'], {
    cwd: CODEARTS_SRC, stdio: 'pipe', windowsHide: true,
  });
}

function setQoderPanelPassword(appDir, accountsDir) {
  const code = `import sys; sys.path.insert(0, sys.argv[1]); import qoder_settings; qoder_settings.set_panel_password(sys.argv[2], sys.argv[3]); print('ok')`;
  execFileSync('python', ['-X', 'utf8', '-c', code, appDir, accountsDir, QODER_PANEL_PASSWORD], {
    stdio: 'pipe', windowsHide: true,
  });
}

function listListenersForTree(rootPid) {
  const script = `
$all = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId
$ids = New-Object System.Collections.Generic.HashSet[int]
[void]$ids.Add(${rootPid})
$changed = $true
while ($changed) {
  $changed = $false
  foreach ($p in $all) {
    if ($ids.Contains([int]$p.ParentProcessId) -and -not $ids.Contains([int]$p.ProcessId)) {
      [void]$ids.Add([int]$p.ProcessId); $changed = $true
    }
  }
}
$listen = Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $ids.Contains([int]$_.OwningProcess) }
$rows = @($listen | ForEach-Object { @{ port = [int]$_.LocalPort; address = $_.LocalAddress; pid = [int]$_.OwningProcess } })
$rows | ConvertTo-Json -Compress
`;
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', windowsHide: true, maxBuffer: 2 * 1024 * 1024,
  }).trim();
  if (!out) return [];
  const parsed = JSON.parse(out);
  return Array.isArray(parsed) ? parsed : [parsed];
}

async function adminFetch(reqPath, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (adminCookie) headers.cookie = adminCookie;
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

before(async () => {
  ensureCodeArtsBinary();
  fs.mkdirSync(TEMP, { recursive: true });
  const secretsFile = path.join(TEMP, 'secrets.json');
  fs.writeFileSync(secretsFile, JSON.stringify({
    gatewayApiKey: GATEWAY_KEY,
    adminPassword: ADMIN_PASSWORD,
    workerKeys: KEYS,
  }), 'utf8');

  // Isolated data directories; no real accounts are created or refreshed.
  const wbData = path.join(TEMP, 'workbuddy');
  const qoderData = path.join(TEMP, 'qoder');
  const traeData = path.join(TEMP, 'trae');
  const caData = path.join(TEMP, 'codearts');
  for (const d of [wbData, qoderData, traeData, caData]) fs.mkdirSync(d, { recursive: true });
  fs.mkdirSync(path.join(qoderData, 'accounts'), { recursive: true });
  fs.mkdirSync(path.join(traeData, 'accounts'), { recursive: true });
  setQoderPanelPassword(path.join(ROOT, 'third_party', 'upstream', 'qoder2api-hub'), path.join(qoderData, 'accounts'));

  const caConfig = path.join(caData, 'config.json');
  fs.writeFileSync(caConfig, JSON.stringify({
    api_key: '',
    listen: '127.0.0.1:8788',
    auth_dir: path.join(caData, 'auths'),
    state_file: path.join(caData, 'data', 'state.json'),
    default_model: 'snap-chat',
    cooldown: { soft_rate: '60s', err_threshold: 3, err_cooldown: '10m' },
    benefit_auto_claim: false,
    credits_auto_claim: false,
    watch: { enabled: false, poll_minutes: 30, refresh_skew_minutes: 30, keepalive_interval_minutes: 15 },
    upstream: { timeout_seconds: 30 },
  }, null, 2), 'utf8');

  const config = normalizeConfig({
    gateway: { host: '127.0.0.1', port: 0, autoStartWorkers: true },
    security: {
      apiKeyRef: 'local:gatewayApiKey',
      adminAuthRef: 'local:adminPassword',
      localSecretsFile: secretsFile,
    },
    limits: {
      maxRequestBodyBytes: 8 * 1024 * 1024,
      maxResponseBufferBytesPerRequest: 8 * 1024 * 1024,
      maxAdminHtmlBytes: 16 * 1024 * 1024,
      maxLogLines: 200,
    },
    storage: { modelCacheFile: path.join(TEMP, 'models.json') },
    workers: [
      {
        id: 'workbuddy', adapter: 'workbuddy', displayName: 'WorkBuddy', enabled: true,
        command: 'python',
        args: ['-X', 'utf8', '-u', 'workers/workbuddy/worker.py', '--app-dir', 'third_party/upstream/workbuddy-hub/wb-proxy', '--data-dir', wbData],
        cwd: '.', adminPrefix: '/admin/workbuddy/',
        apiProtocols: ['chat.completions', 'responses', 'messages'],
        secretRefs: [{ env: 'API_KEY', ref: 'local:workerKeys.workbuddy' }],
        dataDir: wbData, env: { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
        readyTimeoutMs: 30000,
      },
      {
        id: 'qoder', adapter: 'qoder', displayName: 'Qoder', enabled: true,
        command: 'python',
        args: ['-X', 'utf8', '-u', 'workers/qoder/worker.py', '--app-dir', 'third_party/upstream/qoder2api-hub', '--data-dir', qoderData],
        cwd: '.', adminPrefix: '/admin/qoder/',
        apiProtocols: ['chat.completions', 'responses', 'messages'],
        secretRefs: [{ env: 'API_KEY', ref: 'local:workerKeys.qoder' }],
        dataDir: qoderData, env: { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
        readyTimeoutMs: 30000,
      },
      {
        id: 'trae', adapter: 'trae', displayName: 'Trae', enabled: true,
        command: 'python',
        args: ['-X', 'utf8', '-u', 'workers/trae/worker.py', '--app-dir', 'third_party/upstream/trae2api-hub', '--data-dir', traeData],
        cwd: '.', adminPrefix: '/admin/trae/',
        apiProtocols: ['chat.completions', 'responses', 'messages'],
        secretRefs: [{ env: 'API_KEY', ref: 'local:workerKeys.trae' }],
        dataDir: traeData,
        env: { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', QODER_DISABLE: '1', AIGW_TRAE_OAUTH_REDIRECT: '${GATEWAY_URL}/oauth/trae/authorize' },
        readyTimeoutMs: 30000,
      },
      {
        id: 'codearts', adapter: 'codearts', displayName: 'CodeArts', enabled: true,
        command: CODEARTS_BIN,
        args: ['-config', caConfig, '--stdio-worker'],
        cwd: '.', adminPrefix: '/admin/codearts/',
        apiProtocols: ['chat.completions'],
        secretRefs: [{ env: 'CA2A_API_KEY', ref: 'local:workerKeys.codearts' }],
        dataDir: caData,
        readyTimeoutMs: 20000,
      },
    ],
  }, ROOT);

  gateway = new Gateway(config, { root: ROOT });
  await gateway.start();
  base = gateway.url;
  const login = await fetch(`${base}/api/gateway/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: ADMIN_PASSWORD }),
  });
  assert.equal(login.status, 200);
  adminCookie = login.headers.get('set-cookie').split(';')[0];
});

after(async () => {
  try { await gateway?.stop(); } catch {}
  try { fs.rmSync(TEMP, { recursive: true, force: true }); } catch {}
});

test('real workers: all four start via stdio IPC with no extra TCP listeners', async () => {
  const res = await adminFetch('/api/gateway/status');
  assert.equal(res.status, 200);
  const st = await res.json();
  const byId = Object.fromEntries(st.workers.map((w) => [w.id, w]));
  for (const id of ['workbuddy', 'qoder', 'trae', 'codearts']) {
    assert.equal(byId[id].process, 'running', `${id} process`);
    assert.equal(byId[id].ipc, 'ready', `${id} ipc`);
    assert.equal(byId[id].api, 'ok', `${id} api health`);
    assert.ok(byId[id].pid > 0);
  }
  assert.equal(st.gateway.workersOnline, 4);
  const listeners = listListenersForTree(process.pid);
  // Only Gateway's own ephemeral port may be listening in this process tree.
  assert.equal(listeners.length, 1, `unexpected listeners: ${JSON.stringify(listeners)}`);
  assert.equal(listeners[0].port, gateway.port);
  assert.equal(listeners[0].pid, process.pid);
  const forbidden = new Set([7866, 8788, 8789, 8790, 8791, 8792, 8802, 8803, 8804, 8805]);
  assert.equal(listeners.some((l) => forbidden.has(l.port) && l.pid !== process.pid), false);
});

test('real workers: unified model catalog aggregates namespaces and protocol capabilities', async () => {
  const res = await apiFetch('/v1/models');
  assert.equal(res.status, 200);
  const data = await res.json();
  const ids = data.data.map((m) => m.id);
  assert.ok(ids.includes('codearts/GLM-5.2'), 'codearts static model present');
  assert.ok(ids.some((id) => id.startsWith('qoder/')), 'qoder models present');
  assert.ok(ids.some((id) => id.startsWith('workbuddy/')), 'workbuddy bundled catalog present');
  const codeartsModel = data.data.find((m) => m.id === 'codearts/GLM-5.2');
  assert.equal(codeartsModel.raw_model, 'GLM-5.2');
  assert.deepEqual(codeartsModel.protocols, ['chat.completions']);
  assert.equal(codeartsModel.capabilities.reasoning, 'unknown');

  const unsupported = await apiFetch('/v1/messages', {
    method: 'POST',
    body: { model: 'codearts/GLM-5.2', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(unsupported.status, 400);
  const uj = await unsupported.json();
  assert.equal(uj.error.code, 'protocol_not_supported');

  // Reaches the real CodeArts worker (no accounts -> explicit upstream/worker error, not gateway 404/401).
  const chat = await apiFetch('/v1/chat/completions', {
    method: 'POST',
    body: { model: 'codearts/GLM-5.2', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.ok([500, 502, 503].includes(chat.status), `unexpected codearts chat status ${chat.status}`);
  const cj = await chat.json();
  assert.ok(cj.error && cj.error.message, 'worker error body present');
});

test('real workers: original management panels load and login through /admin/{id}/', async () => {
  // WorkBuddy panel + login
  let res = await fetch(`${base}/admin/workbuddy/`);
  assert.equal(res.status, 200);
  let html = await res.text();
  assert.match(html, /WorkBuddy 控制台/);
  assert.match(html, /__AIGW_ADMIN_PREFIX__/);
  let login = await fetch(`${base}/admin/workbuddy/panel/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'admin' }),
  });
  assert.equal(login.status, 200);
  let token = (await login.json()).token;
  res = await fetch(`${base}/admin/workbuddy/panel/status`, { headers: { 'x-panel-token': token } });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).authenticated, true);
  res = await fetch(`${base}/admin/workbuddy/health`);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).ok, true);

  // Qoder panel + login (isolated test password)
  res = await fetch(`${base}/admin/qoder/`);
  assert.equal(res.status, 200);
  html = await res.text();
  assert.match(html, /Qoder/);
  assert.match(html, /__AIGW_ADMIN_PREFIX__/);
  login = await fetch(`${base}/admin/qoder/panel/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: QODER_PANEL_PASSWORD }),
  });
  assert.equal(login.status, 200);
  token = (await login.json()).token;
  res = await fetch(`${base}/admin/qoder/panel/status`, { headers: { 'x-panel-token': token } });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).authenticated, true);
  res = await fetch(`${base}/admin/qoder/ping`);
  assert.equal(res.status, 200);
  assert.equal((await res.text()).trim(), 'pong');

  // Trae panel + login (default admin in isolated empty data dir)
  res = await fetch(`${base}/admin/trae/`);
  assert.equal(res.status, 200);
  html = await res.text();
  assert.match(html, /Trae/);
  assert.match(html, /__AIGW_ADMIN_PREFIX__/);
  login = await fetch(`${base}/admin/trae/panel/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'admin' }),
  });
  assert.equal(login.status, 200);
  token = (await login.json()).token;
  res = await fetch(`${base}/admin/trae/panel/status`, { headers: { 'x-panel-token': token } });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).authenticated, true);
  res = await fetch(`${base}/admin/trae/ping`);
  assert.equal(res.status, 200);
  assert.equal((await res.text()).trim(), 'pong');
  res = await fetch(`${base}/admin/trae/dashboard-v3.css`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/css/);
  res = await fetch(`${base}/admin/trae/dashboard-v3.js`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /javascript/);
  // Trae internal Qoder channel must be disabled (separate Qoder worker exists).
  res = await fetch(`${base}/admin/trae/v1/models`, { headers: { authorization: `Bearer ${KEYS.trae}` } });
  assert.equal(res.status, 200);
  const tm = await res.json();
  assert.equal(tm.qoder_count, 0);

  // CodeArts panel + API key auth (panel computes BASE from location.pathname)
  res = await fetch(`${base}/admin/codearts/`);
  assert.equal(res.status, 200);
  html = await res.text();
  assert.match(html, /CodeArts2API/);
  assert.match(html, /location\.pathname/);
  res = await fetch(`${base}/admin/codearts/healthz`);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'ok');
  res = await fetch(`${base}/admin/codearts/admin/api/overview`, {
    headers: { authorization: `Bearer ${KEYS.codearts}` },
  });
  assert.equal(res.status, 200);
  const overview = await res.json();
  assert.ok(Array.isArray(overview.accounts));
  res = await fetch(`${base}/admin/codearts/v1/models`, {
    headers: { authorization: `Bearer ${KEYS.codearts}` },
  });
  assert.equal(res.status, 200);
  assert.ok((await res.json()).data.length >= 4);
});

test('real workers: Trae OAuth start uses Gateway callback and starts no loopback listener', async () => {
  // Login to Trae panel to get a panel token.
  const login = await fetch(`${base}/admin/trae/panel/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'admin' }),
  });
  const token = (await login.json()).token;
  const start = await fetch(`${base}/admin/trae/accounts/login/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-panel-token': token },
    body: JSON.stringify({ realm: 'cn' }),
  });
  assert.equal(start.status, 200);
  const started = await start.json();
  assert.ok(started.state, 'oauth state returned');
  assert.ok(String(started.redirect_uri).startsWith(`${base}/oauth/trae/authorize`), `redirect_uri=${started.redirect_uri}`);
  assert.ok(gateway._traeOAuthTokens.has(started.state), 'Gateway remembered Trae OAuth state -> panel token');
  const listeners = listListenersForTree(process.pid);
  assert.equal(listeners.length, 1, `Trae OAuth must not open a local listener: ${JSON.stringify(listeners)}`);
  assert.equal(listeners[0].port, gateway.port);
  // Cancel the pending OAuth session to keep worker clean.
  const cancel = await fetch(`${base}/admin/trae/accounts/login/cancel`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-panel-token': token },
    body: JSON.stringify({ state: started.state }),
  });
  assert.equal(cancel.status, 200);
  await cancel.text();
});

test('real workers: OAuth callback root routes are explicit and never 404', async () => {
  const wb = await fetch(`${base}/oauth/callback`);
  assert.ok([400, 200].includes(wb.status), `workbuddy oauth callback status ${wb.status}`);
  const ca = await fetch(`${base}/oauth/codearts/callback`);
  assert.ok([400, 200].includes(ca.status), `codearts oauth callback status ${ca.status}`);
  const raccoon = await fetch(`${base}/auth/callback`);
  assert.ok([400, 200].includes(raccoon.status), `raccoon oauth callback status ${raccoon.status}`);
  await wb.text(); await ca.text(); await raccoon.text();
});

test('real workers: cancelling a big panel stream does not poison the worker', async () => {
  const ac = new AbortController();
  const res = await fetch(`${base}/admin/qoder/`, { signal: ac.signal });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  ac.abort();
  try { await reader.cancel(); } catch {}
  await new Promise((r) => setTimeout(r, 150));
  const ping = await fetch(`${base}/admin/qoder/ping`);
  assert.equal(ping.status, 200);
  assert.equal((await ping.text()).trim(), 'pong');
});

test('real workers: CodeArts stop/start via Gateway preserves single listener and model route', async () => {
  let r = await adminFetch('/api/gateway/workers/codearts/stop', { method: 'POST', body: {} });
  assert.equal(r.status, 200);
  let j = await r.json();
  assert.equal(j.worker.process, 'stopped');
  r = await adminFetch('/api/gateway/workers/codearts/start', { method: 'POST', body: {} });
  assert.equal(r.status, 200);
  j = await r.json();
  assert.equal(j.worker.process, 'running');
  assert.equal(j.worker.ipc, 'ready');
  const models = await (await apiFetch('/v1/models')).json();
  assert.ok(models.data.some((m) => m.id === 'codearts/GLM-5.2'));
  const listeners = listListenersForTree(process.pid);
  assert.equal(listeners.length, 1, `unexpected listeners after restart: ${JSON.stringify(listeners)}`);
  assert.equal(listeners[0].port, gateway.port);
});
