import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { createServer } from '../src/server.js';

const STATUS = 'TV:      192.168.1.60:5555 (BRAVIA 4K 2015, Android 7.0)\nscreen:  Awake\non top:  com.sony.dtv.tvx\n';

class FakeHub extends EventEmitter {
  constructor() { super(); this.calls = []; this.mode = 'off'; }
  async press(k) { this.calls.push(['press', k]); return k === 'NOPE' ? { ok: false, error: 'unknown key' } : { ok: true, via: 'tv' }; }
  async type(t) { this.calls.push(['type', t]); return { ok: true, via: 'tv' }; }
  async watch(v) { this.calls.push(['watch']); this.viewer = v; }
  async unwatch(v) { this.calls.push(['unwatch', v === this.viewer]); }
}

async function start(runTv) {
  const pub = mkdtempSync(join(tmpdir(), 'tvr-pub-'));
  writeFileSync(join(pub, 'index.html'), '<h1>TV</h1>');
  const hub = new FakeHub();
  const tunnel = { up: true };
  const server = createServer({ hub, runTv, tunnel, publicDir: pub });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { hub, server, base, close: () => new Promise(r => server.close(r)) };
}

const okTv = calls => async args => { calls.push(args); return args[0] === 'status' ? { ok: true, out: STATUS } : { ok: true, out: 'b.app\na.app\n' }; };
const post = (url, body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('GET / serves the page', async () => {
  const t = await start(okTv([]));
  const r = await fetch(`${t.base}/`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/html/);
  assert.equal(await r.text(), '<h1>TV</h1>');
  assert.equal((await fetch(`${t.base}/../package.json`)).status, 404);
  await t.close();
});

test('GET /api/status returns the parsed TV status', async () => {
  const t = await start(okTv([]));
  const body = await (await fetch(`${t.base}/api/status`)).json();
  assert.deepEqual(body, { ok: true, tunnel: true, session: 'off',
    tv: { model: 'BRAVIA 4K 2015', android: '7.0', screen: 'Awake', onTop: 'com.sony.dtv.tvx' } });
  await t.close();
});

test('GET /api/status passes the tv error on with 502', async () => {
  const t = await start(async () => ({ ok: false, out: '', error: 'TV not reachable at 192.168.1.60:5555 (offline)' }));
  const r = await fetch(`${t.base}/api/status`);
  assert.equal(r.status, 502);
  const body = await r.json();
  assert.equal(body.ok, false);
  assert.equal(body.error, 'TV not reachable at 192.168.1.60:5555 (offline)');
  await t.close();
});

test('GET /api/apps lists packages', async () => {
  const t = await start(okTv([]));
  assert.deepEqual(await (await fetch(`${t.base}/api/apps`)).json(), { ok: true, apps: ['b.app', 'a.app'] });
  await t.close();
});

test('POST /api/action runs known actions only', async () => {
  const calls = [];
  const t = await start(okTv(calls));
  assert.equal((await post(`${t.base}/api/action`, { action: 'format' })).status, 400);
  assert.equal((await post(`${t.base}/api/action`, { action: 'restart', app: 'com.x' })).status, 200);
  assert.equal((await post(`${t.base}/api/action`, { action: 'reboot' })).status, 200);
  assert.deepEqual(calls, [['restart', 'com.x'], ['reboot']]);
  await t.close();
});

test('app names are validated', async () => {
  const calls = [];
  const t = await start(okTv(calls));
  assert.equal((await post(`${t.base}/api/action`, { action: 'restart', app: 'x; reboot' })).status, 400);
  assert.equal((await post(`${t.base}/api/open`, { app: '../etc' })).status, 400);
  assert.equal((await post(`${t.base}/api/open`, { app: 'com.google.android.youtube.tv' })).status, 200);
  assert.deepEqual(calls, [['restart', 'com.google.android.youtube.tv']]);
  await t.close();
});

test('bad JSON is a 400', async () => {
  const t = await start(okTv([]));
  const r = await fetch(`${t.base}/api/action`, { method: 'POST', body: '{nope' });
  assert.equal(r.status, 400);
  await t.close();
});

function wsOpen(base) {
  const ws = new WebSocket(base.replace('http', 'ws') + '/ws');
  ws.msgs = [];
  ws.on('message', m => ws.msgs.push(String(m)));
  return new Promise(r => ws.on('open', () => r(ws)));
}

test('WS key, text, watch and close reach the hub', async () => {
  const t = await start(okTv([]));
  const ws = await wsOpen(t.base);
  ws.send(JSON.stringify({ type: 'key', key: 'HOME' }));
  ws.send(JSON.stringify({ type: 'text', text: 'שלום' }));
  ws.send(JSON.stringify({ type: 'watch' }));
  ws.send(JSON.stringify({ type: 'key', key: 'NOPE' }));
  await new Promise(r => setTimeout(r, 100));
  assert.deepEqual(t.hub.calls.slice(0, 4), [['press', 'HOME'], ['type', 'שלום'], ['watch'], ['press', 'NOPE']]);
  assert.ok(ws.msgs.some(m => m === JSON.stringify({ type: 'error', error: 'unknown key' })));
  ws.close();
  await new Promise(r => setTimeout(r, 100));
  assert.deepEqual(t.hub.calls.at(-1), ['unwatch', true]);
  await t.close();
});
