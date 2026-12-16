import test from 'node:test';
import assert from 'node:assert/strict';
import { hourCells, isHourCell, hourSide, hourExit, fundingFromBbo, fundOf, twinOnClose, makeHourTwin, mark59, judgeHourFix, hourFixAct, HOUR_FIX } from '../lib/fcscalp/hourfix.mjs';
import { planDir } from '../lib/fcopp/direxec.mjs';

const H = 1796018400;   // an hour boundary (s)
const cell = (phase, f) => hourCells().find((c) => c.phase === phase && c.f === f);

test('hc-1 grid: 9 cells, ids recognized', () => {
  const cs = hourCells();
  assert.equal(cs.length, 9);
  assert.ok(cs.every((c) => isHourCell(c.id)));
  assert.ok(!isHourCell('scalp K mom L6 z4 X30m long'));
});

test('hourSide: receiving side pre hour, paying side post hour, threshold and window', () => {
  const pre = cell('pre45', 1), post = cell('post', 1);
  assert.equal(hourSide(pre, H - 15 * 60, 2), -1);      // :45, longs pay -> short receives
  assert.equal(hourSide(pre, H - 15 * 60, -2), 1);
  assert.equal(hourSide(pre, H - 15 * 60, 0.5), 0);     // below f
  assert.equal(hourSide(pre, H - 10 * 60, 2), 0);       // :50 is outside pre45's 2 min window
  assert.equal(hourSide(post, H + 30, 2), 1);           // :00 paying side = long when longs pay
  assert.equal(hourSide(post, H + 30, NaN), 0);
});

test('hourExit: exit at :59 / :09, stop floor 40bp', () => {
  const e = hourExit(cell('pre50', 1), H - 600, 1);
  assert.equal(e.hold_s, 540); assert.equal(e.tp_bps, null); assert.equal(e.sl_bps, 40);
  assert.equal(hourExit(cell('post', 1), H + 60, 0).hold_s, 480);
  assert.ok(hourExit(cell('pre45', 1), H - 15 * 60, 10).sl_bps > 40);
});

test('fundingFromBbo / fundOf: HL rows only, bp per hour, stale = undefined', () => {
  const f = fundingFromBbo(JSON.stringify({ at: H * 1000, rows: [['hyperliquid', 'BTC', 1, 2, 0, 0.000125], ['lighter', 'BTC', 1, 2, 0, 0.0009], ['hyperliquid', 'ETH', 1, 2, 0, null]] }));
  assert.deepEqual(f.bp, { BTC: 1.25 });
  assert.equal(fundOf(f, 'BTC', H * 1000 + 3600e3), 1.25);
  assert.equal(fundOf(f, 'BTC', H * 1000 + 4 * 3600e3), undefined);
});

test('twin R: receiving exit 2 min before hour -> pending, resolved after hour + 10 s with the payment', () => {
  const tw = makeHourTwin();
  const tr = { cell: 'scalp K x', coin: 'BTC', side: -1, mid_in: 100, ts_out: H - 120, why: 'time' };
  assert.equal(tw.onClose(tr, 2, 100), null);
  assert.equal(tw.pending(), 1);
  assert.deepEqual(tw.tick(H, () => 100), []);
  const [row] = tw.tick(H + 10, () => 99.9);   // short gained 10bp + 2bp funding
  assert.equal(row.case, 'R'); assert.equal(row.orig_bps, 0); assert.equal(row.alt_bps, 12); assert.equal(row.delta_bps, 12);
  assert.equal(tw.pending(), 0);
});

test('twin P: paying exit 3 min after hour with a :59 mark -> row, alt skips the payment', () => {
  const tr = { cell: 'scalp K x', coin: 'BTC', side: 1, mid_in: 100, ts_out: H + 180, why: 'time', m59: 100.05, m59_h: H };
  const x = twinOnClose(tr, 2, 100.1);
  assert.equal(x.row.case, 'P'); assert.equal(x.row.orig_bps, 8); assert.equal(x.row.alt_bps, 5); assert.equal(x.row.delta_bps, -3);
  assert.equal(twinOnClose({ ...tr, why: 'sl' }, 2, 100.1), null);
  assert.equal(twinOnClose({ ...tr, cell: 'scalp H post f1' }, 2, 100.1), null);
  assert.equal(twinOnClose({ ...tr, m59_h: H - 3600 }, 2, 100.1), null);
});

test('mark59 marks once per hour after :59', () => {
  const ps = [{ coin: 'BTC' }];
  assert.equal(mark59(ps, H - 120, () => 1), 0);
  assert.equal(mark59(ps, H - 50, () => 7), 1);
  assert.equal(ps[0].m59, 7); assert.equal(ps[0].m59_h, H);
  assert.equal(mark59(ps, H - 40, () => 8), 0);
});

test('judge: needs min_n, positive mean and both halves', () => {
  const rows = (k, d) => Array.from({ length: 40 }, (_, i) => ({ case: k, at: H - 86400 + i * 60, delta_bps: d(i) }));
  const ok = judgeHourFix(rows('R', () => 1), H);
  assert.equal(ok.R.on, true); assert.equal(ok.P.on, false);
  assert.equal(judgeHourFix(rows('R', (i) => (i < 20 ? -1 : 5)), H).R.on, false);   // first half negative
  assert.equal(judgeHourFix(rows('R', () => 1).slice(0, HOUR_FIX.min_n - 1), H).R.on, false);
});

