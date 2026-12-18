import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { AdminAuth } from '../../src/security/admin-auth.mjs';
import { normalizeConfig } from '../../src/server/config.mjs';
import { Gateway } from '../../src/server/gateway.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const TEMP = path.join(ROOT, 'temp', `auth-test-${process.pid}-${Date.now()}`);
after(() => { try { fs.rmSync(TEMP, { recursive: true, force: true }); } catch {} });

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

test('auth: init-local first install sets adminPassword=admin while keeping generated API/worker keys random', async () => {
  const tempRoot = path.join(TEMP, 'init-root');
  fs.mkdirSync(path.join(tempRoot, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(tempRoot, 'config'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'scripts', 'init-local.mjs'), path.join(tempRoot, 'scripts', 'init-local.mjs'));
  fs.copyFileSync(path.join(ROOT, 'config', 'gateway.example.json'), path.join(tempRoot, 'config', 'gateway.example.json'));
  execFileSync(process.execPath, [path.join(tempRoot, 'scripts', 'init-local.mjs')], {
    cwd: tempRoot, encoding: 'utf8', timeout: 15000,
  });
  const secretFile = path.join(tempRoot, 'data', 'secrets.json');
  const secrets = JSON.parse(fs.readFileSync(secretFile, 'utf8'));
  assert.equal(secrets.adminPassword, 'admin');
  assert.equal(typeof secrets.gatewayApiKey, 'string');
  assert.ok(secrets.gatewayApiKey.length > 20);
  assert.notEqual(secrets.gatewayApiKey, 'admin');
  for (const id of ['workbuddy', 'qoder', 'trae', 'codearts']) {
    assert.equal(typeof secrets.workerKeys[id], 'string');
    assert.ok(secrets.workerKeys[id].length > 20);
    assert.notEqual(secrets.workerKeys[id], secrets.adminPassword);
  }
  // Second run is idempotent and does not overwrite the secret file.
  execFileSync(process.execPath, [path.join(tempRoot, 'scripts', 'init-local.mjs')], {
    cwd: tempRoot, encoding: 'utf8', timeout: 15000,
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(secretFile, 'utf8')), secrets);

  // Default password admin can log in to the generated Gateway config.
  const rawConfig = JSON.parse(fs.readFileSync(path.join(tempRoot, 'config', 'gateway.json'), 'utf8'));
  rawConfig.gateway.port = 0;
  rawConfig.gateway.autoStartWorkers = false;
  const gateway = new Gateway(normalizeConfig(rawConfig, tempRoot), { root: tempRoot });
  await gateway.start();
  try {
    const bad = await fetch(`${gateway.url}/api/gateway/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'wrong' }),
    });
    assert.equal(bad.status, 401);
    const ok = await fetch(`${gateway.url}/api/gateway/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'admin' }),
    });
    assert.equal(ok.status, 200);
    const cookie = ok.headers.get('set-cookie').split(';')[0];
    assert.match(ok.headers.get('set-cookie'), /HttpOnly/);
    assert.match(ok.headers.get('set-cookie'), /SameSite=Strict/);
    const status = await fetch(`${gateway.url}/api/gateway/status`, { headers: { cookie } });
    assert.equal(status.status, 200);
  } finally {
    await gateway.stop();
  }
});

