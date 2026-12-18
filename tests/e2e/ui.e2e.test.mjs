import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { normalizeConfig } from '../../src/server/config.mjs';
import { Gateway } from '../../src/server/gateway.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const PY_FIXTURE = path.join(ROOT, 'tests', 'ipc', 'fixtures', 'python_worker.py');
const TEMP = path.join(ROOT, 'temp', `e2e-${process.pid}-${Date.now()}`);
const GATEWAY_KEY = 'gw-e2e-test-key-do-not-print';
const ADMIN_PASSWORD = 'admin';

let gateway;
let base;
let mockServer;
let mockBase;
let mockDelay = 0;
let mockRecords = [];
let chrome;
let cdp;
let pageSession;
const dialogs = [];
const pageErrors = [];

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function chromePath() {
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ];
  for (const p of candidates) if (fs.existsSync(p)) return p;
  throw new Error('Chrome/Edge executable not found');
}

class CDP {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.seq = 0;
    this.pending = new Map();
    this.eventHandler = () => {};
  }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP websocket timeout')), 10000);
      this.ws.addEventListener('open', () => { clearTimeout(timer); resolve(); });
      this.ws.addEventListener('error', (e) => { clearTimeout(timer); reject(new Error(`CDP websocket error: ${e.message || 'error'}`)); });
    });
    this.ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(String(ev.data)); } catch { return; }
      if (msg.id) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message || JSON.stringify(msg.error)}`));
        else p.resolve(msg.result);
      } else {
        this.eventHandler(msg);
      }
    });
  }
  send(method, params = {}, sessionId = undefined) {
    const id = ++this.seq;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      try { this.ws.send(JSON.stringify(payload)); } catch (err) {
        this.pending.delete(id);
        reject(err);
      }
    });
  }
  close() {
    try { this.ws?.close(); } catch {}
  }
}

async function launchBrowser() {
  const executable = chromePath();
  const profileDir = path.join(TEMP, 'chrome-profile');
  fs.mkdirSync(profileDir, { recursive: true });
  const stderr = [];
  chrome = spawn(executable, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-sync',
    '--disable-default-apps',
    '--mute-audio',
    '--window-size=1280,900',
    `--user-data-dir=${profileDir}`,
    '--remote-debugging-port=0',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  chrome.stderr.on('data', (c) => stderr.push(String(c)));
  const portFile = path.join(profileDir, 'DevToolsActivePort');
  const deadline = Date.now() + 15000;
  while (!fs.existsSync(portFile)) {
    if (Date.now() > deadline) throw new Error(`Chrome did not expose DevTools port: ${stderr.join('').slice(-800)}`);
    await sleep(100);
  }
  let lines = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
  if (lines.length < 2) { await sleep(100); lines = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/); }
  const wsUrl = `ws://127.0.0.1:${lines[0].trim()}${lines[1].trim()}`;
  cdp = new CDP(wsUrl);
  await cdp.connect();
  cdp.eventHandler = (msg) => {
    if (msg.method === 'Page.javascriptDialogOpening' && (!msg.sessionId || msg.sessionId === pageSession)) {
      dialogs.push({ type: msg.params.type, message: msg.params.message });
      const session = msg.sessionId || pageSession;
      cdp.send('Page.handleJavaScriptDialog', { accept: true }, session).catch(() => {});
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      const desc = msg.params?.exceptionDetails?.exception?.description || msg.params?.exceptionDetails?.text || 'page exception';
      pageErrors.push(desc);
    }
  };
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const attached = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  pageSession = attached.sessionId;
  await sendPage('Page.enable');
  await sendPage('Runtime.enable');
  await sendPage('Network.enable');
  await sendPage('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  try {
    await cdp.send('Browser.grantPermissions', {
      origin: base,
      permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'],
    });
  } catch {}
}

function sendPage(method, params = {}) {
  return cdp.send(method, params, pageSession);
}

async function evaluate(expression) {
  const res = await sendPage('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (res.exceptionDetails) {
    const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'evaluate failed';
    throw new Error(desc);
  }
  return res.result?.value;
}

