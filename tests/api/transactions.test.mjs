import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeConfig } from '../../src/server/config.mjs';
import { Gateway } from '../../src/server/gateway.mjs';
import { ProviderSecrets } from '../../src/security/provider-secrets.mjs';
import { WorkerManager } from '../../src/workers/worker-manager.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const GATEWAY_KEY = 'gw-txn-test-key';
const ADMIN_PASSWORD = 'admin-txn-test-pass';

function tempDir(tag) {
  return path.join(ROOT, 'temp', `txn-${tag}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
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
    gatewayApiKey: GATEWAY_KEY, adminPassword: ADMIN_PASSWORD, workerKeys: { w1: 'wk-txn-test' },
  }), 'utf8');
  return file;
}
function makeGateway(dir, overrides = {}) {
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
    ...overrides,
  }, ROOT);
  return new Gateway(config, { root: ROOT });
}
function providerInput(id, extra = {}) {
  return {
    id, preset: 'custom-openai', baseUrl: `https://example.invalid/${id}`,
    auth: { type: 'none' }, modelDiscovery: { mode: 'manual' },
    ...extra,
  };
}

test('secrets: failed set/delete preserves disk, cache and in-memory state; corrupt store is not overwritten', () => {
  const dir = tempDir('secrets');
  try {
    const file = path.join(dir, 'provider-secrets.json');
    const fake = makeFs();
    const store = new ProviderSecrets({ root: dir, file, fsImpl: fake.fs });
    store.set('providerKeys.a', 'secret-a');
    assert.equal(store.resolve('providerKeys.a'), 'secret-a');

    // Failed overwrite must keep old cache/disk.
    fake.setFault((op, args) => {
      if (op === 'renameSync' && String(args[1]).endsWith('provider-secrets.json')) return new Error('rename denied');
      return null;
    });
    assert.throws(() => store.set('providerKeys.a', 'secret-new'), (e) => e.code === 'SECRET_PERSIST_FAILED');
    assert.equal(store.resolve('providerKeys.a'), 'secret-a');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).entries['providerKeys.a'].startsWith('dpapi:') || JSON.parse(fs.readFileSync(file, 'utf8')).entries['providerKeys.a'].startsWith('aes256gcm:'), true);

    // Failed new set must not appear in memory or disk.
    assert.throws(() => store.set('providerKeys.b', 'secret-b'), (e) => e.code === 'SECRET_PERSIST_FAILED');
    assert.equal(store.has('providerKeys.b'), false);
    assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(file, 'utf8')).entries, 'providerKeys.b'), false);

    // Failed delete must not pretend the key was removed.
    assert.throws(() => store.delete('providerKeys.a'), (e) => e.code === 'SECRET_PERSIST_FAILED');
    assert.equal(store.has('providerKeys.a'), true);
    assert.equal(store.resolve('providerKeys.a'), 'secret-a');

    fake.setFault(null);
    assert.equal(store.delete('providerKeys.a'), true);
    assert.equal(store.has('providerKeys.a'), false);

    // Corrupt store: refuse to treat as empty or overwrite it.
    fs.writeFileSync(file, '{broken json', 'utf8');
    const corrupt = new ProviderSecrets({ root: dir, file, fsImpl: fake.fs });
    assert.throws(() => corrupt.listNames(), (e) => e.code === 'SECRET_STORE_UNREADABLE');
    assert.equal(fs.readFileSync(file, 'utf8'), '{broken json');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('provider transactions: config failure rolls back API key and config; create/update/remove stay consistent', async () => {
  const dir = tempDir('provider-rollback');
  try {
    const gateway = makeGateway(dir);
    const providers = gateway.providers;
    const configFile = providers.configFile;
    const secretFile = gateway.providerSecrets.file;
    providers.create(providerInput('p1', { apiKey: 'sk-p1-old-key' }));
    assert.equal(gateway.providerSecrets.resolve('providerKeys.p1'), 'sk-p1-old-key');
    const configBefore = fs.readFileSync(configFile, 'utf8');
    const secretBefore = fs.readFileSync(secretFile, 'utf8');

    const fake = makeFs();
    providers._fs = fake.fs;
    gateway.providerSecrets._fs = fake.fs;
    fake.setFault((op, args) => {
      if (op === 'renameSync' && String(args[1]) === configFile) return new Error('config rename denied');
      return null;
    });
    // Update with new key: secret write succeeds, config write fails -> secret rollback.
    assert.throws(() => providers.update('p1', { apiKey: 'sk-p1-new-key', displayName: 'Changed' }), (e) => e.code === 'PROVIDER_CONFIG_WRITE_FAILED');
    assert.equal(providers.getEntry('p1').config.displayName, JSON.parse(configBefore).providers.find((p) => p.id === 'p1').displayName);
    assert.equal(gateway.providerSecrets.resolve('providerKeys.p1'), 'sk-p1-old-key');
    assert.equal(fs.readFileSync(configFile, 'utf8'), configBefore);
    assert.deepEqual(JSON.parse(fs.readFileSync(secretFile, 'utf8')), JSON.parse(secretBefore));

    // Create failure must remove newly created secret and not add in-memory entry.
    assert.throws(() => providers.create(providerInput('p2', { apiKey: 'sk-p2-key' })), (e) => e.code === 'PROVIDER_CONFIG_WRITE_FAILED');
    assert.equal(providers.entries.has('p2'), false);
    assert.equal(gateway.providerSecrets.has('providerKeys.p2'), false);
    assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).providers.some((p) => p.id === 'p2'), false);

    // Remove failure must keep config, secret and memory entry intact.
    await assert.rejects(() => providers.remove('p1'), (e) => e.code === 'PROVIDER_CONFIG_WRITE_FAILED');
    assert.equal(providers.entries.has('p1'), true);
    assert.equal(gateway.providerSecrets.resolve('providerKeys.p1'), 'sk-p1-old-key');
    assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).providers.some((p) => p.id === 'p1'), true);

    // Secret store write failure must not touch config.
    fake.setFault((op, args) => {
      if (op === 'renameSync' && String(args[1]) === secretFile) return new Error('secret rename denied');
      return null;
    });
    assert.throws(() => providers.update('p1', { apiKey: 'sk-p1-new-key' }), (e) => e.code === 'SECRET_PERSIST_FAILED');
    assert.equal(gateway.providerSecrets.resolve('providerKeys.p1'), 'sk-p1-old-key');
    assert.equal(fs.readFileSync(configFile, 'utf8'), configBefore);

    // setEnabled/setAutoStart persist before changing memory; failure leaves state intact.
    fake.setFault((op, args) => {
      if (op === 'renameSync' && String(args[1]) === configFile) return new Error('config rename denied');
      return null;
    });
    await assert.rejects(() => providers.setAutoStart('p1', true), (e) => e.code === 'PROVIDER_CONFIG_WRITE_FAILED');
    assert.equal(providers.getEntry('p1').config.autoStart, false);
    await assert.rejects(() => providers.setEnabled('p1', false), (e) => e.code === 'PROVIDER_CONFIG_WRITE_FAILED');
    assert.equal(providers.getEntry('p1').config.enabled, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('provider transactions: rollback failure returns explicit partial_failure', () => {
  const dir = tempDir('provider-partial');
  try {
    const gateway = makeGateway(dir);
    const providers = gateway.providers;
    const configFile = providers.configFile;
    const secretFile = gateway.providerSecrets.file;
    providers.create(providerInput('p1', { apiKey: 'sk-p1-old-key' }));
    const fake = makeFs();
    providers._fs = fake.fs;
    gateway.providerSecrets._fs = fake.fs;
    let configFailed = false;
    fake.setFault((op, args) => {
      if (op !== 'renameSync') return null;
      const dest = String(args[1]);
      if (dest === configFile) {
        configFailed = true;
        return new Error('config rename denied');
      }
      if (configFailed && dest === secretFile) return new Error('secret rollback denied');
      return null;
    });
    const err = (() => { try { providers.update('p1', { apiKey: 'sk-p1-new-key' }); return null; } catch (e) { return e; } })();
    assert.ok(err);
    assert.equal(err.code, 'PROVIDER_TRANSACTION_PARTIAL_FAILURE');
    assert.equal(err.partialFailure, true);
    assert.match(err.message, /partial_failure/i);
    assert.ok(Array.isArray(err.rollbackErrors) && err.rollbackErrors.length >= 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('worker state: corrupt file is preserved and blocks writes; write failure rolls back autoStart', () => {
  const dir = tempDir('worker-state');
  try {
    const stateFile = path.join(dir, 'worker-state.json');
    const config = normalizeConfig({
      gateway: { host: '127.0.0.1', port: 0, autoStartWorkers: false },
      security: { apiKeyRef: 'local:gatewayApiKey', adminAuthRef: 'local:adminPassword', localSecretsFile: secretsFile(dir) },
      storage: { workerStateFile: stateFile },
      workers: [{
        id: 'w1', adapter: 'test', command: 'python', args: ['tests/ipc/fixtures/python_worker.py'],
        adminPrefix: '/admin/w1/', autoStart: false,
      }],
    }, ROOT);
    const fake = makeFs();
    const secrets = new ProviderSecrets({ root: dir, file: 'unused.json', fsImpl: fake.fs });
    // Avoid secret resolution in BaseWorker config: no secretRefs.
    fs.writeFileSync(stateFile, JSON.stringify({ version: 1, workers: { w1: { autoStart: false } } }), 'utf8');
    const wm = new WorkerManager(config, { root: ROOT, secretStore: { resolve: () => 'x' }, fsImpl: fake.fs });
    fake.setFault((op, args) => {
      if (op === 'renameSync' && String(args[1]) === stateFile) return new Error('state rename denied');
      return null;
    });
    assert.throws(() => wm.setAutoStart('w1', true), (e) => e.code === 'WORKER_STATE_PERSIST_FAILED');
    assert.equal(wm.get('w1').autoStart, false);
    assert.equal(fs.readFileSync(stateFile, 'utf8').includes('"autoStart":false'), true);

    // Corrupt file: not treated as empty, original preserved, writes refused.
    const corruptText = '{not valid json';
    fs.writeFileSync(stateFile, corruptText, 'utf8');
    const wm2 = new WorkerManager(config, { root: ROOT, secretStore: { resolve: () => 'x' }, fsImpl: makeFs().fs });
    assert.equal(wm2.stateStatus().state, 'unreadable');
    assert.equal(wm2.get('w1').autoStart, false);
    assert.throws(() => wm2.setAutoStart('w1', true), (e) => e.code === 'WORKER_STATE_UNREADABLE');
    assert.equal(fs.readFileSync(stateFile, 'utf8'), corruptText);
    // Wrong shape/type is also corruption, not an empty file.
    const wrongShape = JSON.stringify({ version: 1, workers: { w1: { autoStart: 'yes' } } });
    fs.writeFileSync(stateFile, wrongShape, 'utf8');
    const wm3 = new WorkerManager(config, { root: ROOT, secretStore: { resolve: () => 'x' }, fsImpl: makeFs().fs });
    assert.equal(wm3.stateStatus().state, 'unreadable');
    assert.equal(fs.readFileSync(stateFile, 'utf8'), wrongShape);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('provider config: unreadable file blocks lossy overwrite; invalid records are preserved and reported', () => {
  const dir = tempDir('provider-config');
  try {
    const gateway = makeGateway(dir);
    const configFile = gateway.providers.configFile;
    // Top-level corrupt config: diagnostics visible, mutations refused, bytes preserved.
    fs.writeFileSync(configFile, '{broken provider config', 'utf8');
    const corruptGateway = makeGateway(dir);
    assert.equal(corruptGateway.providers.getDiagnostics().state, 'unreadable');
    assert.equal(corruptGateway.getStatus().configDiagnostics.providerConfig.state, 'unreadable');
    assert.throws(() => corruptGateway.providers.create(providerInput('p1')), (e) => e.code === 'PROVIDER_CONFIG_UNREADABLE');
    assert.equal(fs.readFileSync(configFile, 'utf8'), '{broken provider config');

    // Record-level invalid entries are preserved on later saves and reported.
    const records = {
      version: 1,
      providers: [
        providerInput('good'),
        { id: 'bad-record', preset: 'does-not-exist' },
      ],
    };
    fs.writeFileSync(configFile, JSON.stringify(records, null, 2), 'utf8');
    const gateway2 = makeGateway(dir);
    const diag = gateway2.providers.getDiagnostics();
    assert.equal(diag.state, 'record_errors');
    assert.equal(diag.invalidRecords, 1);
    assert.equal(diag.errors[0].id, 'bad-record');
    gateway2.providers.create(providerInput('second'));
    const saved = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    assert.ok(saved.providers.some((p) => p.id === 'good'));
    assert.ok(saved.providers.some((p) => p.id === 'second'));
    assert.ok(saved.providers.some((p) => p.id === 'bad-record' && p.preset === 'does-not-exist'), 'invalid raw record must be preserved');
    assert.equal(gateway2.providers.getDiagnostics().state, 'record_errors');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('provider delete transaction: rollback failure reports partial failure without pretending deletion succeeded', async () => {
  const dir = tempDir('provider-delete-partial');
  try {
    const gateway = makeGateway(dir);
    const providers = gateway.providers;
    const configFile = providers.configFile;
    const secretFile = gateway.providerSecrets.file;
    providers.create(providerInput('p1', { apiKey: 'sk-p1-delete-key' }));
    const configBefore = fs.readFileSync(configFile, 'utf8');
    const fake = makeFs();
    providers._fs = fake.fs;
    gateway.providerSecrets._fs = fake.fs;
    let configFailed = false;
    fake.setFault((op, args) => {
      if (op !== 'renameSync') return null;
      const dest = String(args[1]);
      if (dest === configFile) {
        configFailed = true;
        return new Error('delete config rename denied');
      }
      if (configFailed && dest === secretFile) return new Error('secret rollback denied');
      return null;
    });
    const err = await providers.remove('p1').catch((e) => e);
    assert.ok(err);
    assert.equal(err.code, 'PROVIDER_TRANSACTION_PARTIAL_FAILURE');
    assert.equal(err.partialFailure, true);
    assert.match(err.message, /partial_failure/);
    assert.ok(Array.isArray(err.rollbackErrors) && err.rollbackErrors.length >= 1);
    assert.equal(providers.entries.has('p1'), true, 'memory entry must not be removed after failed delete');
    assert.equal(providers.getEntry('p1').config.displayName, JSON.parse(configBefore).providers[0].displayName);
    assert.equal(fs.readFileSync(configFile, 'utf8'), configBefore, 'config file stays intact when delete fails');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
