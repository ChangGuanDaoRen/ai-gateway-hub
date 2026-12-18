// Node-side stdio RPC transport: spawns one worker, writes framed messages with
// backpressure, parses framed messages from stdout, keeps stderr as logs.
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { encodeFrame, FrameParser, FrameError, DEFAULT_MAX_FRAME_BYTES } from './frame-codec.mjs';

export class RpcClient extends EventEmitter {
  constructor({
    command,
    args = [],
    cwd,
    env,
    name = 'worker',
    maxFrameBytes = DEFAULT_MAX_FRAME_BYTES,
    readyTimeoutMs = 30000,
    stderrLines = 200,
    spawnImpl = spawn,
  }) {
    super();
    this.command = command;
    this.args = args;
    this.cwd = cwd;
    this.env = env;
    this.name = name;
    this.maxFrameBytes = maxFrameBytes;
    this.readyTimeoutMs = readyTimeoutMs;
    this.stderrLimit = stderrLines;
    this._spawnImpl = spawnImpl;
    this._parser = new FrameParser({ maxFrameBytes });
    this._child = null;
    this._ready = null;
    this._closed = false;
    this._exitInfo = null;
    this._writeChain = Promise.resolve();
    this._stderrLines = [];
    this._stderrPartial = '';
    this._sendQueueBytes = 0;
    this._maxQueuedWriteBytes = 0;
  }

  get pid() {
    return this._child?.pid ?? null;
  }

  get readyInfo() {
    return this._ready;
  }

  get exitInfo() {
    return this._exitInfo;
  }

  get stderrTail() {
    return [...this._stderrLines];
  }

  get stats() {
    return {
      queuedWriteBytes: this._sendQueueBytes,
      maxQueuedWriteBytes: this._maxQueuedWriteBytes,
      stderrLines: this._stderrLines.length,
    };
  }

