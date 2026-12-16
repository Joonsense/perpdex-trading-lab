import test from 'node:test';
import assert from 'node:assert/strict';
import { PV, pvKey, pvEvents, pvJudge, pvCandidates, pvRelock, pvProof, pvRetire, pvState, sideRoom, pvSize, pvVenues, pvReview, pvAllows, pvExit, pvLine } from '../lib/fcscalp/proven.mjs';

const C = 'scalp E rev L12 z4 X4h btc24';
const DAY = 86400;

// n events, one per hour across days, bps from fn(i)
function rows(n, fn, { cell = C, side = -1, from = 0, step = 3600 * 6 } = {}) {
  return Array.from({ length: n }, (_, i) => ({ cell, side, coin: `c${i % 7}`, ts_in: from + i * step, bps: fn(i) }));
}

test('pvEvents keys by cell x side and dedupes coin x hour', () => {
  const r = [...rows(3, () => 10), { cell: C, side: -1, coin: 'c0', ts_in: 5, bps: -500 }, { cell: C, side: 1, coin: 'c0', ts_in: 5, bps: 7 }];
  const by = pvEvents(r);
  assert.equal(by.get(pvKey(C, -1)).length, 3);
  assert.equal(by.get(pvKey(C, 1)).length, 1);
});

test('pvJudge: pass needs n, 7 day span, mean, t, daily t and mean without the best 3', () => {
  const good = [...pvEvents(rows(60, (i) => 30 + (i % 5) * 4)).values()][0];
  const j = pvJudge(good);
  assert.equal(j.verdict, 'pass');
  assert.equal(j.live, true);
  const short = [...pvEvents(rows(40, () => 30, { step: 3600 })).values()][0];   // 40 h span
  assert.equal(pvJudge(short).verdict, 'collecting');
  assert.ok(pvJudge(short).missing.includes('span'));
  const bad = [...pvEvents(rows(40, (i) => (i % 2 ? -60 : 20))).values()][0];
  assert.equal(pvJudge(bad).verdict, 'fail');
  // one lucky outlier carries the mean: ex top3 blocks it
  const lucky = [...pvEvents(rows(60, (i) => (i === 3 ? 9000 : i % 3 === 0 ? 1 : -5))).values()][0];
  assert.notEqual(pvJudge(lucky).verdict, 'pass');
  // passed but the recent 10 turned negative: not live
  const fade = [...pvEvents(rows(70, (i) => (i < 60 ? 40 + (i % 4) * 5 : -30))).values()][0];
  const jf = pvJudge(fade);
  assert.equal(jf.verdict, 'pass');
  assert.equal(jf.live, false);
});

test('pvCandidates and relock: in sample bar picks long and short alike, locked_at = now, daily only', () => {
  const now = 20 * DAY * 1000;
  const tr = [...rows(40, (i) => 25 + (i % 3) * 5, { from: 14 * DAY, step: 3600 * 3 }), ...rows(40, (i) => 30 + (i % 4), { side: 1, from: 14 * DAY, step: 3600 * 3, cell: 'scalp K mom L6 z2.5 X4h long' }), ...rows(40, () => -10, { from: 14 * DAY, step: 3600 * 3, cell: 'scalp loser' })];
  const c = pvCandidates(tr, now);
  assert.deepEqual(c.map((x) => x.key).sort(), [pvKey(C, -1), pvKey('scalp K mom L6 z2.5 X4h long', 1)].sort());
  const { lock, added } = pvRelock(null, tr, now);
  assert.equal(added.length, 2);
  assert.equal(lock.keys[pvKey(C, -1)].locked_at, now);
  const again = pvRelock(lock, tr, now + 3600e3);
  assert.equal(again.added.length, 0);
  assert.equal(again.lock.relock_at, now);
});

test('pvProof counts only trades after each key locked_at; retire on fail', () => {
  const lockAt = 10 * DAY * 1000;
  const lock = { version: PV.version, relock_at: lockAt, keys: { [pvKey(C, -1)]: { locked_at: lockAt } } };
  const before = rows(50, () => 500, { from: 0, step: 3600 });
  const after = rows(40, (i) => (i % 2 ? -60 : 20), { from: 10 * DAY });
  const p = pvProof(lock, [...before, ...after], 20 * DAY * 1000);
  assert.equal(p[pvKey(C, -1)].n, 40);
  assert.equal(p[pvKey(C, -1)].verdict, 'fail');
  const { lock: L2, retired } = pvRetire(lock, p, 1);
  assert.deepEqual(retired, [pvKey(C, -1)]);
  assert.equal(pvProof(L2, after, 2)[pvKey(C, -1)].verdict, 'retired');
});

const close = (o) => ({ pv: true, mode: 'live', kind: 'close', at: PV.start_at + 3600e3, venue: 'lighter', coin: 'ETH', side: -1, vid: C, size: 1, entry: 100, px: 100, pnl_usd: 1, fee_usd: 0.01, ...o });

test('pvState: pot compounds, kill line and day stop, side room', () => {
  const st = pvState([close({ pnl_usd: 5 }), close({ pnl_usd: -2 }), close({ pnl_usd: 9, pv: false })], [{ open: { ETH: { pv: true, side: -1, coin: 'ETH' }, SOL: { pv: true, side: -1, coin: 'SOL' } } }], PV.start_at + 7200e3);
  assert.equal(st.pot_usd, PV.budget_usd + 3);
  assert.equal(st.open_short, 2);
  assert.equal(sideRoom(st, -1), false);
  assert.equal(sideRoom(st, 1), true);
  const dead = pvState([close({ pnl_usd: -PV.kill_loss_usd - 1, at: PV.start_at + 1 })], [], PV.start_at + 3 * DAY * 1000);
  assert.match(dead.why, /kill/);
  const day = pvState([close({ pnl_usd: -PV.day_loss_usd })], [], PV.start_at + 7200e3);
  assert.match(day.why, /day loss/);
});

