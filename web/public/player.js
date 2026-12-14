// Plays the TV's H.264 stream (frames from the server: [kind u8][pts u64][data]) in a
// <video> element through Media Source, which browsers allow on plain-HTTP pages
// (their WebCodecs decoder is limited to HTTPS). Each frame becomes a small MP4 fragment.
import { annexBToNalus, codecString, initSegment, mediaSegment } from './mp4.js';

const KIND_CONFIG = 0, KIND_KEY = 1;
const FRAME_US = 33333;          // frames are laid end to end, 1/30 s each; the TV sends at most 30 fps
const MS = typeof window !== 'undefined' ? (window.ManagedMediaSource || window.MediaSource) : undefined;

export const supported = Boolean(MS);

/** "avc1.PPCCLL" from the SPS in an Annex-B config packet, or null. */
export function codecFromConfig(bytes) {
  const sps = annexBToNalus(bytes).find(n => (n[0] & 0x1f) === 7);
  return sps && sps.length > 3 ? codecString(sps) : null;
}

export function createPlayer(video, { onError = () => {}, onFirstFrame = () => {} } = {}) {
  let size = { width: 1280, height: 720 };
  let ms = null, sb = null, url = null;
  let queue = [], seq = 1, time = 0, needKey = true, configKey = '', shown = false;

  video.muted = true;
  video.playsInline = true;
  video.disableRemotePlayback = true;   // required by Safari's ManagedMediaSource

  function teardown() {
    queue = [];
    sb = null;
    if (ms && ms.readyState === 'open') { try { ms.endOfStream(); } catch { /* closing anyway */ } }
    ms = null;
    if (url) { URL.revokeObjectURL(url); url = null; }
    video.removeAttribute('src');
    video.load();
  }

  function pump() {
    if (!sb || sb.updating || !queue.length) return;
    try {
      sb.appendBuffer(queue.shift());
    } catch (e) {
      if (e.name === 'QuotaExceededError') { trim(true); queue = []; needKey = true; return; }
      onError(`The picture could not be played (${e.message}).`);
    }
  }

  // Keep the picture live and the buffer small.
  function keepUp() {
    const b = video.buffered;
    if (!b.length) return;
    const end = b.end(b.length - 1);
    if (end - video.currentTime > 0.3) video.currentTime = Math.max(b.start(b.length - 1), end - 0.05);
    if (video.paused) video.play().catch(() => {});
  }

  function trim(all = false) {
    if (!sb || sb.updating || !video.buffered.length) return;
    const start = video.buffered.start(0);
    const until = all ? video.currentTime - 0.1 : video.currentTime - 10;
    if (until > start + 1) { try { sb.remove(start, until); } catch { /* next time */ } }
  }

  function start(sps, pps) {
    teardown();
    seq = 1; time = 0; needKey = true;
    const codec = codecString(sps);
    const type = `video/mp4; codecs="${codec}"`;
    if (MS.isTypeSupported && !MS.isTypeSupported(type)) {
      onError(`This browser can't play this TV's video format (${codec}).`);
      return;
    }
    ms = new MS();
    url = URL.createObjectURL(ms);
    video.src = url;
    ms.addEventListener('sourceopen', () => {
      sb = ms.addSourceBuffer(type);
      sb.addEventListener('updateend', () => { keepUp(); pump(); if (seq % 150 === 0) trim(); });
      sb.addEventListener('error', () => onError('The picture could not be played.'));
      queue.unshift(initSegment({ ...size, sps, pps }));
      pump();
    }, { once: true });
  }

  video.addEventListener('loadeddata', () => { if (!shown) { shown = true; onFirstFrame(); } });

  return {
    onSize(width, height) { size = { width, height }; },
    onFrame(buffer) {
      if (!supported) return;
      const view = new DataView(buffer);
      const kind = view.getUint8(0);
      const nalus = annexBToNalus(new Uint8Array(buffer, 9));
      if (kind === KIND_CONFIG) {
        const sps = nalus.find(n => (n[0] & 0x1f) === 7);
        const pps = nalus.find(n => (n[0] & 0x1f) === 8);
        if (!sps || !pps) return;
        const key = `${size.width}x${size.height}:${Array.from(sps).join(',')}:${Array.from(pps).join(',')}`;
        if (key !== configKey || !ms) { configKey = key; start(sps, pps); }
        needKey = true;
        return;
      }
      const isKey = kind === KIND_KEY;
      if (!ms) return;
      if (needKey && !isKey) return;
      if (queue.length > 60) { queue = []; needKey = true; return; }   // far behind: wait for a key frame
      needKey = false;
      queue.push(mediaSegment({ seq: seq++, baseTime: time, duration: FRAME_US, key: isKey, nalus }));
      time += FRAME_US;
      pump();
    },
    close() {
      teardown();
      configKey = ''; shown = false;
    },
  };
}