test('auth: progressive login rate limiting auto-unlocks and never locks permanently', async () => {
  const auth = new AdminAuth({
    password: 'admin',
    loginRateLimit: { freeFailures: 2, baseDelayMs: 25, maxDelayMs: 80, failureWindowMs: 5000 },
  });
  let res = auth.loginWithRateLimit('wrong', '127.0.0.1');
  assert.equal(res.ok, false);
  assert.equal(res.rateLimited, false);
  res = auth.loginWithRateLimit('wrong', '127.0.0.1'); // 2nd failure (free)
  assert.equal(res.rateLimited, false);
  res = auth.loginWithRateLimit('wrong', '127.0.0.1'); // 3rd failure triggers delay
  assert.equal(res.rateLimited, false);
  assert.ok(res.retryAfterMs > 0);
  res = auth.loginWithRateLimit('admin', '127.0.0.1');
  assert.equal(res.ok, false);
  assert.equal(res.rateLimited, true);
  assert.ok(res.retryAfterMs > 0 && res.retryAfterMs <= 80);
  const d1 = res.retryAfterMs;
  await sleep(d1 + 10);
  res = auth.loginWithRateLimit('wrong', '127.0.0.1');
  assert.equal(res.rateLimited, false);
  assert.ok(res.retryAfterMs > 0);
  const d2 = res.retryAfterMs;
  assert.ok(d2 > d1, `delay should grow: ${d1} -> ${d2}`);
  // A different source is isolated.
  assert.equal(auth.loginWithRateLimit('admin', '10.0.0.2').ok, true);
  // Repeated failures cap at maxDelayMs, never permanent.
  let last = d2;
  for (let i = 0; i < 8; i += 1) {
    await sleep(last + 5);
    res = auth.loginWithRateLimit('wrong', '127.0.0.1');
    if (res.rateLimited) break;
    last = res.retryAfterMs || last;
  }
  assert.ok(last <= 80, `delay must be capped at maxDelayMs: ${last}`);
  // Wait until the last lock expires; correct password still works.
  for (let i = 0; i < 12; i += 1) {
    const gate = auth.checkLoginRateLimit('127.0.0.1');
    if (gate.allowed) break;
    await sleep(Math.min(100, gate.retryAfterMs + 5));
  }
  res = auth.loginWithRateLimit('admin', '127.0.0.1');
  assert.equal(res.ok, true);
  assert.ok(res.session.token);
});

test('auth: sessions expire and logout invalidates old tokens', () => {
  const auth = new AdminAuth({ password: 'admin', sessionTtlMs: 40 });
  const login = auth.loginSession('admin');
  const req = { headers: { cookie: `aigw_admin_session=${encodeURIComponent(login.token)}` } };
  assert.equal(auth.verify(req).ok, true);
  auth.logout(login.token);
  assert.equal(auth.verify(req).reason, 'invalid_session');
  const login2 = auth.loginSession('admin');
  const req2 = { headers: { cookie: `aigw_admin_session=${encodeURIComponent(login2.token)}` } };
  return sleep(70).then(() => {
    const expired = auth.verify(req2);
    assert.equal(expired.ok, false);
    assert.equal(expired.reason, 'expired_session');
  });
});