async function waitFor(expression, { timeout = 8000, label = expression } = {}) {
  const deadline = Date.now() + timeout;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      if (await evaluate(`Boolean(${expression})`)) return true;
    } catch (err) { lastErr = err; }
    await sleep(60);
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? ` (${lastErr.message})` : ''}`);
}

function visibleExpr(selector) {
  const s = JSON.stringify(selector);
  return `([...document.querySelectorAll(${s})].find((el) => el.getClientRects().length > 0) || null)`;
}
async function clickVisible(selector) {
  const ok = await evaluate(`(() => {
    const el = ${visibleExpr(selector)};
    if (!el) throw new Error('no visible element: ${selector.replace(/'/g, "\\'")} path=' + location.pathname + ' active=' + (document.querySelector('.view.active')?.dataset.panel || 'none') + ' matches=' + document.querySelectorAll(${JSON.stringify(selector)}).length);
    if (el.disabled) throw new Error('element disabled: ${selector.replace(/'/g, "\\'")}');
    el.click();
    return true;
  })()`);
  assert.equal(ok, true);
}
async function setVisibleValue(selector, value) {
  await evaluate(`(() => {
    const el = ${visibleExpr(selector)};
    if (!el) throw new Error('no visible element for value: ${selector.replace(/'/g, "\\'")}');
    el.focus();
    el.value = ${JSON.stringify(value)};
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
}
async function visibleText(selector) {
  return evaluate(`(() => { const el = ${visibleExpr(selector)}; return el ? el.innerText : null; })()`);
}
async function navigate(url) {
  await sendPage('Page.navigate', { url });
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    try {
      if (await evaluate('document.readyState === "complete"')) break;
    } catch {}
    await sleep(80);
  }
  await sleep(150);
}
async function reloadPage() {
  await sendPage('Page.reload', { ignoreCache: true });
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    try {
      if (await evaluate('document.readyState === "complete"')) break;
    } catch {}
    await sleep(80);
  }
  await sleep(200);
}
async function waitPath(pathname, timeout = 6000) {
  await waitFor(`location.pathname === ${JSON.stringify(pathname)}`, { timeout, label: `path ${pathname}` });
}
async function waitAppReady() {
  await waitFor('document.querySelector("#app-shell") && !document.querySelector("#app-shell").classList.contains("hidden")', { timeout: 10000, label: 'app shell visible' });
  await waitFor('document.querySelector("#overview-stats .kpi")', { timeout: 10000, label: 'overview loaded' });
}
async function ensureLoggedIn() {
  await navigate(`${base}/`);
  await sleep(250);
  const loggedIn = await evaluate('document.querySelector("#app-shell") && !document.querySelector("#app-shell").classList.contains("hidden")');
  if (loggedIn) { await waitAppReady(); return; }
  await waitFor('document.querySelector("#login-form")', { label: 'login form' });
  await setVisibleValue('#login-password', ADMIN_PASSWORD);
  await clickVisible('#btn-login-submit');
  await waitFor('location.pathname === "/"', { label: 'login redirect' });
  await waitAppReady();
}
async function navigateView(route) {
  await clickVisible(`#main-nav a[href="${route}"]`);
  await waitPath(route);
  await sleep(200);
}
async function adminLoginNode() {
  const res = await fetch(`${base}/api/gateway/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: ADMIN_PASSWORD }),
  });
  assert.equal(res.status, 200);
  return { cookie: res.headers.get('set-cookie').split(';')[0], csrf: (await res.json()).csrfToken };
}
async function adminFetchNode(pathname, { method = 'GET', body = null, auth } = {}) {
  const headers = { cookie: auth.cookie };
  if (method !== 'GET') headers['x-aigw-csrf'] = auth.csrf;
  if (body) headers['content-type'] = 'application/json';
  return fetch(`${base}${pathname}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
}

before(async () => {
  fs.mkdirSync(TEMP, { recursive: true });
  mockServer = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    mockRecords.push({ method: req.method, path: u.pathname });
    const json = (status, obj) => {
      const b = Buffer.from(JSON.stringify(obj));
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(b.length) });
      res.end(b);
    };
    const respond = () => {
      if (u.pathname === '/v1/models') return json(200, { object: 'list', data: [{ id: 'ui-model' }] });
      if (u.pathname === '/rt/health') {
        const b = Buffer.from('ok');
        res.writeHead(200, { 'content-type': 'text/plain', 'content-length': String(b.length) });
        return res.end(b);
      }
      if (u.pathname === '/rt/v1/models') return json(200, { object: 'list', data: [{ id: 'ui-local-model' }] });
      if (u.pathname.endsWith('/v1/chat/completions') || u.pathname.endsWith('/chat/completions')) {
        return json(200, { id: 'chatcmpl-ui', object: 'chat.completion', model: 'ui-model', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] });
      }
      if (u.pathname === '/rt/echo') return json(200, { alive: true });
      json(404, { error: { message: 'mock not found' } });
    };
    if (mockDelay > 0) setTimeout(respond, mockDelay); else respond();
  });
  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  mockBase = `http://127.0.0.1:${mockServer.address().port}`;

  const dataDir = path.join(TEMP, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const secretsFile = path.join(dataDir, 'secrets.json');
  fs.writeFileSync(secretsFile, JSON.stringify({
    gatewayApiKey: GATEWAY_KEY, adminPassword: ADMIN_PASSWORD, workerKeys: { w1: 'wk-e2e-test-key' },
  }), 'utf8');
  const config = normalizeConfig({
    gateway: { host: '127.0.0.1', port: 0, autoStartWorkers: false, shutdownDrainTimeoutMs: 1000 },
    security: { apiKeyRef: 'local:gatewayApiKey', adminAuthRef: 'local:adminPassword', localSecretsFile: secretsFile },
    storage: {
      modelCacheFile: path.join(dataDir, 'models.json'),
      providersFile: path.join(dataDir, 'providers.json'),
      providerSecretsFile: path.join(dataDir, 'provider-secrets.json'),
      workerStateFile: path.join(dataDir, 'worker-state.json'),
    },
    workers: [{
      id: 'w1', adapter: 'test', displayName: 'Worker One', enabled: true, autoStart: false,
      command: 'python', args: ['-X', 'utf8', '-u', PY_FIXTURE], cwd: '.',
      adminPrefix: '/admin/w1/', apiProtocols: ['chat.completions', 'responses', 'messages'],
      secretRefs: [{ env: 'API_KEY', ref: 'local:workerKeys.w1' }],
      dataDir: path.join(dataDir, 'worker-w1'),
    }],
  }, ROOT);
  gateway = new Gateway(config, { root: ROOT });
  await gateway.start();
  base = gateway.url;
  await launchBrowser();
});

