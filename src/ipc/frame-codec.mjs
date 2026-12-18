// Binary frame codec for Gateway <-> Worker stdio IPC.
// Wire format (big-endian):
//   4 bytes frameLength (uint32) = 4 + jsonHeaderLength + payloadLength
//   4 bytes jsonHeaderLength (uint32)
//   N bytes JSON header (UTF-8)
//   M bytes binary payload
// Frame boundaries are independent of chunk boundaries.

export const PROTOCOL_VERSION = 1;
export const DEFAULT_MAX_FRAME_BYTES = 128 * 1024 * 1024;
export const MAX_HEADER_BYTES = 1024 * 1024;

export class FrameError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'FrameError';
    this.code = code;
    this.details = details;
  }
}

export function encodeFrame(header, payload = Buffer.alloc(0)) {
  if (!header || typeof header !== 'object' || Array.isArray(header)) {
    throw new FrameError('FRAME_BAD_HEADER', 'frame header must be an object');
  }
  const payloadBuf = Buffer.isBuffer(payload)
    ? payload
    : payload instanceof Uint8Array
      ? Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength)
      : typeof payload === 'string'
        ? Buffer.from(payload, 'utf8')
        : null;
  if (!payloadBuf) {
    throw new FrameError('FRAME_BAD_PAYLOAD', 'payload must be a Buffer, Uint8Array, string or omitted');
  }
  const headerObj = { v: PROTOCOL_VERSION, ...header };
  const headerBytes = Buffer.from(JSON.stringify(headerObj), 'utf8');
  if (headerBytes.length > MAX_HEADER_BYTES) {
    throw new FrameError('FRAME_HEADER_TOO_LARGE', `JSON header exceeds ${MAX_HEADER_BYTES} bytes`);
  }
  const frameLength = 4 + headerBytes.length + payloadBuf.length;
  if (frameLength > 0xffffffff) {
    throw new FrameError('FRAME_TOO_LARGE', 'frame length exceeds uint32');
  }
  const out = Buffer.allocUnsafe(8 + headerBytes.length + payloadBuf.length);
  out.writeUInt32BE(frameLength, 0);
  out.writeUInt32BE(headerBytes.length, 4);
  headerBytes.copy(out, 8);
  payloadBuf.copy(out, 8 + headerBytes.length);
  return out;
}

export class FrameParser {
  constructor({ maxFrameBytes = DEFAULT_MAX_FRAME_BYTES, maxHeaderBytes = MAX_HEADER_BYTES } = {}) {
    this.maxFrameBytes = maxFrameBytes;
    this.maxHeaderBytes = maxHeaderBytes;
    this._chunks = [];
    this._buffered = 0;
    this._need = null; // { frameLength, headerLength }
    this._totalFrames = 0;
  }

  get bufferedBytes() {
    return this._buffered;
  }

  /** Push a chunk; returns decoded frames. Throws FrameError on protocol violation. */
  push(chunk) {
    if (!Buffer.isBuffer(chunk)) chunk = Buffer.from(chunk);
    if (chunk.length === 0) return [];
    this._chunks.push(chunk);
    this._buffered += chunk.length;
    const frames = [];
    for (;;) {
      if (this._need === null) {
        if (this._buffered < 8) break;
        const head = this._peek(8);
        const frameLength = head.readUInt32BE(0);
        const headerLength = head.readUInt32BE(4);
        if (frameLength < 4) {
          throw new FrameError('FRAME_INVALID_LENGTH', `frameLength ${frameLength} is smaller than 4`, { frameLength });
        }
        if (frameLength > this.maxFrameBytes) {
          throw new FrameError('FRAME_TOO_LARGE', `frameLength ${frameLength} exceeds limit ${this.maxFrameBytes}`, {
            frameLength,
            maxFrameBytes: this.maxFrameBytes,
          });
        }
        if (headerLength > frameLength - 4) {
          throw new FrameError('FRAME_INVALID_HEADER_LENGTH', `headerLength ${headerLength} exceeds frameLength-4 ${frameLength - 4}`, {
            frameLength,
            headerLength,
          });
        }
        if (headerLength > this.maxHeaderBytes) {
          throw new FrameError('FRAME_HEADER_TOO_LARGE', `headerLength ${headerLength} exceeds limit ${this.maxHeaderBytes}`, {
            headerLength,
            maxHeaderBytes: this.maxHeaderBytes,
          });
        }
        this._need = { frameLength, headerLength };
      }
      const total = 4 + this._need.frameLength;
      if (this._buffered < total) break;
      const raw = this._take(total);
      const { frameLength, headerLength } = this._need;
      this._need = null;
      const headerBytes = raw.subarray(8, 8 + headerLength);
      const payloadLength = frameLength - 4 - headerLength;
      const payload = raw.subarray(8 + headerLength, 8 + headerLength + payloadLength);
      let header;
      try {
        header = JSON.parse(headerBytes.toString('utf8'));
      } catch (err) {
        throw new FrameError('FRAME_BAD_JSON', `invalid JSON header: ${err.message}`, { headerBytes: headerLength });
      }
      if (!header || typeof header !== 'object' || Array.isArray(header)) {
        throw new FrameError('FRAME_BAD_JSON', 'JSON header must be an object');
      }
      if (header.v !== undefined && header.v !== PROTOCOL_VERSION) {
        throw new FrameError('FRAME_UNSUPPORTED_VERSION', `unsupported protocol version ${header.v}`, { version: header.v });
      }
      if (typeof header.type !== 'string' || !header.type) {
        throw new FrameError('FRAME_BAD_HEADER', 'frame header.type must be a non-empty string');
      }
      if (typeof header.id !== 'string' || !header.id) {
        throw new FrameError('FRAME_BAD_HEADER', 'frame header.id must be a non-empty string');
      }
      this._totalFrames += 1;
      // Copy payload so callers never retain the internal accumulation buffer.
      frames.push({ header, payload: Buffer.from(payload) });
    }
    return frames;
  }

  /** Throws if any partial frame remains at end-of-stream. */
  finish() {
    if (this._buffered !== 0 || this._need !== null) {
      throw new FrameError('FRAME_TRUNCATED', `stream ended with ${this._buffered} buffered byte(s)`, {
        bufferedBytes: this._buffered,
        pendingFrame: this._need,
      });
    }
  }

  _peek(n) {
    if (this._chunks[0].length >= n) return this._chunks[0].subarray(0, n);
    const out = Buffer.allocUnsafe(n);
    let offset = 0;
    for (const c of this._chunks) {
      const take = Math.min(c.length, n - offset);
      c.copy(out, offset, 0, take);
      offset += take;
      if (offset === n) break;
    }
    return out;
  }

  _take(n) {
    const out = Buffer.allocUnsafe(n);
    let offset = 0;
    while (offset < n) {
      const c = this._chunks[0];
      const take = Math.min(c.length, n - offset);
      c.copy(out, offset, 0, take);
      offset += take;
      if (take === c.length) this._chunks.shift();
      else this._chunks[0] = c.subarray(take);
    }
    this._buffered -= n;
    return out;
  }
}
