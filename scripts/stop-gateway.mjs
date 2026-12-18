#!/usr/bin/env node
// Gracefully stop a running Gateway via its admin API (no blind process kill).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfigFile } from '../src/server/config.mjs';
import { SecretStore } from '../src/security/secret-store.mjs';
import { ProviderSecrets } from '../src/security/provider-secrets.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const configPath = process.argv[2] || process.env.AIGW_CONFIG || 'config/gateway.json';

async function main() {
  const config = loadConfigFile(configPath, ROOT);
  const providerSecrets = new ProviderSecrets({
    root: ROOT,
    file: config.storage?.providerSecretsFile || 'data/provider-secrets.json',
  });
  const store = new SecretStore({
    root: ROOT,
    localSecretsFile: config.security.localSecretsFile,
    encryptedStore: providerSecrets,
  });
  const password = store.resolve(config.security.adminAuthRef, { required: true });
  const host = config.gateway.host === '::1' ? '[::1]' : config.gateway.host;
  const base = `http://${host}:${config.gateway.port}`;
  let sessionCookie = null;
  try {
    const login = await fetch(`${base}/api/gateway/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    if (!login.ok) throw new Error(`login HTTP ${login.status}`);
    const sc = login.headers.get('set-cookie');
    if (!sc) throw new Error('login response missing session cookie');
    sessionCookie = sc.split(';')[0];
    const loginBody = await login.json();
    const csrf = loginBody.csrfToken;
    if (!csrf) throw new Error('login response missing CSRF token');
    const stop = await fetch(`${base}/api/gateway/shutdown`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: sessionCookie, 'x-aigw-csrf': csrf },
      body: '{}',
    });
    if (!stop.ok) throw new Error(`shutdown HTTP ${stop.status}`);
    console.log('Gateway shutdown requested; workers are being stopped.');
  } catch (err) {
    console.error(`Cannot stop Gateway via ${base}: ${err.message}`);
    console.error('No process was killed automatically. Check data/gateway.pid and gateway logs.');
    process.exit(1);
  }
}
main().catch((err) => { console.error(err.message); process.exit(1); });