after(async () => {
  try { await cdp?.send('Browser.close'); } catch {}
  try { cdp?.close(); } catch {}
  try { chrome?.kill(); } catch {}
  try { await gateway?.stop(); } catch {}
  try { await new Promise((resolve) => mockServer?.close(() => resolve())); } catch {}
  try { fs.rmSync(TEMP, { recursive: true, force: true }); } catch {}
});

test('browser e2e: full management panel workflow, themes, polling/stale, navigation, responsive/a11y', { timeout: 120000 }, async () => {
  const steps = [];
  const step = (name) => { steps.push(name); };

  step('login page and default admin login');
  await navigate(`${base}/login`);
  await waitFor('document.querySelector("#login-form")', { label: 'login form' });
  const loginHtml = await evaluate('document.body.innerText');
  assert.equal(loginHtml.includes(`密码是 ${ADMIN_PASSWORD}`), false);
  await setVisibleValue('#password', ADMIN_PASSWORD);
  await clickVisible('#submit-btn');
  await waitPath('/');
  await waitAppReady();
  assert.equal(await evaluate('document.documentElement.dataset.theme'), 'light');

  step('overview, sidebar groups, 8 navigation items');
  for (const label of ['总览', '内核管理', '官方 API', '本地模型', '模型目录', 'API 接入', '日志与诊断', '系统设置']) {
    assert.ok((await visibleText('#main-nav')).includes(label), `missing nav label ${label}`);
  }
  const navCount = await evaluate('document.querySelectorAll("#main-nav a.nav-item").length');
  assert.equal(navCount, 8);
  const overviewText = await visibleText('#main-content');
  assert.match(overviewText, /Gateway/);
  assert.match(overviewText, /来源实例/);
  assert.ok(await evaluate('document.querySelectorAll("#overview-sources .source-card").length >= 1'));

  step('theme switching and persistence across reload');
  await clickVisible('#btn-theme');
  assert.equal(await evaluate('document.documentElement.dataset.theme'), 'dark');
  assert.equal(await evaluate('localStorage.getItem("aigw-theme")'), 'dark');
  await reloadPage();
  await waitAppReady();
  assert.equal(await evaluate('document.documentElement.dataset.theme'), 'dark');
  await clickVisible('#btn-theme');
  assert.equal(await evaluate('document.documentElement.dataset.theme'), 'classic');
  await reloadPage();
  await waitAppReady();
  assert.equal(await evaluate('document.documentElement.dataset.theme'), 'classic');
  await clickVisible('#btn-theme');
  assert.equal(await evaluate('document.documentElement.dataset.theme'), 'light');
  await reloadPage();
  await waitAppReady();

  step('worker start, stop, autoStart and detail page');
  await navigateView('/kernels');
  assert.ok((await visibleText('#main-content')).includes('Worker One'));
  await clickVisible('button[data-worker-action="start"][data-id="w1"]');
  await waitFor('document.querySelector(".source-card[data-worker-card=\\"w1\\"]")?.innerText.includes("运行中")', { timeout: 12000, label: 'worker running' });
  assert.equal(await evaluate('document.querySelectorAll("#operation-center .op-item.is-success").length >= 1'), true);
  // autoStart checkbox toggle
  await evaluate(`document.querySelector('input[data-worker-auto][data-id="w1"]').click()`);
  await waitFor('document.querySelector("input[data-worker-auto][data-id=\\"w1\\"]").checked === true', { label: 'worker autoStart checked' });
  await evaluate(`document.querySelector('input[data-worker-auto][data-id="w1"]').click()`);
  await waitFor('document.querySelector("input[data-worker-auto][data-id=\\"w1\\"]").checked === false', { label: 'worker autoStart unchecked' });
  await clickVisible('button[data-worker-action="stop"][data-id="w1"]');
  await waitFor('document.querySelector(".source-card[data-worker-card=\\"w1\\"]")?.innerText.includes("已停止")', { timeout: 12000, label: 'worker stopped' });
  await clickVisible('a[data-detail][href="/kernels/w1/"]');
  await waitPath('/kernels/w1/');
  await waitFor('document.querySelector("#detail-content")?.innerText.includes("内核详情")', { label: 'kernel detail' });
  await reloadPage();
  await waitAppReady().catch(async () => {});
  await waitFor('document.querySelector("#detail-content")?.innerText.includes("内核详情")', { timeout: 10000, label: 'kernel detail after reload' });
  await clickVisible('[data-detail-back]');
  await waitPath('/kernels');

  step('provider add, sync with operation center, edit, test, autoStart');
  await navigateView('/providers');
  await clickVisible('#btn-add-provider');
  await waitFor('document.querySelector("#provider-editor") && !document.querySelector("#provider-editor").classList.contains("hidden")', { label: 'provider editor' });
  await setVisibleValue('#provider-preset', 'custom-openai');
  await setVisibleValue('#provider-id', 'ui-provider');
  await setVisibleValue('#provider-display-name', 'UI Provider');
  await setVisibleValue('#provider-auth-type', 'none');
  await setVisibleValue('#provider-discovery-mode', 'api');
  await setVisibleValue('#provider-discovery-path', '/models');
  await setVisibleValue('#provider-dynamic-fields [data-preset-field="baseUrl"]', `${mockBase}/v1`);
  await clickVisible('#btn-provider-save');
  await waitFor('document.querySelector("#provider-editor")?.classList.contains("hidden")', { label: 'provider saved' });
  await waitFor('document.querySelector(".source-card[data-provider-card=\\"ui-provider\\"]")', { label: 'provider card' });
  mockDelay = 250;
  await clickVisible('button[data-provider-action="refresh"][data-id="ui-provider"]');
  await waitFor('document.querySelector("#operation-center") && !document.querySelector("#operation-center").hidden && document.querySelector("#operation-center").innerText.includes("同步模型")', { label: 'operation center running' });
  await waitFor('document.querySelector(".source-card[data-provider-card=\\"ui-provider\\"]")?.innerText.includes("可用 1")', { timeout: 10000, label: 'provider models synced' });
  mockDelay = 0;
  await waitFor('document.querySelectorAll("#operation-center .op-item.is-success").length >= 1', { timeout: 5000, label: 'operation success shown' });
  await clickVisible('button[data-provider-action="edit"][data-id="ui-provider"]');
  await waitFor('!document.querySelector("#provider-editor").classList.contains("hidden")', { label: 'edit modal' });
  await setVisibleValue('#provider-display-name', 'UI Provider Edited');
  await clickVisible('#btn-provider-save');
  await waitFor('document.querySelector("#provider-editor")?.classList.contains("hidden")', { label: 'edit saved' });
  await waitFor('document.querySelector(".source-card[data-provider-card=\\"ui-provider\\"]")?.innerText.includes("UI Provider Edited")', { label: 'edited provider name' });
  await clickVisible('button[data-provider-action="test"][data-id="ui-provider"]');
  await waitFor('document.querySelector(".source-card[data-provider-card=\\"ui-provider\\"]")?.innerText.includes("健康")', { timeout: 8000, label: 'provider health' });
  await evaluate(`document.querySelector('input[data-provider-auto][data-id="ui-provider"]').click()`);
  await waitFor('document.querySelector("input[data-provider-auto][data-id=\\"ui-provider\\"]").checked === true', { label: 'provider autoStart checked' });
  await evaluate(`document.querySelector('input[data-provider-auto][data-id="ui-provider"]').click()`);
  await waitFor('document.querySelector("input[data-provider-auto][data-id=\\"ui-provider\\"]").checked === false', { label: 'provider autoStart unchecked' });

  step('runtime add, connect, disconnect (process not killed), reconnect, logs');
  await navigateView('/runtimes');
  await clickVisible('#btn-add-runtime');
  await waitFor('!document.querySelector("#provider-editor").classList.contains("hidden")', { label: 'runtime editor' });
  await setVisibleValue('#provider-preset', 'llamacpp');
  await setVisibleValue('#provider-id', 'ui-runtime');
  await setVisibleValue('#provider-display-name', 'UI Runtime');
  await setVisibleValue('#provider-dynamic-fields [data-preset-field="baseUrl"]', `${mockBase}/rt`);
  await clickVisible('#btn-provider-save');
  await waitFor('document.querySelector("#provider-editor")?.classList.contains("hidden")', { label: 'runtime saved' });
  await waitFor('document.querySelector(".source-card[data-runtime-card=\\"ui-runtime\\"]")', { label: 'runtime card' });
  await clickVisible('button[data-runtime-action="connect"][data-id="ui-runtime"]');
  await waitFor('document.querySelector(".source-card[data-runtime-card=\\"ui-runtime\\"]")?.innerText.includes("已连接")', { timeout: 10000, label: 'runtime connected' });
  await clickVisible('button[data-runtime-action="disconnect"][data-id="ui-runtime"]');
  await waitFor('document.querySelector(".source-card[data-runtime-card=\\"ui-runtime\\"]")?.innerText.includes("已断开")', { label: 'runtime disconnected' });
  const aliveRes = await fetch(`${mockBase}/rt/echo`);
  assert.equal(aliveRes.status, 200, 'disconnect must not stop external runtime process');
  await clickVisible('button[data-runtime-action="connect"][data-id="ui-runtime"]');
  await waitFor('document.querySelector(".source-card[data-runtime-card=\\"ui-runtime\\"]")?.innerText.includes("已连接")', { timeout: 10000, label: 'runtime reconnected' });

  step('models page filtering, disable/enable, alias');
  await navigateView('/models');
  await waitFor('document.querySelector("#model-rows")?.innerText.includes("ui-provider/ui-model")', { label: 'provider model row' });
  assert.ok((await visibleText('#model-rows')).includes('ui-runtime/ui-local-model'));
  await setVisibleValue('#model-provider', 'ui-provider');
  await waitFor('document.querySelector("#model-rows")?.innerText.includes("ui-provider/ui-model") && !document.querySelector("#model-rows").innerText.includes("ui-runtime/")', { label: 'provider filter' });
  await setVisibleValue('#model-search', 'ui-model');
  await waitFor('document.querySelector("#model-rows")?.innerText.includes("ui-provider/ui-model")', { label: 'search filter' });
  await clickVisible('button[data-toggle-model="ui-provider/ui-model"]');
  await waitFor('document.querySelector("#model-rows")?.innerText.includes("已禁用")', { label: 'model disabled' });
  await clickVisible('button[data-toggle-model="ui-provider/ui-model"]');
  await waitFor('document.querySelector("#model-rows")?.innerText.includes("可用")', { label: 'model enabled' });
  await clickVisible('button[data-alias-model="ui-provider/ui-model"]');
  await waitFor('!document.querySelector("#prompt-modal").classList.contains("hidden")', { label: 'alias prompt' });
  await setVisibleValue('#prompt-input', 'UI Model Alias');
  await clickVisible('#prompt-ok');
  await waitFor('document.querySelector("#model-rows")?.innerText.includes("UI Model Alias")', { label: 'alias saved' });
  await setVisibleValue('#model-provider', '');
  await setVisibleValue('#model-search', '');

  step('API access page copy URL and masked key');
  await navigateView('/api');
  const apiText = await visibleText('#tab-api');
  assert.ok(apiText.includes(`${base}/v1`));
  assert.equal(apiText.includes(GATEWAY_KEY), false, 'Gateway API key must not be rendered in page');
  assert.match(apiText, /已配置/);
  await clickVisible('#btn-copy-api-base');
  await waitFor('document.querySelector("#toast") && !document.querySelector("#toast").classList.contains("hidden") && document.querySelector("#toast").innerText.includes("已复制")', { label: 'copy toast' });
  const clip = await evaluate('navigator.clipboard.readText().catch(() => "")');
  if (clip) assert.equal(clip, `${base}/v1`);

  step('browser history and detail error fallback');
  await navigateView('/models');
  await navigateView('/api');
  await evaluate('history.back()');
  await waitPath('/models');
  assert.ok(await evaluate('document.querySelector(".view[data-panel=\\"models\\"]").classList.contains("active")'));
  await evaluate('history.forward()');
  await waitPath('/api');
  await navigate(`${base}/providers/missing-provider/`);
  await waitFor('document.querySelector("#detail-content")?.innerText.includes("无法加载详情")', { label: 'detail error page' });
  await clickVisible('[data-detail-back]');
  await waitPath('/providers');

  step('detail polling and form input preserved during polling');
  await navigate(`${base}/kernels/w1/`);
  await waitFor('document.querySelector("#detail-content")?.innerText.includes("内核详情")', { label: 'kernel detail poll' });
  const auth = await adminLoginNode();
  let toggle = await adminFetchNode('/api/gateway/workers/w1/auto-start', { method: 'POST', body: { autoStart: true }, auth });
  assert.equal(toggle.status, 200);
  await sleep(5600);
  assert.equal(await evaluate('document.querySelector("#detail-content input[data-worker-auto]")?.checked'), true, 'detail polling should refresh state');
  toggle = await adminFetchNode('/api/gateway/workers/w1/auto-start', { method: 'POST', body: { autoStart: false }, auth });
  assert.equal(toggle.status, 200);

  await navigateView('/providers');
  await clickVisible('button[data-provider-action="edit"][data-id="ui-provider"]');
  await waitFor('!document.querySelector("#provider-editor").classList.contains("hidden")', { label: 'editor open for typing' });
  await setVisibleValue('#provider-display-name', 'Typed During Poll');
  await sleep(5600);
  assert.equal(await evaluate('document.querySelector("#provider-display-name").value'), 'Typed During Poll', 'polling must not reset editor input');
  await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await waitFor('document.querySelector("#provider-editor")?.classList.contains("hidden")', { label: 'editor closed by Escape' });

  step('stale data preserved when status polling fails');
  await navigateView('/');
  await waitFor('document.querySelectorAll("#overview-sources .source-card").length >= 1', { label: 'overview sources' });
  await sendPage('Network.setBlockedURLs', { urls: ['*api/gateway/status*'] });
  await sleep(5800);
  await waitFor('document.querySelector("#stale-bar") && !document.querySelector("#stale-bar").classList.contains("hidden")', { label: 'stale bar visible' });
  assert.ok(await evaluate('document.querySelectorAll("#overview-sources .source-card").length >= 1'), 'lists must be kept on polling failure');
  await sendPage('Network.setBlockedURLs', { urls: [] });
  await clickVisible('[data-retry-status]');
  await waitFor('document.querySelector("#stale-bar")?.classList.contains("hidden")', { timeout: 8000, label: 'stale bar cleared after retry' });

  step('provider delete and runtime delete require confirmation');
  await navigateView('/providers');
  dialogs.length = 0;
  await clickVisible('button[data-provider-action="delete"][data-id="ui-provider"]');
  await waitFor('!document.querySelector(".source-card[data-provider-card=\\"ui-provider\\"]")', { timeout: 8000, label: 'provider removed' });
  assert.ok(dialogs.some((d) => d.type === 'confirm' && d.message.includes('确定删除')), 'provider delete must ask confirmation');
  await navigateView('/runtimes');
  dialogs.length = 0;
  await clickVisible('button[data-runtime-action="delete"][data-id="ui-runtime"]');
  await waitFor('!document.querySelector(".source-card[data-runtime-card=\\"ui-runtime\\"]")', { timeout: 8000, label: 'runtime removed' });
  assert.ok(dialogs.some((d) => d.type === 'confirm' && d.message.includes('确定删除')), 'runtime delete must ask confirmation');
  const stillAlive = await fetch(`${mockBase}/rt/echo`);
  assert.equal(stillAlive.status, 200, 'external runtime must survive instance deletion');

  step('responsive widths and accessibility basics');
  for (const width of [1024, 768, 390]) {
    await sendPage('Emulation.setDeviceMetricsOverride', { width, height: width === 390 ? 844 : 900, deviceScaleFactor: 1, mobile: false });
    await sleep(250);
    const overflow = await evaluate('({ sw: document.documentElement.scrollWidth, iw: window.innerWidth })');
    assert.ok(overflow.sw <= overflow.iw + 2, `no page horizontal overflow at ${width}px: ${JSON.stringify(overflow)}`);
    if (width === 390) {
      assert.ok(await evaluate('document.querySelector("#btn-menu").getClientRects().length > 0'), 'mobile menu button visible');
      await clickVisible('#btn-menu');
      await waitFor('document.querySelector("#app-shell").classList.contains("sidebar-open")', { label: 'mobile sidebar open' });
      assert.equal(await evaluate('document.querySelector("#sidebar-overlay").hidden'), false);
      await clickVisible('#sidebar-overlay');
      await waitFor('!document.querySelector("#app-shell").classList.contains("sidebar-open")', { label: 'mobile sidebar closed' });
    } else if (width === 1024) {
      assert.ok(await evaluate('document.querySelector("#sidebar").getBoundingClientRect().width >= 200'), 'desktop sidebar visible at 1024');
    }
  }
  await sendPage('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  const a11y = await evaluate(`(() => {
    const iconBtns = [...document.querySelectorAll('button.icon-btn')];
    const missingIconLabels = iconBtns.filter((b) => !b.getAttribute('title') && !b.getAttribute('aria-label')).length;
    const controls = [...document.querySelectorAll('input:not([type=hidden]), select, textarea')];
    const missingLabels = controls.filter((el) => !(el.labels && el.labels.length) && !el.getAttribute('aria-label') && !el.getAttribute('title')).map((el) => el.id || el.name || el.tagName);
    const navLinks = [...document.querySelectorAll('#main-nav a.nav-item')];
    const missingNavTitles = navLinks.filter((a) => !a.getAttribute('title') && !a.getAttribute('aria-label')).length;
    return { iconBtns: iconBtns.length, missingIconLabels, missingLabels, missingNavTitles };
  })()`);
  assert.equal(a11y.missingIconLabels, 0);
  assert.equal(a11y.missingNavTitles, 0);
  assert.deepEqual(a11y.missingLabels, []);

  step('logout clears session and admin API rejects old session');
  await navigateView('/settings');
  await clickVisible('#btn-logout-settings');
  await waitPath('/login');
  const oldStatus = await evaluate('fetch("/api/gateway/status", { credentials: "same-origin" }).then((r) => r.status)');
  assert.equal(oldStatus, 401);
  assert.equal(await evaluate('document.querySelector("#login-form") !== null'), true);

  assert.deepEqual(pageErrors, [], `uncaught page errors: ${pageErrors.join(' | ')}`);
});
