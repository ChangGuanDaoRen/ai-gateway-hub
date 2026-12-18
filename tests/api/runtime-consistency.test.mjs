import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeConfig } from '../../src/server/config.mjs';
import { Gateway } from '../../src/server/gateway.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const GATEWAY_KEY = 'gw-runtime-consistency-test-key';
const ADMIN_PASSWORD = 'admin-runtime-consistency-pass';

function tempDir(tag) {
  return path.join(ROOT, 'temp', `runtime-${tag}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
}
function makeFs() {
  const impl = {
    mkdirSync: (...a) => fs.mkdirSync(...a),
    existsSync: (...a) => fs.existsSync(...a),
    readFileSync: (...a) => fs.readFileSync(...a),
    writeFileSync: (...a) => fs.writeFileSync(...a),
    renameSync: (...a) => fs.renameSync(...a),
    copyFileSync: (...a) => fs.copyFileSync(...a),
    unlinkSync: (...a) => fs.unlinkSync(...a),
    rmSync: (...a) => fs.rmSync(...a),
  };
  impl.fault = null;
  const wrap = (name) => (...args) => {
    if (impl.fault) {
      const r = impl.fault(name, args);
      if (r) throw r;
    }
    return impl[name](...args);
  };
  return {
    fs: {
      mkdirSync: wrap('mkdirSync'), existsSync: wrap('existsSync'), readFileSync: wrap('readFileSync'),
      writeFileSync: wrap('writeFileSync'), renameSync: wrap('renameSync'), copyFileSync: wrap('copyFileSync'),
      unlinkSync: wrap('unlinkSync'), rmSync: wrap('rmSync'),
    },
    setFault(fn) { impl.fault = fn; },
  };
}
function secretsFile(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'secrets.json');
  fs.writeFileSync(file, JSON.stringify({
    gatewayApiKey: GATEWAY_KEY, adminPassword: ADMIN_PASSWORD, workerKeys: {},
  }), 'utf8');
  return file;
}
function makeGateway(dir) {
  const sf = secretsFile(dir);
  const config = normalizeConfig({
    gateway: { host: '127.0.0.1', port: 0, autoStartWorkers: false },
    security: { apiKeyRef: 'local:gatewayApiKey', adminAuthRef: 'local:adminPassword', localSecretsFile: sf },
    storage: {
      modelCacheFile: path.join(dir, 'models.json'),
      providersFile: path.join(dir, 'providers.json'),
      providerSecretsFile: path.join(dir, 'provider-secrets.json'),
      workerStateFile: path.join(dir, 'worker-state.json'),
    },
    workers: [],
  }, ROOT);
  return new Gateway(config, { root: ROOT });
}
function runtimeInput(id, extra = {}) {
  return {
    id, preset: 'lmstudio', baseUrl: 'http://127.0.0.1:1234',
    hosting: {
      enabled: true, command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'],
      cwd: '.', env: {}, envRefs: {}, readyTimeoutMs: 1000, stopTimeoutMs: 500,
    },
    modelDiscovery: { mode: 'manual' }, manualModels: [{ id: 'manual-model' }],
    ...extra,
  };
}
function installFakeHosted(entry, overrides = {}) {
  const calls = { stop: 0, start: 0 };
  const fake = {
    isOwned: () => true,
    isRunningOrStarting: () => true,
    status: () => ({
      configured: true, enabled: true, supported: true, managed: true,
      state: overrides.statusState || 'running', pid: 4242, owned: true, cleanupPending: Boolean(overrides.cleanupPending),
      startedAt: new Date().toISOString(), exitCode: null, exitReason: null, logsCount: 1,
    }),
    stop: async () => {
      calls.stop += 1;
      return typeof overrides.stop === 'function' ? overrides.stop() : (overrides.stop || { ok: true, stopped: true });
    },
    start: async () => {
      calls.start += 1;
      return typeof overrides.start === 'function' ? overrides.start() : (overrides.start || { ok: true });
    },
    config: entry.config,
    hosting: entry.config.hosting,
    shutdown: async () => ({ ok: true, stopped: true }),
    forceStopSync: () => {},
  };
  entry.hosted = fake;
  return calls;
}
function makeRuntimeConnected(entry) {
  entry.runtimeState = 'connected';
  entry.runtimeConnected = true;
  entry.health = { ok: true, checkedAt: new Date().toISOString(), error: null, latencyMs: 3 };
  entry.lastError = null;
  entry.lastErrorAt = null;
}

test('runtime consistency: disabling hosted runtime refuses success when stop fails and keeps config/state intact', async () => {
  const dir = tempDir('disable-stop-fail');
  try {
    const gateway = makeGateway(dir);
    const providers = gateway.providers;
    providers.create(runtimeInput('rt-stop-fail'));
    const entry = providers.getEntry('rt-stop-fail');
    makeRuntimeConnected(entry);
    const calls = installFakeHosted(entry, { stop: { ok: false, stopped: false, reason: 'still_alive' } });
    const configBefore = fs.readFileSync(providers.configFile, 'utf8');

    await assert.rejects(() => providers.setEnabled('rt-stop-fail', false), (err) => {
      assert.equal(err.code, 'RUNTIME_STOP_FAILED');
      assert.equal(err.status, 409);
      return true;
    });
    assert.equal(calls.stop, 1);
    assert.equal(calls.start, 0);
    assert.equal(entry.config.enabled, true);
    assert.equal(entry.runtimeState, 'connected');
    assert.equal(entry.runtimeConnected, true);
    assert.equal(fs.readFileSync(providers.configFile, 'utf8'), configBefore);
    const summary = providers.summary(entry);
    assert.equal(summary.enabled, true);
    assert.equal(summary.runtimeState, 'connected');
    assert.equal(summary.hosting.pid, 4242);
    assert.equal(summary.hosting.owned, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runtime consistency: disable compensation failure returns partial_failure and preserves PID/cleanup fields', async () => {
  const dir = tempDir('disable-partial');
  try {
    const gateway = makeGateway(dir);
    const providers = gateway.providers;
    providers.create(runtimeInput('rt-partial'));
    const entry = providers.getEntry('rt-partial');
    makeRuntimeConnected(entry);
    const calls = installFakeHosted(entry, {
      stop: { ok: true, stopped: true },
      start: async () => { throw new Error('restart denied'); },
      cleanupPending: true,
    });
    const fake = makeFs();
    providers._fs = fake.fs;
    fake.setFault((op, args) => {
      if (op === 'renameSync' && String(args[1]) === providers.configFile) return new Error('config persist denied');
      return null;
    });

    const err = await providers.setEnabled('rt-partial', false).catch((e) => e);
    assert.ok(err);
    assert.equal(err.code, 'RUNTIME_TRANSACTION_PARTIAL_FAILURE');
    assert.equal(err.partialFailure, true);
    assert.match(err.message, /partial_failure/);
    assert.equal(calls.stop, 1);
    assert.equal(calls.start, 1);
    assert.equal(entry.config.enabled, true, 'persist failed so config file/memory stay enabled');
    assert.equal(entry.runtimeState, 'failed');
    assert.equal(entry.runtimeConnected, false);
    const summary = providers.summary(entry);
    assert.equal(summary.hosting.pid, 4242);
    assert.equal(summary.hosting.owned, true);
    assert.equal(summary.hosting.cleanupPending, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runtime consistency: delete persist failure restarts hosted process; compensation failure reports partial_failure', async () => {
  const dir = tempDir('delete-persist');
  try {
    const gateway = makeGateway(dir);
    const providers = gateway.providers;
    providers.create(runtimeInput('rt-delete'));
    const entry = providers.getEntry('rt-delete');
    makeRuntimeConnected(entry);
    entry.adapter.testConnection = async () => ({ ok: true, latencyMs: 1 });
    const calls = installFakeHosted(entry);
    const fake = makeFs();
    providers._fs = fake.fs;
    const configBefore = fs.readFileSync(providers.configFile, 'utf8');
    fake.setFault((op, args) => {
      if (op === 'renameSync' && String(args[1]) === providers.configFile) return new Error('config delete persist denied');
      return null;
    });
    await assert.rejects(() => providers.remove('rt-delete'), (e) => {
      assert.equal(e.code, 'PROVIDER_CONFIG_WRITE_FAILED');
      return true;
    });
    assert.equal(calls.stop, 1);
    assert.equal(calls.start, 1);
    assert.equal(providers.entries.has('rt-delete'), true);
    assert.equal(entry.config.enabled, true);
    assert.equal(entry.runtimeState, 'connected');
    assert.equal(entry.runtimeConnected, true);
    assert.equal(fs.readFileSync(providers.configFile, 'utf8'), configBefore);

    const calls2 = installFakeHosted(entry, { start: async () => { throw new Error('restart failed after delete'); } });
    const err = await providers.remove('rt-delete').catch((e) => e);
    assert.ok(err);
    assert.equal(err.code, 'RUNTIME_TRANSACTION_PARTIAL_FAILURE');
    assert.equal(err.partialFailure, true);
    assert.equal(calls2.stop, 1);
    assert.equal(calls2.start, 1);
    assert.equal(providers.entries.has('rt-delete'), true);
    assert.equal(entry.runtimeState, 'failed');
    assert.equal(entry.runtimeConnected, false);
    assert.match(entry.lastError, /partial_failure|restart failed after delete/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runtime consistency: running hosted runtime rejects critical config changes with RUNTIME_STOP_REQUIRED', async () => {
  const dir = tempDir('stop-required');
  try {
    const gateway = makeGateway(dir);
    const providers = gateway.providers;
    providers.create(runtimeInput('rt-edit'));
    const entry = providers.getEntry('rt-edit');
    makeRuntimeConnected(entry);
    installFakeHosted(entry);
    const configBefore = fs.readFileSync(providers.configFile, 'utf8');
    const cases = [
      ['baseUrl', { baseUrl: 'http://127.0.0.1:1235' }],
      ['enabled', { enabled: false }],
      ['hosting.command', { hosting: { enabled: true, command: 'other-command', args: ['-e', 'setInterval(() => {}, 1000)'], cwd: '.', env: {}, envRefs: {} } }],
      ['hosting.args', { hosting: { enabled: true, command: process.execPath, args: ['-e', 'setInterval(() => {}, 2000)'], cwd: '.', env: {}, envRefs: {} } }],
      ['hosting.cwd', { hosting: { enabled: true, command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], cwd: 'subdir', env: {}, envRefs: {} } }],
      ['hosting.env', { hosting: { enabled: true, command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], cwd: '.', env: { OLLAMA_HOST: '127.0.0.1:1234' }, envRefs: {} } }],
      ['hosting.envRefs', { hosting: { enabled: true, command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], cwd: '.', env: {}, envRefs: { RUNTIME_TOKEN: 'env:RUNTIME_TOKEN' } } }],
    ];
    for (const [label, patch] of cases) {
      assert.throws(() => providers.update('rt-edit', patch), (err) => {
        assert.equal(err.code, 'RUNTIME_STOP_REQUIRED', `${label}: ${err.code}`);
        assert.equal(err.status, 409);
        assert.match(err.message, /Gateway-owned process/);
        return true;
      }, `change ${label} must be rejected while hosted process owns ports/identity`);
    }
    assert.equal(fs.readFileSync(providers.configFile, 'utf8'), configBefore);
    assert.equal(entry.config.baseUrl, 'http://127.0.0.1:1234');
    // Non-startup fields remain editable while the process runs.
    const updated = providers.update('rt-edit', { displayName: 'Renamed Runtime', timeoutMs: 130000 });
    assert.equal(updated.displayName, 'Renamed Runtime');
    assert.equal(updated.timeoutMs, 130000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runtime consistency: concurrent update/delete conflict is rejected instead of racing persistence', async () => {
  const dir = tempDir('concurrent');
  try {
    const gateway = makeGateway(dir);
    const providers = gateway.providers;
    providers.create(runtimeInput('rt-race'));
    const entry = providers.getEntry('rt-race');
    makeRuntimeConnected(entry);
    let releaseStop;
    const stopGate = new Promise((resolve) => { releaseStop = resolve; });
    let stopStarted;
    const started = new Promise((resolve) => { stopStarted = resolve; });
    installFakeHosted(entry, {
      stop: async () => { stopStarted(); await stopGate; return { ok: true, stopped: true }; },
    });
    const deleting = providers.remove('rt-race');
    await started;
    assert.throws(() => providers.update('rt-race', { displayName: 'Race Change' }), (err) => {
      assert.equal(err.code, 'PROVIDER_OPERATION_CONFLICT');
      assert.equal(err.status, 409);
      return true;
    });
    releaseStop();
    const result = await deleting;
    assert.equal(result.ok, true);
    assert.equal(providers.entries.has('rt-race'), false);
    assert.equal(JSON.parse(fs.readFileSync(providers.configFile, 'utf8')).providers.some((p) => p.id === 'rt-race'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
