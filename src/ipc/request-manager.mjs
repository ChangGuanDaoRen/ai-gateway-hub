// Request multiplexer over one RpcClient: maps frame id -> request, streams
// request bodies out and response bodies in with bounded buffering.
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

export class RpcRequestError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'RpcRequestError';
    this.code = code;
    this.details = details;
  }
}

class ChunkQueue {
  constructor(maxBytes) {
    this.maxBytes = maxBytes;
    this.chunks = [];
    this.bytes = 0;
    this.ended = false;
    this.error = null;
    this._waiters = [];
    this._pullWaiters = [];
  }

  push(chunk) {
    if (this.ended) return;
    if (this.bytes + chunk.length > this.maxBytes) {
      const err = new RpcRequestError('RESPONSE_BUFFER_LIMIT', `response buffer exceeds ${this.maxBytes} bytes`);
      this.fail(err);
      return err;
    }
    this.chunks.push(chunk);
    this.bytes += chunk.length;
    this._notify();
    return null;
  }

  end() {
    if (this.ended) return;
    this.ended = true;
    this._notify();
  }

  fail(err) {
    if (this.error) return;
    this.error = err;
    this.ended = true;
    this._notify();
  }

  _notify() {
    for (const w of this._waiters.splice(0)) w();
    if (this.chunks.length && this._pullWaiters.length) {
      const p = this._pullWaiters.shift();
      p();
    }
  }

  async *iterate() {
    for (;;) {
      if (this.chunks.length) {
        const c = this.chunks.shift();
        this.bytes -= c.length;
        for (const w of this._pullWaiters.splice(0, 1)) w();
        yield c;
        continue;
      }
      if (this.error) throw this.error;
      if (this.ended) return;
      await new Promise((resolve) => {
        this._waiters.push(resolve);
        this._pullWaiters.push(resolve);
      });
    }
  }
}

export class ManagedRequest {
  constructor(manager, opts) {
    this.manager = manager;
    this.id = opts.id || `req-${randomUUID()}`;
    this.method = opts.method || 'GET';
    this.path = opts.path || '/';
    this.query = opts.query || '';
    this.headers = opts.headers || {};
    this.maxResponseBufferBytes = opts.maxResponseBufferBytes ?? manager.maxResponseBufferBytes;
    this._queue = new ChunkQueue(this.maxResponseBufferBytes);
    this._resolveStart = null;
    this._rejectStart = null;
    this._resolveDone = null;
    this._rejectDone = null;
    this.started = new Promise((resolve, reject) => {
      this._resolveStart = resolve;
      this._rejectStart = reject;
    });
    this.completed = new Promise((resolve, reject) => {
      this._resolveDone = resolve;
      this._rejectDone = reject;
    });
    // Prevent unhandled rejection warnings when callers only await completed/started.
    this.started.catch(() => {});
    this.completed.catch(() => {});
    this.statusCode = null;
    this.responseHeaders = null;
    this._lastSeq = -1;
    this._started = false;
    this._done = false;
    this._cancelled = false;
    this._signal = opts.signal || null;
    this._onAbort = null;
    this.body = this._queue.iterate();
  }

  cancel(reason = 'cancelled') {
    if (this._done || this._cancelled) return;
    this._cancelled = true;
    const err = new RpcRequestError('REQUEST_CANCELLED', reason);
    this._queue.fail(err);
    if (!this._started) this._rejectStart(err);
    this._rejectDone(err);
    this._cleanup();
    this.manager._sendCancel(this.id, reason);
  }

  _cleanup() {
    this._done = true;
    this.manager._requests.delete(this.id);
    if (this._signal && this._onAbort) {
      this._signal.removeEventListener('abort', this._onAbort);
      this._onAbort = null;
    }
  }

  _onResponseStart(header) {
    if (this._started) {
      this._fail(new RpcRequestError('DUPLICATE_RESPONSE_START', 'received duplicate response.start'));
      return;
    }
    this._started = true;
    this.statusCode = Number(header.statusCode ?? 500);
    this.responseHeaders = header.headers && typeof header.headers === 'object' ? header.headers : {};
    this._resolveStart({ statusCode: this.statusCode, headers: this.responseHeaders });
  }

