// fc-plan stage 2: verdict math on fixtures only (no HL calls, no live files)
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  exTop, clusterBy, cellStats, judgeAll, verdictOf, bh, feeTable, joinPaperReal, costTable, COST_MIN_N,
  holdTable, revalidate, spotPerpJoin, ENOUGH_CLUSTERS, GATES,
} from '../lib/fcjournal/verdict.mjs';
import { makePaper } from '../lib/fcscalp/paper.mjs';

const MIN = 60_000, H = 3_600_000;

test('ex top3 drops the three best trades', () => {
  assert.equal(exTop([100, 90, 80, -1, -3]), -2);
  assert.equal(exTop([1, 2, 3]), null);
});

test('trades in the same minute count as one sample', () => {
  const cl = clusterBy([{ t_in: 0, net_bp: 10 }, { t_in: 30_000, net_bp: 20 }, { t_in: MIN, net_bp: -6 }], MIN);
  assert.equal(cl.length, 2);
  assert.equal(cl[0].v, 15); assert.equal(cl[0].n, 2);
});

test('chronological split: selection part before the check part', () => {
  const trades = Array.from({ length: 10 }, (_, i) => ({ t_in: i * H, net_bp: i < 6 ? 10 : -5 }));
  const s = cellStats(trades, { bucketMs: H });
  assert.equal(s.clusters, 10);
  assert.ok(s.is_n >= 5 && s.oos_n >= 3);
  assert.ok(s.is_mean > 0 && s.oos_mean < 0);
});

test('verdict: 탈락 needs enough independent clusters, few clusters is 보류', () => {
  const few = verdictOf({ n: 30, clusters: 5, mean: -3, median: -2, ex_top3: -4, oos_n: 2, oos_mean: -1 }, false, 10);
  assert.equal(few.v, '보류'); assert.match(few.why, /표본 부족/);
  const many = verdictOf({ n: 60, clusters: ENOUGH_CLUSTERS, mean: 5, median: -2, ex_top3: -4, oos_n: 8, oos_mean: 1 }, false, 10);
  assert.equal(many.v, '탈락'); assert.match(many.why, /중앙값/);
  const empty = verdictOf({ n: 0, clusters: 0, mean: null, median: null, ex_top3: null, oos_n: 0 }, false, 10);
  assert.doesNotMatch(empty.why, /null/);
});

test('gate A passes only a cell that survives the corrected p, median and ex top3', () => {
  const good = Array.from({ length: 60 }, (_, i) => ({ t_in: i * H, net_bp: 30 + (i % 5) }));
  const lucky = Array.from({ length: 60 }, (_, i) => ({ t_in: i * H, net_bp: i % 20 === 0 ? 2000 : -5 }));
  const cells = judgeAll([{ cell: 'good', stats: cellStats(good, { bucketMs: H }) }, { cell: 'lucky', stats: cellStats(lucky, { bucketMs: H }) }]);
  assert.equal(cells[0].gates.A, true); assert.equal(cells[0].verdict.v, '통과');
  assert.equal(cells[1].gates.A, false); assert.equal(cells[1].verdict.v, '탈락');
  assert.equal(GATES.A.correction, 'bonferroni');
});

test('BH keeps the smallest p values first', () => {
  assert.deepEqual(bh([0.001, 0.5, 0.02, null], 0.1), [true, false, true, false]);
});

test('fee table uses taker perp fills only', () => {
  const t = feeTable([
    { venue: 'hyperliquid', kind: 'perp', usd: 100, fee_usd: 0.045, is_taker: 1 },
    { venue: 'hyperliquid', kind: 'perp', usd: 100, fee_usd: 0.01, is_taker: 0 },
    { venue: 'hyperliquid', kind: 'spot', usd: 100, fee_usd: 1, is_taker: 1 },
  ]);
  assert.equal(t.hyperliquid.fee_bp, 4.5); assert.equal(t.hyperliquid.taker, 1);
});

