import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTv, parseStatus, tvSerial, Tunnel } from '../src/pi.js';

const sshBin = fileURLToPath(new URL('./fixtures/fake-ssh.sh', import.meta.url));
const withMode = (mode, fn) => async () => {
  process.env.FAKE_SSH_MODE = mode;
  try { await fn(); } finally { delete process.env.FAKE_SSH_MODE; }
};

test('parseStatus reads the three tv status lines', () => {
  const out = 'TV:      192.168.1.60:5555 (BRAVIA 4K 2015, Android 7.0)\nscreen:  Awake\non top:  com.sony.dtv.tvx\n';
  assert.deepEqual(parseStatus(out), {
    model: 'BRAVIA 4K 2015', android: '7.0', screen: 'Awake', onTop: 'com.sony.dtv.tvx',
  });
});

test('runTv returns the output on success', withMode('status', async () => {
  const r = await runTv(['status'], { sshBin });
  assert.equal(r.ok, true);
  assert.match(r.out, /BRAVIA/);
}));

test('runTv turns a failure into ok:false with the tv error text', withMode('fail', async () => {
  const r = await runTv(['status'], { sshBin });
  assert.deepEqual(r, { ok: false, out: '', error: 'TV not reachable at 192.168.1.60:5555 (error: no devices)' });
}));

test('runTv passes an argument with spaces and quotes as one argument', withMode('echo', async () => {
  const r = await runTv(['text', `it's a "test" שלום`], { sshBin });
  assert.equal(r.out, `[tv]\n[text]\n[it's a "test" שלום]\n`);
}));

test('runTv gives up after timeoutMs', withMode('sleep', async () => {
  const t0 = Date.now();
  const r = await runTv(['status'], { sshBin, timeoutMs: 300 });
  assert.deepEqual(r, { ok: false, out: '', error: 'timed out' });
  assert.ok(Date.now() - t0 < 2000);
}));

test('tvSerial returns ip:port from the Pi', withMode('serial', async () => {
  assert.equal(await tvSerial({ sshBin }), '192.168.1.60:5555');
}));

test('tunnel restarts after exit', withMode('exit', async () => {
  const log = join(mkdtempSync(join(tmpdir(), 'tvr-')), 'spawns');
  process.env.FAKE_SSH_LOG = log;
  const tunnel = new Tunnel({ sshBin, restartDelayMs: 50 });
  let downs = 0;
  tunnel.on('down', () => downs++);
  tunnel.start();
  await new Promise(r => setTimeout(r, 400));
  tunnel.stop();
  delete process.env.FAKE_SSH_LOG;
  const spawns = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').length : 0;
  assert.ok(spawns >= 2, `spawned ${spawns} times`);
  assert.ok(downs >= 1);
  assert.equal(tunnel.up, false);
}));
