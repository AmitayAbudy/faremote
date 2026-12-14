import { test } from 'node:test';
import assert from 'node:assert/strict';
import { annexBToNalus, initSegment, mediaSegment, codecString } from '../public/mp4.js';

const SPS = new Uint8Array([0x67, 0x42, 0xc0, 0x1f, 0xda, 0x01, 0x40]);
const PPS = new Uint8Array([0x68, 0xce, 0x3c, 0x80]);
const IDR = new Uint8Array([0x65, 0x88, 0x84, 0x00, 0x33]);
const sc = new Uint8Array([0, 0, 0, 1]);
const cat = (...parts) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; };

// Walk boxes: [{type, start, size}] for the given range, recursing into containers.
const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'dinf', 'mvex', 'moof', 'traf']);
function walk(buf, start = 0, end = buf.length, out = []) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let p = start;
  while (p < end) {
    const size = dv.getUint32(p);
    const type = String.fromCharCode(...buf.subarray(p + 4, p + 8));
    assert.ok(size >= 8 && p + size <= end, `box ${type} at ${p} has size ${size} beyond ${end}`);
    out.push({ type, start: p, size });
    if (CONTAINERS.has(type)) walk(buf, p + 8, p + size, out);
    p += size;
  }
  assert.equal(p, end, 'boxes fill their parent exactly');
  return out;
}

test('annexBToNalus splits on 3- and 4-byte start codes', () => {
  const nalus = annexBToNalus(cat(sc, SPS, new Uint8Array([0, 0, 1]), PPS, sc, IDR));
  assert.deepEqual(nalus.map(n => Array.from(n)), [Array.from(SPS), Array.from(PPS), Array.from(IDR)]);
});

test('codecString reads profile, constraints and level', () => {
  assert.equal(codecString(SPS), 'avc1.42c01f');
});

test('initSegment is ftyp + moov with an avcC holding the SPS and PPS', () => {
  const seg = initSegment({ width: 1280, height: 720, sps: SPS, pps: PPS });
  const boxes = walk(seg);
  const types = boxes.map(b => b.type);
  assert.deepEqual(types.slice(0, 2), ['ftyp', 'moov']);
  for (const t of ['mvhd', 'trak', 'tkhd', 'mdhd', 'hdlr', 'vmhd', 'stsd', 'stts', 'stsc', 'stsz', 'stco', 'mvex', 'trex']) {
    assert.ok(types.includes(t), `has ${t}`);
  }
  const at = seg.indexOf(0x61, 0); // find "avcC"
  const s = Buffer.from(seg).indexOf('avcC');
  assert.ok(s > 0 && at >= 0);
  const avcC = seg.subarray(s + 4);
  assert.deepEqual(Array.from(avcC.subarray(0, 6)), [1, 0x42, 0xc0, 0x1f, 0xff, 0xe1]);
  assert.equal((avcC[6] << 8) | avcC[7], SPS.length);
  assert.deepEqual(Array.from(avcC.subarray(8, 8 + SPS.length)), Array.from(SPS));
  const w = Buffer.from(seg).indexOf('avc1');
  const dv = new DataView(seg.buffer, seg.byteOffset);
  assert.equal(dv.getUint16(w + 4 + 24), 1280);
  assert.equal(dv.getUint16(w + 4 + 26), 720);
});

test('mediaSegment is moof + mdat; trun points at length-prefixed frame data', () => {
  const seg = mediaSegment({ seq: 3, baseTime: 66666, duration: 33333, key: true, nalus: [IDR] });
  const boxes = walk(seg);
  assert.deepEqual(boxes.filter(b => ['moof', 'mdat'].includes(b.type)).map(b => b.type), ['moof', 'mdat']);
  const dv = new DataView(seg.buffer, seg.byteOffset);
  const moof = boxes.find(b => b.type === 'moof');
  const mdat = boxes.find(b => b.type === 'mdat');
  const mfhd = boxes.find(b => b.type === 'mfhd');
  assert.equal(dv.getUint32(mfhd.start + 12), 3);
  const tfdt = boxes.find(b => b.type === 'tfdt');
  assert.equal(dv.getBigUint64(tfdt.start + 12), 66666n);
  const trun = boxes.find(b => b.type === 'trun');
  assert.equal(dv.getUint32(trun.start + 12), 1, 'one sample');
  const dataOffset = dv.getInt32(trun.start + 16);
  assert.equal(moof.start + dataOffset, mdat.start + 8, 'data offset lands on mdat payload');
  assert.equal(dv.getUint32(trun.start + 20), 33333, 'duration');
  assert.equal(dv.getUint32(trun.start + 24), 4 + IDR.length, 'size');
  assert.equal(dv.getUint32(trun.start + 28), 0x02000000, 'key frame flags');
  assert.equal(dv.getUint32(mdat.start + 8), IDR.length);
  assert.deepEqual(Array.from(seg.subarray(mdat.start + 12, mdat.start + 12 + IDR.length)), Array.from(IDR));
});

test('mediaSegment marks non-key frames and drops SPS/PPS from samples', () => {
  const P = new Uint8Array([0x41, 0x9a, 0x02]);
  const seg = mediaSegment({ seq: 4, baseTime: 0, duration: 33333, key: false, nalus: [SPS, PPS, P] });
  const boxes = walk(seg);
  const dv = new DataView(seg.buffer, seg.byteOffset);
  const trun = boxes.find(b => b.type === 'trun');
  assert.equal(dv.getUint32(trun.start + 28), 0x01010000);
  assert.equal(dv.getUint32(trun.start + 24), 4 + P.length);
});
