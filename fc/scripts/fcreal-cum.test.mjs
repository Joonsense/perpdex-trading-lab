// Cumulative real profit (lib/fcreal/cum.mjs): funding rows, curve, drawdown, scopes, marks. No network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normHlFunding, appendFunding, readFunding, syncFunding, latestMarks, scaledMark, unrealizedOf, cumulative, accountGuard, readAccountGuard, pointsCost, ACCOUNT_LOSS, ACCOUNT_LOSS_PROPOSED } from '../lib/fcreal/cum.mjs';

const H = 3_600_000, T0 = Date.parse('2026-11-21T00:00:00Z');
const trip = (id, venue, sym, opened, closed, net, extra = {}) => ({ trip_id: id, venue, sym, side: 'long', source: 'strategy', status: closed == null ? 'open' : 'closed',
  opened_at: opened, closed_at: closed, net_usd: closed == null ? null : net, fees_usd: 0.01, size: 1, exit_q: closed == null ? 0 : 1, entry_px: 100, gross_usd: 0, notional_usd: 100, ...extra });

test('normHlFunding: funding deltas only, fid = time|coin, sign kept', () => {
  const r = normHlFunding([{ time: T0, delta: { type: 'funding', coin: 'BTC', usdc: '-0.002', fundingRate: '0.0000125', szi: '0.001' } },
    { time: T0, delta: { type: 'deposit', usdc: '10' } }, { time: T0, delta: { type: 'funding', coin: 'X', usdc: 'nan' } }]);
  assert.equal(r.length, 1);
  assert.deepEqual(r[0], { venue: 'hyperliquid', fid: `${T0}|BTC`, sym: 'BTC', usd: -0.002, rate: 0.0000125, size: 0.001, at: T0 });
});

test('appendFunding: dedup by fid, append only, syncFunding reads from the last row minus a day', async () => {
  const db = new DatabaseSync(':memory:');
  assert.deepEqual(readFunding(db), []);
  const rows = normHlFunding([{ time: T0, delta: { type: 'funding', coin: 'ETH', usdc: '0.01' } }]);
  assert.equal(appendFunding(db, rows), 1);
  assert.equal(appendFunding(db, rows), 0);
  assert.throws(() => db.exec('UPDATE real_funding SET usd = 1'), /append-only/);
  assert.throws(() => db.exec('DELETE FROM real_funding'), /append-only/);
  let since = null;
  const out = await syncFunding(db, { call: async (v, s) => { since = s; return { rows: [{ time: T0 + H, delta: { type: 'funding', coin: 'ETH', usdc: '-0.003' } }] }; } });
  assert.equal(since, T0 - 86_400_000);
  assert.deepEqual(out.hyperliquid, { read: 1, added: 1 });
  const bad = await syncFunding(db, { call: async () => { throw new Error('429'); } });
  assert.match(bad.hyperliquid.error, /429/);
  assert.equal(readFunding(db).length, 2);
});

test('cumulative: curve, peak, max drawdown, days, venue split', () => {
  const trips = [trip('a', 'lighter', 'ETH', T0, T0 + 1, 0.3), trip('b', 'lighter', 'ETH', T0 + 2, T0 + 3, -0.5), trip('c', 'extended', 'BTC', T0 + 4, T0 + 5, 0.1)];
  const c = cumulative(trips, { now: T0 + H });
  assert.equal(c.n, 3);
  assert.equal(c.wins, 2);
  assert.equal(c.realized_usd, -0.1);
  assert.equal(c.peak_usd, 0.3);
  assert.equal(c.max_dd_usd, 0.5);
  assert.equal(c.dd_usd, 0.4);
  assert.deepEqual(c.curve.map((p) => p.cum), [0.3, -0.2, -0.1]);
  assert.equal(c.days.length, 1);
  assert.equal(c.days[0].cum_usd, -0.1);
  assert.equal(c.venues.lighter.n, 2);
  assert.equal(c.last_24h.n, 3);
  assert.deepEqual(c.funding_missing.sort(), ['extended', 'lighter']);
});