test('pvSize: risk share of the pot at the stop, clamped, review multiplier', () => {
  const a = pvSize(200, 300);          // 3 / 0.03 = 100
  assert.equal(a.usd, 100);
  assert.equal(a.risk_usd, 3);
  assert.equal(pvSize(200, 50).usd, PV.max_usd);
  assert.equal(pvSize(200, 2000).usd, PV.min_usd);
  assert.equal(pvSize(200, 300, 0.5).usd, 50);
  assert.ok(pvSize(200, 300, 9).usd <= PV.max_usd);
  assert.ok(pvSize(200, 300, 1, 1).lev === 1);
  assert.ok(pvSize(200, 300).lev <= PV.lev_cap);
});

test('pvVenues skips HL and venues without the margin, cheapest first', () => {
  const v = pvVenues([{ v: 'hyperliquid', eq: 999, cost: 1 }, { v: 'a', eq: 100, cost: 9 }, { v: 'b', eq: 100, cost: 4 }, { v: 'c', eq: 5, cost: 1 }], 30);
  assert.deepEqual(v.map((x) => x.v), ['b', 'a']);
});

test('pvReview: every 3 events; pauses a losing key and side, sizes down, turns on be lock', () => {
  const t = (k) => PV.start_at + k * 60e3;
  const open = (k, o = {}) => ({ pv: true, mode: 'live', kind: 'open', at: t(k), venue: 'lighter', coin: 'ETH', side: -1, vid: C, ...o });
  const r2 = [open(1), open(2)];
  assert.equal(pvReview(r2, null, [], t(3)).due, false);
  const r = [open(1), close({ at: t(2), pnl_usd: -3, peak_bps: 80 }), open(3), close({ at: t(4), pnl_usd: -2, peak_bps: 70 }), open(5), close({ at: t(6), pnl_usd: -1 }),
    open(7, { side: 1 }), close({ at: t(8), side: 1, pnl_usd: 2 })];
  const rv = pvReview(r, null, [], t(9));
  assert.equal(rv.due, true);
  assert.ok(rv.pause_keys[pvKey(C, -1)] > t(9));
  assert.ok(rv.pause_sides[-1] > t(9));
  assert.equal(rv.pause_sides[1], undefined);
  assert.ok(rv.size_mult < 1);
  assert.ok(rv.be);
  assert.equal(pvAllows(rv, { key: pvKey(C, -1) }, t(10)), false);
  assert.equal(pvAllows(rv, { key: pvKey(C, 1), side: 1 }, t(10)), true);
  // no new events: not due, same state
  assert.equal(pvReview(r, rv, [], t(11)).due, false);
  // winners size up after the next 3 events
  const w = [...r, ...[10, 12, 14].flatMap((k) => [open(k, { side: 1 }), close({ at: t(k + 1), side: 1, pnl_usd: 3 })])];
  const rv2 = pvReview(w, rv, [], t(20));
  assert.equal(rv2.due, true);
  assert.ok(rv2.size_mult > rv.size_mult);
});

test('pvExit adds the be lock only when the review turned it on; pvLine says why nothing trades', () => {
  const pe = { sl_bps: 300, tp_bps: 300, be_act: 0 };
  assert.equal(pvExit(pe, null).be_act, 0);
  const e = pvExit(pe, { be: { act: 60, margin: 5 } }, 9);
  assert.equal(e.be_act, 60);
  assert.equal(e.be_bps, 14);
  const st = pvState([], [], PV.start_at + 1);
  const line = pvLine(st, { [pvKey(C, -1)]: { n: 12, mean_bps: 40, span_d: 2, day_t: 0.5, verdict: 'collecting', live: false } });
  assert.match(line, /실거래 0/);
  assert.match(line, /E rev L12 z4 X4h btc24 숏 12\/30/);
});

test('pv-1e early tier: in sample t >= 2 trades small before the forward proof, leaves on a bad forward record', () => {
  const lockAt = 10 * DAY * 1000;
  const lock = { version: PV.version, relock_at: lockAt, keys: { [pvKey(C, -1)]: { locked_at: lockAt, insample: { t: 2.83 } }, [pvKey('scalp x', 1)]: { locked_at: lockAt, insample: { t: 1.4 } } } };
  // no last 24 h paper: no entry
  assert.equal(pvProof(lock, [], lockAt + 1)[pvKey(C, -1)].early, false);
  // last 24 h paper positive (before the lock still counts for the recent check)
  const warm = rows(10, () => 25, { from: 10 * DAY - 20 * 3600, step: 1800 });
  const p0 = pvProof(lock, warm, lockAt + 1);
  assert.equal(p0[pvKey(C, -1)].early, true);
  assert.equal(p0[pvKey('scalp x', 1)].early, false);
  // last 24 h paper negative: hold off even with a strong in sample t
  const cold = rows(10, () => -25, { from: 10 * DAY - 20 * 3600, step: 1800 });
  assert.equal(pvProof(lock, cold, lockAt + 1)[pvKey(C, -1)].early, false);
  // forward record: 12 losers leaves the tier, 12 winners stays (recent window is the last 24 h of the run)
  const bad = rows(12, () => -40, { from: 20 * DAY - 12 * 1800, step: 1800 });
  assert.equal(pvProof(lock, bad, 20 * DAY * 1000)[pvKey(C, -1)].early, false);
  const ok = rows(12, () => 30, { from: 20 * DAY - 12 * 1800, step: 1800 });
  assert.equal(pvProof(lock, ok, 20 * DAY * 1000)[pvKey(C, -1)].early, true);
});
