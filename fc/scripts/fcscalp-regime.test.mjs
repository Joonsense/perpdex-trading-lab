import test from 'node:test';
import assert from 'node:assert/strict';
import { RF, rfRows, rfSelect, rfWalk, rfVariants, rfReport, fadeBps, fadePos, rfLiveState, rfLine } from '../lib/fcscalp/regime.mjs';

const H = 3600;
const v = (id) => rfVariants().find((x) => x.id === id);
// n trades of one cell, one per hour from `from`, each closing `hold` later
const mk = (n, bps, { cell = 'scalp A', side = 1, from = 0, hold = 600, coin = (i) => `c${i}` } = {}) =>
  Array.from({ length: n }, (_, i) => ({ cell, side, coin: coin(i), ts_in: from + i * H, ts_out: from + i * H + hold, bps: typeof bps === 'function' ? bps(i) : bps, gross_bps: (typeof bps === 'function' ? bps(i) : bps) + 10, sl_bps: 100, tp_bps: null, mfe_bps: 50 }));

test('72 variants, main fixed to fade L24 t3 d3', () => {
  assert.equal(rfVariants().length, 72);
  assert.ok(v(RF.main));
  assert.equal(v(RF.main).mode, 'fade');
});

test('rfSelect reads only trades closed before the hour (no look ahead)', () => {
  const tr = mk(12, (i) => 40 + (i % 3) * 5, { from: 0 });
  const rows = rfRows(tr);
  const at = 12 * H;
  assert.ok(rfSelect(rows, at, v('L24 t2')).has('scalp A|1'));
  // same trades but every one closes after `at`: nothing is known yet
  const late = rfRows(mk(12, 40, { from: 0, hold: 20 * H }));
  assert.equal(rfSelect(late, at, v('L24 t2')).size, 0);
});

test('loser mode picks recent losers, follow and fade pick winners', () => {
  const rows = rfRows([...mk(12, (i) => 40 + (i % 3) * 5), ...mk(12, (i) => -40 - (i % 3) * 5, { cell: 'scalp B' })]);
  const at = 12 * H;
  assert.deepEqual([...rfSelect(rows, at, v('L24 t2'))], ['scalp A|1']);
  assert.deepEqual([...rfSelect(rows, at, v('fade L24 t2'))], ['scalp A|1']);
  assert.deepEqual([...rfSelect(rows, at, v('loser L24 t2'))], ['scalp B|1']);
});

test('fadeBps mirrors the cell, pays the cost again, and caps at fade_stop_k x the cell stop', () => {
  // cell +40 net, +50 gross (cost 10): fade -50 - 10 = -60
  assert.equal(fadeBps({ gross_bps: 50, bps: 40, sl_bps: 100, tp_bps: null, mfe_bps: 80 }), -60);
  // cell stopped out -100 gross: fade +100 - 10
  assert.equal(fadeBps({ gross_bps: -100, bps: -110, sl_bps: 100, tp_bps: null, mfe_bps: 30 }), 90);
  // cell ran +900 (no tp): the fade stops at 3 x 100
  assert.equal(fadeBps({ gross_bps: 900, bps: 890, sl_bps: 100, tp_bps: null, mfe_bps: 950 }), -310);
  // cell take profit 60 below the cap: the fade stop is the take profit level
  assert.equal(fadeBps({ gross_bps: 60, bps: 50, sl_bps: 100, tp_bps: 60, mfe_bps: 60 }), -70);
});

test('fadePos flips the side and mirrors the exits, no trail', () => {
  const f = fadePos({ cell: 'scalp A', coin: 'ETH', side: 1, sl_bps: 120, tp_bps: null, exit_at: 99, trail_act: 25, trail_give: 15 });
  assert.equal(f.side, -1);
  assert.equal(f.tp_bps, 120);
  assert.equal(f.sl_bps, 360);
  assert.equal(f.trail_act, 0);
  assert.equal(f.exit_at, 99);
  assert.equal(f.cell, 'rf scalp A');
  assert.equal(fadePos({ cell: 'x', side: -1, sl_bps: 100, tp_bps: 80 }).sl_bps, 80);
});

test('walk takes the selected keys next trades, one per coin x hour', () => {
  const tr = [...mk(30, (i) => 40 + (i % 3) * 5), ...mk(30, (i) => 40 + (i % 3) * 5, { cell: 'scalp C', coin: (i) => `c${i}` })];
  const out = rfWalk(rfRows(tr), v('L24 t2'), 0, 31 * H);
  const keys = new Set(out.map((r) => `${r.coin}|${Math.floor(r.ts_in / H)}`));
  assert.equal(keys.size, out.length);
  assert.ok(out.length > 0 && out.every((r) => r.ts_in >= 8 * H));
});

test('promotion needs 24 h forward, n >= 10 and a positive mean', () => {
  const start = RF.start_at / 1000;
  // strong cell before start; afterwards the cell keeps winning, so its fade loses
  const tr = mk(80, (i) => 40 + (i % 3) * 5, { from: start - 40 * H });
  const rep = rfReport(tr, (start + 40 * H) * 1000);
  assert.equal(rep.promoted, false);
  assert.ok(rep.missing.includes('mean'));
  assert.equal(rfReport(tr, (start + 2 * H) * 1000).promoted, false);
  assert.match(rfLine(rep), /흐름 역추종 rf-1 fade L24 t3 d3/);
});

test('rfLiveState: 3 losses in a row pause 24 h, open send blocks a second', () => {
  const t0 = Date.parse('2026-12-08T03:00:00Z');
  const sends = [1, 2, 3].map((i) => ({ at: t0 + i * 1000, vid: 'rf scalp A', coin: `c${i}`, side: -1 }));
  const ledger = sends.map((s, i) => ({ kind: 'close', mode: 'live', vid: s.vid, coin: s.coin, side: -1, at: s.at + 500, pnl_usd: -0.5 }));
  const st = rfLiveState(ledger, sends, t0 + 10_000);
  assert.equal(st.run, 3);
  assert.match(st.why, /3 losses/);
  assert.equal(st.room, false);
  assert.equal(rfLiveState(ledger, sends, t0 + 25 * 3600e3).why, null);
  const open = rfLiveState([], [sends[0]], t0 + 10_000);
  assert.equal(open.open, 1);
  assert.equal(open.room, false);
});
