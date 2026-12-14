import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KEYS, KEY_NAMES, encodeKey, encodeTextChunks, encodeResetVideo, VideoParser } from '../src/protocol.js';

const hex = b => Buffer.from(b).toString('hex');

test('every remote key has an Android keycode and a KEYCODE_ name', () => {
  assert.deepEqual(KEYS, { UP: 19, DOWN: 20, LEFT: 21, RIGHT: 22, OK: 23, BACK: 4, HOME: 3, MENU: 82,
    VOL_UP: 24, VOL_DOWN: 25, MUTE: 164, PLAY_PAUSE: 85, WAKE: 224, SLEEP: 223 });
  assert.deepEqual(Object.keys(KEY_NAMES).sort(), Object.keys(KEYS).sort());
  assert.equal(KEY_NAMES.OK, 'KEYCODE_DPAD_CENTER');
  assert.equal(KEY_NAMES.MUTE, 'KEYCODE_VOLUME_MUTE');
});

test('encodeKey matches the scrcpy keycode message (14 bytes)', () => {
  assert.equal(hex(encodeKey(1, 66)), '00' + '01' + '00000042' + '00000000' + '00000000');
});

test('encodeTextChunks matches the scrcpy text message', () => {
  const chunks = encodeTextChunks('hello, world!');
  assert.equal(chunks.length, 1);
  assert.equal(hex(chunks[0]), '01' + '0000000d' + Buffer.from('hello, world!').toString('hex'));
});

test('encodeTextChunks sends Hebrew as UTF-8', () => {
  const [c] = encodeTextChunks('שלום');
  assert.equal(c.readUInt32BE(1), 8);
  assert.equal(c.subarray(5).toString('utf8'), 'שלום');
});

test('encodeTextChunks ignores empty text', () => {
  assert.deepEqual(encodeTextChunks(''), []);
});

test('encodeTextChunks splits long text on character boundaries, max 300 bytes each', () => {
  const text = 'א'.repeat(200); // 400 bytes
  const chunks = encodeTextChunks(text);
  assert.equal(chunks.length, 2);
  for (const c of chunks) assert.ok(c.readUInt32BE(1) <= 300 && c.readUInt32BE(1) === c.length - 5);
  assert.equal(chunks.map(c => c.subarray(5).toString('utf8')).join(''), text);
});

test('encodeResetVideo is the one-byte message 17', () => {
  assert.equal(hex(encodeResetVideo()), '11');
});

function header(flags, pts, size) {
  const b = Buffer.alloc(12);
  b.writeBigUInt64BE((BigInt(flags) << 61n) | BigInt(pts), 0);
  b.writeUInt32BE(size, 8);
  return b;
}

test('VideoParser reads codec, session and packets even one byte at a time', () => {
  const session = Buffer.alloc(12);
  session[0] = 0x80; session.writeUInt32BE(1280, 4); session.writeUInt32BE(720, 8);
  const config = Buffer.from([0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x1f]);
  const frame = Buffer.from([0, 0, 0, 1, 0x65, 1, 2, 3, 4]);
  const stream = Buffer.concat([
    Buffer.from([0x68, 0x32, 0x36, 0x34]),       // "h264"
    session,
    header(0b010, 0, config.length), config,      // config packet
    header(0b001, 123456, frame.length), frame,   // key frame
  ]);
  const p = new VideoParser();
  const events = [];
  p.on('codec', id => events.push(['codec', id]));
  p.on('session', s => events.push(['session', s]));
  p.on('packet', pk => events.push(['packet', pk]));
  for (const byte of stream) p.push(Buffer.from([byte]));
  assert.deepEqual(events, [
    ['codec', 0x68323634],
    ['session', { width: 1280, height: 720 }],
    ['packet', { config: true, key: false, pts: 0n, data: config }],
    ['packet', { config: false, key: true, pts: 123456n, data: frame }],
  ]);
});
