// P1 points board + opportunity ledger, P2 fx-1 paper (owner 2026-11-30 scope A)
import test from 'node:test';
import assert from 'node:assert/strict';
import { pointsBoard, poolPerWeek } from '../lib/fcopp/pointsboard.mjs';
import { FX1, fxSignals, stepFx, median } from '../lib/fcopp/fxpaper.mjs';
import { oppJudge, statsDaily, fromGaprec, fromGr, fromVf, fromSummaryGaps, buildLedger, OJ1 } from '../lib/fcopp/oppledger.mjs';

const H = 3600_000, D = 864e5;

test('poolPerWeek parses weekly pools only', () => {
  assert.equal(poolPerWeek('10,000,000 per week'), 1e7);
  assert.equal(poolPerWeek('70M total'), null);
  assert.equal(poolPerWeek(undefined), null);
});

test('pointsBoard: share per $1k from volume, pts only with a pool, ended and unknown volume handled', () => {
  const progs = {
    a: { venue: 'a', status: 'active', pool: '7,000,000 per week' },
    b: { venue: 'b', status: 'active' },
    c: { venue: 'c', status: 'ended', ended_at: '2026-11-06T00:00:00Z' },
    d: { venue: 'd', status: 'active' },
  };
  const b = pointsBoard({ a: 1e8, b: 1e9, c: 1e8, d: null }, { a: { maker: 1.5, taker: 4 } }, progs, Date.parse('2026-11-30'));
  const by = Object.fromEntries(b.rows.map((x) => [x.id, x]));
  assert.equal(b.usd_value, 0);
  assert.equal(by.a.share_ppm_per_1k, 1.429);           // 1e9 / 7e8
  assert.equal(by.a.pts_per_1k, 10);                    // 7e6 * 1000 / 7e8
  assert.equal(by.a.cost_maker_per_1k, 0.15);
  assert.equal(by.b.pts_per_1k, null);
  assert.equal(by.c.share_ppm_per_1k, null);
  assert.equal(by.d.vol_src, '미확인');
  assert.equal(b.rows[0].id, 'a');
  assert.equal(by.c.rank, null);
});

test('fxSignals: needs size and cross venue agreement, side receives funding', () => {
  const s = fxSignals({ pf: { X: 2e-4, Y: 2e-4, Z: -3e-4, W: 5e-5 }, med: { X: 1.5e-4, Y: -1e-4, Z: -2e-4, W: 5e-5 } });
  assert.deepEqual(s.map((x) => [x.coin, x.side]), [['Z', 1], ['X', -1]]);
});

test('stepFx: opens, accrues funding, closes after hold with net = move + funding - cost', () => {
  const t0 = Date.parse('2026-11-30T00:00:00Z');
  let { book, opened } = stepFx(null, { marks: { X: 100 }, pf: { X: 2e-4 }, med: { X: 2e-4 } }, t0);
  assert.equal(opened.length, 1);
  for (let h = 1; h <= FX1.hold_h; h++) ({ book } = stepFx(book, { marks: { X: 99 }, pf: { X: 2e-4 }, med: { X: 0 } }, t0 + h * H));
  assert.equal(book.closed.length, 1);
  const c = book.closed[0];
  assert.equal(c.side, -1);
  assert.equal(c.move_bps, 100);                          // short, price -1%
  assert.equal(c.fund_bps, 16);                           // 2bp/h x 8h received
  assert.equal(c.net_bps, 100 + 16 - FX1.cost_bps);
  assert.deepEqual(book.open, {});
});

test('stepFx: a gap longer than max_gap_h accrues no funding', () => {
  const t0 = 0;
  let { book } = stepFx(null, { marks: { X: 100 }, pf: { X: 2e-4 }, med: { X: 2e-4 } }, t0);
  ({ book } = stepFx(book, { marks: { X: 100 }, pf: { X: 2e-4 } }, t0 + 5 * H));
  assert.equal(book.open.X.fund_bps, 0);
});

test('median', () => { assert.equal(median([3, 1, 2]), 2); assert.equal(median([1, 2, 3, 4]), 2.5); assert.equal(median([]), null); });

test('oppJudge: PASS needs n, mean, trade t and daily clustered t', () => {
  assert.equal(oppJudge({ n: 10, mean: 5, t: 5 }), 'COLLECTING');
  assert.equal(oppJudge({ n: 40, mean: 5, t: 5 }), 'PASS');
  assert.equal(oppJudge({ n: 40, mean: -1, t: 5 }), 'FAIL');
  assert.equal(oppJudge({ n: 40, mean: 5, t: 5, days: 3, t_day: 9 }), 'COLLECTING');
  assert.equal(oppJudge({ n: 40, mean: 5, t: 5, days: 10, t_day: 1.5 }), 'FAIL');
  assert.equal(oppJudge({ n: 40, mean: 5, t: 5, days: 10, t_day: OJ1.min_t }), 'PASS');
});