test('cost: measured = 2 x fee + adverse slip and delay; the exit timing gap is not cost', () => {
  const dir = [
    { mode: 'live', kind: 'open', venue: 'hyperliquid', vid: 'c', coin: 'X', lab_ts: 100, side: 1, mid: 100, px: 100.02 },
    { mode: 'live', kind: 'close', venue: 'hyperliquid', vid: 'c', coin: 'X', lab_ts: 100, side: 1, entry: 100.02, mid: 100, px: 99.99 },
  ];
  const paper = { hyperliquid: [{ cell: 'c', coin: 'X', ts_in: 100, mid_in: 100, gross_bps: 300, why: 'trail' }] };
  const j = joinPaperReal(dir, paper);
  assert.equal(j.length, 1);
  assert.equal(j[0].entry_slip_bp, 2); assert.equal(j[0].delay_bp, 0);
  assert.ok(j[0].gap_bp > 200);   // paper exited at a better moment
  const c = costTable({ fees: { hyperliquid: { taker: 30, fee_bp: 4 } }, joined: j, assumedRt: { hyperliquid: 11 }, venues: ['hyperliquid'] });
  const r = c.rows.hyperliquid;
  assert.equal(r.exec_extra_bp, 3);   // entry 2 + exit 1
  assert.equal(r.measured_rt, 11);
  assert.equal(r.status, '표본 부족');   // 1 trip < COST_MIN_N
  assert.ok(r.conservative_rt >= 11 && r.conservative_rt < 20, String(r.conservative_rt));
  assert.equal(r.used_rt, r.conservative_rt);
  assert.ok(COST_MIN_N >= 20);
});

test('hold buckets split by seconds held', () => {
  const t = holdTable([{ hold_s: 30, net_bp: 5 }, { hold_s: 40, net_bp: -1 }, { hold_s: 7200, net_bp: 9, mfe_bp: 20, mae_bp: -3 }]);
  const a = t.find((r) => r.label === '1분 미만'), b = t.find((r) => r.label === '1~4시간');
  assert.equal(a.n, 2); assert.equal(a.mean, 2);
  assert.equal(b.mfe, 20); assert.equal(b.mfe_n, 1);
});

test('a filter proposal survives only if it still helps on the later period', () => {
  const rows = [];
  for (let i = 0; i < 100; i++) {
    const hot = i % 2 === 0;
    rows.push({ ledger: 'L', strategy: 's', t_in: i * H, realized_bp: hot ? -40 + (i % 3) : 20 + (i % 4), x: hot ? 5 : 1 });
  }
  const flip = rows.map((r) => ({ ...r, realized_bp: r.t_in < 60 * H ? r.realized_bp : (r.x > 2 ? 30 : -30) }));
  const props = [{ id: 'p1', strategy: 'L/s', op: '>=', feature: 'x', quantile: 0.5, rule: 'x >= q50' }];
  const features = { x: (r) => r.x };
  const ok = revalidate(props, rows, { features, flagsOf: () => [] });
  const bad = revalidate(props, flip, { features, flagsOf: () => [] });
  assert.equal(ok[0].ok, true, ok[0].why);
  assert.equal(bad[0].ok, false);
});

test('spot_perp join: same key, nearest paper entry from 24h before to 1h after', () => {
  const rows = [
    { ledger: 'fcopp_paper', strategy: 'spot_perp', inputs: { key: 'A:bybit:long_perp' }, t_in: 10 * H, realized_bp: 50 },
    { ledger: 'fcopp_paper', strategy: 'spot_perp', inputs: { key: 'A:bybit:long_perp' }, t_in: 0, realized_bp: 999 },
    { ledger: 'fcopp_real', strategy: 'spot_perp_real', inputs: { key: 'A:bybit:long_perp' }, t_in: 12 * H + 48 * MIN, realized_bp: 20 },
    { ledger: 'fcopp_real', strategy: 'spot_perp_real', inputs: { key: 'B:bybit:long_perp' }, t_in: 12 * H, realized_bp: 5 },
  ];
  const j = spotPerpJoin(rows);
  assert.equal(j.real, 2); assert.equal(j.joined, 1);
  assert.equal(j.rows[0].paper, 50); assert.equal(j.rows[0].gap, 30);
});

test('scalp paper keeps MFE, MAE and hold seconds on the closed trade', () => {
  const src = makePaper.toString();
  assert.match(src, /mfe_bps/); assert.match(src, /mae_bps/); assert.match(src, /hold_s: nowS - p\.ts_in/);
});
