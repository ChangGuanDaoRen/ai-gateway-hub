#!/usr/bin/env node
// Build the patched CodeArts2API Go worker (HTTP mode + --stdio-worker mode).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'third_party', 'upstream', 'codearts2api');
const OUT = path.join(ROOT, 'data', 'codearts', 'bin', process.platform === 'win32' ? 'codearts2api.exe' : 'codearts2api');
fs.mkdirSync(path.dirname(OUT), { recursive: true });
execFileSync('go', ['build', '-buildvcs=false', '-o', OUT, './cmd/server'], {
  cwd: SRC, stdio: 'inherit', windowsHide: true,
});
console.log(`built ${path.relative(ROOT, OUT)}`);