test('cumulative: strategy scope keeps only funding inside a strategy trip on that venue and coin, account keeps all', () => {
  const trips = [trip('a', 'hyperliquid', 'ETH', T0, T0 + 2 * H, 0.1), trip('m', 'hyperliquid', 'BTC', T0, T0 + H, -1, { source: 'manual' }),
    trip('x', 'hyperliquid', 'USDC', T0, T0 + H, 5, { source: 'convert' })];
  const funding = [{ venue: 'hyperliquid', sym: 'ETH', usd: -0.01, at: T0 + H }, { venue: 'hyperliquid', sym: 'ETH', usd: -0.5, at: T0 + 5 * H },
    { venue: 'hyperliquid', sym: 'BTC', usd: 0.02, at: T0 + H }];
  const s = cumulative(trips, { funding, now: T0 + 6 * H });
  assert.equal(s.n, 1);
  assert.equal(s.funding_usd, -0.01);
  assert.equal(s.net_usd, 0.09);
  const a = cumulative(trips, { funding, now: T0 + 6 * H, scope: 'account' });
  assert.equal(a.n, 2);
  assert.equal(a.funding_usd, -0.49);
  assert.equal(a.realized_usd, -0.9);
});

test('marks: per 1000 quotes rescale, stale marks (older than the entry) give no unrealized', () => {
  assert.equal(scaledMark(0.0000101, 0.0101), 0.0101);
  assert.equal(scaledMark(101, 100), 101);
  assert.equal(scaledMark(null, 100), null);
  const open = trip('o', 'extended', 'UNI-USD', T0 + H, null, null, { size: 2, entry_px: 10 });
  assert.deepEqual(unrealizedOf(open, { at: T0, mid: { 'extended|UNI': 9 } }), { mark: null, usd: null });
  assert.deepEqual(unrealizedOf(open, { at: T0 + 2 * H, mid: { 'extended|UNI': 11 } }), { mark: 11, usd: 2 - 0.01 });
  const c = cumulative([open], { marks: { at: T0, mid: { 'extended|UNI': 9 } }, now: T0 + 2 * H });
  assert.equal(c.unrealized_missing, 1);
  assert.equal(c.total_usd, 0);
});

test('latestMarks: last line of today, else yesterday, else none', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cum-'));
  assert.deepEqual(latestMarks(dir, T0), { at: null, mid: {} });
  fs.mkdirSync(path.join(dir, 'live_bbo'));
  fs.writeFileSync(path.join(dir, 'live_bbo', '2026-11-20.jsonl'), JSON.stringify({ at: T0 - H, rows: [['lighter', 'eth', 1, 3, 2, 0, 0], ['x', 'y', 0, 0, 0, 0, 0]] }) + '\nnot json\n');
  const m = latestMarks(dir, T0);
  assert.equal(m.at, T0 - H);
  assert.deepEqual(m.mid, { 'lighter|ETH': 2 });
});

// fc-plan stage 1 item 6: account wide day loss = realized + funding + unrealized over every venue (fixtures only)
test('item 6: accountGuard sums realized, funding and unrealized for the KST day and stops at the cap', () => {
  const now = Date.parse('2026-11-22T10:00:00Z');                 // 19:00 KST, day starts 2026-11-21T15:00Z
  const day0 = Date.parse('2026-11-21T15:00:00Z');
  const trips = [
    trip('y', 'hyperliquid', 'ETH', day0 - 5 * H, day0 - 4 * H, -50),               // yesterday KST: outside
    trip('a', 'hyperliquid', 'ETH', day0 + H, day0 + 2 * H, -1.5),
    trip('b', 'lighter', 'SOL', day0 + H, day0 + 3 * H, -0.5, { source: 'manual' }), // manual counts: account scope
    trip('c', 'lighter', 'BTC', day0 + H, day0 + 3 * H, 9, { source: 'convert' }),   // conversions never count
    trip('o', 'extended', 'XRP', now - H, null, null, { size: 10, entry_px: 1 }),
    trip('old', 'hyperliquid', '@107', Date.parse('2025-04-30T06:53:18Z'), null, null, { source: 'manual', side: 'short' }),   // before the ledger start
  ];
  const funding = [{ venue: 'hyperliquid', sym: 'ETH', usd: -0.1, at: day0 + 90 * 60_000 }];
  const off = accountGuard(trips, { funding, now, cap: null });
  assert.equal(ACCOUNT_LOSS.cap_usd, 5);                         // owner 2026-11-22 approved the proposed $5 a day, policy keep
  assert.equal(ACCOUNT_LOSS.policy, 'keep');
  assert.equal(off.on, false); assert.equal(off.why, null);
  assert.equal(ACCOUNT_LOSS_PROPOSED.proposed, true);
  const g = accountGuard(trips, { funding, now, cap: 5, live: { 'extended|XRP': 0.7 } });
  assert.equal(g.realized_usd, -2); assert.equal(g.funding_usd, -0.1);
  assert.equal(g.unrealized_usd, -3.01);                         // (0.7 − 1) × 10 − 0.01 fee
  assert.equal(g.day_usd, -5.11);
  assert.equal(g.hit, true);
  assert.deepEqual(g.excluded, ['hyperliquid @107']); assert.equal(g.open, 1);
  assert.match(g.why, /account day loss \$5\.11 >= \$5/);
  const ok = accountGuard(trips, { funding, now, cap: 6, live: { 'extended|XRP': 0.7 } });
  assert.equal(ok.hit, false); assert.equal(ok.why, null);
  // a mark older than the open says nothing: unknown, and unknown blocks like a hit
  const u = accountGuard(trips, { funding, now, cap: 6, marks: { at: now - 2 * H, mid: { 'extended|XRP': 0.7 } } });
  assert.equal(u.unknown, true);
  assert.match(u.why, /미확인: 1 open trip\(s\) without a mark \(extended XRP\)/);
  const m = accountGuard(trips, { funding, now, cap: 6, marks: { at: now - 60_000, mid: { 'extended|XRP': 0.95 } } });
  assert.equal(m.unknown, false); assert.equal(m.unrealized_usd, -0.51);
});