test('hourFixAct: R hold to hour + 10 s, P close in the last minute, H cell never extended', () => {
  const fund = { at: H * 1000, bp: { BTC: 2 } }, st = { apply: { R: true, P: true }, fund };
  const short = { fam: 'scalp', vid: 'scalp K x', coin: 'BTC', side: -1, exit_at: (H + 3600 - 120) * 1000 };
  assert.equal(hourFixAct(short, (H + 3600 - 200) * 1000, st), null);
  assert.deepEqual(hourFixAct(short, (H + 3600 - 100) * 1000, st), { hold: true });
  assert.deepEqual(hourFixAct(short, (H + 3600 + 10) * 1000, st), { close: true, reason: 'time_hour' });
  assert.equal(hourFixAct(short, (H + 3600 - 100) * 1000, { ...st, apply: { R: false, P: true } }), null);
  const long = { fam: 'scalp', vid: 'scalp K x', coin: 'BTC', side: 1, exit_at: (H + 120) * 1000 };
  assert.deepEqual(hourFixAct(long, (H - 30) * 1000, st), { close: true, reason: 'time_hour_pre' });
  assert.equal(hourFixAct(long, (H - 90) * 1000, st), null);
  const hc = { fam: 'scalp', vid: 'scalp H pre45 f1', coin: 'BTC', side: -1, exit_at: (H - 60) * 1000 };
  assert.deepEqual(hourFixAct(hc, (H - 60) * 1000, st), { close: true, reason: 'time' });
  assert.equal(hourFixAct({ ...short, fam: 'dir' }, (H + 3600 - 100) * 1000, st), null);
});

test('planDir: hf-1 hold suppresses lab exit and time exit, stop still closes; H cell closes at exit without extension', () => {
  const st = { apply: { R: true, P: false }, fund: { at: H * 1000, bp: { BTC: 2 } } };
  const fam = { id: 'scalp', coins: ['BTC'], signals: {} };
  const pos = { coin: 'BTC', side: -1, px: 100, size: 1, fam: 'scalp', vid: 'scalp K x', lab_ts: H, exit_at: (H + 3600 - 120) * 1000 };
  const now = (H + 3600 - 60) * 1000;
  assert.deepEqual(planDir({ fam, book: { open: { BTC: { ...pos } } }, mids: { BTC: 100 }, now, hourSt: st }), []);
  const a = planDir({ fam, book: { open: { BTC: { ...pos } } }, mids: { BTC: 100 }, now, hourSt: null });
  assert.equal(a[0].reason, 'lab_exit');
  const s = planDir({ fam, book: { open: { BTC: { ...pos, stop: 100.5 } } }, mids: { BTC: 101 }, now, hourSt: st });
  assert.ok(['stop', 'cell_stop'].includes(s[0].reason));
  const done = planDir({ fam, book: { open: { BTC: { ...pos } } }, mids: { BTC: 100 }, now: (H + 3600 + 11) * 1000, hourSt: st });
  assert.equal(done[0].reason, 'lab_exit');   // after the hold the paper twin is gone, lab exit closes it
  const hc = { ...pos, vid: 'scalp H pre45 f1', side: 1, exit_at: (H - 60) * 1000, lab_ts: H - 900 };
  const fam2 = { ...fam, signals: { BTC: { side: 1, ts_in: H - 900 } } };
  const c = planDir({ fam: fam2, book: { open: { BTC: { ...hc } } }, mids: { BTC: 101 }, now: (H - 60) * 1000, hourSt: st });
  assert.equal(c[0].reason, 'time');
});

test('foldFunding keeps the newest non empty snapshot per venue (newest line often has no HL rows)', async () => {
  const { foldFunding, fundOf } = await import('../lib/fcscalp/hourfix.mjs');
  const L = (at, rows) => JSON.stringify({ at, rows });
  const lines = [
    L(1000, [['hyperliquid', 'BTC', 1, 2, 1.5, 0.0001], ['lighter', 'BTC', 1, 2, 1.5, -0.0002]]),
    L(2000, [['lighter', 'BTC', 1, 2, 1.5, 0.0003], ['paradex', 'BTC', 1, 2, 1.5, 0.01]]),
  ];
  const f = foldFunding(lines);
  assert.equal(f.at, 1000);
  assert.equal(f.bp.BTC, 1);
  assert.equal(f.v.lighter.at, 2000);
  assert.equal(f.v.lighter.bp.BTC, 3);
  assert.equal(f.v.paradex, undefined);
  assert.equal(fundOf(f, 'BTC', 2000), 1);
  assert.equal(fundOf(f, 'BTC', 2000, 3600, 'lighter'), 3);
  assert.equal(fundOf(f, 'BTC', 2000, 3600, 'extended'), undefined);
  // a later fold with only empty lines keeps the previous HL snapshot
  const g = foldFunding([L(3000, [['lighter', 'ETH', 1, 2, 1.5, '']])], f);
  assert.equal(g.at, 1000);
  assert.equal(g.v.lighter.at, 2000);
});
