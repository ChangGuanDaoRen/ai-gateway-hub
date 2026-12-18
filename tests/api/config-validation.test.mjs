import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeConfig } from '../../src/server/config.mjs';
import { normalizeProviderConfig } from '../../src/providers/provider-config.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');

test('config validation: strict JSON booleans and bounded finite numbers', () => {
  // valid defaults
  const defaults = normalizeConfig({}, ROOT);
  assert.equal(defaults.gateway.port, 18787);
  assert.equal(defaults.gateway.autoStartWorkers, false);
  assert.equal(defaults.gateway.shutdownDrainTimeoutMs, 10000);

  for (const bad of ['false', 0, 1, null]) {
    assert.throws(() => normalizeConfig({ gateway: { autoStartWorkers: bad } }, ROOT), /boolean/);
  }
  for (const bad of ['false', 'true', 0, 1]) {
    assert.throws(() => normalizeConfig({ workers: [{ id: 'w', command: 'python', enabled: bad }] }, ROOT), /boolean/);
    assert.throws(() => normalizeConfig({ workers: [{ id: 'w', command: 'python', autoStart: bad }] }, ROOT), /boolean/);
  }
  assert.throws(() => normalizeConfig({ gateway: { host: '0.0.0.0' } }, ROOT), /loopback/);
  assert.throws(() => normalizeConfig({ gateway: { host: 123 } }, ROOT), /gateway\.host/);
  for (const bad of ['18787', NaN, Infinity, -1, 70000, 1.5, true]) {
    assert.throws(() => normalizeConfig({ gateway: { port: bad } }, ROOT), /gateway\.port/);
  }
  for (const key of ['maxRequestBodyBytes', 'maxLogLines', 'modelCacheTtlMs', 'maxFrameBytes', 'maxAdminHtmlBytes']) {
    for (const bad of ['100', NaN, Infinity, -5, 0, true]) {
      assert.throws(() => normalizeConfig({ limits: { [key]: bad } }, ROOT), new RegExp(`limits\\.${key}`));
    }
  }
  assert.throws(() => normalizeConfig({ gateway: { shutdownDrainTimeoutMs: '100' } }, ROOT), /shutdownDrainTimeoutMs/);
  assert.throws(() => normalizeConfig({ workers: [{ id: 'w', command: 'python', restartPolicy: { enabled: 'true' } }] }, ROOT), /boolean/);
  assert.throws(() => normalizeConfig({ workers: [{ id: 'w', command: 'python', restartPolicy: { maxRestarts: 0 } }] }, ROOT), /maxRestarts/);
});

test('config validation: provider booleans, timeout and hosting fields are strict', () => {
  const base = { id: 'p', preset: 'custom-openai', baseUrl: 'https://example.com/v1', auth: { type: 'none' } };
  assert.equal(normalizeProviderConfig(base).enabled, true);
  assert.equal(normalizeProviderConfig({ ...base, enabled: false, autoStart: true }).autoStart, true);
  for (const val of ['false', 'true', 0, 1, null]) {
    assert.throws(() => normalizeProviderConfig({ ...base, enabled: val }), (e) => e.code === 'PROVIDER_CONFIG_INVALID');
    assert.throws(() => normalizeProviderConfig({ ...base, autoStart: val }), (e) => e.code === 'PROVIDER_CONFIG_INVALID');
  }
  for (const bad of ['1000', NaN, Infinity, -1, 999, 600001]) {
    assert.throws(() => normalizeProviderConfig({ ...base, timeoutMs: bad }), (e) => e.code === 'PROVIDER_CONFIG_INVALID');
    assert.throws(() => normalizeProviderConfig({ ...base, streamIdleTimeoutMs: bad }), (e) => e.code === 'PROVIDER_CONFIG_INVALID');
  }
  const runtime = {
    id: 'rt', preset: 'ollama', baseUrl: 'http://127.0.0.1:11434', auth: { type: 'none' },
    hosting: { enabled: true, command: 'ollama', args: ['serve'], readyTimeoutMs: 1000, stopTimeoutMs: 500 },
  };
  assert.equal(normalizeProviderConfig(runtime).hosting.enabled, true);
  for (const bad of ['true', 1, null]) {
    assert.throws(() => normalizeProviderConfig({ ...runtime, hosting: { ...runtime.hosting, enabled: bad } }), (e) => e.code === 'PROVIDER_CONFIG_INVALID');
  }
  for (const bad of ['1000', NaN, Infinity, 999, 600001]) {
    assert.throws(() => normalizeProviderConfig({ ...runtime, hosting: { ...runtime.hosting, readyTimeoutMs: bad } }), (e) => e.code === 'PROVIDER_CONFIG_INVALID');
  }
  for (const bad of ['500', NaN, Infinity, 499, 60001]) {
    assert.throws(() => normalizeProviderConfig({ ...runtime, hosting: { ...runtime.hosting, stopTimeoutMs: bad } }), (e) => e.code === 'PROVIDER_CONFIG_INVALID');
  }
  // Cloud providers cannot use process hosting.
  assert.throws(() => normalizeProviderConfig({ ...base, hosting: { enabled: true, command: 'x' } }), (e) => e.code === 'PROVIDER_CONFIG_INVALID');
  // Plaintext sensitive hosting env is rejected; references are accepted.
  assert.throws(() => normalizeProviderConfig({ ...runtime, hosting: { ...runtime.hosting, env: { API_KEY: 'plain' } } }), (e) => e.code === 'PLAINTEXT_SECRET_FORBIDDEN');
  assert.equal(normalizeProviderConfig({ ...runtime, hosting: { ...runtime.hosting, envRefs: { API_KEY: 'vault:providerKeys.rt' } } }).hosting.envRefs.API_KEY, 'vault:providerKeys.rt');
});