test('item 6: readAccountGuard does not read the ledger while off; a read failure is unknown and blocks', async () => {
  const off = await readAccountGuard({ cap: null, dbPath: '/nonexistent/x.db' });
  assert.equal(off.on, false); assert.equal(off.why, null);
  const bad = await readAccountGuard({ cap: 5, dbPath: '/nonexistent/dir/journal.db', fcoppDir: os.tmpdir(), venuecheckDir: os.tmpdir() });
  assert.equal(bad.unknown, true);
  assert.match(bad.why, /account loss 미확인: ledger read failed/);
  const dflt = await readAccountGuard({ dbPath: '/nonexistent/dir/journal.db', fcoppDir: os.tmpdir(), venuecheckDir: os.tmpdir() });   // default cap is now 5: on, and a missing ledger blocks
  assert.equal(dflt.unknown, true); assert.equal(dflt.cap, 5);
});

// fc-plan stage 3 items 9-10: points engine spend = minus the net of source=points trips, day (KST) and total
test('pointsCost: only points trips count, cost is minus net, day starts at KST midnight', () => {
  const now = Date.parse('2026-11-22T10:00:00Z'), day0 = Date.parse('2026-11-21T15:00:00Z');
  const trips = [
    trip('p1', 'lighter', 'ETH', day0 - 3 * H, day0 - 2 * H, -0.4, { source: 'points' }),   // yesterday KST
    trip('p2', 'lighter', 'ETH', day0 + H, day0 + 2 * H, -0.25, { source: 'points' }),
    trip('s1', 'lighter', 'ETH', day0 + H, day0 + 2 * H, -3),                                 // strategy: not points spend
  ];
  const c = pointsCost(trips, { now });
  assert.equal(c.day_usd, 0.25); assert.equal(c.total_usd, 0.65); assert.equal(c.n, 2);
  assert.deepEqual(pointsCost([], { now }), { day_usd: 0, total_usd: 0, n: 0 });
});

test('fc-plan 04 item 8: guardStop warns only for HL only jobs when a trip has no mark, still blocks on cap and read failure', async () => {
  const { guardStop } = await import('../lib/fcreal/cum.mjs');
  const miss = { unknown: true, hit: false, missing: ['lighter ETH'], cap: 5, day_usd: -1, why: 'account loss 미확인: 1 open trip(s) without a mark (lighter ETH)' };
  assert.equal(guardStop(miss).stop, miss.why);
  const w = guardStop(miss, { hlOnly: true });
  assert.equal(w.stop, null); assert.match(w.warn, /경고만/);
  assert.match(guardStop({ ...miss, day_usd: -5.2 }, { hlOnly: true }).stop, /marked trips only/);
  const readFail = { unknown: true, hit: false, cap: 5, why: 'account loss 미확인: ledger read failed (x)' };
  assert.equal(guardStop(readFail, { hlOnly: true }).stop, readFail.why);
  const hit = { unknown: false, hit: true, missing: [], cap: 5, day_usd: -6, why: 'account day loss $6 >= $5' };
  assert.equal(guardStop(hit, { hlOnly: true }).stop, hit.why);
  assert.deepEqual(guardStop({ why: null }, { hlOnly: true }), { stop: null, warn: null });
});
