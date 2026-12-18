import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeConfig } from '../../src/server/config.mjs';
import { SecretStore } from '../../src/security/secret-store.mjs';
import { AdminAuth } from '../../src/security/admin-auth.mjs';
import { redactHeaders, redactObject, redactString } from '../../src/security/redaction.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const TEMP = path.join(ROOT, 'temp', `security-test-${process.pid}-${Date.now()}`);

test('security: config enforces loopback host, unique worker ids/prefixes and stdio transport', () => {
  const defaults = normalizeConfig({}, ROOT);
  assert.equal(defaults.gateway.port, 18787);
  assert.equal(defaults.gateway.autoStartWorkers, false);
  assert.equal(defaults.storage.workerStateFile, 'data/worker-state.json');
  assert.throws(() => normalizeConfig({ gateway: { host: '0.0.0.0', port: 18787 } }, ROOT), /loopback/);
  assert.throws(() => normalizeConfig({
    gateway: { host: '127.0.0.1', port: 18787 },
    workers: [
      { id: 'a', command: 'python' },
      { id: 'a', command: 'python' },
    ],
  }, ROOT), /duplicate worker id/);
  assert.throws(() => normalizeConfig({
    gateway: { host: '127.0.0.1', port: 18787 },
    workers: [
      { id: 'a', command: 'python', adminPrefix: '/admin/x/' },
      { id: 'b', command: 'python', adminPrefix: '/admin/x/' },
    ],
  }, ROOT), /duplicate adminPrefix/);
  assert.throws(() => normalizeConfig({
    gateway: { host: '127.0.0.1', port: 18787 },
    workers: [{ id: 'a', command: 'python', adminPrefix: '/admin/a' }],
  }, ROOT), /adminPrefix/);
  assert.throws(() => normalizeConfig({
    gateway: { host: '127.0.0.1', port: 18787 },
    workers: [{ id: 'a', command: 'python', transport: 'tcp' }],
  }, ROOT), /stdio/);
  assert.throws(() => normalizeConfig({ gateway: { host: '127.0.0.1', port: 70000 } }, ROOT), /gateway.port/);
});

test('security: secret store resolves env/local/file refs and rejects missing values', () => {
  fs.mkdirSync(TEMP, { recursive: true });
  const localFile = path.join(TEMP, 'secrets.json');
  fs.writeFileSync(localFile, JSON.stringify({ a: { b: 'local-value' }, plain: 'p' }), 'utf8');
  const fileRef = path.join(TEMP, 'ref.json');
  fs.writeFileSync(fileRef, JSON.stringify({ nested: { key: 'file-value' } }), 'utf8');
  process.env.AIGW_SECURITY_TEST_ENV = 'env-value';
  const store = new SecretStore({ root: ROOT, localSecretsFile: localFile });
  try {
    assert.equal(store.resolve('env:AIGW_SECURITY_TEST_ENV'), 'env-value');
    assert.equal(store.resolve('local:a.b'), 'local-value');
    assert.equal(store.resolve(`file:${fileRef}#nested.key`), 'file-value');
    assert.equal(store.resolve('env:AIGW_MISSING_SECRET_XYZ', { required: false }), null);
    assert.throws(() => store.resolve('env:AIGW_MISSING_SECRET_XYZ'), (err) => err.code === 'SECRET_MISSING');
    assert.throws(() => store.resolve('local:a.nope'), (err) => err.code === 'SECRET_MISSING');
    assert.throws(() => store.resolve('weird:ref'), (err) => err.code === 'SECRET_REF_UNSUPPORTED');
  } finally {
    delete process.env.AIGW_SECURITY_TEST_ENV;
    fs.rmSync(TEMP, { recursive: true, force: true });
  }
});

test('security: admin auth uses separate session tokens and cookie flags', () => {
  const auth = new AdminAuth({ password: 'admin-secret', sessionTtlMs: 60000 });
  assert.equal(auth.login('wrong'), null);
  const token = auth.login('admin-secret');
  assert.ok(token && token.length > 20);
  const req = { headers: { cookie: `foo=bar; aigw_admin_session=${encodeURIComponent(token)}` } };
  assert.equal(auth.verify(req).ok, true);
  assert.match(auth.cookieHeader(token), /HttpOnly/);
  assert.match(auth.cookieHeader(token), /SameSite=Strict/);
  assert.match(auth.cookieHeader(token), /Path=\//);
  auth.logout(token);
  assert.equal(auth.verify(req).ok, false);
});

test('security: redaction removes authorization/bearer/api keys/passwords from strings and objects', () => {
  const s = redactString('Authorization: Bearer abcdefghijklmnop password=supersecret sk-1234567890abcdef');
  assert.doesNotMatch(s, /abcdefghijklmnop/);
  assert.doesNotMatch(s, /supersecret/);
  assert.doesNotMatch(s, /sk-1234567890abcdef/);
  assert.match(s, /\[REDACTED\]/);
  const h = redactHeaders({ authorization: 'Bearer xyzxyzxyz', 'x-panel-token': 'tok', cookie: 'a=b', 'content-type': 'application/json' });
  assert.equal(h.authorization, '[REDACTED]');
  assert.equal(h['x-panel-token'], '[REDACTED]');
  assert.equal(h.cookie, '[REDACTED]');
  assert.equal(h['content-type'], 'application/json');
  const o = redactObject({ apiKey: 'secret', nested: { refresh_token: 'r', ok: 'Bearer zzzzzzzz' } });
  assert.equal(o.apiKey, '[REDACTED]');
  assert.equal(o.nested.refresh_token, '[REDACTED]');
  assert.match(o.nested.ok, /\[REDACTED\]/);
});