  start() {
    if (this._child) throw new Error('RpcClient already started');
    if (!this.command) throw new Error('RpcClient requires command');
    const child = this._spawnImpl(this.command, this.args, {
      cwd: this.cwd,
      env: this.env,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this._child = child;
    child.on('error', (err) => {
      this._failTransport('WORKER_SPAWN_FAILED', `spawn failed: ${err.message}`, err);
    });
    child.on('exit', (code, signal) => {
      this._handleExit(code, signal);
    });
    child.stdout.on('data', (chunk) => this._onStdout(chunk));
    child.stdout.on('error', (err) => this._failTransport('WORKER_STDOUT_ERROR', `stdout error: ${err.message}`, err));
    child.stdin.on('error', (err) => {
      if (!this._closed) this._failTransport('WORKER_STDIN_ERROR', `stdin error: ${err.message}`, err);
    });
    child.stderr.on('data', (chunk) => this._onStderr(chunk));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this._ready) return;
        const err = new Error(`${this.name}: worker.ready timeout after ${this.readyTimeoutMs}ms`);
        err.code = 'WORKER_READY_TIMEOUT';
        this._failTransport(err.code, err.message, err);
        reject(err);
      }, this.readyTimeoutMs);
      const onReady = (info) => {
        clearTimeout(timer);
        resolve(info);
      };
      const onFail = (err) => {
        clearTimeout(timer);
        reject(err);
      };
      this.once('ready', onReady);
      this.once('startupError', onFail);
    });
  }

  /**
   * Send one frame. Calls are serialized so frames never interleave; returns
   * after the frame is accepted and any backpressure drain has completed.
   */
  sendFrame(header, payload = Buffer.alloc(0)) {
    let frame;
    try {
      frame = encodeFrame(header, payload);
    } catch (err) {
      return Promise.reject(err);
    }
    const doWrite = () => new Promise((resolve, reject) => {
      if (this._closed || !this._child || this._child.exitCode !== null) {
        const err = new Error(`${this.name}: worker is not running`);
        err.code = 'WORKER_NOT_RUNNING';
        reject(err);
        return;
      }
      const stdin = this._child.stdin;
      if (!stdin || stdin.destroyed || !stdin.writable) {
        const err = new Error(`${this.name}: worker stdin is closed`);
        err.code = 'WORKER_STDIN_CLOSED';
        reject(err);
        return;
      }
      this._sendQueueBytes += frame.length;
      if (this._sendQueueBytes > this._maxQueuedWriteBytes) this._maxQueuedWriteBytes = this._sendQueueBytes;
      const finish = (err) => {
        this._sendQueueBytes = Math.max(0, this._sendQueueBytes - frame.length);
        if (err) reject(err);
        else resolve();
      };
      let ok;
      try {
        ok = stdin.write(frame, (err) => {
          if (err) finish(err);
        });
      } catch (err) {
        finish(err);
        return;
      }
      if (ok) {
        // write callback may still fire; resolve now is fine for accepted data.
        finish(null);
      } else {
        const onDrain = () => {
          stdin.off('error', onErr);
          finish(null);
        };
        const onErr = (err) => {
          stdin.off('drain', onDrain);
          finish(err);
        };
        stdin.once('drain', onDrain);
        stdin.once('error', onErr);
      }
    });
    const next = this._writeChain.then(doWrite, doWrite);
    // Keep chain alive even when a caller does not await this frame.
    this._writeChain = next.catch(() => {});
    return next;
  }

  /** Gracefully close stdin, then wait for exit; escalate to kill after timeout. */
  async close({ timeoutMs = 3000, beforeKill = null } = {}) {
    if (!this._child) return { graceful: true };
    this._closed = true;
    try {
      this._child.stdin.end();
    } catch {}
    if (this._child.exitCode !== null) return { graceful: true };
    let exited = false;
    await new Promise((resolve) => {
      let settled = false;
      const done = (graceful) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        exited = graceful;
        resolve();
      };
      const timer = setTimeout(async () => {
        try {
          if (beforeKill) {
            const allowed = await beforeKill();
            if (!allowed) {
              done(false);
              return;
            }
          }
          this._child.kill();
        } catch {}
        done(false);
      }, timeoutMs);
      this._child.once('exit', () => done(true));
    });
    return { graceful: exited };
  }

  kill(signal = 'SIGTERM') {
    this._closed = true;
    try {
      this._child?.kill(signal);
    } catch {}
  }

  _onStdout(chunk) {
    let frames;
    try {
      frames = this._parser.push(chunk);
    } catch (err) {
      this._failTransport(err.code || 'FRAME_PROTOCOL_ERROR', err.message, err);
      return;
    }
    for (const frame of frames) this._onFrame(frame);
  }

  _onFrame(frame) {
    const { header } = frame;
    if (header.type === 'worker.ready') {
      if (!this._ready) {
        this._ready = header;
        this.emit('ready', header);
      }
      this.emit('frame', frame);
      return;
    }
    if (header.type === 'worker.event') {
      this.emit('event', header);
    } else if (header.type === 'worker.error') {
      this.emit('workerError', header);
    }
    this.emit('frame', frame);
  }

  _onStderr(chunk) {
    const text = chunk.toString('utf8');
    this._stderrPartial += text;
    const lines = this._stderrPartial.split(/\r?\n/);
    this._stderrPartial = lines.pop() ?? '';
    for (const line of lines) this._pushStderrLine(line);
    if (this._stderrPartial.length > 8192) {
      this._pushStderrLine(this._stderrPartial);
      this._stderrPartial = '';
    }
  }

  _pushStderrLine(line) {
    if (!line) return;
    this._stderrLines.push(line);
    while (this._stderrLines.length > this.stderrLimit) this._stderrLines.shift();
    this.emit('log', line);
  }

  _handleExit(code, signal) {
    if (this._stderrPartial) {
      this._pushStderrLine(this._stderrPartial);
      this._stderrPartial = '';
    }
    this._exitInfo = { code, signal, at: new Date().toISOString() };
    if (this._closed) {
      this.emit('exit', this._exitInfo);
      return;
    }
    // If stdout closed with a partial frame, surface it as protocol error too.
    if (this._parser.bufferedBytes > 0) {
      this.emit('protocolError', new FrameError('FRAME_TRUNCATED', `worker exited with ${this._parser.bufferedBytes} partial frame byte(s)`));
    }
    this._closed = true;
    const err = new Error(`${this.name}: worker exited (code=${code}, signal=${signal})`);
    err.code = 'WORKER_EXITED';
    err.exitInfo = this._exitInfo;
    if (!this._ready) {
      this.emit('startupError', err);
    }
    this.emit('exit', this._exitInfo);
    this.emit('transportError', err);
  }

  _failTransport(code, message, cause) {
    if (this._closed && code === 'WORKER_SPAWN_FAILED') return;
    const err = new Error(message);
    err.code = code;
    err.cause = cause;
    this._closed = true;
    if (!this._ready) this.emit('startupError', err);
    this.emit('transportError', err);
    try {
      this._child?.kill();
    } catch {}
  }
}
