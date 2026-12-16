// sa-1: replay order, one grid step with both halves agreeing, r bounded and never 0, cluster guard, hold parse, stop scale.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STOP_ADAPT as A, simPath, stepK, stepR, clusterGuard, riskR, stopK, applyStopK, holdOf, followStops, adaptCells } from '../lib/fcscalp/stopadapt.mjs';

const bars = (rows) => new Map(rows.map((b, i) => [6000 + i * 60, b]));

test('simPath: the stop wins a bar that touches both, trail after act, time exit at the last close', () => {
  const p = { side: 1, t0: 6000, t1: 6000 + 600, entry: 100, sl: 100, act: 150, give: 8, frac: 0.4 };
  // bar 0 low 98.9 (-110bp) and high 102 -> stop first
  assert.deepEqual(simPath(bars([[100, 102, 98.9, 101]]), p, 1, 2), { g: -102, why: 'stop' });
  // same bar with k 1.25 survives the 110bp low; trail start 300 not reached -> time exit at close +100bp
  assert.equal(simPath(bars([[100, 102, 98.9, 101]]), { ...p, act: 300 }, 1.25, 2).why, 'time');
  // peak +300 then a close at +150: give = max(8, 0.4*300) = 120, 150 <= 180 -> trail at the close
  const r = simPath(bars([[100, 103, 100, 102.9], [102.9, 102.9, 101.6, 101.5]]), p, 1, 2);
  assert.equal(r.why, 'trail');
  const short = simPath(bars([[100, 101.2, 99.5, 100]]), { ...p, side: -1 }, 1, 2);
  assert.deepEqual(short, { g: -102, why: 'stop' });
});

const st = (m) => Object.fromEntries(Object.entries(m).map(([k, [mean, h1, h2]]) => [k, { n: 500, mean, h1, h2, stop_pct: 10 }]));

test('stepK: moves one grid step toward a best k that wins in both halves, else keeps', () => {
  const s = st({ 0.6: [-10, -9, -11], 0.8: [-12, -11, -13], 1: [-15, -14, -16], 1.25: [-16, -15, -17], 1.6: [-18, -17, -19] });
  assert.equal(stepK(1, s).k, 0.8);
  assert.equal(stepK(0.8, s).k, 0.6);
  // best overall but loses one half -> no move
  const s2 = st({ 0.6: [-10, -20, 0], 0.8: [-15, -14, -16], 1: [-15, -14, -16], 1.25: [-16, -15, -17], 1.6: [-18, -17, -19] });
  assert.equal(stepK(1, s2).k, 1);
  // small paper sample: live regret may widen one step only
  assert.equal(stepK(1, {}, { n: 3, regret_bps: 40 }).k, 1.25);
  assert.equal(stepK(1, {}, { n: 2, regret_bps: 400 }).k, 1);
  assert.equal(stepK(1.6, {}, { n: 9, regret_bps: 400 }).k, 1.6);
});

test('stepR: one step, inside r_min..r_max, never 0', () => {
  let r = 1;
  for (let i = 0; i < 10; i++) r = stepR(r, null, { n: 10, mean: -50 }).r;
  assert.equal(r, A.r_min);
  assert.ok(r > 0);
  assert.equal(stepR(1, { h1: 5, h2: 6 }, { n: 10, mean: 20 }, 0).r, 1.25);
  assert.equal(stepR(1.25, { h1: 5, h2: 6 }, { n: 10, mean: 20 }, 0).r, 1.25);
  assert.equal(stepR(0.5, null, null, null).r, 0.75);   // drifts back toward neutral
});

test('clusterGuard and riskR: two same side stops in 30 min halve r for an hour, floor r_min/2', () => {
  const now = 10_000_000_000;
  const closes = [{ at: now - 20 * 60e3, side: 1, reason: 'cell_stop' }, { at: now - 10 * 60e3, side: 1, reason: 'stop' }, { at: now - 5 * 60e3, side: -1, reason: 'time' }];
  const g = clusterGuard(closes, now);
  assert.ok(g[1]); assert.equal(g[-1], undefined);
  const state = { on: true, cells: { c: { k: 0.8, r: 0.5, r_why: 'x' } } };
  assert.equal(riskR(state, 'c', 1, now, g).r, A.r_min / 2);
  assert.equal(riskR(state, 'c', -1, now, g).r, 0.5);
  assert.equal(riskR(null, 'c', 1, now, g).r, 0.5);
  assert.equal(riskR(state, 'c', 1, now + 2 * 3600e3, g).r, 0.5);
  assert.equal(stopK(state, 'c'), 0.8); assert.equal(stopK(state, 'zz'), 1); assert.equal(stopK(null, 'c'), 1);
});

test('applyStopK and holdOf', () => {
  assert.deepEqual(applyStopK({ sl_bps: 100, tp_bps: null }, 1.25), { sl_bps: 125, tp_bps: null, stop_k: 1.25 });
  const e = { sl_bps: 100 }; assert.equal(applyStopK(e, 1), e);
  assert.equal(holdOf('scalp K rev L30 z2.5 X4h long'), 14400);
  assert.equal(holdOf('scalp E rev L6 z3 X30m none'), 1800);
  assert.equal(holdOf('scalp X60s'), 60);
  assert.equal(holdOf('nothing'), 3600);
});

test('followStops: after the stop the price comes back -> positive regret; adaptCells records changes', () => {
  const t = 6000 * 1000, m = new Map();
  for (let i = 0; i < 70; i++) m.set(6000 + i * 60, [100, 100.5, 99.5, i < 30 ? 99 : 100.2]);
  const rows = followStops([{ at: t, coin: 'X', side: 1, entry: 100, bps: -100, reason: 'cell_stop', vid: 'c X1h', held_h: 0 }], () => m, t + 7200e3, holdOf);
  assert.equal(rows.length, 1); assert.ok(rows[0].regret_bps > 100); assert.equal(rows[0].back_to_entry, true);
  const s = st({ 0.6: [-10, -9, -11], 0.8: [-12, -11, -13], 1: [-15, -14, -16], 1.25: [-16, -15, -17], 1.6: [-18, -17, -19] });
  const out = adaptCells({ stats: { c: s }, prev: {}, now: 1 });
  assert.equal(out.cells.c.k, 0.8); assert.equal(out.changes.length, 1);
});

test('adaptCells: a cell steps at most once per every_ms', async () => {
  const { adaptCells, STOP_ADAPT } = await import('../lib/fcscalp/stopadapt.mjs');
  const g = (m1, m2) => ({ n: 400, mean: m1, h1: m1, h2: m1, stop_pct: 10 });
  const stats = { c: { 0.6: g(-5), 0.8: g(-10), 1: g(-30), 1.25: g(-40), 1.6: g(-50) } };
  const now = 10_000_000_000;
  const a = adaptCells({ stats, prev: { c: { k: 1, r: 1, step_at: 0 } }, now });
  assert.equal(a.cells.c.k, 0.8);
  const b = adaptCells({ stats, prev: a.cells, now: now + 120_000 });
  assert.equal(b.cells.c.k, 0.8); assert.equal(b.changes.length, 0);
  const c = adaptCells({ stats, prev: b.cells, now: now + STOP_ADAPT.every_ms });
  assert.equal(c.cells.c.k, 0.6);
});
