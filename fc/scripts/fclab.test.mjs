// fclab: data merge, series prep, families fire where they should, the simulator's exit order, daily t and walk forward.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.FCOPP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fclab-test-'));
const { toRows, mergeRows } = await import('../lib/fclab/data.mjs');
const { prep, rollZ, FAMILIES, simulate, stats, judgeLab, runCoin, LAB_GRID, LAB_EXITS, configId } = await import('../lib/fclab/lab.mjs');

// flat bars with 10bp range around 100, minute spaced
const flat = (n, t0 = 1_000_000 * 60) => Array.from({ length: n }, (_, i) => [t0 + i * 60, 100, 100.05, 99.95, 100, 10, 5]);

test('data: only closed klines, merge keeps unique ascending rows inside the window', () => {
  const k = [[60_000, '1', '2', '0.5', '1.5', '10', 119_999, 0, 0, '6'], [120_000, '1', '2', '0.5', '1.5', '10', 179_999, 0, 0, '6']];
  assert.deepEqual(toRows(k, 150_000), [[60, 1, 2, 0.5, 1.5, 10, 6]]);
  const m = mergeRows([[60, 1, 1, 1, 1, 1, 1], [120, 1, 1, 1, 1, 1, 1]], [[120, 2, 2, 2, 2, 2, 2], [180, 3, 3, 3, 3, 3, 3]], 200, 1);
  assert.deepEqual(m.map((r) => r[0]), [60, 120, 180]);
  assert.equal(m[1][1], 2);
  assert.deepEqual(mergeRows([[0, 1, 1, 1, 1, 1, 1]], [], 86400 * 2, 1), []);
});

test('prep: ATR is the mean 1 minute range in bp after atr_n bars', () => {
  const P = prep(flat(100));
  assert.ok(Number.isNaN(P.atr[10]));
  assert.ok(Math.abs(P.atr[80] - 10) < 1e-9);
  assert.equal(P.idx.get(P.t[5]), 5);
});

test('rollZ: a spike after a quiet noisy stretch scores high, the window excludes the current value', () => {
  const x = new Float64Array(2000).map((_, i) => (i % 2 ? 1 : -1));
  x[1999] = 50;
  const z = rollZ(x, 1440);
  assert.ok(z[1999] > 40);
  assert.ok(Math.abs(z[1998]) <= 1.01);
});

test('brk: fires once on the first close above the N bar high, fade flips the side', () => {
  const rows = flat(300);
  for (let i = 250; i < 255; i++) rows[i] = [rows[i][0], 100, 101, 100, 100.8, 10, 5];
  const P = prep(rows);
  const s = FAMILIES.brk(P, { N: 60, dir: 'follow' });
  assert.deepEqual(s, [{ i: 250, side: 1 }]);
  assert.equal(FAMILIES.brk(P, { N: 60, dir: 'fade' })[0].side, -1);
});

test('wick: a long lower wick buys, a long upper wick sells', () => {
  const rows = flat(200);
  rows[150] = [rows[150][0], 100, 100.05, 99.0, 100, 10, 5];
  rows[170] = [rows[170][0], 100, 101.0, 99.95, 100, 10, 5];
  const s = FAMILIES.wick(prep(rows), { K: 5 });
  assert.deepEqual(s, [{ i: 150, side: 1 }, { i: 170, side: -1 }]);
});

test('sess: the 15 minute move after the session hour sets the side at H:15', () => {
  const day = 86400 * 20000, rows = [];
  for (let i = 0; i < 120; i++) rows.push([day + i * 60, 100, 100.05, 99.95, 100, 10, 5]);   // 00:00 .. 01:59
  for (let i = 0; i <= 14; i++) rows[i] = [rows[i][0], 100 + i * 0.01, 100.2 + i * 0.01, 99.9, 100 + (i + 1) * 0.01, 10, 5];
  const P = prep(rows);
  // the bar opening at 00:14 closes at 00:15; its predecessor 15 bars back is not in the data, so no signal on day one
  assert.deepEqual(FAMILIES.sess(P, { H: 0, dir: 'follow' }), []);
  const rows2 = [[day - 60, 100, 100.05, 99.95, 100, 10, 5], ...rows];
  const s = FAMILIES.sess(prep(rows2), { H: 0, dir: 'follow' });
  assert.equal(s.length, 1); assert.equal(s[0].side, 1); assert.equal(prep(rows2).t[s[0].i] % 86400, 14 * 60);
});

