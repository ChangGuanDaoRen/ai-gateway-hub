// Official provider CRUD regression: create/update/delete must work without
// relying on removed single-active refresh state, and keys never appear in public state.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OfficialManager } from '../src/official/manager.mjs';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aigw-official-manager-'));
after(() => { try { fs.rmSync(home, { recursive: true, force: true }); } catch {} });

function manager() {
  const m = new OfficialManager({
    root: home,
    secretsFile: path.join(home, 'data', 'secrets.json'),
    stateFile: path.join(home, 'data', 'gateway', 'official.json'),
  });
  m.setLog(() => {});
  return m;
}

test('官方服务商新增/编辑/删除可用，公开状态不回显 API Key', () => {
  const m = manager();
  const secret = 'sk-official-test-only';
  const created = m.createProvider({ presetId: 'openai', name: 'OpenAI 测试', apiKey: secret, protocols: ['chat.completions'] });
  assert.equal(created.id, 'openai');
  assert.equal(created.name, 'OpenAI 测试');
  assert.equal(created.hasKey, true);
  assert.equal(created.apiKey, undefined);
  assert.ok(!JSON.stringify(m.getPublicState()).includes(secret));
  assert.ok(!fs.readFileSync(path.join(home, 'data', 'gateway', 'official.json'), 'utf8').includes(secret));

  const updated = m.updateProvider('openai', { name: 'OpenAI 新名称' });
  assert.equal(updated.name, 'OpenAI 新名称');
  assert.equal(updated.hasKey, true);

  const deleted = m.deleteProvider('openai');
  assert.equal(deleted.ok, true);
  assert.equal(m.getPublicState().providers.length, 0);
  assert.ok(!fs.readFileSync(path.join(home, 'data', 'secrets.json'), 'utf8').includes(secret));

  // 重新加载持久化文件后仍保持空列表且不残留旧单活字段。
  const reloaded = manager();
  assert.equal(reloaded.getPublicState().providers.length, 0);
  const stateFile = JSON.parse(fs.readFileSync(path.join(home, 'data', 'gateway', 'official.json'), 'utf8'));
  assert.equal(stateFile.version, 2);
  assert.equal(Object.prototype.hasOwnProperty.call(stateFile, 'activeProviderId'), false);
});

test('自定义 OpenAI 兼容服务商：编辑时未传 baseUrl 保留旧值，不误报为空', () => {
  const m = manager();
  const created = m.createProvider({
    presetId: 'custom-openai',
    name: '自定义测试',
    baseUrl: 'http://127.0.0.1:9/v1',
    manualModels: ['demo-model'],
    protocols: ['chat.completions'],
  });
  assert.equal(created.baseUrl, 'http://127.0.0.1:9/v1');
  const updated = m.updateProvider(created.id, { name: '自定义测试改名' });
  assert.equal(updated.name, '自定义测试改名');
  assert.equal(updated.baseUrl, 'http://127.0.0.1:9/v1');
  assert.deepEqual(updated.models, ['demo-model']);
  m.deleteProvider(created.id);
});
