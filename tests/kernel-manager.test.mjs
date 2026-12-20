import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KernelManager } from '../src/kernel-manager.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class TestManager extends KernelManager {
  constructor(root) {
    super({
      root,
      kernels: [
        { id: 'workbuddy', name: 'WorkBuddy', kind: 'python', port: 19901 },
        { id: 'trae', name: 'Trae', kind: 'python', port: 19902 },
      ],
      secrets: { workerKeys: { workbuddy: 'k1', trae: 'k2' } },
      options: { kernelStartTimeoutMs: 3000 },
    });
  }
  async cleanupOrphans() {}
  async isPortOpen() { return false; }
  async checkHealth() { return true; }
  buildCommand() {
    return { command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], env: process.env, cwd: this.root };
  }
}

test('常驻内核并发启动、异常退出自动重启、stopAll 全部停止', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aigw-km-'));
  const manager = new TestManager(root);
  try {
    await manager.startAll();
    let snap = manager.snapshot();
    assert.equal(snap.kernels.filter((k) => k.status === 'running').length, 2);
    const wb = snap.kernels.find((k) => k.id === 'workbuddy');
    assert.ok(Number.isInteger(wb.pid) && wb.pid > 0);
    assert.equal(snap.kernels.find((k) => k.id === 'trae').status, 'running');

    const oldPid = wb.pid;
    process.kill(oldPid, 'SIGKILL');
    const deadline = Date.now() + 6000;
    let restarted = false;
    while (Date.now() < deadline) {
      await sleep(250);
      snap = manager.snapshot();
      const cur = snap.kernels.find((k) => k.id === 'workbuddy');
      if (cur && cur.status === 'running' && cur.pid && cur.pid !== oldPid) { restarted = true; break; }
    }
    assert.ok(restarted, 'WorkBuddy 应自动重启为新进程');

    const pids = snap.kernels.map((k) => k.pid).filter((p) => Number.isInteger(p) && p > 0);
    await manager.stopAll();
    snap = manager.snapshot();
    assert.equal(snap.kernels.every((k) => k.status === 'stopped'), true);
    for (const pid of pids) {
      let alive = true;
      try { process.kill(pid, 0); } catch { alive = false; }
      assert.equal(alive, false, `进程 ${pid} 应已退出`);
    }
  } finally {
    try { await manager.stopAll(); } catch {}
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
});
