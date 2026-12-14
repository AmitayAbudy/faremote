import { test } from 'node:test';
import assert from 'node:assert/strict';
import { codecFromConfig } from '../public/player.js';

test('codecFromConfig reads profile, constraints and level from the SPS', () => {
  // 00 00 00 01 | 67 (SPS) | 42 c0 1f ... | 00 00 00 01 | 68 (PPS)
  const cfg = new Uint8Array([0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x1f, 0xda, 0, 0, 0, 1, 0x68, 0xce]);
  assert.equal(codecFromConfig(cfg), 'avc1.42c01f');
});

test('codecFromConfig returns null without an SPS', () => {
  assert.equal(codecFromConfig(new Uint8Array([0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80])), null);
});