test('auth: gateway login failure rate limit returns 429 and logs sanitized events', async () => {
  const dir = path.join(TEMP, 'gateway');
  fs.mkdirSync(dir, { recursive: true });
  const secretsFile = path.join(dir, 'secrets.json');
  fs.writeFileSync(secretsFile, JSON.stringify({
    gatewayApiKey: 'gw-auth-test-key', adminPassword: 'admin', workerKeys: {},
  }), 'utf8');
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
  }, ROOT);
  const gateway = new Gateway(config, { root: ROOT });
  gateway.adminAuth.loginPolicy = { freeFailures: 2, baseDelayMs: 80, maxDelayMs: 200, failureWindowMs: 5000 };
  await gateway.start();
  try {
    const attempt = (password) => fetch(`${gateway.url}/api/gateway/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    assert.equal((await attempt('wrong-secret-1')).status, 401);
    assert.equal((await attempt('wrong-secret-2')).status, 401);
    assert.equal((await attempt('wrong-secret-3')).status, 401);
    const limited = await attempt('admin');
    assert.equal(limited.status, 429);
    const j = await limited.json();
    assert.equal(j.error.code, 'login_rate_limited');
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
    assert.equal(j.error.message.includes('wrong-secret'), false);
    const events = gateway.events.lines.join('\n');
    assert.match(events, /\[admin-auth\] login failed/);
    assert.match(events, /\[admin-auth\] login rate limited/);
    assert.equal(events.includes('wrong-secret'), false);
    await sleep(120);
    const ok = await attempt('admin');
    assert.equal(ok.status, 200);
    const session = await ok.json();
    assert.ok(session.csrfToken);
    assert.equal(gateway.events.lines.join('\n').includes(session.csrfToken), false);
  } finally {
    await gateway.stop();
  }
});


test('admin password migration: explicit --apply only password change, backup, preserves fields, no secret output', () => {
  const dir = path.join(TEMP, 'admin-migration');
  fs.mkdirSync(dir, { recursive: true });
  const secretFile = path.join(dir, 'secrets.json');
  const oldPassword = 'old-custom-admin-pass-9381';
  const gatewayKey = 'gw-migration-secret-value-7742';
  const workerKey = 'wk-migration-secret-value-5519';
  const original = {
    gatewayApiKey: gatewayKey,
    adminPassword: oldPassword,
    workerKeys: { workbuddy: workerKey, qoder: 'qd-secret-value-1122' },
    extra: { note: 'keep-me', nested: [1, 2, 3] },
  };
  fs.writeFileSync(secretFile, JSON.stringify(original, null, 2), 'utf8');
  const script = path.join(ROOT, 'scripts', 'migrate-admin-password.mjs');

  // Without --apply: explicit notice, zero mutation and no backup.
  let run = spawnSync(process.execPath, [script, '--file', secretFile], { cwd: ROOT, encoding: 'utf8', timeout: 15000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /--apply/);
  assert.match(run.stdout, /adminPassword/);
  assert.match(run.stdout, /No changes were made/);
  assert.equal(fs.readFileSync(secretFile, 'utf8'), JSON.stringify(original, null, 2));
  assert.deepEqual(fs.readdirSync(dir), ['secrets.json']);
  for (const value of [oldPassword, gatewayKey, workerKey]) {
    assert.equal(`${run.stdout}\n${run.stderr}`.includes(value), false, 'must not print secret values');
  }

  // --apply: sets only adminPassword, creates backup, preserves every other field.
  run = spawnSync(process.execPath, [script, '--file', secretFile, '--apply'], { cwd: ROOT, encoding: 'utf8', timeout: 15000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /will set adminPassword to the default "admin"/);
  assert.match(run.stdout, /backup created:/);
  assert.match(run.stdout, /SECURITY WARNING/);
  for (const value of [oldPassword, gatewayKey, workerKey, 'qd-secret-value-1122']) {
    assert.equal(`${run.stdout}\n${run.stderr}`.includes(value), false, 'must not print old secret values');
  }
  const saved = JSON.parse(fs.readFileSync(secretFile, 'utf8'));
  assert.equal(saved.adminPassword, 'admin');
  assert.equal(saved.gatewayApiKey, gatewayKey);
  assert.deepEqual(saved.workerKeys, original.workerKeys);
  assert.deepEqual(saved.extra, original.extra);
  const backups = fs.readdirSync(dir).filter((n) => n.startsWith('secrets.json.bak-'));
  assert.equal(backups.length, 1);
  const backup = JSON.parse(fs.readFileSync(path.join(dir, backups[0]), 'utf8'));
  assert.deepEqual(backup, original, 'backup must contain the complete original object');

  // Invalid JSON: fail closed, leave original bytes untouched, no new backup.
  const invalidFile = path.join(dir, 'invalid-secrets.json');
  fs.writeFileSync(invalidFile, '{not valid json', 'utf8');
  run = spawnSync(process.execPath, [script, '--file', invalidFile, '--apply'], { cwd: ROOT, encoding: 'utf8', timeout: 15000 });
  assert.notEqual(run.status, 0);
  assert.equal(fs.readFileSync(invalidFile, 'utf8'), '{not valid json');
  assert.equal(fs.readdirSync(dir).filter((n) => n.startsWith('invalid-secrets.json.bak-')).length, 0);
});