test('lead: BTC jumps, the alt is still flat -> alt goes with BTC', () => {
  const n = 2000, b = flat(n), a = flat(n);
  for (let i = 0; i < n; i++) { const w = i % 2 ? 0.01 : -0.01; b[i] = [b[i][0], 100, 100.05, 99.95, 100 + w, 10, 5]; a[i] = [a[i][0], 100, 100.05, 99.95, 100 - w, 10, 5]; }
  b[1900] = [b[1900][0], 100, 101, 99.95, 101, 10, 5];
  const B = prep(b), A = prep(a);
  const s = FAMILIES.lead(A, { k: 1, Z: 4 }, { btc: B });
  assert.deepEqual(s, [{ i: 1900, side: 1 }]);
  assert.deepEqual(FAMILIES.lead(B, { k: 1, Z: 4 }, { btc: B }), []);
});

test('simulate: entry next open, stop wins a shared bar, tp and time exits, no overlap', () => {
  const rows = flat(200);
  const P0 = prep(rows);   // ATR 10bp
  // long at bar 101 open 100: sl 2 ATR = 99.8, tp 2 ATR = 100.2; bar 103 touches both -> stop
  const r1 = rows.map((r) => [...r]); r1[103] = [r1[103][0], 100, 100.3, 99.7, 100, 10, 5];
  const e = { id: 'X', tp: 2, sl: 2, hold: 30 };
  let tr = simulate(prep(r1), [{ i: 100, side: 1 }], e, 'T');
  assert.equal(tr[0].why, 'sl'); assert.ok(Math.abs(tr[0].gross + 20) < 1e-6);
  const r2 = rows.map((r) => [...r]); r2[105] = [r2[105][0], 100, 100.3, 99.9, 100, 10, 5];
  tr = simulate(prep(r2), [{ i: 100, side: 1 }, { i: 102, side: 1 }, { i: 110, side: -1 }], e, 'T');
  assert.equal(tr.length, 2); assert.equal(tr[0].why, 'tp'); assert.ok(Math.abs(tr[0].gross - 20) < 1e-6);
  assert.equal(tr[1].why, 'time'); assert.equal(tr[1].hold, 30);
  assert.equal(simulate(P0, [{ i: 199, side: 1 }], e, 'T').length, 0);
});

test('stats: t over daily sums with empty days as 0, cost taken off every trade', () => {
  const D = 86400, tr = [{ t: 10, gross: 31 }, { t: 20, gross: 31 }, { t: D + 5, gross: 21 }];
  const s = stats(tr, 0, 3 * D, 11);
  const r = (x) => Math.round(x * 100) / 100;
  assert.equal(s.n, 3); assert.equal(s.net, r(50 / 3)); assert.equal(s.gross, r(83 / 3));
  assert.equal(s.per_day, r(50 / 3));
  // days 40, 10, 0
  const m = 50 / 3, sd = Math.sqrt(((40 - m) ** 2 + (10 - m) ** 2 + m ** 2) / 2);
  assert.ok(Math.abs(s.t_day - Math.round(m / (sd / Math.sqrt(3)) * 100) / 100) < 1e-9);
});

test('judgeLab: walk forward picks on earlier folds only, a fold flip kills the candidate', () => {
  const D = 86400, mk = (f) => Array.from({ length: 40 * 4 }, (_, k) => ({ t: Math.floor(k / 40) * 10 * D + (k % 40) * (D / 4), gross: f(Math.floor(k / 40), k) }));
  const good = { id: 'a good', fam: 'a', trades: mk((fold, k) => 20 + (k % 3)) };            // net ~ +10 every fold
  const flip = { id: 'b flip', fam: 'b', trades: mk((fold, k) => (fold < 3 ? 40 + (k % 3) : -20)) };
  const rep = judgeLab([good, flip], 0, 40 * D, { cost_bps: 11, folds: 4, min_n: 30, version: 't' });
  const wa = rep.walk_forward.find((w) => w.fam === 'a'), wb = rep.walk_forward.find((w) => w.fam === 'b');
  assert.equal(wa.pass, true); assert.deepEqual(wa.picks.map((p) => p.fold), [1, 2, 3]);
  assert.equal(wb.oos.n, 120);
  assert.deepEqual(rep.candidates, ['a good']);
  assert.equal(rep.configs.find((r) => r.id === 'b flip').pos_folds, 3);
});

test('runCoin: every family x params x exit gets a config id, BTC never leads itself', () => {
  const P = prep(flat(3000));
  const acc = runCoin(P, 'BTC', { btc: P });
  const n = Object.values(LAB_GRID).reduce((s, g) => s + g.length, 0) * LAB_EXITS.length;
  assert.equal(acc.size, n);
  assert.ok(acc.has(configId('lead', { k: 1, Z: 3 }, LAB_EXITS[0])));
  assert.equal(acc.get(configId('lead', { k: 1, Z: 3 }, LAB_EXITS[0])).trades.length, 0);
});
