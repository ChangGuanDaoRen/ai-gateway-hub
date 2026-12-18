import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeFrame, FrameParser, FrameError } from '../../src/ipc/frame-codec.mjs';

test('frame codec: roundtrip header + binary payload', () => {
  const payload = Buffer.from([0, 1, 2, 255, 10, 13]);
  const frame = encodeFrame({ id: 'r1', type: 'request.data', seq: 3 }, payload);
  assert.equal(frame.readUInt32BE(0), 4 + frame.readUInt32BE(4) + payload.length);
  const parser = new FrameParser();
  const out = parser.push(frame);
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].header, { v: 1, id: 'r1', type: 'request.data', seq: 3 });
  assert.deepEqual(out[0].payload, payload);
  parser.finish();
});

test('frame codec: partial chunks and multiple frames in one chunk', () => {
  const f1 = encodeFrame({ id: 'a', type: 'request.start', path: '/你好' }, Buffer.from('one'));
  const f2 = encodeFrame({ id: 'b', type: 'response.data', seq: 0 }, Buffer.from('two'));
  const both = Buffer.concat([f1, f2]);
  const parser = new FrameParser();
  const got = [];
  for (let i = 0; i < both.length; i += 3) {
    got.push(...parser.push(both.subarray(i, i + 3)));
  }
  assert.equal(got.length, 2);
  assert.equal(got[0].header.path, '/你好');
  assert.equal(got[0].payload.toString(), 'one');
  assert.equal(got[1].payload.toString(), 'two');
  parser.finish();
});

test('frame codec: truncated frame throws on finish', () => {
  const frame = encodeFrame({ id: 'x', type: 'response.data', seq: 0 }, Buffer.from('abcdef'));
  const parser = new FrameParser();
  assert.deepEqual(parser.push(frame.subarray(0, frame.length - 2)), []);
  assert.throws(() => parser.finish(), (err) => err instanceof FrameError && err.code === 'FRAME_TRUNCATED');
});

test('frame codec: rejects bad JSON, oversized frame, invalid header length and version', () => {
  const badJson = Buffer.from([0, 0, 0, 8, 0, 0, 0, 4, 0x7b, 0x62, 0x61, 0x64]);
  assert.throws(() => new FrameParser().push(badJson), (err) => err.code === 'FRAME_BAD_JSON');

  const oversized = Buffer.alloc(8);
  oversized.writeUInt32BE(1000, 0);
  oversized.writeUInt32BE(10, 4);
  assert.throws(() => new FrameParser({ maxFrameBytes: 100 }).push(oversized), (err) => err.code === 'FRAME_TOO_LARGE');

  const badHeaderLen = Buffer.alloc(8);
  badHeaderLen.writeUInt32BE(8, 0);
  badHeaderLen.writeUInt32BE(10, 4);
  assert.throws(() => new FrameParser().push(badHeaderLen), (err) => err.code === 'FRAME_INVALID_HEADER_LENGTH');

  const wrongVersion = encodeFrame({ v: 99, id: 'x', type: 'request.end' });
  assert.throws(() => new FrameParser().push(wrongVersion), (err) => err.code === 'FRAME_UNSUPPORTED_VERSION');
});

test('frame codec: encode validates header/payload', () => {
  assert.throws(() => encodeFrame(null), (err) => err.code === 'FRAME_BAD_HEADER');
  assert.throws(() => encodeFrame({ id: 'x', type: 'a' }, 123), (err) => err.code === 'FRAME_BAD_PAYLOAD');
});
