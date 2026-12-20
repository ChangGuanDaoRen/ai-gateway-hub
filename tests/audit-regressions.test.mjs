// Regression tests for audit fixes: secrets corruption safety, reserved ids,
// manual model merge, API error sanitization, stop-during-start state.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { OfficialManager } from '../src/official/manager.mjs';
import { OfficialStore } from '../src/official/store.mjs';
import { Gateway } from '../src/gateway.mjs';
import { ModelCatalog } from '../src/model-catalog.mjs';
import { KernelManager } from '../src/kernel-manager.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('损坏的 secrets.json 不会被 setKey 覆盖（拒绝写入，原文件保持原样）', () => {
  const dir = tmpDir('aigw-corrupt-');
  try {
    const secretsFile = path.join(dir, 'secrets.json');
    const raw = '{ this is not json ';
    fs.writeFileSync(secretsFile, raw);
    const store = new OfficialStore({ stateFile: path.join(dir, 'official.json'), secretsFile });
    assert.throws(() => store.setKey('foo', 'bar'), /无法解析密钥文件/);
    assert.equal(fs.readFileSync(secretsFile, 'utf8'), raw);
    assert.equal(store.getKey('foo'), '');
    const m = new OfficialManager({ root: dir, secretsFile, stateFile: path.join(dir, 'official.json') });
    m.setLog(() => {});
    assert.throws(
      () => m.createProvider({ presetId: 'openai', name: 'x', id: 'p1', apiKey: 'k' }),
      (err) => err.code === 'SECRETS_WRITE_FAILED',
    );
    assert.equal(m.getPublicState().providers.length, 0, '写入密钥失败后应回滚已创建的服务商');
    assert.equal(fs.readFileSync(secretsFile, 'utf8'), raw);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('官方服务商 ID 不能占用内核保留 ID，自动生成时也会跳过', () => {
  const dir = tmpDir('aigw-reserved-');
  try {
    const m = new OfficialManager({
      root: dir,
      secretsFile: path.join(dir, 'secrets.json'),
      stateFile: path.join(dir, 'official.json'),
      reservedIds: ['workbuddy', 'openai'],
    });
    m.setLog(() => {});
    assert.throws(
      () => m.createProvider({ presetId: 'openai', name: 'x', id: 'workbuddy' }),
      (err) => err.code === 'VALIDATION_ERROR' && /保留/.test(err.message),
    );
    const created = m.createProvider({ presetId: 'openai', name: 'auto' });
    assert.notEqual(created.id, 'openai');
    assert.equal(created.id, 'openai-2');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('api 模式官方服务商：手动模型会合并进实时目录并可被 /v1/models 列出', async () => {
  const dir = tmpDir('aigw-manualmerge-');
  const mock = http.createServer((req, res) => {
    if (req.url.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'auto-1' }, { id: 'manual-1' }] }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  try {
    const port = mock.address().port;
    const m = new OfficialManager({
      root: dir,
      secretsFile: path.join(dir, 'secrets.json'),
      stateFile: path.join(dir, 'official.json'),
    });
    m.setLog(() => {});
    m.createProvider({
      presetId: 'custom-openai', name: 'mock', id: 'mocko',
      baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k',
      manualModels: ['manual-1', 'manual-only'], protocols: ['chat.completions'],
    });
    const list = await m.listLiveModels();
    const source = list.find((x) => x.providerId === 'mocko');
    assert.equal(source.ok, true);
    const ids = source.models.map((x) => x.id).sort();
    assert.deepEqual(ids, ['auto-1', 'manual-1', 'manual-only']);
  } finally {
    await new Promise((r) => mock.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('内核 waitReady 错误不向 API 暴露内部路径/端口，错误码统一小写', async () => {
  const config = {
    gateway: { host: '127.0.0.1' }, security: {},
    kernels: [{ id: 'workbuddy', name: 'WorkBuddy', kind: 'python', port: 19999, protocols: ['chat.completions'] }],
  };
  const manager = {
    byId: new Map([['workbuddy', { id: 'workbuddy', name: 'WorkBuddy', kind: 'python', port: 19999, protocols: ['chat.completions'] }]]),
    async waitReady() {
      const e = new Error('启动失败 spawn C:\\tools\\ai-gateway-hub\\kernels\\launch_kernel.py at http://127.0.0.1:18801');
      e.code = 'PROVIDER_UNAVAILABLE';
      throw e;
    },
    async getCatalogModels() {
      return [{ id: 'workbuddy', name: 'WorkBuddy', ok: true, models: [{ id: 'm1' }] }];
    },
    kernelApiKey() { return 'k'; },
    snapshot() { return { kernels: [] }; },
  };
  const catalog = new ModelCatalog({ config, manager });
  const gw = new Gateway({
    root: process.cwd(), config, secrets: { gatewayApiKey: 'sk-local' },
    adminAuth: { verify: () => ({ ok: false }) }, manager, catalog,
  });
  gw.log = () => {};
  const srv = http.createServer((req, res) => { gw.handle(req, res); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    gw.port = srv.address().port;
    const r = await fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: 'Bearer sk-local', 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'workbuddy', model: 'm1', messages: [] }),
    });
    const j = await r.json();
    assert.equal(r.status, 503);
    assert.equal(j.error.code, 'provider_unavailable');
    const text = JSON.stringify(j);
    assert.ok(!text.includes('127.0.0.1'), '不应泄露内部地址');
    assert.ok(!text.includes('C:\\\\tools') && !text.includes('C:\\tools'), '不应泄露内部路径');
    assert.ok(!text.includes('launch_kernel.py'));
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

class SlowStartManager extends KernelManager {
  constructor(root) {
    super({
      root,
      kernels: [{ id: 'slow', name: 'Slow', kind: 'python', port: 19911 }],
      secrets: {}, options: { kernelStartTimeoutMs: 2500 },
    });
  }
  async cleanupOrphans() {}
  async isPortOpen() { return false; }
  async checkHealth() { return false; }
  async waitPortClosed() { return true; }
  buildCommand() {
    return { command: process.execPath, args: ['-e', 'setInterval(()=>{},500)'], env: process.env, cwd: this.root };
  }
}

test('内核启动过程中执行 stopAll：最终状态为 stopped，不当作启动失败', async () => {
  const dir = tmpDir('aigw-stoprace-');
  const m = new SlowStartManager(dir);
  const logs = [];
  m.on('log', (e) => logs.push(e.line || ''));
  try {
    const starting = m.startAll();
    await sleep(500);
    await m.stopAll();
    await starting.catch(() => {});
    await sleep(800);
    const st = m.snapshot().kernels[0];
    assert.equal(st.status, 'stopped', `期望 stopped，实际 ${st.status}: ${st.lastError}`);
    assert.equal(st.lastError, null);
    assert.equal(st.retrying, false);
    assert.ok(!logs.some((l) => l.includes('启动失败')), '停止引起的取消不应记录为启动失败');
  } finally {
    try { await m.stopAll(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CodeArts 目录补齐思考能力：Kimi/GLM/DeepSeek/OpenPangu 可声明档位，且不声称可关', async () => {
  const catalog = new ModelCatalog({
    config: { kernels: [{ id: 'codearts', name: 'CodeArts', kind: 'codearts', protocols: ['chat.completions'] }] },
    manager: {
      async getCatalogModels() {
        return [{
          id: 'codearts', ok: true,
          models: [
            { id: 'Kimi-K3.1-Pro', context_length: 1048576 },
            { id: 'kimi-k3.1-pro', context_length: 1048576 },
            { id: 'glm-5.3-flash', context_length: 1048576 },
            { id: 'deepseek-v4.1-flash-1017', context_length: 1048576 },
            { id: 'OpenPangu-2.1-Pro', context_length: 524288 },
            { id: 'speed', context_length: 1048576 },
          ],
        }];
      },
    },
  });
  const { data } = await catalog.listPublic();
  const byId = new Map(data.map((m) => [m.id, m]));
  for (const id of ['Kimi-K3.1-Pro', 'kimi-k3.1-pro', 'OpenPangu-2.1-Pro']) {
    assert.equal(byId.get(id).reasoning, true, id);
    assert.deepEqual(byId.get(id).reasoning_efforts, ['low', 'high', 'max'], id);
    assert.equal(byId.get(id).reasoning_can_disable, false, id);
  }
  assert.deepEqual(byId.get('glm-5.3-flash').reasoning_efforts, ['low', 'high', 'max']);
  assert.deepEqual(byId.get('deepseek-v4.1-flash-1017').reasoning_efforts, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(byId.get('speed').reasoning, undefined);
  await assert.rejects(
    () => catalog.resolve({ provider: 'codearts', model: 'Kimi-K3.1-Pro', protocol: 'chat.completions', reasoningEffort: 'none' }),
    (err) => err.code === 'invalid_reasoning_effort',
  );
  const ok = await catalog.resolve({ provider: 'codearts', model: 'Kimi-K3.1-Pro', protocol: 'chat.completions', reasoningEffort: 'high' });
  assert.equal(ok.reasoningEffort, 'high');
});
