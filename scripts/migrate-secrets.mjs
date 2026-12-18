#!/usr/bin/env node
// Non-destructive migration of the legacy plaintext data/secrets.json into the
// encrypted provider secret store (Windows DPAPI / AES-256-GCM).
//
// Default: dry-run (no writes). Use --apply to encrypt and write; the source
// plaintext file is never modified, and an existing encrypted store is backed
// up before writing. Output never includes secret values.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ProviderSecrets } from '../src/security/provider-secrets.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const out = {
    source: path.join(ROOT, 'data', 'secrets.json'),
    target: path.join(ROOT, 'data', 'provider-secrets.json'),
    prefix: 'migrated',
    apply: false,
    updateConfig: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--apply') out.apply = true;
    else if (a === '--source' && argv[i + 1]) out.source = path.resolve(argv[++i]);
    else if (a === '--target' && argv[i + 1]) out.target = path.resolve(argv[++i]);
    else if (a === '--prefix' && argv[i + 1]) out.prefix = argv[++i];
    else if (a === '--update-config' && argv[i + 1]) out.updateConfig = path.resolve(argv[++i]);
    else if (a === '--help' || a === '-h') {
      console.log('Usage: node scripts/migrate-secrets.mjs [--apply] [--source data/secrets.json] [--target data/provider-secrets.json] [--prefix migrated] [--update-config config/gateway.json]');
      process.exit(0);
    } else throw new Error(`unknown argument: ${a}`);
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(args.source)) throw new Error(`source secrets file not found: ${args.source}`);
  const plain = JSON.parse(fs.readFileSync(args.source, 'utf8'));
  if (!plain || typeof plain !== 'object' || Array.isArray(plain)) {
    throw new Error('source secrets file must contain a JSON object');
  }
  const targetDir = path.dirname(args.target);
  const targetName = path.basename(args.target);
  const store = new ProviderSecrets({ root: targetDir, file: targetName });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let sourceBackup = null;
  if (args.apply) {
    // Backup the plaintext source before migration; the source itself is never modified.
    sourceBackup = `${args.source}.bak-${stamp}`;
    fs.copyFileSync(args.source, sourceBackup);
  }
  const result = store.importPlaintext(plain, {
    apply: args.apply,
    prefix: args.prefix,
    backup: true,
  });
  console.log(args.apply ? 'migration applied' : 'dry-run (no files written; pass --apply to encrypt)');
  console.log(`entries: ${result.count}`);
  console.log(`secret refs: ${result.names.map((n) => `vault:${n}`).join(', ') || '(none)'}`);
  if (result.backupPath) console.log(`backup of previous encrypted store: ${result.backupPath}`);
  if (sourceBackup) console.log(`backup of source plaintext: ${sourceBackup}`);
  let configBackup = null;
  let rewritten = 0;
  if (args.apply && args.updateConfig) {
    if (!fs.existsSync(args.updateConfig)) throw new Error(`config file not found: ${args.updateConfig}`);
    const config = JSON.parse(fs.readFileSync(args.updateConfig, 'utf8'));
    const migrated = new Set(result.names);
    const rewrite = (value) => {
      if (typeof value === 'string' && value.startsWith('local:')) {
        const key = value.slice('local:'.length);
        const name = `${args.prefix}.${key}`;
        if (migrated.has(name)) { rewritten += 1; return `vault:${name}`; }
      }
      if (Array.isArray(value)) return value.map(rewrite);
      if (value && typeof value === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(value)) out[k] = rewrite(v);
        return out;
      }
      return value;
    };
    const next = rewrite(config);
    configBackup = `${args.updateConfig}.bak-${stamp}`;
    fs.copyFileSync(args.updateConfig, configBackup);
    const tmp = `${args.updateConfig}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(tmp, args.updateConfig);
    console.log(`config refs rewritten: ${rewritten}; backup: ${configBackup}`);
  }
  console.log('source plaintext file was not modified.');
}

main().catch((err) => {
  console.error(`migration failed: ${err.message}`);
  process.exit(1);
});
