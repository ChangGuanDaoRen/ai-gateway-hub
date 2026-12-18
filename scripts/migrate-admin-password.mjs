#!/usr/bin/env node
// Explicit, user-initiated migration that sets ONLY adminPassword to the
// default 'admin' in an existing data/secrets.json. Preserves all other keys,
// creates a timestamped backup, uses validated temporary-file + atomic rename,
// and never prints secret values.
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { atomicWriteJsonFile } from '../src/security/atomic-file.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function usage() {
  console.log(`Usage: node scripts/migrate-admin-password.mjs --apply [--file <path>]`);
  console.log('  Explicitly sets adminPassword to the default "admin" in data/secrets.json.');
  console.log('  Preserves gatewayApiKey, workerKeys and every other field; creates a backup first.');
  console.log('  Without --apply, prints this explanation and changes nothing.');
}

function parseArgs(argv) {
  let apply = false;
  let help = false;
  let file = path.join(ROOT, 'data', 'secrets.json');
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') apply = true;
    else if (arg === '--help' || arg === '-h') help = true;
    else if (arg === '--file') {
      const value = argv[++i];
      if (!value) throw new Error('--file requires a path');
      file = path.resolve(process.cwd(), value);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return { apply, help, file };
}

function withoutAdminPassword(obj) {
  const copy = { ...obj };
  delete copy.adminPassword;
  return copy;
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) {
    console.error(`error: ${err.message}`);
    usage();
    process.exitCode = 2;
    return;
  }
  if (opts.help) { usage(); return; }
  if (!opts.apply) {
    console.log('NOTICE: with --apply this command would set adminPassword to the default "admin" in data/secrets.json.');
    console.log('It would preserve gatewayApiKey, workerKeys and all other fields, create a timestamped backup, and verify the JSON before atomic replacement.');
    console.log('No changes were made. Re-run with --apply only if you intend to set the administrator password to "admin".');
    return;
  }

  console.log('WARNING: this command will set adminPassword to the default "admin" in data/secrets.json.');
  console.log('All other fields (gatewayApiKey, workerKeys, etc.) will be preserved and a timestamped backup will be created first.');
  console.log('The default password is weak and only suitable for a controlled local environment.');

  if (!fs.existsSync(opts.file)) {
    console.error(`error: secrets file not found: ${opts.file}`);
    process.exitCode = 1;
    return;
  }
  let original;
  let originalText;
  try {
    originalText = fs.readFileSync(opts.file, 'utf8');
    original = JSON.parse(originalText);
    if (!original || typeof original !== 'object' || Array.isArray(original)) {
      throw new Error('secrets file must contain a JSON object');
    }
  } catch (err) {
    console.error(`error: refusing to modify unreadable/invalid secrets file: ${err.message}`);
    process.exitCode = 1;
    return;
  }

  const preserved = withoutAdminPassword(original);
  const next = { ...original, adminPassword: 'admin' };
  try {
    const result = atomicWriteJsonFile(opts.file, next, {
      mode: 0o600,
      backup: true,
      backupLabel: 'bak',
      validate: (parsed) => {
        if (parsed.adminPassword !== 'admin') throw new Error('written adminPassword verification failed');
        if (!isDeepStrictEqual(withoutAdminPassword(parsed), preserved)) {
          throw new Error('non-password fields changed during write verification');
        }
      },
    });
    const saved = JSON.parse(fs.readFileSync(opts.file, 'utf8'));
    if (saved.adminPassword !== 'admin' || !isDeepStrictEqual(withoutAdminPassword(saved), preserved)) {
      throw new Error('post-write verification failed');
    }
    console.log('adminPassword has been set to the default "admin".');
    if (result.backupPath) console.log(`backup created: ${result.backupPath}`);
    console.log('SECURITY WARNING: the default password "admin" is only acceptable for a controlled local environment; log in and change it after use.');
  } catch (err) {
    console.error(`error: failed to update adminPassword; original file was preserved where possible: ${err.message}`);
    process.exitCode = 1;
  }
}

main();
