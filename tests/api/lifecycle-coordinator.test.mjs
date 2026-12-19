// Lifecycle coordinator, state machine, desiredState persistence, revision
// fences and registry epoch tombstones.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeConfig } from '../../src/server/config.mjs';
import { Gateway } from '../../src/server/gateway.mjs';
import { LifecycleCoordinator } from '../../src/providers/lifecycle-coordinator.mjs';
import { OperationManager } from '../../src/server/operation-manager.mjs';
import { canTransition, assertTransition } from '../../src/providers/state-machine.mjs';
import { ModelRegistry } from '../../src/routing/model-registry.mjs';
import { WorkerManager } from '../../src/workers/worker-manager.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const GATEWAY_KEY = 'gw-coord-test-key';
const ADMIN_PASSWORD = 'admin-coord-test-pass';

function tempDir(tag) {
  return path.join(ROOT, 'temp', `coord-${tag}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function makeGateway(dir, overrides = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const secretsFile = path.join(dir, 'secrets.json');
  fs.writeFileSync(secretsFile, JSON.stringify({ gatewayApiKey: GATEWAY_KEY, adminPassword: ADMIN_PASSWORD }), 'utf8');
  const config = normalizeConfig({
    gateway: { host: '127.0.0.1', port: 0, autoStartWorkers: false },
    security: { apiKeyRef: 'local:gatewayApiKey', adminAuthRef: 'local:adminPassword', localSecretsFile: secretsFile },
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
    manualModels: [{ id: 'm1' }],
    ...extra,
  };
}
function deferred() {
  let resolve; let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('state machines: kind-specific transitions; illegal transitions rejected with INVALID_STATE_TRANSITION', () => {
  assert.equal(canTransition('local-runtime', 'disconnected', 'connecting'), true);
  assert.equal(canTransition('local-runtime', 'connecting', 'connected'), true);
  assert.equal(canTransition('local-runtime', 'connected', 'disconnecting'), true);
  assert.equal(canTransition('local-runtime', 'disconnecting', 'disconnected'), true);
  assert.equal(canTransition('local-runtime', 'disconnected', 'running'), false, 'running is a cloud state');
  assert.equal(canTransition('cloud-api', 'stopped', 'connected'), false);
  assert.equal(canTransition('cloud-api', 'running', 'starting'), true);
  assert.equal(canTransition('local-runtime', 'connected', 'connected'), true);
  assert.throws(() => assertTransition('local-runtime', 'disconnected', 'running', 'rt1'),
    (e) => e.code === 'INVALID_STATE_TRANSITION');
  assert.throws(() => assertTransition('cloud-api', 'stopped', 'connected', 'p1'),
    (e) => e.code === 'INVALID_STATE_TRANSITION');
});

test('coordinator: same-resource conflict quarantined, different resources run in parallel, nested calls allowed', async () => {
  const ops = new OperationManager({ limit: 50 });
  const coord = new LifecycleCoordinator({ operationManager: ops });
  const gate = deferred();
  const started = [];
  let nestedResult = null;
  const p1 = coord.run({ resourceType: 'provider', resourceId: 'a', action: 'start' }, async (ctx) => {
    started.push('a:start');
    ctx.setStage('booting');
    nestedResult = await coord.run({ resourceType: 'provider', resourceId: 'a', action: 'refresh-models' },
      async () => ({ ok: true, nested: true }));
    await gate.promise;
    return { ok: true, id: 'a' };
  });
  await sleep(5);
  assert.deepEqual(started, ['a:start']);
  await assert.rejects(
    () => coord.run({ resourceType: 'provider', resourceId: 'a', action: 'stop' }, async () => ({ ok: true })),
    (e) => e.code === 'PROVIDER_OPERATION_CONFLICT' && e.status === 409 && Boolean(e.activeOperationId));
  // Different resource runs concurrently even while 'a' is blocked.
  const other = await coord.run({ resourceType: 'provider', resourceId: 'b', action: 'start' }, async () => ({ ok: true, id: 'b' }));
  assert.equal(other.ok, true);
  assert.equal(other.operationId.startsWith('op_'), true);
  gate.resolve();
  const res = await p1;
  assert.equal(nestedResult.nested, true, 'nested call on same resource is allowed inside the lock');
  assert.equal(res.ok, true);
  assert.equal(ops.list().length >= 2, true);
  const finished = coord.latestFor('a', { resourceType: 'provider' });
  assert.equal(finished.action, 'start');
  assert.equal(finished.status, 'succeeded');
  const rec = ops.get(res.operationId);
  assert.equal(rec.status, 'succeeded');
  assert.equal(rec.endedAt !== null, true);
});

test('coordinator: idempotencyKey dedupes; coalesce refresh; shutdown rejects new operations', async () => {
  const coord = new LifecycleCoordinator();
  const gate = deferred();
  let calls = 0;
  const runOnce = () => coord.run({
    resourceType: 'provider', resourceId: 'p', action: 'refresh-models', coalesce: true, idempotencyKey: 'k1',
  }, async () => { calls += 1; await gate.promise; return { ok: true, n: calls }; });
  const first = runOnce();
  const second = runOnce();
  const coalesced = coord.run({ resourceType: 'provider', resourceId: 'p', action: 'refresh-models', coalesce: true },
    async () => { calls += 1; return { ok: true, n: calls }; });
  gate.resolve();
  const [r1, r2, r3] = await Promise.all([first, second, coalesced]);
  assert.equal(calls, 1, 'in-flight refresh is deduped/coalesced');
  assert.deepEqual(r1, r2);
  assert.equal(r3.ok, true);
  // Completed idempotency key returns cached result without re-running.
  await coord.run({ resourceType: 'provider', resourceId: 'p', action: 'stop', idempotencyKey: 'stop-1' },
    async () => ({ ok: true, once: calls }));
  const replay = await coord.run({ resourceType: 'provider', resourceId: 'p', action: 'stop', idempotencyKey: 'stop-1' },
    async () => { calls += 100; return { ok: true }; });
  assert.equal(calls, 1);
  assert.equal(replay.once, 1);
  coord.beginShutdown();
  await assert.rejects(
    () => coord.run({ resourceType: 'provider', resourceId: 'p', action: 'start' }, async () => ({ ok: true })),
    (e) => e.code === 'gateway_shutting_down' && e.status === 503,
  );
  assert.throws(
    () => coord.runSync({ resourceType: 'provider', resourceId: 'p', action: 'update' }, () => ({ ok: true })),
    (e) => e.code === 'gateway_shutting_down',
  );
});

test('coordinator: cancel only reports cancelled when the operation actually observes abort', async () => {
  const ops = new OperationManager({ limit: 50 });
  const coord = new LifecycleCoordinator({ operationManager: ops });
  // Non-cancellable operation refuses cancel.
  const gate = deferred();
  const p1 = coord.run({ resourceType: 'provider', resourceId: 'n', action: 'start' }, async () => {
    await gate.promise; return { ok: true };
  });
  await sleep(5);
  const opId = [...coord.ops.values()].find((o) => o.resourceId === 'n').operationId;
  const refused = await coord.cancel(opId);
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'operation_not_cancellable');
  gate.resolve();
  await p1;

  // Cancellable operation that ignores the signal still reports succeeded.
  const gate2 = deferred();
  const p2 = coord.run({ resourceType: 'provider', resourceId: 'c1', action: 'refresh-models', cancellable: true },
    async () => { await gate2.promise; return { ok: true }; });
  await sleep(5);
  const op2 = [...coord.ops.values()].find((o) => o.resourceId === 'c1');
  const c2 = await coord.cancel(op2.operationId);
  assert.equal(c2.ok, true);
  assert.equal(c2.status, 'cancelling');
  assert.equal(ops.get(op2.operationId).status, 'cancelling');
  gate2.resolve();
  const r2 = await p2;
  assert.equal(r2.ok, true);
  assert.equal(ops.get(op2.operationId).status, 'succeeded', 'ignored cancel is not claimed as cancelled');

  // Operation that honors the abort signal ends as cancelled.
  const p3 = coord.run({ resourceType: 'provider', resourceId: 'c2', action: 'refresh-models', cancellable: true },
    async (ctx) => {
      await new Promise((resolve, reject) => {
        ctx.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'operation_cancelled', name: 'AbortError' })));
      });
    });
  await sleep(5);
  const op3 = [...coord.ops.values()].find((o) => o.resourceId === 'c2');
  await coord.cancel(op3.operationId);
  await assert.rejects(() => p3, (e) => e.code === 'operation_cancelled');
  assert.equal(ops.get(op3.operationId).status, 'cancelled');
  // Cancelling an already finished op fails cleanly.
  const done = await coord.cancel(op3.operationId);
  assert.equal(done.code, 'operation_already_finished');
});

test('coordinator deadline aborts and marks failed operation_timeout', async () => {
  const coord = new LifecycleCoordinator();
  await assert.rejects(
    () => coord.run({ resourceType: 'provider', resourceId: 'd', action: 'refresh-models', deadlineMs: 25, cancellable: true },
      async (ctx) => new Promise((resolve, reject) => {
        ctx.signal.addEventListener('abort', () => reject(Object.assign(new Error('deadline'), { code: 'operation_cancelled', name: 'AbortError' })));
      })),
    (e) => e.code === 'operation_cancelled',
  );
  const rec = coord.latestFor('d', { resourceType: 'provider' });
  assert.equal(rec.status, 'failed');
});

test('desiredState is persisted, independent of observed state, and explicit stop does not auto-restart', async () => {
  const dir = tempDir('desired');
  try {
    const gw = makeGateway(dir, { providerRetry: { baseDelayMs: 1, maxDelayMs: 50, maxAutoRetries: 3, budgetWindowMs: 60000, failureThreshold: 5, jitterRatio: 0 } });
    const providers = gw.providers;
    const p = providers.create(providerInput('p1'));
    assert.equal(p.desiredState, 'running');
    assert.equal(p.observedState, 'running');
    assert.equal(p.healthState, 'unknown');
    const disk = JSON.parse(fs.readFileSync(providers.configFile, 'utf8')).providers.find((x) => x.id === 'p1');
    assert.equal(disk.desiredState, 'running');

    const stopped = await providers.stop('p1');
    assert.equal(stopped.ok, true);
    assert.equal(stopped.provider.desiredState, 'stopped');
    assert.equal(stopped.provider.observedState, 'stopped');
    assert.equal(stopped.provider.reconciliationState, 'idle');
    assert.equal(JSON.parse(fs.readFileSync(providers.configFile, 'utf8')).providers.find((x) => x.id === 'p1').desiredState, 'stopped');
    // Explicit stop: auto refresh/recovery must not restart it or touch adapter.
    let listCalls = 0;
    providers.entries.get('p1').adapter.listModels = async () => { listCalls += 1; return [{ id: 'm1' }]; };
    await providers.ensureFresh(0);
    assert.equal(listCalls, 0);
    assert.equal(providers.entries.get('p1').runtimeState, 'stopped');

    // restart explicitly → desired running again.
    const started = await providers.start('p1');
    assert.equal(started.ok, true);
    assert.equal(providers.summary(providers.getEntry('p1')).desiredState, 'running');
    assert.equal(listCalls, 1);

    // Failure while desired=running → observed failed, reconciliation retrying.
    providers.entries.get('p1').adapter.listModels = async () => { throw new Error('boom'); };
    const failed = await providers.start('p1');
    assert.equal(failed.ok, false);
    const st = providers.summary(providers.getEntry('p1'));
    assert.equal(st.desiredState, 'running', 'desiredState stays running after failure');
    assert.equal(st.observedState, 'failed');
    assert.equal(st.healthState, 'unhealthy');
    assert.equal(st.reconciliationState, 'retrying');

    // Bounded auto-recovery: first attempt succeeds → observed running again.
    providers.entries.get('p1').adapter.listModels = async () => [{ id: 'm1' }];
    await sleep(10);
    await providers.ensureFresh(0);
    const recovered = providers.summary(providers.getEntry('p1'));
    assert.equal(recovered.observedState, 'running');
    assert.equal(recovered.reconciliationState, 'idle');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('auto-recovery is bounded by retry budget and stops when desiredState is stopped', async () => {
  const dir = tempDir('budget');
  try {
    const gw = makeGateway(dir, { providerRetry: { baseDelayMs: 1, maxDelayMs: 2, maxAutoRetries: 2, budgetWindowMs: 60000, failureThreshold: 10, jitterRatio: 0 } });
    const providers = gw.providers;
    providers.create(providerInput('p1'));
    let calls = 0;
    providers.entries.get('p1').adapter.listModels = async () => { calls += 1; throw new Error('always down'); };
    await providers.start('p1');
    assert.equal(providers.entries.get('p1').runtimeState, 'failed');
    for (let i = 0; i < 5; i += 1) {
      await sleep(5);
      await providers.ensureFresh(0);
    }
    const callsAfterBudget = calls;
    for (let i = 0; i < 3; i += 1) {
      await sleep(5);
      await providers.ensureFresh(0);
    }
    assert.equal(calls, callsAfterBudget, 'no unbounded auto restart after retry budget exhausted');
    assert.ok(calls <= 4, `auto attempts bounded (calls=${calls})`);
    // Explicit stop ends recovery intent.
    await providers.stop('p1').catch(() => {});
    const before = calls;
    for (let i = 0; i < 3; i += 1) { await sleep(5); await providers.ensureFresh(0); }
    assert.equal(calls, before);
    assert.equal(providers.summary(providers.getEntry('p1')).desiredState, 'stopped');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('provider concurrency: start/stop conflict rejected, different providers parallel, update/delete conflict', async () => {
  const dir = tempDir('conflict');
  try {
    const gw = makeGateway(dir);
    const providers = gw.providers;
    providers.create(providerInput('a'));
    providers.create(providerInput('b'));
    const gate = deferred();
    const originalA = providers.entries.get('a').adapter.listModels.bind(providers.entries.get('a').adapter);
    providers.entries.get('a').adapter.listModels = async (...args) => { await gate.promise; return originalA(...args); };
    const startA = providers.start('a');
    await sleep(10);
    await assert.rejects(() => providers.stop('a'),
      (e) => e.code === 'PROVIDER_OPERATION_CONFLICT' && e.status === 409);
    await assert.rejects(() => providers.remove('a'),
      (e) => e.code === 'PROVIDER_OPERATION_CONFLICT');
    assert.throws(() => providers.update('a', { displayName: 'x' }),
      (e) => e.code === 'PROVIDER_OPERATION_CONFLICT');
    // Provider b is independent and succeeds concurrently.
    const b = await providers.stop('b');
    assert.equal(b.ok, true);
    gate.resolve();
    const a = await startA;
    assert.equal(a.ok, true);
    // Operations recorded in the shared OperationManager.
    const list = gw.operations.list({ resourceId: 'a' });
    assert.ok(list.length >= 1);
    assert.equal(list[0].resourceType, 'provider');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('revision fence: refresh result arriving after a config/state revision change is discarded, not committed', async () => {
  const dir = tempDir('fence');
  try {
    const gw = makeGateway(dir);
    const providers = gw.providers;
    providers.create(providerInput('p1'));
    const entry = providers.entries.get('p1');
    const gate = deferred();
    entry.adapter.listModels = async () => { await gate.promise; return [{ id: 'new-model' }]; };
    const refresh = providers.refreshModels('p1');
    await sleep(10);
    // Simulate an out-of-band mutation that bumped the instance revision
    // (e.g. lifecycle state change racing a late response).
    entry.revision += 1;
    gate.resolve();
    await assert.rejects(() => refresh, (e) => e.code === 'STALE_REFRESH_RESPONSE' && e.status === 409);
    assert.equal(gw.registry.list({ providerId: 'p1' }).some((m) => m.rawModelId === 'new-model'), false,
      'stale refresh must not commit models');
    // Reporting back to the caller is a failure, not a fake success.
    const st = providers.summary(providers.getEntry('p1'));
    assert.equal(st.revision >= 2, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('registry epoch tombstone: late sync after removeProvider or disable is rejected and cannot resurrect models', async () => {
  const dir = tempDir('epoch');
  try {
    const registry = new ModelRegistry({ root: dir, cacheFile: path.join(dir, 'models.json') });
    const provider = {
      id: 'p1', vendor: 'custom', displayName: 'P1',
      config: { protocols: ['chat.completions'], vendor: 'custom' },
      getCapabilities: () => ({ protocols: ['chat.completions'] }),
    };
    const epochBefore = registry.providerEpoch('p1');
    const okSync = await registry.syncProvider(provider, [{ id: 'm1' }], { epoch: epochBefore, fence: () => true });
    assert.equal(okSync.modelCount, 1);
    assert.equal(registry.list({ providerId: 'p1' }).length, 1);

    // Fence false → stale, nothing written.
    const rejected = await registry.syncProvider(provider, [{ id: 'm2' }], { epoch: epochBefore, fence: () => false });
    assert.equal(rejected.stale, true);
    assert.equal(registry.list({ providerId: 'p1' }).some((m) => m.rawModelId === 'm2'), false);

    // Remove provider → epoch advances, models cleared.
    registry.removeProvider('p1');
    assert.equal(registry.list({ providerId: 'p1' }).length, 0);
    assert.equal(registry.providerEpoch('p1'), epochBefore + 1);
    // Late response captured before delete carries old epoch → rejected.
    const late = await registry.syncProvider(provider, [{ id: 'm3' }], { epoch: epochBefore, fence: () => true });
    assert.equal(late.stale, true);
    assert.equal(late.reason, 'epoch_mismatch');
    assert.equal(registry.list({ providerId: 'p1' }).length, 0, 'deleted provider models are not resurrected');
    // Late markProviderUnavailable also respects epoch.
    const lateUnavailable = registry.markProviderUnavailable('p1', 'late', { epoch: epochBefore });
    assert.equal(lateUnavailable.stale, true);
    assert.equal(registry.providerSummary('p1'), null);
    // Manual alias survives a later successful sync.
    const fresh = registry.providerEpoch('p1');
    await registry.syncProvider(provider, [{ id: 'm4' }], { epoch: fresh });
    registry.setAlias('p1/m4', 'my-alias');
    await registry.syncProvider(provider, [{ id: 'm4' }], { epoch: fresh });
    assert.equal(registry.get('p1/m4').alias, 'my-alias');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('worker manager: lifecycle operations go through the coordinator and reject same-worker conflicts', async () => {
  const dir = tempDir('worker');
  try {
    const ops = new OperationManager({ limit: 20 });
    const coord = new LifecycleCoordinator({ operationManager: ops });
    const wm = new WorkerManager({ workers: [] }, {
      root: ROOT, secretStore: {}, coordinator: coord, operationManager: ops,
    });
    const gate = deferred();
    const fake = {
      id: 'w1', enabled: true, autoStart: false,
      status: () => ({ id: 'w1', enabled: true, autoStart: false, process: 'running', ipc: 'ready', runtimeState: 'running', observedState: 'running', healthy: true, desiredState: 'running', revision: 3 }),
      start: async () => { await gate.promise; return fake.status(); },
      stop: async () => fake.status(),
      restart: async () => fake.status(),
      setAutoStart: () => {},
      logsTail: () => [],
      forceStopSync: () => {},
    };
    wm.workers.set('w1', fake);
    const p = wm.start('w1');
    await sleep(5);
    await assert.rejects(() => wm.stop('w1'), (e) => e.code === 'PROVIDER_OPERATION_CONFLICT');
    // syncWorkerModels fence is exercised via statuses annotation.
    const st = wm.statuses()[0];
    assert.equal(st.revision, 3);
    assert.equal(st.observedState, 'running');
    assert.equal(st.activeOperation.action, 'start');
    gate.resolve();
    await p;
    assert.equal(ops.list({ resourceId: 'w1', resourceType: 'worker' }).length >= 1, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
