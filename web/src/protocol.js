// scrcpy 5.1 wire format: control messages we send and the video stream we receive.
// See scrcpy doc/develop.md and app/tests/test_control_msg_serialize.c (v5.1).
import { EventEmitter } from 'node:events';

/** Remote buttons -> Android keycodes. */
export const KEYS = Object.freeze({
  UP: 19, DOWN: 20, LEFT: 21, RIGHT: 22, OK: 23, BACK: 4, HOME: 3, MENU: 82,
  VOL_UP: 24, VOL_DOWN: 25, MUTE: 164, PLAY_PAUSE: 85, WAKE: 224, SLEEP: 223,
});

/** Remote buttons -> Android key names, for `tv key ...` on the Pi. */
export const KEY_NAMES = Object.freeze({
  UP: 'KEYCODE_DPAD_UP', DOWN: 'KEYCODE_DPAD_DOWN', LEFT: 'KEYCODE_DPAD_LEFT', RIGHT: 'KEYCODE_DPAD_RIGHT',
  OK: 'KEYCODE_DPAD_CENTER', BACK: 'KEYCODE_BACK', HOME: 'KEYCODE_HOME', MENU: 'KEYCODE_MENU',
  VOL_UP: 'KEYCODE_VOLUME_UP', VOL_DOWN: 'KEYCODE_VOLUME_DOWN', MUTE: 'KEYCODE_VOLUME_MUTE',
  PLAY_PAUSE: 'KEYCODE_MEDIA_PLAY_PAUSE', WAKE: 'KEYCODE_WAKEUP', SLEEP: 'KEYCODE_SLEEP',
});

const TYPE_INJECT_KEYCODE = 0;
const TYPE_INJECT_TEXT = 1;
const TYPE_RESET_VIDEO = 17;
const TEXT_MAX_BYTES = 300;

/** Key event: action 0 = down, 1 = up. */
export function encodeKey(action, keycode) {
  const b = Buffer.alloc(14);
  b.writeUInt8(TYPE_INJECT_KEYCODE, 0);
  b.writeUInt8(action, 1);
  b.writeUInt32BE(keycode, 2);
  b.writeUInt32BE(0, 6);   // repeat
  b.writeUInt32BE(0, 10);  // metastate
  return b;
}

/** Text to type, split into messages of at most 300 UTF-8 bytes on character boundaries. */
export function encodeTextChunks(text) {
  const chunks = [];
  let current = '';
  for (const ch of text) {
    if (Buffer.byteLength(current + ch) > TEXT_MAX_BYTES) { chunks.push(current); current = ''; }
    current += ch;
  }
  if (current) chunks.push(current);
  return chunks.map(s => {
    const payload = Buffer.from(s, 'utf8');
    const head = Buffer.alloc(5);
    head.writeUInt8(TYPE_INJECT_TEXT, 0);
    head.writeUInt32BE(payload.length, 1);
    return Buffer.concat([head, payload]);
  });
}

/** Ask the TV for a fresh key frame (used when a second viewer joins). */
export function encodeResetVideo() {
  return Buffer.from([TYPE_RESET_VIDEO]);
}

/**
 * Parses the video socket after the dummy byte and device name:
 * u32 codec id, then 12-byte headers. A header with the top bit set is a session packet
 * (width, height); otherwise it is a media packet (config bit, key bit, 61-bit pts, u32 size, payload).
 * Emits 'codec' (id), 'session' ({width,height}), 'packet' ({config,key,pts,data}).
 */
export class VideoParser extends EventEmitter {
  constructor() {
    super();
    this.buf = Buffer.alloc(0);
    this.codecRead = false;
  }
  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      if (!this.codecRead) {
        if (this.buf.length < 4) return;
        this.codecRead = true;
        this.emit('codec', this.buf.readUInt32BE(0));
        this.buf = this.buf.subarray(4);
        continue;
      }
      if (this.buf.length < 12) return;
      if (this.buf[0] & 0x80) {
        this.emit('session', { width: this.buf.readUInt32BE(4), height: this.buf.readUInt32BE(8) });
        this.buf = this.buf.subarray(12);
        continue;
      }
      const size = this.buf.readUInt32BE(8);
      if (this.buf.length < 12 + size) return;
      const ptsFlags = this.buf.readBigUInt64BE(0);
      const data = Buffer.from(this.buf.subarray(12, 12 + size));
      this.buf = this.buf.subarray(12 + size);
      this.emit('packet', {
        config: Boolean(ptsFlags & (1n << 62n)),
        key: Boolean(ptsFlags & (1n << 61n)),
        pts: ptsFlags & ((1n << 61n) - 1n),
        data,
      });
    }
  }
}