  _onResponseData(header, payload) {
    if (!this._started) {
      this._fail(new RpcRequestError('PROTOCOL_ORDER', 'response.data received before response.start'));
      return;
    }
    if (this._done) return;
    const seq = header.seq;
    if (!Number.isInteger(seq) || seq < 0) {
      this._fail(new RpcRequestError('PROTOCOL_BAD_SEQ', 'response.data requires non-negative integer seq'));
      return;
    }
    if (seq <= this._lastSeq) {
      this._fail(new RpcRequestError('PROTOCOL_OUT_OF_ORDER', `response.data seq ${seq} after ${this._lastSeq}`));
      return;
    }
    if (seq !== this._lastSeq + 1) {
      this._fail(new RpcRequestError('PROTOCOL_OUT_OF_ORDER', `response.data seq gap: expected ${this._lastSeq + 1}, got ${seq}`));
      return;
    }
    this._lastSeq = seq;
    const err = this._queue.push(payload);
    if (err) {
      this._rejectDone(err);
      this.manager._sendCancel(this.id, 'response buffer limit');
      this._cleanup();
    }
  }

  _onResponseEnd() {
    if (this._done) return;
    if (!this._started) {
      this._fail(new RpcRequestError('PROTOCOL_ORDER', 'response.end received before response.start'));
      return;
    }
    this._queue.end();
    this._cleanup();
    this._resolveDone({ statusCode: this.statusCode, headers: this.responseHeaders });
  }

  _fail(err) {
    if (this._done) return;
    if (!this._started) this._rejectStart(err);
    this._queue.fail(err);
    this._rejectDone(err);
    this._cleanup();
  }
}

export class RequestManager extends EventEmitter {
  constructor(client, {
    maxConcurrent = 64,
    maxResponseBufferBytes = 8 * 1024 * 1024,
    bodyChunkBytes = 64 * 1024,
  } = {}) {
    super();
    this.client = client;
    this.maxConcurrent = maxConcurrent;
    this.maxResponseBufferBytes = maxResponseBufferBytes;
    this.bodyChunkBytes = bodyChunkBytes;
    this._requests = new Map();
    this._closed = false;
    this._transportError = null;
    this._onFrame = (frame) => this._handleFrame(frame);
    this._onExit = (info) => this._handleExit(info);
    this._onTransportError = (err) => this._handleTransportError(err);
    this._onProtocolError = (err) => this._handleTransportError(err);
    client.on('frame', this._onFrame);
    client.on('exit', this._onExit);
    client.on('transportError', this._onTransportError);
    client.on('protocolError', this._onProtocolError);
  }

  get activeCount() {
    return this._requests.size;
  }

  /**
   * Start one request. `body` can be an async iterable (Node IncomingMessage,
   * Buffer, string, or null). Returns ManagedRequest immediately; callers can
   * await request.started then iterate request.body then await request.completed.
   */
  request(opts = {}) {
    if (this._closed) {
      const err = this._transportError || new RpcRequestError('WORKER_NOT_RUNNING', 'request manager is closed');
      throw err;
    }
    if (this._requests.size >= this.maxConcurrent) {
      throw new RpcRequestError('TOO_MANY_CONCURRENT_REQUESTS', `worker has ${this._requests.size}/${this.maxConcurrent} active requests`);
    }
    const managed = new ManagedRequest(this, opts);
    this._requests.set(managed.id, managed);
    if (opts.signal) {
      if (opts.signal.aborted) {
        queueMicrotask(() => managed.cancel('client aborted'));
        return managed;
      }
      managed._onAbort = () => managed.cancel('client aborted');
      opts.signal.addEventListener('abort', managed._onAbort, { once: true });
    }
    this._runRequest(managed, opts).catch((err) => {
      managed._fail(err);
    });
    return managed;
  }

