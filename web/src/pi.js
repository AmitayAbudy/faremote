// Access to the Pi (tvbox): run its `tv` command over SSH, and keep a tunnel
// to its adb server open so the TV's single ADB connection is shared.
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { config, sshOptions } from './config.js';

// Reuse one SSH connection for the frequent `tv` calls (saves the handshake each time).
const reuseOptions = ['-o', 'ControlMaster=auto', '-o', `ControlPath=${join(homedir(), '.ssh', 'tvremote-%C')}`,
  '-o', 'ControlPersist=120'];

// Quote one word for the remote shell.
const quote = s => `'${String(s).replaceAll("'", `'\\''`)}'`;

function runSsh(remoteWords, { sshBin = config.sshBin, timeoutMs = 20000 } = {}) {
  return new Promise(resolve => {
    const child = spawn(sshBin, [...sshOptions, ...reuseOptions, `root@${config.piHost}`, ...remoteWords]);
    let out = '', err = '', done = false;
    const finish = r => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({ ok: false, out: '', error: 'timed out' });
    }, timeoutMs);
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('error', e => finish({ ok: false, out: '', error: e.message }));
    child.on('close', code => {
      if (code === 0) finish({ ok: true, out });
      else finish({ ok: false, out: '', error: (err.trim() || out.trim() || `exit ${code}`) });
    });
  });
}

/** Run `tv <args>` on the Pi. Never rejects. */
export function runTv(args, opts = {}) {
  return runSsh(['tv', ...args.map(quote)], opts);
}

/** Parse the output of `tv status`. */
export function parseStatus(out) {
  const line = name => (out.match(new RegExp(`^${name}:\\s*(.*)$`, 'm')) || [])[1]?.trim() || '';
  const tv = line('TV');
  const m = tv.match(/\((.*), Android ([^)]*)\)/) || [];
  return { model: m[1] || '', android: m[2] || '', screen: line('screen'), onTop: line('on top') };
}

/** The TV's ADB serial (ip:port) from the Pi's /etc/tv.conf. */
export async function tvSerial(opts = {}) {
  const r = await runSsh([quote('. /etc/tv.conf; echo "$TV_IP:${TV_PORT:-5555}"')].map(s => `sh -c ${s}`), opts);
  if (!r.ok) throw new Error(r.error);
  const serial = r.out.trim();
  if (!/^[\d.]+:\d+$/.test(serial)) throw new Error(`bad TV address from the Pi: ${serial}`);
  return serial;
}

/** Keeps `ssh -N -L ...` running: local adbPort -> Pi adb server, local scrcpyPort -> Pi scrcpyPort. */
export class Tunnel extends EventEmitter {
  constructor({ sshBin = config.sshBin, restartDelayMs = 5000 } = {}) {
    super();
    this.sshBin = sshBin;
    this.restartDelayMs = restartDelayMs;
    this.child = null;
    this.stopped = true;
    this._up = false;
    this.timer = null;
  }
  get up() { return this._up; }
  start() {
    this.stopped = false;
    this._spawn();
  }
  _spawn() {
    const args = [...sshOptions,
      '-N', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3',
      '-L', `${config.adbPort}:127.0.0.1:5037`,
      '-L', `${config.scrcpyPort}:127.0.0.1:${config.scrcpyPort}`,
      `root@${config.piHost}`];
    const child = spawn(this.sshBin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    this.child = child;
    let err = '';
    child.stderr.on('data', d => { err += d; });
    // ssh -N prints nothing when the forwards are ready; treat "still running after 1 s" as up.
    const upTimer = setTimeout(() => { if (this.child === child) { this._up = true; this.emit('up'); } }, 1000);
    const onEnd = () => {
      clearTimeout(upTimer);
      if (this.child !== child) return;
      this.child = null;
      this._up = false;
      this.emit('down', err.trim());
      if (!this.stopped) this.timer = setTimeout(() => this._spawn(), this.restartDelayMs);
    };
    child.on('exit', onEnd);
    child.on('error', e => { err += e.message; onEnd(); });
  }
  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    const child = this.child;
    this.child = null;
    this._up = false;
    if (child) child.kill();
  }
}
