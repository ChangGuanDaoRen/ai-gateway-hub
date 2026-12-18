// Encrypted secret storage for provider API keys.
//
// Windows: current-user DPAPI via the built-in PowerShell ProtectedData API.
// The plaintext never appears in command-line arguments; it is passed through
// stdin and only ciphertext is written to disk.
// Other platforms: AES-256-GCM with a master key supplied through
// AIGW_SECRET_MASTER_KEY (explicit configured encryption scheme).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { atomicWriteFile, atomicWriteJsonFile } from './atomic-file.mjs';

export class ProviderSecretError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ProviderSecretError';
    this.code = code;
  }
}

const DPAPI_PROTECT_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$plain = [Console]::In.ReadToEnd()
$bytes = [Text.Encoding]::UTF8.GetBytes($plain)
$enc = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Convert]::ToBase64String($enc))
`;

const DPAPI_UNPROTECT_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$b64 = [Console]::In.ReadToEnd().Trim()
$enc = [Convert]::FromBase64String($b64)
$bytes = [Security.Cryptography.ProtectedData]::Unprotect($enc, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Text.Encoding]::UTF8.GetString($bytes))
`;

function runPowerShell(script, input) {
  try {
    return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      input,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
      maxBuffer: 2 * 1024 * 1024,
    });
  } catch (err) {
    // Never include stdin/ciphertext in the error message.
    throw new ProviderSecretError('SECRET_CRYPTO_FAILED', `Windows DPAPI operation failed: ${String(err.code || 'error')}`);
  }
}

function aesKeyFromEnv() {
  const raw = process.env.AIGW_SECRET_MASTER_KEY;
  if (!raw || typeof raw !== 'string') {
    throw new ProviderSecretError('SECRET_CRYPTO_UNAVAILABLE',
      'AIGW_SECRET_MASTER_KEY is required for encrypted secrets on non-Windows platforms');
  }
  return crypto.createHash('sha256').update(raw, 'utf8').digest();
}

function encryptValue(plain) {
  if (typeof plain !== 'string' || plain.length === 0) {
    throw new ProviderSecretError('SECRET_VALUE_INVALID', 'secret value must be a non-empty string');
  }
  if (process.platform === 'win32') {
    const b64 = runPowerShell(DPAPI_PROTECT_SCRIPT, plain).trim();
    if (!b64) throw new ProviderSecretError('SECRET_CRYPTO_FAILED', 'DPAPI returned empty ciphertext');
    return `dpapi:${b64}`;
  }
  const key = aesKeyFromEnv();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `aes256gcm:${Buffer.concat([iv, tag, ciphertext]).toString('base64')}`;
}

function decryptValue(stored) {
  if (typeof stored !== 'string' || !stored) {
    throw new ProviderSecretError('SECRET_CORRUPT', 'stored secret is empty');
  }
  if (stored.startsWith('dpapi:')) {
    if (process.platform !== 'win32') {
      throw new ProviderSecretError('SECRET_CRYPTO_UNAVAILABLE', 'DPAPI ciphertext can only be read on Windows');
    }
    const plain = runPowerShell(DPAPI_UNPROTECT_SCRIPT, stored.slice('dpapi:'.length));
    return plain;
  }
  if (stored.startsWith('aes256gcm:')) {
    const key = aesKeyFromEnv();
    let raw;
    try { raw = Buffer.from(stored.slice('aes256gcm:'.length), 'base64'); } catch {
      throw new ProviderSecretError('SECRET_CORRUPT', 'invalid AES secret encoding');
    }
    if (raw.length < 28) throw new ProviderSecretError('SECRET_CORRUPT', 'invalid AES secret length');
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const ciphertext = raw.subarray(28);
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    } catch {
      throw new ProviderSecretError('SECRET_DECRYPT_FAILED', 'AES secret decryption failed');
    }
  }
  throw new ProviderSecretError('SECRET_UNSUPPORTED_ALGORITHM', 'unsupported encrypted secret format');
}

export class ProviderSecrets {
  constructor({ root, file = 'data/provider-secrets.json', fsImpl = fs } = {}) {
    this.root = root || process.cwd();
    this.file = path.resolve(this.root, file);
    this._fs = fsImpl;
    this._data = null;
    this._cache = new Map();
  }

  _load() {
    if (this._data) return this._data;
    try {
      if (!this._fs.existsSync(this.file)) {
        this._data = { version: 1, entries: {} };
        return this._data;
      }
      const parsed = JSON.parse(this._fs.readFileSync(this.file, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('secret store must be a JSON object');
      }
      const entries = parsed.entries && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries)
        ? parsed.entries : null;
      if (!entries) throw new Error('secret store entries must be an object');
      this._data = { version: 1, entries: { ...entries } };
      return this._data;
    } catch (err) {
      throw new ProviderSecretError('SECRET_STORE_UNREADABLE', `cannot read encrypted secret store: ${err.message}`);
    }
  }