  async _runRequest(managed, opts) {
    const startHeader = {
      v: 1,
      id: managed.id,
      type: 'request.start',
      seq: 0,
      method: managed.method,
      path: managed.path,
      query: managed.query,
      headers: managed.headers,
    };
    await this.client.sendFrame(startHeader);
    const body = opts.body;
    if (body !== null && body !== undefined) {
      let seq = 0;
      for await (const raw of normalizeBodyIterable(body, this.bodyChunkBytes)) {
        if (managed._done || managed._cancelled) return;
        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        if (chunk.length === 0) continue;
        await this.client.sendFrame({ v: 1, id: managed.id, type: 'request.data', seq }, chunk);
        seq += 1;
      }
    }
    if (managed._done || managed._cancelled) return;
    await this.client.sendFrame({ v: 1, id: managed.id, type: 'request.end', seq: 0 });
  }

  _sendCancel(id, reason) {
    if (this._closed) return;
    this.client.sendFrame({ v: 1, id, type: 'cancel', reason }).catch(() => {});
  }

  _handleFrame(frame) {
    const { header, payload } = frame;
    const { id, type } = header;
    if (type === 'worker.event' || type === 'worker.error' || type === 'worker.ready') {
      this.emit('workerEvent', header, payload);
      return;
    }
    const req = this._requests.get(id);
    if (!req) {
      // Late frames after cancel/end or unknown IDs must not be delivered to
      // another request; just account for them as diagnostics.
      if (type.startsWith('response.')) this.emit('orphanFrame', header);
      return;
    }
    if (type === 'response.start') {
      req._onResponseStart(header);
    } else if (type === 'response.data') {
      req._onResponseData(header, payload);
    } else if (type === 'response.end') {
      req._onResponseEnd();
    } else if (type === 'worker.error') {
      req._fail(new RpcRequestError(header.code || 'WORKER_ERROR', header.message || 'worker error', header));
    } else {
      req._fail(new RpcRequestError('PROTOCOL_UNKNOWN_TYPE', `unknown frame type ${type}`));
    }
  }

  _handleExit(info) {
    this._closed = true;
    const err = new RpcRequestError('WORKER_EXITED', `worker exited (code=${info.code}, signal=${info.signal})`, { exitInfo: info });
    this._transportError = err;
    for (const req of [...this._requests.values()]) req._fail(err);
    this.emit('closed', err);
  }

  _handleTransportError(err) {
    if (this._closed && this._transportError) return;
    this._closed = true;
    const wrapped = err instanceof RpcRequestError
      ? err
      : new RpcRequestError(err.code || 'WORKER_TRANSPORT_ERROR', err.message, { cause: err });
    this._transportError = wrapped;
    for (const req of [...this._requests.values()]) req._fail(wrapped);
    this.emit('closed', wrapped);
  }

  async close() {
    if (this._closed) return;
    this._closed = true;
    const err = new RpcRequestError('WORKER_CLOSED', 'request manager closed');
    this._transportError = err;
    for (const req of [...this._requests.values()]) req._fail(err);
  }
}

async function* normalizeBodyIterable(body, chunkBytes) {
  if (Buffer.isBuffer(body) || typeof body === 'string' || body instanceof Uint8Array) {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
    for (let i = 0; i < buf.length; i += chunkBytes) {
      yield buf.subarray(i, Math.min(buf.length, i + chunkBytes));
    }
    return;
  }
  if (typeof body[Symbol.asyncIterator] === 'function') {
    for await (const chunk of body) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      for (let i = 0; i < buf.length; i += chunkBytes) {
        yield buf.subarray(i, Math.min(buf.length, i + chunkBytes));
      }
    }
    return;
  }
  if (typeof body[Symbol.iterator] === 'function') {
    for (const chunk of body) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      for (let i = 0; i < buf.length; i += chunkBytes) {
        yield buf.subarray(i, Math.min(buf.length, i + chunkBytes));
      }
    }
    return;
  }
  throw new RpcRequestError('BAD_REQUEST_BODY', 'request body must be Buffer, string or iterable');
}
