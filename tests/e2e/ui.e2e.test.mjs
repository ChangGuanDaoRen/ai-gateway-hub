import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { normalizeConfig } from '../../src/server/config.mjs';
import { Gateway } from '../../src/server/gateway.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const PY_FIXTURE = path.join(ROOT, 'tests', 'ipc', 'fixtures', 'python_worker.py');
const RUNTIME_FIXTURE = path.join(ROOT, 'tests', 'fixtures', 'local_runtime_fixture.mjs');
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

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
}
async function pressKey(key, { code = key, modifiers = 0, vk = 0 } = {}) {
  await sendPage('Input.dispatchKeyEvent', {
    type: 'keyDown', key, code, modifiers,
    windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk,
  });
  await sendPage('Input.dispatchKeyEvent', {
    type: 'keyUp', key, code, modifiers,
    windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk,
  });
  await sleep(90);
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
  try { await Promise.race([new Promise((resolve) => { if (!chrome || chrome.exitCode !== null) resolve(); else chrome.once('exit', resolve); }), sleep(1500)]); } catch {}
  try { if (chrome && chrome.exitCode === null) chrome.kill(); } catch {}
  try { await gateway?.stop(); } catch {}
  try { await new Promise((resolve) => mockServer?.close(() => resolve())); } catch {}
  try { fs.rmSync(TEMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch {}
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
  await setVisibleValue('#provider-preset', 'lmstudio');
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
  await waitFor('document.querySelector("#confirm-modal") && !document.querySelector("#confirm-modal").classList.contains("hidden")', { label: 'unsaved changes confirm modal' });
  assert.equal(await evaluate('document.activeElement?.id'), 'confirm-cancel', 'confirm default focus must be cancel');
  await clickVisible('#confirm-ok');
  await waitFor('document.querySelector("#provider-editor")?.classList.contains("hidden")', { label: 'editor closed after discarding changes' });
  await waitFor('document.querySelector("#confirm-modal")?.classList.contains("hidden")', { label: 'confirm closed' });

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

  step('provider delete and runtime delete use unified confirmation modal');
  await navigateView('/providers');
  // Cancel first: target must remain and focus must return to the trigger.
  await clickVisible('button[data-provider-action="delete"][data-id="ui-provider"]');
  await waitFor('!document.querySelector("#confirm-modal").classList.contains("hidden")', { label: 'provider delete confirm modal' });
  const confirmText = await evaluate('document.querySelector("#confirm-modal").innerText');
  assert.match(confirmText, /ui-provider/);
  assert.match(confirmText, /UI Provider Edited/);
  assert.match(confirmText, /模型目录映射|密钥/);
  assert.equal(await evaluate('document.activeElement?.id'), 'confirm-cancel');
  assert.ok(await evaluate('document.querySelector("#confirm-ok").classList.contains("danger-solid")'));
  await clickVisible('#confirm-cancel');
  await waitFor('document.querySelector("#confirm-modal").classList.contains("hidden")', { label: 'confirm cancelled' });
  assert.ok(await evaluate('document.querySelector(".source-card[data-provider-card=\\"ui-provider\\"]") !== null'));
  assert.equal(await evaluate('document.activeElement?.getAttribute("data-id")'), 'ui-provider');
  // Confirm real delete.
  await clickVisible('button[data-provider-action="delete"][data-id="ui-provider"]');
  await waitFor('!document.querySelector("#confirm-modal").classList.contains("hidden")');
  await clickVisible('#confirm-ok');
  await waitFor('!document.querySelector(".source-card[data-provider-card=\\"ui-provider\\"]")', { timeout: 8000, label: 'provider removed' });
  await waitFor('document.querySelector("#confirm-modal").classList.contains("hidden")');

  await navigateView('/runtimes');
  // Cancel then confirm runtime deletion; external mock process must survive.
  await clickVisible('button[data-runtime-action="delete"][data-id="ui-runtime"]');
  await waitFor('!document.querySelector("#confirm-modal").classList.contains("hidden")');
  const rtConfirm = await evaluate('document.querySelector("#confirm-modal").innerText');
  assert.match(rtConfirm, /ui-runtime/);
  assert.match(rtConfirm, /不会停止任何外部|外部/);
  await clickVisible('#confirm-cancel');
  await waitFor('document.querySelector("#confirm-modal").classList.contains("hidden")');
  await clickVisible('button[data-runtime-action="delete"][data-id="ui-runtime"]');
  await waitFor('!document.querySelector("#confirm-modal").classList.contains("hidden")');
  await clickVisible('#confirm-ok');
  await waitFor('!document.querySelector(".source-card[data-runtime-card=\\"ui-runtime\\"]")', { timeout: 8000, label: 'runtime removed' });
  const stillAlive = await fetch(`${mockBase}/rt/echo`);
  assert.equal(stillAlive.status, 200, 'external runtime must survive instance deletion');

  step('responsive widths and accessibility basics');
  for (const width of [1920, 1440, 1024, 768, 390]) {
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


test('browser e2e round5: modal focus/inert, search race, detail edit retention, refresh truth, operation failures, hosted runtime config guard, mobile drawer', { timeout: 180000 }, async () => {
  pageErrors.length = 0;
  await ensureLoggedIn();
  await sendPage('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  const auth = await adminLoginNode();
  const createProvider = (body) => adminFetchNode('/api/gateway/providers', { method: 'POST', body, auth });
  const createRuntime = (body) => adminFetchNode('/api/gateway/providers', { method: 'POST', body, auth });
  const deleteProvider = (id) => adminFetchNode(`/api/gateway/providers/${id}`, { method: 'DELETE', auth });
  const getRuntime = async (id) => (await (await adminFetchNode(`/api/gateway/runtimes/${id}`, { auth })).json()).runtime;

  let res = await createProvider({
    id: 'ui-r5', preset: 'custom-openai', baseUrl: `${mockBase}/v1`, displayName: 'UI R5 Provider',
    auth: { type: 'none' }, modelDiscovery: { mode: 'api', path: '/models' },
    manualModels: [{ id: 'manual-one' }],
  });
  assert.equal(res.status, 201, await res.text());
  res = await adminFetchNode('/api/gateway/providers/ui-r5/refresh-models', { method: 'POST', body: {}, auth });
  assert.equal(res.status, 200, await res.text());
  res = await createRuntime({
    id: 'ui-r5-rt', preset: 'lmstudio', baseUrl: `${mockBase}/rt`, displayName: 'UI R5 Runtime',
    modelDiscovery: { mode: 'api', path: '/v1/models' },
  });
  assert.equal(res.status, 201, await res.text());
  const hostedPort = await freePort();
  res = await createRuntime({
    id: 'ui-r5-hosted', preset: 'lmstudio', baseUrl: `http://127.0.0.1:${hostedPort}`,
    displayName: 'UI Hosted Runtime',
    hosting: {
      enabled: true, command: process.execPath, args: [RUNTIME_FIXTURE, String(hostedPort)],
      cwd: '.', env: {}, envRefs: {}, readyTimeoutMs: 5000, stopTimeoutMs: 1000,
    },
    modelDiscovery: { mode: 'api', path: '/v1/models' },
  });
  assert.equal(res.status, 201, await res.text());

  try {
    // 1) Unified modal controller: initial focus, inert background, Tab/Shift+Tab trap, Esc + focus restore, dirty close confirm.
    await navigate(`${base}/providers`);
    await waitFor('document.querySelector(".source-card[data-provider-card=\\"ui-r5\\"]")', { label: 'r5 provider card' });
    await evaluate('document.querySelector("#btn-add-provider").focus()');
    assert.equal(await evaluate('document.activeElement.id'), 'btn-add-provider');
    await clickVisible('#btn-add-provider');
    await waitFor('!document.querySelector("#provider-editor").classList.contains("hidden")', { label: 'modal open' });
    assert.equal(await evaluate('document.activeElement.id'), 'provider-preset', 'initial focus in editor');
    assert.equal(await evaluate('document.querySelector("#app-shell").inert === true || document.querySelector("#app-shell").hasAttribute("inert")'), true, 'background shell must be inert');
    assert.equal(await evaluate('document.querySelector("#provider-editor").getAttribute("aria-modal")'), 'true');
    // Programmatic focus cannot escape into inert background.
    await evaluate('document.querySelector("#btn-refresh-title").focus()');
    assert.equal(await evaluate('document.querySelector("#provider-editor").contains(document.activeElement)'), true, 'focus must not escape to background');
    // Tab / Shift+Tab wrap inside modal.
    const modalFocusables = await evaluate(`(() => {
      const root = document.querySelector('#provider-editor');
      return [...root.querySelectorAll('button, input, select, textarea, a[href]')].filter((el) => !el.disabled && el.tabIndex !== -1 && el.getClientRects().length > 0).map((el) => el.id || el.getAttribute('data-preset-field') || el.value || el.textContent.trim());
    })()`);
    assert.ok(modalFocusables.length > 3);
    await evaluate(`(() => {
      const root = document.querySelector('#provider-editor');
      const list = [...root.querySelectorAll('button, input, select, textarea, a[href]')].filter((el) => !el.disabled && el.tabIndex !== -1 && el.getClientRects().length > 0);
      list[list.length - 1].focus();
    })()`);
    await pressKey('Tab', { vk: 9 });
    assert.equal(await evaluate('document.activeElement && document.querySelector("#provider-editor").contains(document.activeElement)'), true);
    assert.equal(await evaluate(`(document.activeElement.id || document.activeElement.getAttribute('data-preset-field') || document.activeElement.value || document.activeElement.textContent.trim()) === ${JSON.stringify(modalFocusables[0])}`), true, 'Tab from last wraps to first focusable');
    await evaluate(`(() => {
      const root = document.querySelector('#provider-editor');
      const list = [...root.querySelectorAll('button, input, select, textarea, a[href]')].filter((el) => !el.disabled && el.tabIndex !== -1 && el.getClientRects().length > 0);
      list[0].focus();
    })()`);
    await pressKey('Tab', { vk: 9, modifiers: 8 });
    assert.equal(await evaluate(`(document.activeElement.id || document.activeElement.getAttribute('data-preset-field') || document.activeElement.value || document.activeElement.textContent.trim()) === ${JSON.stringify(modalFocusables[modalFocusables.length - 1])}`), true, 'Shift+Tab from first wraps to last focusable');
    // Escape closes clean modal and restores trigger focus.
    await pressKey('Escape', { vk: 27 });
    await waitFor('document.querySelector("#provider-editor").classList.contains("hidden")', { label: 'clean modal closed' });
    assert.equal(await evaluate('document.activeElement.id'), 'btn-add-provider', 'focus restored to trigger');
    assert.equal(await evaluate('document.querySelector("#app-shell").inert === false && !document.querySelector("#app-shell").hasAttribute("inert")'), true);
    // Dirty editor close prompts confirmation; cancel returns focus to field; confirm discards and restores trigger.
    await evaluate('document.querySelector("#btn-add-provider").focus()');
    await clickVisible('#btn-add-provider');
    await waitFor('!document.querySelector("#provider-editor").classList.contains("hidden")');
    await setVisibleValue('#provider-display-name', 'Draft Dirty Name');
    await evaluate('document.querySelector("#provider-display-name").focus()');
    await pressKey('Escape', { vk: 27 });
    await waitFor('!document.querySelector("#confirm-modal").classList.contains("hidden")', { label: 'dirty close confirm' });
    assert.equal(await evaluate('document.activeElement.id'), 'confirm-cancel');
    assert.equal(await evaluate('document.querySelector("#provider-editor").inert === true || document.querySelector("#provider-editor").hasAttribute("inert")'), true, 'lower modal must be inert');
    await pressKey('Escape', { vk: 27 });
    await waitFor('document.querySelector("#confirm-modal").classList.contains("hidden")', { label: 'dirty confirm cancelled' });
    assert.equal(await evaluate('!document.querySelector("#provider-editor").classList.contains("hidden") && document.activeElement.id === "provider-display-name"'), true, 'cancel returns to editor field');
    await pressKey('Escape', { vk: 27 });
    await waitFor('!document.querySelector("#confirm-modal").classList.contains("hidden")');
    await clickVisible('#confirm-ok');
    await waitFor('document.querySelector("#provider-editor").classList.contains("hidden")', { label: 'discard closed editor' });
    assert.equal(await evaluate('document.activeElement.id'), 'btn-add-provider');

    // 2) Runtime detail input persists across two polls (value + cursor + scroll + details state + draft after blur).
    await navigate(`${base}/runtimes`);
    await waitFor('document.querySelector(".source-card[data-runtime-card=\\"ui-r5-rt\\"]")', { label: 'r5 runtime card' });
    await clickVisible('button[data-runtime-action="connect"][data-id="ui-r5-rt"]');
    await waitFor('document.querySelector(".source-card[data-runtime-card=\\"ui-r5-rt\\"]")?.innerText.includes("已连接")', { timeout: 10000, label: 'r5 runtime connected' });
    await clickVisible('a[data-detail][href="/runtimes/ui-r5-rt/"]');
    await waitPath('/runtimes/ui-r5-rt/');
    await waitFor('document.querySelector("#detail-content .runtime-model-input")', { label: 'runtime detail model input' });
    await evaluate(`(() => {
      const d = document.querySelector('[data-detail-collapse="diagnostics"]');
      if (d) d.open = true;
    })()`);
    await evaluate(`(() => {
      const el = document.querySelector('#detail-content .runtime-model-input');
      el.focus();
      el.value = 'keep-model-7';
      el.setSelectionRange(5, 5);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      window.scrollTo(0, 240);
    })()`);
    const scrollBefore = await evaluate('window.scrollY');
    assert.ok(scrollBefore > 100, `detail page must be scrollable for scroll test: ${scrollBefore}`);
    await sleep(10600); // two 5s background polls
    const retained = await evaluate(`(() => {
      const el = document.querySelector('#detail-content .runtime-model-input');
      return {
        value: el?.value, start: el?.selectionStart, end: el?.selectionEnd,
        active: el === document.activeElement, scrollY: window.scrollY,
        diagOpen: document.querySelector('[data-detail-collapse="diagnostics"]')?.open,
      };
    })()`);
    assert.equal(retained.value, 'keep-model-7');
    assert.equal(retained.start, 5, 'cursor position must be preserved across polls');
    assert.equal(retained.end, 5);
    assert.equal(retained.active, true, 'input focus must remain across polls');
    assert.ok(Math.abs(retained.scrollY - scrollBefore) <= 6, `scroll preserved during polls: ${retained.scrollY} vs ${scrollBefore}`);
    assert.equal(retained.diagOpen, true, 'diagnostics open state preserved');
    // Blur: draft value survives the post-edit sync render; diagnostics/scroll still preserved.
    await evaluate('document.querySelector("#detail-content .runtime-model-input").blur()');
    await sleep(700);
    const afterBlur = await evaluate(`(() => ({
      value: document.querySelector('#detail-content .runtime-model-input')?.value,
      diagOpen: document.querySelector('[data-detail-collapse="diagnostics"]')?.open,
      scrollY: window.scrollY,
    }))()`);
    assert.equal(afterBlur.value, 'keep-model-7', 'draft preserved after blur sync');
    assert.equal(afterBlur.diagOpen, true);
    assert.ok(Math.abs(afterBlur.scrollY - scrollBefore) <= 8, `scroll preserved after blur sync: ${afterBlur.scrollY} vs ${scrollBefore}`);
    // Detail model search/filter/copy + independent log refresh.
    await evaluate(`(() => {
      const el = document.querySelector('[data-detail-model-search]');
      el.focus(); el.value = 'does-not-match'; el.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    assert.equal(await evaluate('document.querySelectorAll("tr[data-detail-model-row]:not(.is-filtered)").length'), 0);
    await evaluate(`(() => {
      const el = document.querySelector('[data-detail-model-search]');
      el.value = 'ui-local'; el.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    assert.equal(await evaluate('document.querySelectorAll("tr[data-detail-model-row]:not(.is-filtered)").length'), 1);
    await clickVisible('[data-copy-model]');
    await waitFor('document.querySelector("#toast") && document.querySelector("#toast").innerText.includes("已复制")', { label: 'copy model toast' });
    const copiedModel = await evaluate('navigator.clipboard.readText().catch(() => "")');
    if (copiedModel) assert.equal(copiedModel, 'ui-r5-rt/ui-local-model');
    await evaluate('window.scrollTo(0, 0)');
    await clickVisible('[data-detail-refresh-logs]');
    await waitFor('document.querySelector("#toast")?.innerText.includes("日志已刷新")', { label: 'detail logs refreshed' });
    await clickVisible('[data-detail-back]');
    await waitPath('/runtimes');

    // 3) Model search race: older query returns later (even ignoring abort) and must be ignored.
    await navigate(`${base}/models`);
    await waitAppReady();
    await waitFor('document.querySelector(".view[data-panel=models]").classList.contains("active")', { label: 'models view active' });
    await waitFor('document.querySelector("#model-rows")?.innerText.includes("ui-r5/ui-model")', { label: 'r5 models loaded' });
    await evaluate(`(() => {
      window.__r5fetch = window.fetch;
      window.fetch = async (input, init = {}) => {
        const url = String(input);
        if (url.includes('/api/gateway/models?')) {
          const u = new URL(url, location.origin);
          const q = u.searchParams.get('q') || '';
          const clean = { ...init };
          delete clean.signal;
          if (q === 'ui-model') {
            const res = await window.__r5fetch(input, clean);
            await new Promise((r) => setTimeout(r, 900));
            return res;
          }
          if (q === 'ui-local-model') {
            return window.__r5fetch(input, clean);
          }
          if (q === 'fail-old') {
            await new Promise((r) => setTimeout(r, 800));
            throw new TypeError('mock old request failure');
          }
        }
        return window.__r5fetch(input, init);
      };
    })()`);
    await setVisibleValue('#model-search', 'ui-model');
    await sleep(340); // first request started and is delayed
    await setVisibleValue('#model-search', 'ui-local-model');
    await waitFor('document.querySelector("#model-rows")?.innerText.includes("ui-r5-rt/ui-local-model") && !document.querySelector("#model-rows").innerText.includes("ui-r5/ui-model")', { timeout: 4000, label: 'latest search result applied' });
    await sleep(1300); // old response arrives after newer success
    let raceText = await visibleText('#model-rows');
    assert.ok(raceText.includes('ui-r5-rt/ui-local-model'));
    assert.equal(raceText.includes('ui-r5/ui-model'), false, 'late old response must not overwrite latest search result');
    // Old request failure must not mark latest success as stale.
    await setVisibleValue('#model-search', 'fail-old');
    await sleep(340);
    await setVisibleValue('#model-search', 'ui-local-model');
    await waitFor('document.querySelector("#model-rows")?.innerText.includes("ui-r5-rt/ui-local-model")', { label: 'new query after failing old' });
    await sleep(1200);
    raceText = await visibleText('#model-rows');
    assert.ok(raceText.includes('ui-r5-rt/ui-local-model'));
    assert.equal(await evaluate('document.querySelector("#stale-bar").classList.contains("hidden")'), true, 'late old failure must not set stale error');
    await evaluate('(() => { window.fetch = window.__r5fetch; })()');
    await setVisibleValue('#model-search', '');
    await sleep(400);

    // 4) Manual refresh while another refresh is in-flight: real failure, never success toast, data preserved.
    await navigate(`${base}/providers`);
    await waitFor('document.querySelector(".source-card[data-provider-card=\\"ui-r5\\"]")', { label: 'r5 provider before refresh test' });
    await evaluate(`(() => {
      window.__r5fetch = window.fetch;
      let failOnce = true;
      window.fetch = async (input, init = {}) => {
        const url = String(input);
        if (url.includes('/api/gateway/status') && failOnce) {
          failOnce = false;
          const clean = { ...init }; delete clean.signal;
          await new Promise((r) => setTimeout(r, 320));
          await window.__r5fetch(input, clean).catch(() => null);
          throw new TypeError('mock status refresh failure');
        }
        return window.__r5fetch(input, init);
      };
    })()`);
    await clickVisible('#btn-refresh-title');
    await sleep(40);
    // btn-refresh-title is disabled during in-flight; the page refresh button joins the same promise.
    assert.equal(await evaluate('document.querySelector("#btn-refresh-title").disabled'), true);
    await clickVisible('#btn-refresh-providers');
    await waitFor('document.querySelector("#toast") && !document.querySelector("#toast").classList.contains("hidden") && document.querySelector("#toast").innerText.includes("刷新失败")', { timeout: 4000, label: 'refresh failure toast' });
    assert.equal(await evaluate('document.querySelector("#toast").classList.contains("is-error")'), true);
    assert.equal(await evaluate('document.querySelector("#toast").innerText.includes("状态已刷新")'), false, 'skipped/joined failure must not show success');
    await waitFor('!document.querySelector("#stale-bar").classList.contains("hidden")', { label: 'stale bar on refresh failure' });
    assert.ok(await evaluate('document.querySelector(".source-card[data-provider-card=\\"ui-r5\\"]") !== null'), 'old data kept after refresh failure');
    await evaluate('(() => { window.fetch = window.__r5fetch; })()');
    await clickVisible('[data-retry-status]');
    await waitFor('document.querySelector("#stale-bar").classList.contains("hidden")', { timeout: 8000, label: 'stale cleared after manual retry' });

    // 5) Operation HTTP-200 {ok:false}, disable failure, partial_failure delete, cancel-wait + real-state re-read.
    await evaluate(`(() => {
      window.__r5fetch = window.fetch;
      window.fetch = async (input, init = {}) => {
        const url = String(input);
        if (url.includes('/api/gateway/providers/ui-r5/test')) {
          return new Response(JSON.stringify({ ok: false, action: 'test', error: { code: 'provider_auth_error', status: 401, message: 'mock auth failed' } }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (url.includes('/api/gateway/providers/ui-r5/disable')) {
          return new Response(JSON.stringify({ ok: false, action: 'disable', error: { code: 'RUNTIME_STOP_FAILED', status: 409, message: 'mock stop failure' } }), { status: 409, headers: { 'content-type': 'application/json' } });
        }
        return window.__r5fetch(input, init);
      };
    })()`);
    await clickVisible('button[data-provider-action="test"][data-id="ui-r5"]');
    await waitFor('document.querySelector("#operation-center .op-item[data-status=\\"failed\\"]")?.innerText.includes("mock auth failed")', { label: 'ok:false operation failed' });
    assert.match(await evaluate('document.querySelector("#toast").innerText'), /失败|mock auth failed/);
    assert.equal(await evaluate('document.querySelector("#toast").classList.contains("is-error")'), true);
    assert.equal(await evaluate('document.querySelector("#toast").innerText.includes("测试连接成功")'), false);
    await clickVisible('button[data-provider-action="disable"][data-id="ui-r5"]');
    await waitFor('document.querySelector("#operation-center .op-item[data-status=\\"failed\\"]")?.innerText.includes("mock stop failure")', { label: 'disable failure operation' });
    await waitFor('document.querySelector("#toast")?.innerText.includes("mock stop failure")', { label: 'disable failure toast' });
    assert.equal(await evaluate('document.querySelector("#toast").classList.contains("is-error")'), true);
    await waitFor('document.querySelector(".source-card[data-provider-card=\\"ui-r5\\"]")?.innerText.includes("停用")', { label: 'provider still enabled after failed disable' });
    await evaluate('(() => { window.fetch = window.__r5fetch; })()');

    // Partial failure delete feedback (HTTP 500, mutation not applied).
    await evaluate(`(() => {
      window.__r5fetch = window.fetch;
      window.fetch = async (input, init = {}) => {
        const url = String(input);
        if (url.includes('/api/gateway/providers/ui-r5') && String(init.method || 'GET').toUpperCase() === 'DELETE') {
          return new Response(JSON.stringify({
            ok: false, action: 'delete',
            error: { code: 'PROVIDER_TRANSACTION_PARTIAL_FAILURE', status: 500, message: 'partial_failure: mock delete failed; rollback failed: mock' },
          }), { status: 500, headers: { 'content-type': 'application/json' } });
        }
        return window.__r5fetch(input, init);
      };
    })()`);
    await clickVisible('button[data-provider-action="delete"][data-id="ui-r5"]');
    await waitFor('!document.querySelector("#confirm-modal").classList.contains("hidden")');
    assert.equal(await evaluate('document.activeElement.id'), 'confirm-cancel', 'default focus is cancel');
    await clickVisible('#confirm-cancel'); // cancel first: delete must not run
    await waitFor('document.querySelector("#confirm-modal").classList.contains("hidden")', { label: 'cancel closes confirm' });
    assert.ok(await evaluate('document.querySelector(".source-card[data-provider-card=\\"ui-r5\\"]") !== null'));
    await clickVisible('button[data-provider-action="delete"][data-id="ui-r5"]');
    await waitFor('!document.querySelector("#confirm-modal").classList.contains("hidden")');
    await clickVisible('#confirm-ok');
    await waitFor('document.querySelector("#operation-center .op-item[data-status=\\"partial_failure\\"]")?.innerText.includes("partial_failure")', { timeout: 6000, label: 'partial failure operation shown' });
    const partialToast = await evaluate('document.querySelector("#toast").innerText');
    assert.match(partialToast, /部分完成|partial_failure/);
    assert.equal(await evaluate('document.querySelector("#toast").classList.contains("is-error")'), true);
    assert.ok(await evaluate('document.querySelector(".source-card[data-provider-card=\\"ui-r5\\"]") !== null'), 'failed delete must keep provider');
    await evaluate('(() => { window.fetch = window.__r5fetch; })()');

    // Cancel waiting: status must be re-read after cancellation, and operation is not shown as server-cancelled/success.
    mockDelay = 1400;
    await evaluate(`(() => {
      window.__statusCalls = 0;
      window.__r5fetch = window.fetch;
      window.fetch = (...args) => {
        if (String(args[0]).includes('/api/gateway/status')) window.__statusCalls += 1;
        return window.__r5fetch(...args);
      };
    })()`);
    await clickVisible('button[data-provider-action="refresh"][data-id="ui-r5"]');
    await waitFor('document.querySelector("#operation-center .op-item[data-status=\\"running\\"]") && document.querySelector("#operation-center [data-op-cancel]")', { label: 'refresh operation running cancellable' });
    const statusCallsBeforeCancel = await evaluate('window.__statusCalls');
    await clickVisible('#operation-center [data-op-cancel]');
    await waitFor('document.querySelector("#operation-center .op-item[data-status=\\"cancelled_wait\\"]")', { timeout: 5000, label: 'cancelled wait operation state' });
    await waitFor(`window.__statusCalls > ${statusCallsBeforeCancel}`, { timeout: 5000, label: 'status re-read after cancelling wait' });
    const cancelToast = await evaluate('document.querySelector("#toast").innerText');
    assert.match(cancelToast, /取消客户端等待|服务端/);
    await sleep(1700); // let server-side refresh finish; state should remain consistent
    mockDelay = 0;
    await evaluate('(() => { window.fetch = window.__r5fetch; })()');
    await clickVisible('#btn-refresh-title');
    await waitFor('document.querySelector("#toast")?.innerText.includes("状态已刷新")', { label: 'refresh after cancel settles' });

    // 6) Running hosted runtime rejects critical config edit with clear UI error; noncritical edit allowed; stop + delete confirm.
    await navigate(`${base}/runtimes`);
    await waitFor('document.querySelector(".source-card[data-runtime-card=\\"ui-r5-hosted\\"]")', { label: 'hosted runtime card' });
    await clickVisible('button[data-runtime-action="connect"][data-id="ui-r5-hosted"]');
    await waitFor('document.querySelector(".source-card[data-runtime-card=\\"ui-r5-hosted\\"]")?.innerText.includes("已连接")', { timeout: 12000, label: 'hosted runtime connected' });
    const freshHosted = await getRuntime('ui-r5-hosted');
    assert.equal(freshHosted.hosting.owned, true);
    const hostedPid = freshHosted.hosting.pid;
    assert.ok(hostedPid > 0);
    await clickVisible('a[data-detail][href="/runtimes/ui-r5-hosted/"]');
    await waitPath('/runtimes/ui-r5-hosted/');
    await waitFor('document.querySelector("#detail-content")?.innerText.includes("本地 Runtime 详情")', { label: 'hosted runtime detail' });
    await clickVisible('button[data-runtime-action="edit"][data-id="ui-r5-hosted"]');
    await waitFor('!document.querySelector("#provider-editor").classList.contains("hidden")');
    const newPort = await freePort();
    const newBaseUrl = `http://127.0.0.1:${newPort}`;
    await setVisibleValue('#provider-dynamic-fields [data-preset-field="baseUrl"]', newBaseUrl);
    await clickVisible('#btn-provider-save');
    await waitFor('document.querySelector("#provider-form-error")?.innerText.includes("RUNTIME_STOP_REQUIRED")', { timeout: 6000, label: 'RUNTIME_STOP_REQUIRED shown in editor' });
    assert.equal(await evaluate('!document.querySelector("#provider-editor").classList.contains("hidden")'), true, 'failed save keeps editor open');
    assert.equal(await evaluate('document.querySelector("#pf-baseUrl").value'), newBaseUrl, 'failed save preserves user input');
    assert.equal(await evaluate('document.querySelector("#toast").classList.contains("is-error")'), true);
    assert.equal(await evaluate('document.querySelector("#toast").innerText.includes("模型来源已保存")'), false);
    // Discard failed edit via dirty-close confirmation.
    await pressKey('Escape', { vk: 27 });
    await waitFor('!document.querySelector("#confirm-modal").classList.contains("hidden")');
    await clickVisible('#confirm-ok');
    await waitFor('document.querySelector("#provider-editor").classList.contains("hidden")');
    assert.ok(await evaluate('document.querySelector("#detail-content")?.innerText.includes(' + JSON.stringify(`http://127.0.0.1:${hostedPort}`) + ') !== false'));
    // Noncritical field can be saved while running.
    await clickVisible('button[data-runtime-action="edit"][data-id="ui-r5-hosted"]');
    await waitFor('!document.querySelector("#provider-editor").classList.contains("hidden")');
    await setVisibleValue('#provider-display-name', 'UI Hosted Renamed');
    await clickVisible('#btn-provider-save');
    await waitFor('document.querySelector("#provider-editor")?.classList.contains("hidden")', { label: 'noncritical save succeeds' });
    await waitFor('document.querySelector("#detail-content")?.innerText.includes("UI Hosted Renamed")', { label: 'detail shows renamed runtime' });
    // Stop hosted process: confirm default cancel -> still owned; then confirm -> process gone.
    await clickVisible('button[data-runtime-action="host-stop"][data-id="ui-r5-hosted"]');
    await waitFor('!document.querySelector("#confirm-modal").classList.contains("hidden")');
    const stopConfirmText = await evaluate('document.querySelector("#confirm-modal").innerText');
    assert.match(stopConfirmText, new RegExp(String(hostedPid)));
    assert.match(stopConfirmText, /仅停止 Gateway|外部/);
    assert.equal(await evaluate('document.activeElement.id'), 'confirm-cancel');
    await clickVisible('#confirm-cancel');
    await waitFor('document.querySelector("#confirm-modal").classList.contains("hidden")');
    assert.equal((await getRuntime('ui-r5-hosted')).hosting.owned, true, 'cancel must not stop hosted process');
    await clickVisible('button[data-runtime-action="host-stop"][data-id="ui-r5-hosted"]');
    await waitFor('!document.querySelector("#confirm-modal").classList.contains("hidden")');
    await clickVisible('#confirm-ok');
    await waitFor('document.querySelector("#detail-content")?.innerText.includes("已断开")', { timeout: 8000, label: 'hosted runtime stopped/disconnected' });
    const stoppedHosted = await getRuntime('ui-r5-hosted');
    assert.equal(stoppedHosted.hosting.owned, false);
    // Delete hosted runtime via danger zone confirm.
    await clickVisible('button[data-runtime-action="delete"][data-id="ui-r5-hosted"]');
    await waitFor('!document.querySelector("#confirm-modal").classList.contains("hidden")');
    assert.match(await evaluate('document.querySelector("#confirm-modal").innerText'), /ui-r5-hosted/);
    await clickVisible('#confirm-ok');
    await waitPath('/runtimes');
    await waitFor('!document.querySelector(".source-card[data-runtime-card=\\"ui-r5-hosted\\"]")', { timeout: 8000, label: 'hosted runtime deleted' });

    // Cleanup external fixture runtime + provider via real UI confirm flow.
    await navigate(`${base}/providers`);
    await waitFor('document.querySelector(".source-card[data-provider-card=\\"ui-r5\\"]")');
    await clickVisible('button[data-provider-action="delete"][data-id="ui-r5"]');
    await waitFor('!document.querySelector("#confirm-modal").classList.contains("hidden")');
    await clickVisible('#confirm-ok');
    await waitFor('!document.querySelector(".source-card[data-provider-card=\\"ui-r5\\"]")', { timeout: 8000, label: 'r5 provider deleted' });

    // 7) Mobile drawer keyboard/focus/inert/aria/overlay/nav-close behavior.
    await sendPage('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
    await navigate(`${base}/`);
    await waitAppReady();
    await evaluate('document.querySelector("#btn-menu").focus()');
    await clickVisible('#btn-menu');
    await waitFor('document.querySelector("#app-shell").classList.contains("sidebar-open")', { label: 'mobile drawer open' });
    assert.equal(await evaluate('document.querySelector("#btn-menu").getAttribute("aria-expanded")'), 'true');
    assert.equal(await evaluate('document.querySelector("#btn-menu").getAttribute("aria-controls")'), 'sidebar');
    assert.equal(await evaluate('document.querySelector("#main-content").closest(".main-wrap").inert === true || document.querySelector(".main-wrap").hasAttribute("inert")'), true);
    await waitFor('document.querySelector("#main-nav").contains(document.activeElement)', { timeout: 3000, label: 'focus enters navigation' });
    await pressKey('Escape', { vk: 27 });
    await waitFor('!document.querySelector("#app-shell").classList.contains("sidebar-open")', { label: 'drawer closed by Escape' });
    assert.equal(await evaluate('document.activeElement.id'), 'btn-menu', 'focus returns to menu button');
    assert.equal(await evaluate('document.querySelector("#btn-menu").getAttribute("aria-expanded")'), 'false');
    assert.equal(await evaluate('document.querySelector(".main-wrap").inert === false && !document.querySelector(".main-wrap").hasAttribute("inert")'), true);
    // Overlay click closes and restores focus; navigation closes drawer automatically.
    await clickVisible('#btn-menu');
    await waitFor('document.querySelector("#app-shell").classList.contains("sidebar-open")');
    await clickVisible('#sidebar-overlay');
    await waitFor('!document.querySelector("#app-shell").classList.contains("sidebar-open")');
    assert.equal(await evaluate('document.activeElement.id'), 'btn-menu');
    await clickVisible('#btn-menu');
    await waitFor('document.querySelector("#app-shell").classList.contains("sidebar-open")');
    await clickVisible('#main-nav a[href="/providers"]');
    await waitPath('/providers');
    await waitFor('!document.querySelector("#app-shell").classList.contains("sidebar-open")', { label: 'drawer closes after navigation' });
    assert.equal(await evaluate('document.querySelector("#btn-menu").getAttribute("aria-expanded")'), 'false');

    await sendPage('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    assert.deepEqual(pageErrors, [], `uncaught page errors: ${pageErrors.join(' | ')}`);
  } finally {
    mockDelay = 0;
    try { await deleteProvider('ui-r5'); } catch {}
    try { await deleteProvider('ui-r5-rt'); } catch {}
    try { await deleteProvider('ui-r5-hosted'); } catch {}
  }
});

test('browser e2e round6: command palette, server operation restore, model pagination/bulk, lifecycle fields and mobile models', async () => {
  const auth = await adminLoginNode();
  const manualModels = Array.from({ length: 25 }, (_, i) => ({ id: `m-${String(i + 1).padStart(2, '0')}` }));
  const pr = await adminFetchNode('/api/gateway/providers', {
    method: 'POST', auth,
    body: {
      id: 'ui-r6-many', preset: 'custom-openai', baseUrl: `${mockBase}/v1`,
      auth: { type: 'none' }, modelDiscovery: { mode: 'manual' }, manualModels,
    },
  });
  assert.equal(pr.status, 201);
  const op = await adminFetchNode('/api/gateway/operations', {
    method: 'POST', auth,
    body: { resourceType: 'provider', resourceId: 'ui-r6-many', action: 'refresh-models' },
  });
  assert.equal(op.status, 200);
  const opBody = await op.json();
  assert.match(opBody.operationId, /^op_/);
  const opKey = `server:${opBody.operationId}`;

  await ensureLoggedIn();
  await reloadPage();
  await waitAppReady();
  // Server-side operation record is restored after a full page reload.
  await waitFor(`document.querySelector('#operation-center [data-op-key="${opKey}"]')`, { timeout: 8000, label: 'server op restored' });
  const opText = await visibleText('#operation-center');
  assert.match(opText, /ui-r6-many/);
  assert.match(opText, /同步模型/);

  // Command palette: Ctrl+K opens, focuses input, searches and navigates.
  await pressKey('k', { code: 'KeyK', modifiers: 2, vk: 75 });
  await waitFor('document.querySelector("#command-palette") && !document.querySelector("#command-palette").classList.contains("hidden")', { label: 'palette open' });
  await waitFor('document.activeElement && document.activeElement.id === "command-input"', { label: 'palette focus' });
  await setVisibleValue('#command-input', 'Worker One');
  await waitFor('document.querySelectorAll("#command-results [data-command-item]").length >= 1', { label: 'palette results' });
  await pressKey('Enter', { code: 'Enter', vk: 13 });
  await waitPath('/kernels/w1/');
  await sleep(200);
  assert.equal(await evaluate('document.querySelector("#command-palette").classList.contains("hidden")'), true);

  // Models view: pagination, selection summary, bulk confirm dialog, export button.
  await navigateView('/models');
  await waitFor('document.querySelectorAll("#model-rows tr").length > 0 && document.getElementById("model-rows").innerText.includes("ui-r6-many")', { timeout: 9000, label: 'models loaded' });
  // Ctrl+K while typing in an input must not steal the shortcut.
  await setVisibleValue('#model-search', 'abc');
  await evaluate(`(() => { const el = document.getElementById('model-search'); el.focus(); el.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', ctrlKey: true, bubbles: true, cancelable: true })); return true; })()`);
  await sleep(150);
  assert.equal(await evaluate('document.querySelector("#command-palette").classList.contains("hidden")'), true, 'typing Ctrl+K in input does not open palette');
  await setVisibleValue('#model-search', 'ui-r6-many/');
  await sleep(750);
  await waitFor('document.querySelectorAll("#model-rows [data-model-select]").length === 20', { timeout: 6000, label: 'page 1 rows=20' });
  assert.match(await visibleText('#model-pager'), /第 1 \/ 2 页/);
  await clickVisible('#model-pager [data-model-page="2"]');
  await waitFor('document.querySelectorAll("#model-rows [data-model-select]").length === 5', { timeout: 4000, label: 'page 2 rows=5' });
  await clickVisible('#model-select-all');
  await waitFor('document.getElementById("model-bulk-info").innerText.includes("5")', { label: 'bulk selection count' });
  await clickVisible('#btn-model-bulk-disable');
  await waitFor('!document.getElementById("confirm-modal").classList.contains("hidden")', { label: 'bulk confirm dialog' });
  const confirmText = await visibleText('#confirm-message');
  assert.match(confirmText, /5 个模型/);
  await clickVisible('#confirm-cancel');
  await sleep(150);
  await clickVisible('#btn-export-models');
  await sleep(250);

  // Lifecycle state fields are visible on cards.
  await navigateView('/providers');
  await waitFor('document.getElementById("provider-cards").innerText.includes("ui-r6-many")', { label: 'provider card' });
  const cardText = await visibleText('#provider-cards');
  assert.match(cardText, /期望：/);

  // Dismissing a server operation hides it (server record still authoritative).
  await reloadPage();
  await waitAppReady();
  await waitFor(`document.querySelector('#operation-center [data-op-key="${opKey}"]')`, { timeout: 8000, label: 'server op after reload' });
  await clickVisible(`#operation-center [data-op-key="${opKey}"] [data-op-dismiss]`);
  await sleep(150);
  assert.equal(await evaluate(`Boolean(document.querySelector('#operation-center [data-op-key="${opKey}"]'))`), false);

  // Mobile 390px: models view with pager/table has no horizontal overflow.
  await sendPage('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await navigateView('/models');
  await sleep(350);
  const overflow = await evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth');
  assert.ok(overflow <= 2, `horizontal overflow at 390px: ${overflow}px`);
  await sendPage('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  assert.equal(pageErrors.length, 0, pageErrors.join('\n'));
});