  _writeData(data) {
    const payload = { version: 1, entries: { ...data.entries } };
    try {
      return atomicWriteJsonFile(this.file, payload, {
        fsImpl: this._fs,
        mode: 0o600,
        backup: true,
        backupLabel: 'bak',
        validate: (parsed) => {
          if (!parsed.entries || typeof parsed.entries !== 'object' || Array.isArray(parsed.entries)) {
            throw new Error('persisted secret entries missing');
          }
        },
      });
    } catch (err) {
      throw new ProviderSecretError('SECRET_PERSIST_FAILED', `cannot persist encrypted secret store: ${err.message}`);
    }
  }

  snapshotRaw() {
    const data = this._load();
    return {
      existed: this._fs.existsSync(this.file),
      data: { version: 1, entries: { ...data.entries } },
      cache: new Map(this._cache),
    };
  }

  restoreRaw(snapshot) {
    if (!snapshot || !snapshot.data || typeof snapshot.data.entries !== 'object') {
      throw new ProviderSecretError('SECRET_ROLLBACK_FAILED', 'invalid secret store rollback snapshot');
    }
    try {
      if (snapshot.existed) {
        atomicWriteJsonFile(this.file, snapshot.data, {
          fsImpl: this._fs,
          mode: 0o600,
          backup: false,
          validate: (parsed) => {
            if (!parsed.entries || typeof parsed.entries !== 'object' || Array.isArray(parsed.entries)) {
              throw new Error('rollback entries missing');
            }
          },
        });
      } else if (this._fs.existsSync(this.file)) {
        this._fs.rmSync(this.file, { force: true });
      }
      this._data = { version: 1, entries: { ...snapshot.data.entries } };
      this._cache = new Map(snapshot.cache);
    } catch (err) {
      throw new ProviderSecretError('SECRET_ROLLBACK_FAILED', `cannot restore encrypted secret store: ${err.message}`);
    }
  }

  has(name) {
    if (!name) return false;
    const data = this._load();
    return Object.prototype.hasOwnProperty.call(data.entries, String(name));
  }

  resolve(name) {
    if (!name) return null;
    const data = this._load();
    const key = String(name);
    if (!Object.prototype.hasOwnProperty.call(data.entries, key)) return null;
    if (this._cache.has(key)) return this._cache.get(key);
    const value = decryptValue(data.entries[key]);
    this._cache.set(key, value);
    return value;
  }

  set(name, value) {
    const key = String(name || '').trim();
    if (!/^[A-Za-z0-9._-]{1,160}$/.test(key)) {
      throw new ProviderSecretError('SECRET_NAME_INVALID', 'secret name may contain letters, digits, dot, underscore and hyphen');
    }
    const encrypted = encryptValue(value);
    const current = this._load();
    const nextData = { version: 1, entries: { ...current.entries, [key]: encrypted } };
    this._writeData(nextData);
    this._data = nextData;
    this._cache.set(key, value);
  }

  delete(name) {
    const current = this._load();
    const key = String(name || '');
    if (!Object.prototype.hasOwnProperty.call(current.entries, key)) return false;
    const entries = { ...current.entries };
    delete entries[key];
    const nextData = { version: 1, entries };
    this._writeData(nextData);
    this._data = nextData;
    this._cache.delete(key);
    return true;
  }

  listNames() {
    return Object.keys(this._load().entries).sort();
  }

  /**
   * Non-destructive migration helper: encrypts scalar strings from an existing
   * plaintext secrets JSON object into this encrypted store. The source file is
   * never modified. When apply=true and the encrypted file already exists, a
   * timestamped backup is written first.
   */
  importPlaintext(plainObject, { apply = false, prefix = 'migrated', backup = true } = {}) {
    const flat = {};
    const walk = (value, keyPath) => {
      if (typeof value === 'string' && value) {
        flat[keyPath.join('.')] = value;
      } else if (value && typeof value === 'object' && !Array.isArray(value)) {
        for (const [k, v] of Object.entries(value)) walk(v, [...keyPath, k]);
      }
    };
    walk(plainObject || {}, []);
    const names = Object.keys(flat).sort().map((k) => `${prefix}.${k}`);
    let backupPath = null;
    if (apply) {
      const current = this._load();
      const nextEntries = { ...current.entries };
      const nextCache = new Map(this._cache);
      for (const [k, v] of Object.entries(flat)) {
        const name = `${prefix}.${k}`;
        nextEntries[name] = encryptValue(v);
        nextCache.set(name, v);
      }
      if (backup && this._fs.existsSync(this.file)) {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        backupPath = `${this.file}.bak-${stamp}`;
        this._fs.copyFileSync(this.file, backupPath);
      }
      const nextData = { version: 1, entries: nextEntries };
      this._writeData(nextData);
      this._data = nextData;
      this._cache = nextCache;
    }
    return { applied: Boolean(apply), count: names.length, names, backupPath };
  }}
