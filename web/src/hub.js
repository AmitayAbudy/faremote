// Owns the one scrcpy session: who is watching, when it stops for idleness, and the
// slower `tv key` fallback while no session is running.
import { EventEmitter } from 'node:events';
import { config } from './config.js';
import { KEYS, KEY_NAMES } from './protocol.js';
import { Session } from './session.js';
import { runTv as realRunTv, tvSerial as realTvSerial } from './pi.js';

const KIND_CONFIG = 0, KIND_KEY = 1, KIND_DELTA = 2;

/** Binary frame for the browser: [kind u8][pts u64 BE][data]. */
export function frame(packet) {
  const head = Buffer.alloc(9);
  head.writeUInt8(packet.config ? KIND_CONFIG : packet.key ? KIND_KEY : KIND_DELTA, 0);
  head.writeBigUInt64BE(packet.pts, 1);
  return Buffer.concat([head, packet.data]);
}

export class Hub extends EventEmitter {
  constructor({ makeSession = opts => new Session(opts), runTv = realRunTv, tvSerial = realTvSerial,
    idleMs = config.idleMs } = {}) {
    super();
    this.makeSession = makeSession;
    this.runTv = runTv;
    this.tvSerial = tvSerial;
    this.idleMs = idleMs;
    this.session = null;
    this._mode = 'off';           // 'off' | 'control' | 'video'
    this.viewers = new Set();
    this.lastSize = null;
    this.lastConfig = null;
    this.idleTimer = null;
    this.starting = null;
  }

  get mode() { return this._mode; }

  _state() { this.emit('state', { session: this._mode, viewers: this.viewers.size }); }

  _broadcast(msg) { for (const v of this.viewers) { try { v.send(msg); } catch { /* viewer gone */ } } }

  _resetIdle() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this._stopSession();
      this._broadcast(JSON.stringify({ type: 'stopped', reason: 'idle' }));
      this._state();
    }, this.idleMs);
  }

  _stopSession() {
    const s = this.session;
    this.session = null;
    this._mode = 'off';
    this.lastSize = null;
    this.lastConfig = null;
    if (s) { s.removeAllListeners(); s.stop(); }
  }

  /** Replace whatever runs now with a new session; resolves when it is ready (or failed). */
  async _startSession(video) {
    this._stopSession();
    const serial = await this.tvSerial();
    const s = this.makeSession({ serial, video });
    this.session = s;
    this._mode = video ? 'video' : 'control';
    s.on('size', size => {
      this.lastSize = size;
      this._broadcast(JSON.stringify({ type: 'size', ...size }));
    });
    s.on('packet', p => {
      if (p.config) this.lastConfig = p;
      this._broadcast(frame(p));
    });
    s.on('closed', reason => {
      if (this.session !== s) return;
      this._stopSession();
      this._broadcast(JSON.stringify({ type: 'stopped', reason }));
      this._state();
    });
    this._state();
    try {
      await s.start();
    } catch (e) {
      if (this.session === s) {
        this._stopSession();
        this._broadcast(JSON.stringify({ type: 'stopped', reason: e.message }));
        this._state();
      }
      throw e;
    }
  }

  _alive() { return Boolean(this.session && this.session.alive); }

  /** Start a session in the background unless one is running or starting. */
  _ensureSession() {
    if (this.session || this.starting) return;
    this.starting = this._startSession(this.viewers.size > 0)
      .catch(() => {})
      .finally(() => { this.starting = null; });
  }

  async press(name) {
    if (!(name in KEYS)) return { ok: false, error: 'unknown key' };
    this._resetIdle();
    if (this._alive()) {
      this.session.key(name);
      return { ok: true, via: 'scrcpy' };
    }
    this._ensureSession();
    const r = await this.runTv(['key', KEY_NAMES[name]]);
    return r.ok ? { ok: true, via: 'tv' } : { ok: false, via: 'tv', error: r.error };
  }

  async type(text) {
    if (!text) return { ok: true, via: 'none' };
    this._resetIdle();
    if (this._alive()) {
      this.session.text(text);
      return { ok: true, via: 'scrcpy' };
    }
    const r = await this.runTv(['text', text]);
    return r.ok ? { ok: true, via: 'tv' } : { ok: false, via: 'tv', error: r.error };
  }

  async watch(viewer) {
    this.viewers.add(viewer);
    this._resetIdle();
    if (this._mode === 'video' && this.session) {
      if (this.lastSize) viewer.send(JSON.stringify({ type: 'size', ...this.lastSize }));
      if (this.lastConfig) viewer.send(frame(this.lastConfig));
      if (this._alive()) this.session.resetVideo();
      this._state();
      return;
    }
    if (this.starting) await this.starting;
    try {
      await this._startSession(true);
    } catch { /* viewers were told via 'stopped' */ }
  }

  async unwatch(viewer) {
    if (!this.viewers.delete(viewer)) return;
    if (this.viewers.size === 0 && this._mode === 'video') {
      try { await this._startSession(false); } catch { /* next press retries */ }
    } else {
      this._state();
    }
  }

  stop() {
    clearTimeout(this.idleTimer);
    this._stopSession();
    this.viewers.clear();
  }
}