test('statsDaily: one noisy day cannot carry many same day trades', () => {
  const items = [...Array(40)].map((_, i) => ({ x: i < 30 ? 20 : -5, at: (i < 30 ? 0 : (i - 29)) * D }));
  const s = statsDaily(items);
  assert.equal(s.n, 40);
  assert.equal(s.days, 11);
  assert.ok(s.t > 2);
  assert.ok(s.t_day < 2);
});

test('fromGaprec groups by version and reads venues from the key', () => {
  const rows = fromGaprec([{ v: 'g:a', key: 'LIT:extended>lighter', pnl_bps: 3, exit_T: 0 }, { v: 'g:a', key: 'ETH:pacifica>lighter', pnl_bps: 1, exit_T: D }]);
  assert.equal(rows.length, 2); // version row + the gr-2 RWA forward row (always present, empty here)
  assert.equal(rows[1].version, 'gaprec-1:rwa-fwd');
  assert.equal(rows[1].n, 0);
  assert.deepEqual(rows[0].venues, ['extended', 'lighter', 'pacifica']);
  assert.equal(rows[0].points_venue, true);
  assert.equal(rows[0].verdict, 'COLLECTING');
});

test('fromGaprec gr-2: RWA forward row counts only gaprec-1 RWA entries after from', () => {
  const F = { version: 'fwd', base: 'gaprec-1', cat: 'RWA', from: 1000 };
  const t = (o) => ({ v: 'gaprec-1', key: 'NVDA:extended>lighter', cat: 'RWA', pnl_bps: 5, entry_T: 2000, exit_T: 3000, ...o });
  const rows = fromGaprec([t({}), t({ entry_T: 500 }), t({ cat: 'Crypto' }), t({ v: 'gaprec-1:tp2_4h' }), t({ pnl_bps: 7 })], F);
  const f = rows.find((r) => r.version === 'fwd');
  assert.equal(f.n, 2);
  assert.equal(f.mean_net_bps, 6);
  assert.match(f.note, /out of sample/);
});

test('fromVf: points farm cost per volume', () => {
  const [r] = fromVf({ version: 'vf-1', tot: { cycles: 5, vol: { pacifica: 1100, ondo: 1100 }, fee: 0.99, spread: 0.14, basis: -0.1, funding: 0 } }, 'vf-1');
  assert.equal(r.n, 5);
  assert.equal(r.mean_net_bps, -5.59);
});

test('fromSummaryGaps: executable only, points venues first, descriptive grade', () => {
  const [r] = fromSummaryGaps({ gaps_total: 3, gaps: [
    { canonical: 'A', long_venue: 'bybit', short_venue: 'lighter', executable: true, net7_maker_bps: 50 },
    { canonical: 'B', long_venue: 'pacifica', short_venue: 'lighter', executable: true, net7_maker_bps: 10 },
    { canonical: 'C', long_venue: 'pacifica', short_venue: 'bybit', executable: false, net7_maker_bps: 99 },
  ] });
  assert.equal(r.grade, 'descriptive');
  assert.equal(r.n, 2);
  assert.deepEqual(r.candidates.map((c) => c.coin), ['B', 'A']);
});

test('buildLedger orders by grade then mean', () => {
  const l = buildLedger([[{ grade: 'screen', mean_net_bps: 50 }, { grade: 'paper', mean_net_bps: -1 }, { grade: 'paper', mean_net_bps: 3 }, { grade: 'proven', mean_net_bps: 1 }]]);
  assert.deepEqual(l.map((x) => [x.grade, x.mean_net_bps]), [['proven', 1], ['paper', 3], ['paper', -1], ['screen', 50]]);
});

test('fromGr turns gr-3 closes into per mode rows in bp of one leg', () => {
  assert.deepEqual(fromGr(null), []);
  const t0 = Date.UTC(2026, 11, 1);
  const book = { mode: 'dry', open: { a: { mode: 'dry' } }, tot: { dry: { n: 2, net: 0.03 } },
    closed: [{ mode: 'dry', usd: 20, net: 0.04, out: t0 }, { mode: 'dry', usd: 20, net: -0.01, out: t0 + D }, { mode: 'dry', usd: 0, net: 1, out: t0 }] };
  const rows = fromGr(book);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].version, 'gr-3 dry');
  assert.equal(rows[0].n, 2);
  assert.equal(rows[0].mean_net_bps, 7.5);   // (20 + -5) / 2
  assert.match(rows[0].note, /closed 2, net \$0.03, open 1/);
});
