#!/usr/bin/env node
// Idempotently create local config/secrets (never overwrites existing files,
// never copies account data or prints secret values).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const secretFile = path.join(ROOT, 'data', 'secrets.json');
const configFile = path.join(ROOT, 'config', 'gateway.json');
const exampleFile = path.join(ROOT, 'config', 'gateway.example.json');

function rand(prefix, bytes = 24) {
  return `${prefix}-${crypto.randomBytes(bytes).toString('base64url')}`;
}

fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true });
if (!fs.existsSync(secretFile)) {
  const secrets = {
    gatewayApiKey: rand('gw'),
    // Default administrator password is explicitly 'admin' for first install.
    // README documents the risk; operators should change it in data/secrets.json.
    adminPassword: 'admin',
    workerKeys: {
      workbuddy: rand('wb'),
      qoder: rand('qd'),
      trae: rand('tr'),
      codearts: `ca2a-${crypto.randomBytes(24).toString('hex')}`,
    },
  };
  fs.writeFileSync(secretFile, JSON.stringify(secrets, null, 2), { encoding: 'utf8', mode: 0o600 });
  console.log('created data/secrets.json (default admin password is admin; change it after first install; values not printed)');
} else {
  console.log('kept existing data/secrets.json');
}

if (!fs.existsSync(configFile)) {
  const cfg = JSON.parse(fs.readFileSync(exampleFile, 'utf8'));
  cfg.security = {
    apiKeyRef: 'local:gatewayApiKey',
    adminAuthRef: 'local:adminPassword',
    localSecretsFile: 'data/secrets.json',
  };
  cfg.storage = {
    modelCacheFile: 'data/models.json',
    providersFile: 'data/providers.json',
    providerSecretsFile: 'data/provider-secrets.json',
    workerStateFile: 'data/worker-state.json',
  };
  for (const w of cfg.workers || []) {
    if (w.id === 'trae') {
      w.env = { ...(w.env || {}), AIGW_TRAE_OAUTH_REDIRECT: '${GATEWAY_URL}/oauth/trae/authorize' };
    }
  }
  fs.writeFileSync(configFile, JSON.stringify(cfg, null, 2), 'utf8');
  console.log('created config/gateway.json from config/gateway.example.json');
} else {
  console.log('kept existing config/gateway.json');
}
const caConfigFile = path.join(ROOT, 'data', 'codearts', 'config.json');
if (!fs.existsSync(caConfigFile)) {
  fs.mkdirSync(path.dirname(caConfigFile), { recursive: true });
  fs.writeFileSync(caConfigFile, JSON.stringify({
    api_key: '',
    listen: '127.0.0.1:18787',
    auth_dir: 'data/codearts/auths',
    state_file: 'data/codearts/data/state.json',
    default_model: 'snap-chat',
    oauth_callback_host: '',
    cooldown: { soft_rate: '60s', err_threshold: 3, err_cooldown: '10m' },
    benefit_auto_claim: true,
    credits_auto_claim: true,
    max_concurrent: 5,
    max_rotate: 8,
    keepalive_window: '10m',
    watch: { enabled: true, poll_minutes: 30, refresh_skew_minutes: 30, keepalive_interval_minutes: 15 },
    upstream: { timeout_seconds: 120 },
  }, null, 2), 'utf8');
  console.log('created data/codearts/config.json (api_key empty; injected via CA2A_API_KEY)');
} else {
  console.log('kept existing data/codearts/config.json');
}
for (const d of ['data/workbuddy', 'data/qoder', 'data/trae', 'data/codearts/auths', 'data/codearts/data']) {
  fs.mkdirSync(path.join(ROOT, d), { recursive: true });
}
console.log('Note: run npm run build:codearts; copy account data into data/<worker>/ as needed.');
