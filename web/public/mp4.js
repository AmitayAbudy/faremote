// Minimal fragmented-MP4 packaging for one H.264 video track, so the browser's
// Media Source player can show the TV's stream over plain HTTP.
// Times are in microseconds (timescale 1 000 000), like scrcpy's pts.

const TIMESCALE = 1000000;
const enc = new TextEncoder();

function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

const u8 = (...v) => new Uint8Array(v);
function u16(v) { return u8((v >>> 8) & 255, v & 255); }
function u32(v) { return u8((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255); }
function u64(v) { const hi = Math.floor(v / 2 ** 32); return concat([u32(hi), u32(v >>> 0)]); }
const zeros = n => new Uint8Array(n);

function box(type, ...payload) {
  const body = concat(payload);
  return concat([u32(8 + body.length), enc.encode(type), body]);
}
const full = (type, version, flags, ...payload) =>
  box(type, u8(version, (flags >>> 16) & 255, (flags >>> 8) & 255, flags & 255), ...payload);

const MATRIX = concat([u32(0x00010000), u32(0), u32(0), u32(0), u32(0x00010000), u32(0), u32(0), u32(0), u32(0x40000000)]);

/** Split an Annex-B byte stream into NAL units (without start codes). */
export function annexBToNalus(bytes) {
  const starts = [];
  for (let i = 0; i + 2 < bytes.length; i++) {
    if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 1) {
      starts.push(i + 3);
      i += 2;
    }
  }
  const nalus = [];
  for (let k = 0; k < starts.length; k++) {
    let end = k + 1 < starts.length ? starts[k + 1] - 3 : bytes.length;
    if (k + 1 < starts.length && end > 0 && bytes[end - 1] === 0) end--;  // 4-byte start code
    if (end > starts[k]) nalus.push(bytes.subarray(starts[k], end));
  }
  return nalus;
}

const hex2 = n => n.toString(16).padStart(2, '0');
/** "avc1.PPCCLL" from an SPS NAL unit. */
export const codecString = sps => `avc1.${hex2(sps[1])}${hex2(sps[2])}${hex2(sps[3])}`;

/** ftyp + moov for one video track. */
export function initSegment({ width, height, sps, pps }) {
  const avcC = box('avcC', u8(1, sps[1], sps[2], sps[3], 0xff, 0xe1), u16(sps.length), sps,
    u8(1), u16(pps.length), pps);
  const avc1 = box('avc1', zeros(6), u16(1), zeros(16), u16(width), u16(height),
    u32(0x00480000), u32(0x00480000), u32(0), u16(1), zeros(32), u16(0x0018), u16(0xffff), avcC);
  const stbl = box('stbl',
    full('stsd', 0, 0, u32(1), avc1),
    full('stts', 0, 0, u32(0)),
    full('stsc', 0, 0, u32(0)),
    full('stsz', 0, 0, u32(0), u32(0)),
    full('stco', 0, 0, u32(0)));
  const minf = box('minf',
    full('vmhd', 0, 1, u16(0), u16(0), u16(0), u16(0)),
    box('dinf', full('dref', 0, 0, u32(1), full('url ', 0, 1))),
    stbl);
  const mdia = box('mdia',
    full('mdhd', 0, 0, u32(0), u32(0), u32(TIMESCALE), u32(0), u16(0x55c4), u16(0)),
    full('hdlr', 0, 0, u32(0), enc.encode('vide'), zeros(12), enc.encode('VideoHandler\0')),
    minf);
  const trak = box('trak',
    full('tkhd', 0, 3, u32(0), u32(0), u32(1), u32(0), u32(0), zeros(8), u16(0), u16(0), u16(0), u16(0),
      MATRIX, u32(width << 16 >>> 0), u32(height << 16 >>> 0)),
    mdia);
  const moov = box('moov',
    full('mvhd', 0, 0, u32(0), u32(0), u32(TIMESCALE), u32(0), u32(0x00010000), u16(0x0100), u16(0),
      zeros(8), MATRIX, zeros(24), u32(2)),
    trak,
    box('mvex', full('trex', 0, 0, u32(1), u32(1), u32(0), u32(0), u32(0))));
  const ftyp = box('ftyp', enc.encode('iso5'), u32(512), enc.encode('iso5'), enc.encode('iso6'), enc.encode('mp41'));
  return concat([ftyp, moov]);
}

/** moof + mdat holding one frame. SPS, PPS and access-unit delimiters are left out of the sample. */
export function mediaSegment({ seq, baseTime, duration, key, nalus }) {
  const frame = nalus.filter(n => ![7, 8, 9].includes(n[0] & 0x1f));
  const data = concat(frame.flatMap(n => [u32(n.length), n]));
  const flags = key ? 0x02000000 : 0x01010000;
  const build = offset => box('moof',
    full('mfhd', 0, 0, u32(seq)),
    box('traf',
      full('tfhd', 0, 0x020000, u32(1)),
      full('tfdt', 1, 0, u64(baseTime)),
      full('trun', 0, 0x000701, u32(1), u32(offset), u32(duration), u32(data.length), u32(flags))));
  const moofSize = build(0).length;
  return concat([build(moofSize + 8), box('mdat', data)]);
}
