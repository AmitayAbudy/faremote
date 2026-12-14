// One scrcpy 5.1 server session on the TV, run through the Pi's adb server
// (reached over the SSH tunnel at 127.0.0.1:<adbPort>).
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import net from 'node:net';
import { randomInt } from 'node:crypto';
import { config } from './config.js';
import { KEYS, encodeKey, encodeTextChunks, encodeResetVideo, VideoParser } from './protocol.js';

const REMOTE_JAR = '/data/local/tmp/scrcpy-server.jar';
const DEVICE_NAME_BYTES = 64;

const adbEnv = () => ({ ...process.env, ADB_SERVER_SOCKET: `tcp:127.0.0.1:${config.adbPort}` });

/** adb through the tunnel: run(args) for one-shot commands, spawn(args) for the server shell. */
export const tunnelAdb = {
  run(args, timeoutMs = 60000) {
    return new Promise(resolve => {
      const child = spawn(config.adbBin, args, { env: adbEnv() });
      let out = '', err = '';
      const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
      child.stdout.on('data', d => { out += d; });
      child.stderr.on('data', d => { err += d; });
      child.on('error', e => { clearTimeout(timer); resolve({ ok: false, out: '', error: e.message }); });
      child.on('close', code => {
        clearTimeout(timer);
        resolve(code === 0 ? { ok: true, out } : { ok: false, out, error: (err || out).trim() || `exit ${code}` });
      });
    });
  },
  spawn(args) {
    return spawn(config.adbBin, args, { env: adbEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  },
};

export class Session extends EventEmitter {
  constructor({ serial, video, adb = tunnelAdb, connect = net.connect,
    localJarSize, retryDelayMs = 100, retries = 50, startTimeoutMs = 20000 }) {
    super();
    this.serial = serial;
    this.video = Boolean(video);
    this.adb = adb;
    this.connect = connect;
    this.localJarSize = localJarSize ?? statSync(config.scrcpyJar).size;
    this.retryDelayMs = retryDelayMs;
    this.retries = retries;
    this.startTimeoutMs = startTimeoutMs;
    this.sockets = [];
    this.control = null;
    this.proc = null;
    this.ended = false;
  }

  _adb(...args) { return this.adb.run(['-s', this.serial, ...args]); }

  async start() {
    const st = await this._adb('shell', `wc -c < ${REMOTE_JAR} 2>/dev/null`);
    if (st.out.trim() !== String(this.localJarSize)) {
      const pushed = await this._adb('push', config.scrcpyJar, REMOTE_JAR);
      if (!pushed.ok) throw new Error(`could not copy scrcpy to the TV: ${pushed.error}`);
    }
    const scid = randomInt(0, 0x7fffffff).toString(16).padStart(8, '0');
    const fwd = await this._adb('forward', `tcp:${config.scrcpyPort}`, `localabstract:scrcpy_${scid}`);
    if (!fwd.ok) throw new Error(`adb forward failed: ${fwd.error}`);
    this.forwarded = true;

    this.proc = this.adb.spawn(['-s', this.serial, 'shell',
      `CLASSPATH=${REMOTE_JAR} app_process / com.genymobile.scrcpy.Server 5.1 scid=${scid} log_level=info ` +
      `tunnel_forward=true audio=false video=${this.video} control=true cleanup=false ` +
      'max_size=1280 video_bit_rate=2000000 max_fps=30']);
    this.proc.on('exit', () => this._end('the scrcpy server on the TV stopped'));

    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('the scrcpy server on the TV did not answer')), this.startTimeoutMs);
    });
    try {
      await Promise.race([this._handshake(), timeout]);
    } catch (e) {
      this.stop();
      throw e;
    } finally {
      clearTimeout(timer);
    }
    for (const s of this.sockets) {
      s.on('close', () => this._end('connection to the TV closed'));
      s.on('error', () => {});
    }
  }

  // The TV sends a dummy byte when it accepts the first socket, and its 64-byte name on
  // the first socket only after every socket is connected; then the video follows.
  async _handshake() {
    const first = await this._connectFirst();
    if (this.video) this.control = await this._connectPlain();
    else this.control = first;
    let buf = Buffer.alloc(0);
    await new Promise((resolve, reject) => {
      const onData = d => {
        buf = Buffer.concat([buf, d]);
        if (buf.length >= DEVICE_NAME_BYTES) { first.off('data', onData); first.off('close', onClose); first.pause(); resolve(); }
      };
      const onClose = () => reject(new Error('the TV closed the connection during setup'));
      first.on('data', onData);
      first.on('close', onClose);
      first.resume();
    });
    const rest = buf.subarray(DEVICE_NAME_BYTES);
    if (this.video) {
      const parser = new VideoParser();
      parser.on('codec', id => this.emit('codec', id));
      parser.on('session', s => this.emit('size', s));
      parser.on('packet', p => this.emit('packet', p));
      if (rest.length) parser.push(rest);
      first.on('data', d => parser.push(d));
    }
    this.control.on('data', () => {});  // device messages (clipboard etc.) are not used
    first.resume();
  }

  // Retries until the server is listening: through an adb forward, a connection always
  // succeeds, but it closes without the dummy byte while nothing listens on the TV.
  async _connectFirst() {
    const need = 1;  // the dummy byte
    for (let attempt = 0; attempt < this.retries; attempt++) {
      if (this.ended) throw new Error('session stopped');
      const result = await new Promise(resolve => {
        const socket = this.connect({ host: '127.0.0.1', port: config.scrcpyPort });
        let buf = Buffer.alloc(0);
        const onData = d => {
          buf = Buffer.concat([buf, d]);
          // Pause so nothing arriving before the next listener is attached gets lost.
          if (buf.length >= need) {
            cleanup();
            socket.pause();
            if (buf.length > need) socket.unshift(buf.subarray(need));
            resolve(socket);
          }
        };
        const onFail = () => { cleanup(); socket.destroy(); resolve(null); };
        const cleanup = () => {
          socket.off('data', onData); socket.off('close', onFail); socket.off('error', onFail);
        };
        socket.on('data', onData);
        socket.on('close', onFail);
        socket.on('error', onFail);
      });
      if (result) { this.sockets.push(result); return result; }
      await new Promise(r => setTimeout(r, this.retryDelayMs));
    }
    throw new Error('the scrcpy server on the TV did not answer');
  }

  async _connectPlain() {
    const socket = this.connect({ host: '127.0.0.1', port: config.scrcpyPort });
    this.sockets.push(socket);
    return socket;
  }

  _send(buf) {
    if (!this.control || this.ended) throw new Error('no session');
    this.control.write(buf);
  }

  key(name) {
    const code = KEYS[name];
    if (code === undefined) throw new Error(`unknown key ${name}`);
    this._send(encodeKey(0, code));
    this._send(encodeKey(1, code));
  }

  text(s) { for (const chunk of encodeTextChunks(s)) this._send(chunk); }

  resetVideo() { this._send(encodeResetVideo()); }

  get alive() { return !this.ended && Boolean(this.control); }

  // Unexpected end: report once, then clean up.
  _end(reason) {
    if (this.ended) return;
    this.ended = true;
    this.emit('closed', reason);
    this._cleanup();
  }

  stop() {
    if (!this.ended) { this.ended = true; }
    this._cleanup();
  }

  _cleanup() {
    for (const s of this.sockets) s.destroy();
    this.sockets = [];
    this.control = null;
    if (this.proc && !this.proc.killed) this.proc.kill();
    if (this.forwarded) {
      this.forwarded = false;
      this.adb.run(['-s', this.serial, 'forward', '--remove', `tcp:${config.scrcpyPort}`]);
    }
  }
}
