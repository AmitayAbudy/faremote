import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Duplex } from 'node:stream';
import { EventEmitter } from 'node:events';
import { Session } from '../src/session.js';
import { encodeKey } from '../src/protocol.js';

// A socket the test can feed bytes into and read what the session wrote.
function fakeSocket() {
  const written = [];
  const s = new Duplex({
    read() {},
    write(chunk, _enc, cb) { written.push(Buffer.from(chunk)); cb(); },
  });
  s.written = written;
  return s;
}

function fakeAdb({ remoteJarSize = '734514' } = {}) {
  const calls = [];
  const proc = new EventEmitter();
  proc.kill = () => { proc.killed = true; };
  return {
    calls, proc,
    async run(args) {
      calls.push(args);
      if (args.includes('shell') && /wc -c/.test(args.at(-1))) return { ok: true, out: `${remoteJarSize}\n` };
      return { ok: true, out: '' };
    },
    spawn(args) { calls.push(['SPAWN', ...args]); return proc; },
  };
}

const name64 = () => { const b = Buffer.alloc(64); b.write('BRAVIA'); return b; };

function videoBytes() {
  const session = Buffer.alloc(12);
  session[0] = 0x80; session.writeUInt32BE(1280, 4); session.writeUInt32BE(720, 8);
  const head = Buffer.alloc(12);
  head.writeBigUInt64BE((1n << 61n) | 5n, 0);
  head.writeUInt32BE(3, 8);
  return Buffer.concat([Buffer.from([0x68, 0x32, 0x36, 0x34]), session, head, Buffer.from([9, 9, 9])]);
}

// connect() hands out the sockets in order and sends what the TV would send, in the
// TV's order: the dummy byte on accepting the first socket, the device name only once
// every socket is connected, then the video.
function fakeConnect(video, { sendName = true } = {}) {
  const sockets = [];
  const total = video ? 2 : 1;
  const connect = () => {
    const s = fakeSocket();
    sockets.push(s);
    const count = sockets.length;
    setImmediate(() => {
      if (count === 1) sockets[0].push(Buffer.from([0]));
      if (count === total && sendName) {
        sockets[0].push(name64());
        if (video) sockets[0].push(videoBytes());
      }
    });
    return s;
  };
  return { connect, sockets };
}

const opts = (adb, connect, video) => ({ serial: '192.168.1.60:5555', video, adb, connect, localJarSize: 734514, retryDelayMs: 5 });

test('start skips the push when the jar on the TV has the same size', async () => {
  const adb = fakeAdb();
  const { connect } = fakeConnect(false);
  const s = new Session(opts(adb, connect, false));
  await s.start();
  assert.equal(adb.calls.filter(c => c.includes('push')).length, 0);
  s.stop();
});

test('start pushes the jar once when the size differs', async () => {
  const adb = fakeAdb({ remoteJarSize: '' });
  const { connect } = fakeConnect(false);
  const s = new Session(opts(adb, connect, false));
  await s.start();
  assert.equal(adb.calls.filter(c => c.includes('push')).length, 1);
  s.stop();
});

test('server command names scrcpy 5.1, the video option and the same scid as the forward', async () => {
  for (const video of [true, false]) {
    const adb = fakeAdb();
    const { connect } = fakeConnect(video);
    const s = new Session(opts(adb, connect, video));
    await s.start();
    const fwd = adb.calls.find(c => c.includes('forward'));
    const scid = fwd.at(-1).match(/^localabstract:scrcpy_([0-9a-f]{8})$/)[1];
    const cmd = adb.calls.find(c => c[0] === 'SPAWN').at(-1);
    assert.match(cmd, /com\.genymobile\.scrcpy\.Server 5\.1 /);
    assert.match(cmd, new RegExp(`scid=${scid} `));
    assert.match(cmd, new RegExp(` video=${video} `));
    assert.match(cmd, / tunnel_forward=true /);
    assert.match(cmd, / audio=false /);
    assert.match(cmd, / cleanup=false /);  // keep the jar on the TV so the next start skips the push
    s.stop();
  }
});

test('with video, size and packets are emitted and keys go to the control socket', async () => {
  const adb = fakeAdb();
  const { connect, sockets } = fakeConnect(true);
  const s = new Session(opts(adb, connect, true));
  const sizes = [], packets = [];
  s.on('size', x => sizes.push(x));
  s.on('packet', p => packets.push(p));
  await s.start();
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(sizes, [{ width: 1280, height: 720 }]);
  assert.equal(packets.length, 1);
  assert.equal(packets[0].key, true);
  s.key('HOME');
  const control = sockets[1];
  assert.deepEqual(Buffer.concat(control.written), Buffer.concat([encodeKey(0, 3), encodeKey(1, 3)]));
  s.stop();
});

test('retries the first connection until the dummy byte arrives', async () => {
  const adb = fakeAdb();
  let n = 0;
  const sockets = [];
  const connect = () => {
    const s = fakeSocket();
    sockets.push(s);
    n++;
    const attempt = n;
    setImmediate(() => {
      if (attempt < 3) s.destroy();                      // server not listening yet
      else if (attempt === 3) s.push(Buffer.concat([Buffer.from([0]), name64()]));
    });
    return s;
  };
  const s = new Session(opts(adb, connect, false));
  await s.start();
  assert.equal(n, 3);
  s.stop();
});

test('control socket ending emits closed once; stop removes the forward', async () => {
  const adb = fakeAdb();
  const { connect, sockets } = fakeConnect(false);
  const s = new Session(opts(adb, connect, false));
  let closed = 0;
  s.on('closed', () => closed++);
  await s.start();
  sockets[0].push(null);
  sockets[0].destroy();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(closed, 1);
  s.stop();
  assert.ok(adb.calls.some(c => c.includes('forward') && c.includes('--remove')));
  assert.equal(adb.proc.killed, true);
});

test('start fails instead of hanging when the TV never sends its name', async () => {
  const adb = fakeAdb();
  const { connect } = fakeConnect(true, { sendName: false });
  const s = new Session({ ...opts(adb, connect, true), startTimeoutMs: 200 });
  await assert.rejects(s.start(), /did not answer/);
  assert.ok(adb.calls.some(c => c.includes('forward') && c.includes('--remove')));
});
