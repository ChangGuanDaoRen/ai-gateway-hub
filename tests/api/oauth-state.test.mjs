import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeConfig } from '../../src/server/config.mjs';
import { Gateway } from '../../src/server/gateway.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const TEMP = path.join(ROOT, 'temp', `oauth-state-${process.pid}-${Date.now()}`);

function makeGateway() {
  const dir = path.join(TEMP, String(Math.random()).slice(2));
  fs.mkdirSync(dir, { recursive: true });
  const secretsFile = path.join(dir, 'secrets.json');
  fs.writeFileSync(secretsFile, JSON.stringify({
    gatewayApiKey: 'gw-oauth-test-key', adminPassword: 'admin', workerKeys: {},
  }), 'utf8');
  const config = normalizeConfig({
    gateway: { host: '127.0.0.1', port: 0, autoStartWorkers: false },
    security: { apiKeyRef: 'local:gatewayApiKey', adminAuthRef: 'local:adminPassword', localSecretsFile: secretsFile },
    storage: {
      modelCacheFile: path.join(dir, 'models.json'), providersFile: path.join(dir, 'providers.json'),
      providerSecretsFile: path.join(dir, 'provider-secrets.json'), workerStateFile: path.join(dir, 'worker-state.json'),
    },
    workers: [],
  }, ROOT);
  return new Gateway(config, { root: ROOT });
}

test('oauth: Trae states are isolated, single-use, and distinguish expired/reused callbacks', async () => {
  const gateway = makeGateway();
  try {
    gateway.rememberTraeOAuth('state-a', 'token-a', { ttlMs: 1000 });
    gateway.rememberTraeOAuth('state-b', 'token-b', { ttlMs: 1000 });
    const a = gateway.consumeTraeOAuthResult('?state=state-a');
    assert.equal(a.ok, true);
    assert.equal(a.entry.panelToken, 'token-a');
    const reused = gateway.consumeTraeOAuthResult('?state=state-a');
    assert.equal(reused.ok, false);
    assert.equal(reused.code, 'oauth_callback_reused');
    const b = gateway.consumeTraeOAuthResult('?login_trace_id=state-b');
    assert.equal(b.ok, true);
    assert.equal(b.entry.panelToken, 'token-b');
    const unknown = gateway.consumeTraeOAuthResult('?state=missing');
    assert.equal(unknown.ok, false);
    assert.equal(unknown.code, 'oauth_state_unknown');
    gateway.rememberTraeOAuth('state-exp', 'token-exp', { ttlMs: 15 });
    await new Promise((r) => setTimeout(r, 35));
    const expired = gateway.consumeTraeOAuthResult('?state=state-exp');
    assert.equal(expired.ok, false);
    assert.equal(expired.code, 'oauth_state_expired');
  } finally {
    fs.rmSync(TEMP, { recursive: true, force: true });
  }
});

test('oauth: provider-specific callback artifacts route by captured state/ticket and reject reuse', () => {
  const gateway = makeGateway();
  try {
    const startBody = JSON.stringify({
      ok: true,
      session_id: 'sess-codearts-1',
      auth_url: 'https://auth.example/authorize?ticket_id=ticket-1&state=ca-state-1',
    });
    const count = gateway.rememberOAuthResponse('codearts', startBody);
    assert.ok(count >= 2);
    const resolved = gateway.resolveOAuthCallbackTarget('?secret=abc&redirect=https%3A%2F%2Fportal.example%2F%3Fticket_id%3Dticket-1');
    assert.equal(resolved.ok, true);
    assert.equal(resolved.workerId, 'codearts');
    const reused = gateway.resolveOAuthCallbackTarget('?ticket_id=ticket-1');
    assert.equal(reused.ok, false);
    assert.equal(reused.code, 'oauth_callback_reused');

    gateway.rememberOAuthResponse('workbuddy', JSON.stringify({ state: 'wb-state-2', auth_url: 'https://x.test/a?state=wb-state-2' }));
    const wb = gateway.resolveOAuthCallbackTarget('?state=wb-state-2');
    assert.equal(wb.ok, true);
    assert.equal(wb.workerId, 'workbuddy');
    const unmapped = gateway.resolveOAuthCallbackTarget('?code=unknown-code');
    assert.equal(unmapped.ok, true);
    assert.equal(unmapped.workerId, null);
  } finally {
    fs.rmSync(TEMP, { recursive: true, force: true });
  }
});

test('oauth: public callback paths are not intercepted by admin session middleware', async () => {
  const gateway = makeGateway();
  await gateway.start();
  try {
    for (const p of ['/oauth/workbuddy/callback', '/oauth/codearts/callback', '/oauth/callback', '/auth/callback', '/oauth/trae/authorize?state=unknown']) {
      const res = await fetch(`${gateway.url}${p}`, { redirect: 'manual' });
      assert.notEqual(res.status, 302, `${p} must not redirect to login`);
      assert.notEqual(res.status, 401, `${p} must not require admin session`);
    }
  } finally {
    await gateway.stop();
    fs.rmSync(TEMP, { recursive: true, force: true });
  }
});
