import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RpcClient } from '../../src/ipc/rpc-client.mjs';
import { RequestManager } from '../../src/ipc/request-manager.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..', '..');
export const PY_FIXTURE = path.join(ROOT, 'tests', 'ipc', 'fixtures', 'python_worker.py');
export const GO_FIXTURE_DIR = path.join(ROOT, 'tests', 'ipc', 'fixtures', 'go_worker');
export const GO_FIXTURE = path.join(ROOT, 'data', 'go-fixture-worker.exe');

export async function startWorker({
  command = 'python',
  args = ['-X', 'utf8', '-u', PY_FIXTURE],
  name = 'test-worker',
  limits = {},
  readyTimeoutMs = 15000,
} = {}) {
  const client = new RpcClient({
    command,
    args,
    cwd: ROOT,
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
    name,
    readyTimeoutMs,
  });
  const ready = await client.start();
  const manager = new RequestManager(client, {
    maxConcurrent: 64,
    maxResponseBufferBytes: 8 * 1024 * 1024,
    ...limits,
  });
  return {
    client,
    manager,
    ready,
    async close() {
      await manager.close();
      await client.close();
    },
  };
}

export function makeRequest(manager, opts) {
  const req = manager.request(opts);
  const startPromise = req.started;
  const completed = req.completed;
  // Callers may only await one side; prevent unhandled rejection noise.
  startPromise.catch(() => {});
  completed.catch(() => {});
  return { req, startPromise, completed };
}

export async function readResponse(manager, opts) {
  const r = makeRequest(manager, opts);
  const started = await r.startPromise;
  const chunks = [];
  for await (const chunk of r.req.body) chunks.push(chunk);
  await r.completed;
  return { statusCode: started.statusCode, headers: started.headers, body: Buffer.concat(chunks) };
}

export function waitForEvent(manager, predicate, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      manager.off('workerEvent', onEvent);
      reject(new Error('timeout waiting for worker event'));
    }, timeoutMs);
    const onEvent = (header) => {
      if (predicate(header)) {
        clearTimeout(timer);
        manager.off('workerEvent', onEvent);
        resolve(header);
      }
    };
    manager.on('workerEvent', onEvent);
  });
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
