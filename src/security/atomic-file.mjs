// Atomic file persistence helpers with validation, backups and fault-injectable fs.
import fs from 'node:fs';
import path from 'node:path';

export function makeBackupPath(file, fsImpl = fs, label = 'bak') {
  const dir = path.dirname(file);
  const base = path.basename(file);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let candidate = path.join(dir, `${base}.${label}-${stamp}`);
  let n = 1;
  while (fsImpl.existsSync(candidate)) {
    candidate = path.join(dir, `${base}.${label}-${stamp}-${n++}`);
  }
  return candidate;
}

export function atomicWriteFile(file, content, {
  fsImpl = fs,
  mode = 0o600,
  validate = null,
  backup = false,
  backupLabel = 'bak',
} = {}) {
  const dir = path.dirname(file);
  fsImpl.mkdirSync(dir, { recursive: true });
  const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const tmp = `${file}.tmp-${suffix}`;
  const existedBefore = fsImpl.existsSync(file);
  let backupPath = null;
  let tmpWritten = false;
  try {
    fsImpl.writeFileSync(tmp, content, { encoding: 'utf8', mode });
    tmpWritten = true;
    // Read back and validate before touching the target.
    const readBack = fsImpl.readFileSync(tmp, 'utf8');
    if (readBack !== content) throw new Error('temporary file verification mismatch');
    if (validate) validate(readBack);
    if (backup && existedBefore) {
      backupPath = makeBackupPath(file, fsImpl, backupLabel);
      fsImpl.copyFileSync(file, backupPath);
    }
    fsImpl.renameSync(tmp, file);
    tmpWritten = false;
    return { file, backupPath, existedBefore };
  } catch (err) {
    if (tmpWritten) {
      try { fsImpl.rmSync(tmp, { force: true }); } catch {}
    }
    if (backupPath && existedBefore && !fsImpl.existsSync(file)) {
      try { fsImpl.copyFileSync(backupPath, file); } catch {}
    }
    throw err;
  }
}

export function atomicWriteJsonFile(file, payload, opts = {}) {
  const content = JSON.stringify(payload, null, 2);
  const fsImpl = opts.fsImpl || fs;
  return atomicWriteFile(file, content, {
    ...opts,
    fsImpl,
    validate: (text) => {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('JSON payload must be an object');
      }
      if (opts.validate) opts.validate(parsed, text);
    },
  });
}
