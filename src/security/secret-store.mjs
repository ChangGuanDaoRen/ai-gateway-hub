// Secret references: env:NAME, local:path.to.key (data/secrets.json), file:path#json.path
import fs from 'node:fs';
import path from 'node:path';

export class SecretError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SecretError';
    this.code = code;
  }
}

export class SecretStore {
  constructor({ root, localSecretsFile = 'data/secrets.json', encryptedStore = null } = {}) {
    this.root = root || process.cwd();
    this.localSecretsFile = path.resolve(this.root, localSecretsFile);
    this.encryptedStore = encryptedStore;
    this._local = null;
    this._localError = null;
  }

  _loadLocal() {
    if (this._local !== null || this._localError) return this._local;
    try {
      if (!fs.existsSync(this.localSecretsFile)) {
        this._local = {};
        return this._local;
      }
      const text = fs.readFileSync(this.localSecretsFile, 'utf8');
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('local secrets file must contain a JSON object');
      }
      this._local = parsed;
      return this._local;
    } catch (err) {
      this._localError = err;
      throw new SecretError('SECRET_STORE_UNREADABLE', `cannot read local secrets file: ${err.message}`);
    }
  }

  resolve(ref, { required = true } = {}) {
    if (!ref || typeof ref !== 'string') {
      if (required) throw new SecretError('SECRET_REF_INVALID', 'secret reference must be a non-empty string');
      return null;
    }
    let value;
    try {
      if (ref.startsWith('env:')) {
        const name = ref.slice(4).trim();
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
          throw new SecretError('SECRET_REF_INVALID', `invalid env secret name: ${name}`);
        }
        value = process.env[name];
      } else if (ref.startsWith('local:')) {
        const keyPath = ref.slice(6).split('.').filter(Boolean);
        if (!keyPath.length) throw new SecretError('SECRET_REF_INVALID', 'local secret ref needs a key path');
        let cur = this._loadLocal();
        for (const part of keyPath) {
          if (cur && typeof cur === 'object' && Object.prototype.hasOwnProperty.call(cur, part)) cur = cur[part];
          else { cur = undefined; break; }
        }
        value = cur;
      } else if (ref.startsWith('vault:') || ref.startsWith('dpapi:')) {
        const name = ref.slice(ref.indexOf(':') + 1).trim();
        if (!name) throw new SecretError('SECRET_REF_INVALID', 'vault secret ref needs a name');
        if (!this.encryptedStore) {
          throw new SecretError('SECRET_REF_UNSUPPORTED', 'encrypted secret store is not configured');
        }
        value = this.encryptedStore.resolve(name);
      } else if (ref.startsWith('file:')) {
        const spec = ref.slice(5);
        const [filePart, jsonPath] = spec.split('#', 2);
        const file = path.resolve(this.root, filePart);
        let raw = fs.readFileSync(file, 'utf8');
        if (jsonPath) {
          let cur = JSON.parse(raw);
          for (const part of jsonPath.split('.').filter(Boolean)) {
            if (cur && typeof cur === 'object' && Object.prototype.hasOwnProperty.call(cur, part)) cur = cur[part];
            else { cur = undefined; break; }
          }
          value = cur;
        } else {
          value = raw.trim();
        }
      } else {
        throw new SecretError('SECRET_REF_UNSUPPORTED', `unsupported secret reference scheme: ${ref.split(':')[0]}`);
      }
    } catch (err) {
      if (err instanceof SecretError) throw err;
      throw new SecretError('SECRET_READ_FAILED', `failed to resolve secret reference ${ref.split(':')[0]}:...: ${err.message}`);
    }
    if (value === undefined || value === null || value === '') {
      if (required) throw new SecretError('SECRET_MISSING', `secret reference not configured: ${ref}`);
      return null;
    }
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      throw new SecretError('SECRET_REF_INVALID', `secret reference did not resolve to a scalar: ${ref}`);
    }
    return String(value);
  }
}
