// kt-1: K rev L6 z4 X4h long stop tightening (owner 2026-12-16)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { kTight, K_TIGHT, exploreExit } from '../lib/fcscalp/explore.mjs';
import { applyStopK } from '../lib/fcscalp/stopadapt.mjs';
import { betExit } from '../lib/fcscalp/bet.mjs';

const cell = 'scalp K rev L6 z4 X4h long';
const base = { cell, coin: 'ETH', side: 1, sl_bps: 250, tp_bps: 300 };

test('kt-1 caps the stop at 100 and sets trail 40/20, no tp', () => {
  const e = kTight(exploreExit(base, 7));
  assert.equal(e.sl_bps, 100); assert.equal(e.tp_bps, null);
  assert.equal(e.trail_act, 40); assert.equal(e.trail_give, 20); assert.equal(e.trail_frac, 0);
  assert.equal(e.k_tight, 'kt-1');
});
test('kt-1 never widens a tighter stop', () => {
  assert.equal(kTight({ ...base, sl_bps: 60 }).sl_bps, 60);
});
test('kt-1 applied after a widening stop k still caps at 100', () => {
  const e = kTight(applyStopK(exploreExit(base, 7), 1.5));
  assert.equal(e.sl_bps, 100);
});
test('kt-1 leaves other cells alone', () => {
  const o = { ...base, cell: 'scalp K rev L30 z2.5 X4h long' };
  assert.deepEqual(kTight(o), o);
});
test('kt-1 off returns the input', () => {
  assert.deepEqual(kTight(base, { ...K_TIGHT, on: false }), base);
});
test('bet exit keeps the kt-1 stop and trail act', () => {
  const e = betExit(kTight(base));
  assert.ok(e.sl_bps <= 100); assert.ok(e.trail_act <= 40);
});

import { costFirstOrder, COST_FIRST } from '../lib/fcscalp/explore.mjs';
test('cf-1 puts the cheapest venue first and keeps every venue', () => {
  const r = [{ v: 'hyperliquid', c: 20.1 }, { v: 'pacifica', c: 12 }, { v: 'lighter', c: 6.9 }, { v: 'extended', c: 9.7 }, { v: 'ondo', c: 14 }];
  const o = costFirstOrder(r, (x) => x.c).map((x) => x.v);
  assert.deepEqual(o, ['lighter', 'extended', 'pacifica', 'ondo', 'hyperliquid']);
});
test('cf-1 keeps the earlier order within the band', () => {
  const r = [{ v: 'a', c: 9.9 }, { v: 'b', c: 8.1 }];
  assert.deepEqual(costFirstOrder(r, (x) => x.c).map((x) => x.v), ['a', 'b']);
});
test('cf-1 off keeps the input order', () => {
  const r = [{ v: 'a', c: 20 }, { v: 'b', c: 5 }];
  assert.deepEqual(costFirstOrder(r, (x) => x.c, { ...COST_FIRST, on: false }), r);
});
