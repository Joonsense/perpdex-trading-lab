// ek-2 (owner 2026-12-03 "K만 크게, E 막기"): E cells blocked on every live route, K keeps margin size capped at 2x until 50 K closes,
// other cells at the venue minimum.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { familySize, FAMILY_SIZE, HIST_K_DEMOTE, histKDemoted } from '../lib/fcscalp/explore.mjs';

const ml = { margin_usd: 63.76, lev: 4, usd: 255.04, why: 'proven' };

test('ek-2 E cells are blocked', () => {
  const r = familySize('scalp E rev L6 z2.5 X30m none', ml, 10);
  assert.ok(r.block && /E cell blocked/.test(r.block));
  assert.equal(familySize({ id: 'scalp E mom L6 z5 X2h none hold' }, ml, 10).block !== undefined, true);
});

test('ek-2 K keeps $60+ margin, leverage capped at 2x below 50 K closes', () => {
  const r = familySize('scalp K rev L6 z4 X4h long', ml, 35).ml;
  assert.equal(r.lev, 2); assert.equal(r.usd, 127.52); assert.ok(r.usd >= 60); assert.match(r.why, /K 35\/50 closes, 2x/);
  const one = familySize('scalp K rev L30 z4 X30m long', { ...ml, lev: 1, usd: 63.76 }, 35).ml;
  assert.equal(one.usd, 63.76);
});

test('ek-2 K leverage free once 50 K closes exist', () => {
  assert.deepEqual(familySize('scalp K rev L6 z4 X4h long', ml, 50).ml, ml);
});

test('ek-2 other cells go at venue minimum and 1x', () => {
  const r = familySize('scalp mom L6 z2.5 X30m btc24', ml, 35).ml;
  assert.equal(r.lev, 1); assert.equal(r.usd, 0);
  assert.equal(Math.max(r.usd, Math.ceil(10 * 1.1)), 11);
});

test('ek-2 off reverts to the input', () => {
  const G = { ...FAMILY_SIZE, on: false };
  assert.deepEqual(familySize('scalp E rev L6', ml, 0, G), { ml });
});

// hk-1 (owner 2026-12-16): K long cells that lose on the 69 big move days go at the venue minimum, not blocked
test('hk-1 demoted K cell goes at venue minimum 1x and is not blocked', () => {
  const r = familySize('scalp K mom L30 z2.5 X4h long', ml, 50);
  assert.equal(r.block, undefined); assert.equal(r.ml.lev, 1); assert.equal(r.ml.usd, 0); assert.match(r.ml.why, /hk-1/);
  assert.equal(histKDemoted({ id: 'scalp K rev L30 z2.5 X2h long' }), true);
});
test('hk-1 leaves K shorts and K cells off the list alone', () => {
  assert.equal(histKDemoted('scalp K rev L6 z2.5 X2h short'), false);
  assert.equal(histKDemoted('scalp K rev L6 z4 X4h long'), false);
});
test('hk-1 off reverts to ek-2 sizing', () => {
  const r = familySize('scalp K mom L30 z2.5 X4h long', ml, 35, FAMILY_SIZE, { ...HIST_K_DEMOTE, on: false }).ml;
  assert.equal(r.lev, 2);
});
