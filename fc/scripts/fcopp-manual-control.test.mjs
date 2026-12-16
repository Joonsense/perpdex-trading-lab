import test from 'node:test';
import assert from 'node:assert/strict';
import { MCTL, newRecord, due, snapAt, applySnap, giveUp, dailyStats, controlGate, newSignals, journalRows, variationalRfq, spreadBps } from '../lib/fcopp/manual-control.mjs';

const T0 = Date.UTC(2026, 10, 20, 8, 0);
const sig = (at = T0, extra = {}) => ({ at, key: 'SOXL:variational>lighter', c: 'SOXL', gap_bps: 40, net_bps: 25,
  long: { venue: 'variational', sym: 'SOXL', side: 'long' }, short: { venue: 'lighter', sym: 'SOXL', side: 'short' }, manual: ['variational'], ...extra });
const q = (venue, bid, ask, f1h = 0) => ({ venue, bid, ask, f1h });

test('spread and rfq read all sizes with age', () => {
  assert.equal(spreadBps(99, 101), 200);
  assert.equal(spreadBps(0, 1), null);
  const stats = { listings: [{ ticker: 'SOXL', mark_price: '100', quotes: { updated_at: new Date(T0 - 30_000).toISOString(),
    base: { bid: '99.9', ask: '100.1' }, size_1k: { bid: '99.8', ask: '100.2' }, size_100k: { bid: '99', ask: '101' } } }] };
  const r = variationalRfq(stats, 'SOXL', T0);
  assert.equal(r.age_s, 30);
  assert.equal(r.size_100k.spread_bps, 200);
  assert.equal(variationalRfq(stats, 'NOPE', T0), null);
});

test('checkpoints come due at +5m, +30m, +4h and settle follow bp', () => {
  let r = newRecord(sig());
  assert.deepEqual(due(r, T0 + 4 * 60_000), []);
  assert.deepEqual(due(r, T0 + 31 * 60_000), [5, 30]);
  r = applySnap(r, snapAt(r, 5, T0 + 5 * 60_000, { long: q('variational', 100, 100), short: q('lighter', 100.5, 100.5) }, null), T0);
  assert.equal(r.status, 'open');
  // gap closes fully: long up 0.25%, short down 0.25% → +50bp gross minus fees
  r = applySnap(r, snapAt(r, 30, T0 + 30 * 60_000, { long: q('variational', 100.25, 100.25), short: q('lighter', 100.2487, 100.2487) }, null), T0);
  const gross = ((100.25 - 100) / 100 - (100.2487 - 100.5) / 100.5) * 1e4;
  assert.ok(Math.abs(r.actual[30].bp - (gross - r.fee_bps)) < 0.11);
  assert.equal(r.actual[30].late, false);
  r = applySnap(r, snapAt(r, 240, T0 + 260 * 60_000, { long: q('variational', 100, 100), short: q('lighter', 100.5, 100.5) }, null), T0);
  assert.equal(r.status, 'closed');
  assert.equal(r.actual[240].late, false); // 20 min lag is the edge, not late
  assert.equal(journalRows({ records: [r] }).length, 2);
});

test('missing legs leave null, late checkpoints are flagged, missed ones given up', () => {
  let r = newRecord(sig());
  r = applySnap(r, snapAt(r, 5, T0 + 40 * 60_000, { long: null, short: q('lighter', 1, 1) }, null), T0);
  assert.equal(r.snaps[5].gap_bps, null);
  r = giveUp(r, T0 + 30 * 60_000 + MCTL.give_up_ms + 1);
  assert.equal(r.snaps[30].missed, true);
  assert.equal(r.actual[30].bp, null);
  assert.equal(r.status, 'open');
  assert.equal(r.snaps[5].lag_s, 35 * 60);
});

test('a late +5m entry marks later results late (lag read from the record)', () => {
  let r = newRecord(sig());
  const legs = { long: q('variational', 100, 100), short: q('lighter', 100.5, 100.5) };
  r = applySnap(r, snapAt(r, 5, T0 + 31 * 60_000, legs, null), T0);
  r = applySnap(r, snapAt(r, 30, T0 + 31 * 60_000, legs, null), T0);
  assert.equal(r.snaps[5].lag_s, 26 * 60);
  assert.equal(r.actual[30].late, true);
  assert.equal(dailyStats([{ ...r, actual: { 240: r.actual[30] } }]).days, 0);
});

test('gate stays off until 30 days with day t >= 2', () => {
  const recs = [];
  for (let d = 0; d < 29; d++) recs.push({ signal_at: T0 + d * 864e5, pred_net_bps: 20, actual: { 240: { bp: 10 + (d % 3), late: false } } });
  assert.equal(controlGate({ records: recs }).on, false);
  recs.push({ signal_at: T0 + 29 * 864e5, pred_net_bps: 20, actual: { 240: { bp: 11, late: false } } });
  const g = controlGate({ records: recs });
  assert.equal(g.days, 30);
  assert.equal(g.on, true);
  const neg = recs.map((r, i) => ({ ...r, actual: { 240: { bp: i % 2 ? 5 : -5, late: false } } }));
  assert.equal(controlGate({ records: neg }).on, false);
  const late = recs.map((r) => ({ ...r, actual: { 240: { ...r.actual[240], late: true } } }));
  assert.equal(dailyStats(late).days, 0);
});

test('new signals skip ones already in the book', () => {
  const a = sig(), b = sig(T0 + 3_600_000);
  assert.equal(newSignals([a, b], { records: [newRecord(a)] }).length, 1);
});
