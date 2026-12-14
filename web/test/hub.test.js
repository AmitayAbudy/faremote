import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Hub } from '../src/hub.js';

class FakeSession extends EventEmitter {
  constructor({ video }) { super(); this.video = video; this.keys = []; this.texts = []; this.resets = 0; this.stopped = false; }
  async start() { this.started = true; }
  get alive() { return this.started && !this.stopped; }
  key(k) { this.keys.push(k); }
  text(t) { this.texts.push(t); }
  resetVideo() { this.resets++; }
  stop() { this.stopped = true; }
}

function setup({ idleMs = 60000 } = {}) {
  const sessions = [];
  const tvCalls = [];
  const hub = new Hub({
    makeSession: opts => { const s = new FakeSession(opts); sessions.push(s); return s; },
    runTv: async args => { tvCalls.push(args); return { ok: true, out: '' }; },
    tvSerial: async () => '192.168.1.60:5555',
    idleMs,
  });
  return { hub, sessions, tvCalls };
}

const viewer = () => { const v = { got: [] }; v.send = m => v.got.push(m); return v; };
const tick = () => new Promise(r => setTimeout(r, 10));

test('first press without a session goes through tv and starts a control session', async () => {
  const { hub, sessions, tvCalls } = setup();
  const r = await hub.press('HOME');
  assert.deepEqual(r, { ok: true, via: 'tv' });
  assert.deepEqual(tvCalls, [['key', 'KEYCODE_HOME']]);
  await tick();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].video, false);
  const r2 = await hub.press('OK');
  assert.deepEqual(r2, { ok: true, via: 'scrcpy' });
  assert.deepEqual(sessions[0].keys, ['OK']);
  hub.stop();
});

test('unknown key is refused', async () => {
  const { hub, tvCalls } = setup();
  assert.deepEqual(await hub.press('FORMAT'), { ok: false, error: 'unknown key' });
  assert.equal(tvCalls.length, 0);
  hub.stop();
});

test('first watch starts a video session and packets reach the viewer framed', async () => {
  const { hub, sessions } = setup();
  const v = viewer();
  await hub.watch(v);
  const s = sessions.at(-1);
  assert.equal(s.video, true);
  s.emit('size', { width: 1280, height: 720 });
  s.emit('packet', { config: true, key: false, pts: 0n, data: Buffer.from([7, 7]) });
  s.emit('packet', { config: false, key: true, pts: 5n, data: Buffer.from([1]) });
  s.emit('packet', { config: false, key: false, pts: 6n, data: Buffer.from([2]) });
  assert.deepEqual(JSON.parse(v.got[0]), { type: 'size', width: 1280, height: 720 });
  assert.equal(v.got[1].toString('hex'), '00' + '0000000000000000' + '0707');
  assert.equal(v.got[2].toString('hex'), '01' + '0000000000000005' + '01');
  assert.equal(v.got[3].toString('hex'), '02' + '0000000000000006' + '02');
  hub.stop();
});

test('late viewer gets config and a reset_video', async () => {
  const { hub, sessions } = setup();
  await hub.watch(viewer());
  const s = sessions.at(-1);
  s.emit('size', { width: 1280, height: 720 });
  s.emit('packet', { config: true, key: false, pts: 0n, data: Buffer.from([7, 7]) });
  const late = viewer();
  await hub.watch(late);
  assert.equal(sessions.length, 1, 'no new session for a second viewer');
  assert.deepEqual(JSON.parse(late.got[0]), { type: 'size', width: 1280, height: 720 });
  assert.equal(late.got[1].toString('hex'), '00' + '0000000000000000' + '0707');
  assert.equal(s.resets, 1);
  hub.stop();
});

test('watch replaces a running control session with a video session', async () => {
  const { hub, sessions } = setup();
  await hub.press('HOME');
  await tick();
  await hub.watch(viewer());
  assert.equal(sessions.length, 2);
  assert.equal(sessions[0].stopped, true);
  assert.equal(sessions[1].video, true);
  hub.stop();
});

test('last viewer leaving goes back to a control session', async () => {
  const { hub, sessions } = setup();
  const v = viewer();
  await hub.watch(v);
  await hub.unwatch(v);
  assert.equal(sessions[0].stopped, true);
  assert.equal(sessions.at(-1).video, false);
  hub.stop();
});

test('idle timer stops session', async () => {
  const { hub, sessions } = setup({ idleMs: 50 });
  const v = viewer();
  await hub.watch(v);
  await new Promise(r => setTimeout(r, 120));
  assert.equal(sessions[0].stopped, true);
  assert.deepEqual(JSON.parse(v.got.at(-1)), { type: 'stopped', reason: 'idle' });
  assert.equal(hub.mode, 'off');
  hub.stop();
});

test('session closing unexpectedly tells viewers and goes off', async () => {
  const { hub, sessions } = setup();
  const v = viewer();
  const states = [];
  hub.on('state', st => states.push(st));
  await hub.watch(v);
  sessions[0].emit('closed', 'connection to the TV closed');
  assert.deepEqual(JSON.parse(v.got.at(-1)), { type: 'stopped', reason: 'connection to the TV closed' });
  assert.equal(hub.mode, 'off');
  assert.deepEqual(states.at(-1), { session: 'off', viewers: 1 });
  hub.stop();
});

test('typing without a session goes through tv text', async () => {
  const { hub, tvCalls } = setup();
  await hub.type('שלום');
  assert.deepEqual(tvCalls[0], ['text', 'שלום']);
  hub.stop();
});

test('empty text is ignored', async () => {
  const { hub, tvCalls } = setup();
  assert.deepEqual(await hub.type(''), { ok: true, via: 'none' });
  assert.equal(tvCalls.length, 0);
  hub.stop();
});
