import { test } from 'node:test';
import assert from 'node:assert/strict';
import { friendlyApp } from '../public/names.js';

test('known apps get their real names', () => {
  assert.equal(friendlyApp('com.google.android.youtube.tv'), 'YouTube');
  assert.equal(friendlyApp('com.netflix.ninja'), 'Netflix');
  assert.equal(friendlyApp('com.sony.dtv.tvx'), 'live TV');
});

test('launchers read as the home screen', () => {
  assert.equal(friendlyApp('com.gathin.tvhome'), 'the home screen');
  assert.equal(friendlyApp('com.google.android.tvlauncher'), 'the home screen');
});

test('other apps use their most telling part, capitalized', () => {
  assert.equal(friendlyApp('com.stremio.one'), 'Stremio');
  assert.equal(friendlyApp('com.box.iceage.plus'), 'Iceage');
  assert.equal(friendlyApp('il.co.yes.android.tv'), 'Yes');
});

test('empty input has a fallback', () => {
  assert.equal(friendlyApp(''), 'an unknown app');
});
