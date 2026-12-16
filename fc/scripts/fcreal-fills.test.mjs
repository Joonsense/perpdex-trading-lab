// Real venue fills (lib/fcreal/fills.mjs): normalizing, source tags, round trips, paging, append only db. No network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normSidecar, normHl, lighterCoid, sourceOf, checkWindows, roundTrips, analyse, tripsPage, ensureSchema, appendFills, readFills, appendTrips, syncReal, realTradesView, REAL_SINCE, spotPairNames, isStablePair, dirIndex, dirMatch, baseOf, headline } from '../lib/fcreal/fills.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const T0 = Date.parse('2026-11-20T00:00:00Z');
const f = (venue, id, side, size, px, at, extra = {}) => ({ venue, fill_id: String(id), order_id: null, client_id: null, sym: 'ETH', side, size, px, usd: size * px, fee_usd: 0.01, pnl_usd: null, is_taker: true, at, kind: 'trade', ...extra });
const NOCTX = { idx: { pos: new Map(), cids: new Set() }, windows: [] };

test('normalizers: sidecar strings and HL userFills become one shape', () => {
  const s = normSidecar('lighter', [{ fill_id: 7, sym: 'BTC', side: 'buy', size: '0.001', px: '60000', fee_usd: '0.02', at: T0 }, { fill_id: 8, sym: 'BTC', side: 'sell', size: '0', px: '1', at: T0 }]);
  assert.equal(s.length, 1);
  assert.equal(s[0].usd, 60);
  assert.equal(s[0].fill_id, '7');
  const h = normHl([{ tid: 1, oid: 2, coin: '@166', side: 'B', sz: '10', px: '0.999', fee: '0.001', closedPnl: '0', time: T0, crossed: true }, { tid: 3, coin: 'BTC', side: 'A', sz: '0.01', px: '90000', time: T0, liquidation: { x: 1 } }]);
  assert.equal(h[0].kind, 'spot');
  assert.equal(h[1].kind, 'liquidation');
  assert.equal(h[1].side, 'sell');
});

test('source: venuecheck ids and windows are test, exec ids strategy, the rest manual', () => {
  const idx = { pos: new Map([['e5l', { id: 5 }]]), cids: new Set([lighterCoid('e5l'), 'e5l']) };
  const w = checkWindows([{ venue: 'extended', at: new Date(T0).toISOString(), run_ms: 60_000 }]);
  assert.equal(sourceOf({ venue: 'extended', client_id: 'vc123', at: 0 }, idx, w), 'test');
  assert.equal(sourceOf({ venue: 'extended', client_id: null, at: T0 + 120_000 }, idx, w), 'test');
  assert.equal(sourceOf({ venue: 'extended', client_id: null, at: T0 + 3_600_000 }, idx, w), 'manual');
  assert.equal(sourceOf({ venue: 'lighter', client_id: lighterCoid('e5l'), at: 0 }, idx, w), 'strategy');
});

test('round trips: partial fills add up, a flip closes one trip and opens the other side, open stays open', () => {
  const fills = [
    f('lighter', 1, 'buy', 1, 100, T0), f('lighter', 2, 'buy', 1, 102, T0 + 1000),   // long 2 @ 101
    f('lighter', 3, 'sell', 3, 110, T0 + 60_000),                                    // close 2 @ 110, flip short 1
    f('lighter', 4, 'buy', 1, 105, T0 + 120_000),                                    // close short @ 105
    f('lighter', 5, 'buy', 1, 100, T0 + 180_000),                                    // new long, still open
  ];
  const t = roundTrips(fills, NOCTX);
  assert.equal(t.length, 3);
  const [a, b, c] = t.sort((x, y) => x.opened_at - y.opened_at);
  assert.equal(a.side, 'long'); assert.equal(a.status, 'closed'); assert.equal(a.size, 2); assert.equal(a.entry_px, 101); assert.equal(a.exit_px, 110);
  assert.ok(a.gross_usd > 17.9 && a.gross_usd < 18.1);
  assert.equal(b.side, 'short'); assert.equal(b.size, 1); assert.equal(b.entry_px, 110); assert.equal(b.exit_px, 105); assert.ok(b.gross_usd > 4.9);
  assert.equal(c.status, 'open'); assert.equal(c.exit_px, null);
  const an = analyse(t);
  assert.equal(an.total.n, 2); // open trips are not counted as results
  assert.equal(an.total.wins, 2);
});

test('paging: newest first, filters, bounds clamp', () => {
  const fills = Array.from({ length: 25 }, (_, i) => [f(i % 2 ? 'extended' : 'lighter', `${i}a`, 'buy', 1, 100, T0 + i * 1e6), f(i % 2 ? 'extended' : 'lighter', `${i}b`, 'sell', 1, 101, T0 + i * 1e6 + 1000)]).flat();
  const trips = roundTrips(fills, NOCTX);
  const p1 = tripsPage(trips, { page: 1, per: 10 });
  assert.equal(p1.total, 25); assert.equal(p1.pages, 3); assert.equal(p1.rows.length, 10);
  assert.ok(p1.rows[0].closed_at >= p1.rows[9].closed_at);
  assert.equal(tripsPage(trips, { page: 99, per: 10 }).page, 3);
  assert.equal(tripsPage(trips, { per: 1 }).per, 5);
  assert.equal(tripsPage(trips, { venue: 'extended' }).total, 12);
  assert.deepEqual(p1.facets.venues, ['extended', 'lighter']);
});

test('db: append only, re sync adds nothing, a failing venue does not stop the others', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fcreal-')), 'j.db');
  const db = new DatabaseSync(file);
  ensureSchema(db);
  const rows = [f('lighter', 1, 'buy', 1, 100, T0), f('lighter', 2, 'sell', 1, 101, T0 + 1000)];
  assert.equal(appendFills(db, rows, NOCTX), 2);
  assert.equal(appendFills(db, rows, NOCTX), 0);
  assert.throws(() => db.exec('UPDATE real_fills SET px = 1'), /append-only/);
  assert.throws(() => db.exec('DELETE FROM real_fills'), /append-only/);
  assert.equal(appendTrips(db, roundTrips(readFills(db), NOCTX)), 1);
  const call = async (v) => (v === 'lighter' ? { fills: [{ fill_id: 9, sym: 'BTC', side: 'buy', size: '0.001', px: '60000', at: T0 + 5000 }] } : v === 'extended' ? { error: 'keys_missing' } : (() => { throw new Error('boom'); })());
  const r = await syncReal(db, { call, ctx: NOCTX, now: T0 + 10_000 });
  assert.equal(r.venues.lighter.added, 1);
  assert.equal(r.venues.extended.error, 'keys_missing');
  assert.match(r.venues.hyperliquid.error, /boom/);
  db.close();
  const v = await realTradesView(file, NOCTX, { per: 10 });
  assert.equal(v.fills, 3);
  assert.equal(v.total, 2);
  // a db without the table yet reads as empty history, not an error
  const empty = path.join(path.dirname(file), 'e.db');
  new DatabaseSync(empty).close();
  const e = await realTradesView(empty, NOCTX);
  assert.equal(e.total, 0); assert.equal(e.error, undefined);
});

test('since 2026-11-20 KST: older trips hidden by default, all=1 brings them back', () => {
  const old = REAL_SINCE - 86_400_000, nw = REAL_SINCE + 3_600_000;
  const trips = roundTrips([f('lighter', 'o1', 'buy', 1, 100, old), f('lighter', 'o2', 'sell', 1, 101, old + 1000),
    f('extended', 'n1', 'buy', 1, 100, nw), f('extended', 'n2', 'sell', 1, 99, nw + 1000)], NOCTX);
  const p = tripsPage(trips, {});
  assert.equal(p.total, 1); assert.equal(p.hidden_before, 1); assert.equal(p.since, REAL_SINCE); assert.equal(p.rows[0].venue, 'extended');
  const a = tripsPage(trips, { all: '1' });
  assert.equal(a.total, 2); assert.equal(a.since, null); assert.equal(a.hidden_before, 0);
});

test('stable/stable spot trip is a conversion: labelled, kept, out of the stats', () => {
  const meta = { tokens: [{ index: 0, name: 'USDC' }, { index: 268, name: 'USDT0' }, { index: 150, name: 'HYPE' }],
    universe: [{ index: 166, name: '@166', tokens: [268, 0] }, { index: 107, name: '@107', tokens: [150, 0] }] };
  const pairs = spotPairNames(meta);
  assert.deepEqual(pairs, { '@166': 'USDT0/USDC', '@107': 'HYPE/USDC' });
  assert.ok(isStablePair('USDT0/USDC')); assert.ok(!isStablePair('HYPE/USDC'));
  const t0 = REAL_SINCE + 1e6, sp = { kind: 'spot', venue: 'hyperliquid' };
  const fills = [{ ...f('hyperliquid', 's1', 'buy', 80, 0.999, t0, sp), sym: '@166' }, { ...f('hyperliquid', 's2', 'sell', 80, 1.0, t0 + 1000, sp), sym: '@166' },
    { ...f('hyperliquid', 'h1', 'buy', 1, 30, t0, sp), sym: '@107' }, { ...f('hyperliquid', 'h2', 'sell', 1, 31, t0 + 1000, sp), sym: '@107' }];
  const trips = roundTrips(fills, { ...NOCTX, pairs });
  const cv = trips.find((t) => t.sym === '@166');
  assert.equal(cv.source, 'convert'); assert.equal(cv.reason_ko, '스테이블 교환 (거래 아님)'); assert.equal(cv.pair, 'USDT0/USDC');
  assert.equal(trips.find((t) => t.sym === '@107').source, 'manual');
  const an = analyse(trips);
  assert.equal(an.closed, 1); assert.equal(an.converts, 1); assert.ok(!an.by_source.some((r) => r.k === 'convert'));
});

test('dir ledger attribution: a Lighter fill with no client id matches a live dir row by base, side and time, trip gets the reason', () => {
  assert.equal(baseOf('kPEPE-USDC'), 'PEPE'); assert.equal(baseOf('1000BONK'), 'BONK'); assert.equal(baseOf('ETH-PERP'), 'ETH');
  const dir = dirIndex([
    { mode: 'live', venue: 'lighter', coin: 'ETH', kind: 'open', side: 1, at: T0, vid: 'scalp X', explore: true },
    { mode: 'live', venue: 'lighter', coin: 'ETH', kind: 'close', side: 1, at: T0 + 600_000, reason: 'cell_trail', vid: 'scalp X', explore: true },
    { mode: 'dry', venue: 'lighter', coin: 'ETH', kind: 'open', side: 1, at: T0 + 900_000 },
  ]);
  const idx = { pos: new Map(), cids: new Set(), dir };
  assert.equal(dirMatch(f('lighter', 1, 'buy', 1, 100, T0 + 2_000), idx)?.kind, 'open');
  assert.equal(dirMatch(f('lighter', 9, 'sell', 1, 100, T0 + 2_000), idx), null);          // wrong side
  assert.equal(dirMatch(f('lighter', 9, 'buy', 1, 100, T0 + 900_000), idx), null);         // dry rows never count
  assert.equal(dirMatch(f('extended', 9, 'buy', 1, 100, T0 + 2_000), idx), null);          // other venue
  assert.equal(sourceOf(f('lighter', 1, 'buy', 1, 100, T0 + 2_000), idx, []), 'strategy');
  const trips = roundTrips([f('lighter', 1, 'buy', 1, 100, T0 + 2_000), f('lighter', 2, 'sell', 1, 101, T0 + 603_000)], { idx, windows: [] });
  assert.equal(trips.length, 1);
  assert.equal(trips[0].source, 'strategy');
  assert.equal(trips[0].reason, 'cell_trail');
  assert.equal(trips[0].reason_ko, '되돌림 익절');
  assert.equal(trips[0].engine, 'scalp');
  assert.equal(trips[0].explore, true);
});

test('headline: closed strategy trips since REAL_SINCE, real fees per side next to the model', () => {
  const S = REAL_SINCE + 3600e3;
  const tr = (o) => ({ status: 'closed', source: 'strategy', venue: 'lighter', closed_at: S, net_usd: 0, gross_usd: 0, fees_usd: 0, notional_usd: 100, net_bps: 0, ...o });
  const h = headline([
    tr({ net_usd: 0.044, gross_usd: 0.1, fees_usd: 0.056, net_bps: 4.4 }),
    tr({ net_usd: -0.106, gross_usd: -0.05, fees_usd: 0.056, net_bps: -10.6 }),
    tr({ source: 'test', net_usd: 5 }),
    tr({ status: 'open', net_usd: 5 }),
    tr({ closed_at: REAL_SINCE - 1, net_usd: 5 }),
  ]);
  assert.equal(h.n, 2);
  assert.equal(h.wins, 1);
  assert.equal(h.win_pct, 50);
  assert.equal(h.net_usd, -0.062);
  assert.equal(h.gross_usd, 0.05);
  assert.equal(h.fees_usd, 0.112);
  assert.equal(h.mean_bps, -3.1);
  assert.equal(h.funding, 'included');
  assert.equal(h.venues.lighter.fee_bps, 2.8);
  assert.equal(h.venues.lighter.model_bps, 2.8);
});

test('reasons: a liquidation or ADL fill wins for any source; a strategy trip closed by hand reads external', () => {
  // manual trip closed by a liquidation fill
  const m = roundTrips([f('bybit', 1, 'buy', 1, 100, T0), f('bybit', 2, 'sell', 1, 90, T0 + 60_000, { kind: 'liquidation' })], NOCTX);
  assert.equal(m[0].reason, 'liquidation');
  assert.equal(m[0].reason_ko, '강제 청산');
  // strategy trip (dir ledger open) closed by an ADL fill
  const dir = dirIndex([{ mode: 'live', venue: 'lighter', at: T0, kind: 'open', side: 1, coin: 'ETH', vid: 'v1' }]);
  const ctx = { idx: { pos: new Map(), cids: new Set(), dir }, windows: [] };
  const a = roundTrips([f('lighter', 1, 'buy', 1, 100, T0), f('lighter', 2, 'sell', 1, 95, T0 + 3600_000, { kind: 'deleverage' })], ctx);
  assert.equal(a[0].source, 'strategy');
  assert.equal(a[0].reason, 'adl');
  assert.equal(a[0].reason_ko, '자동 감축(ADL)');
  // same strategy trip closed by a plain fill nobody on our side made: external
  const x = roundTrips([f('lighter', 1, 'buy', 1, 100, T0), f('lighter', 2, 'sell', 1, 101, T0 + 3600_000)], ctx);
  assert.equal(x[0].reason, 'external');
  assert.equal(x[0].reason_ko, '외부 청산');
  // the gone row absorbGone writes (kind close, reason liquidation) names the reason too
  const dir2 = dirIndex([{ mode: 'live', venue: 'lighter', at: T0, kind: 'open', side: 1, coin: 'ETH' }, { mode: 'live', venue: 'lighter', at: T0 + 3600_000, kind: 'close', side: 1, coin: 'ETH', reason: 'liquidation' }]);
  const g = roundTrips([f('lighter', 1, 'buy', 1, 100, T0), f('lighter', 2, 'sell', 1, 90, T0 + 3600_000)], { idx: { pos: new Map(), cids: new Set(), dir: dir2 }, windows: [] });
  assert.equal(g[0].reason, 'liquidation');
  // an open trip stays 보유 중 even with a liquidation kind somewhere
  assert.equal(roundTrips([f('bybit', 1, 'buy', 2, 100, T0), f('bybit', 2, 'sell', 1, 90, T0 + 1, { kind: 'liquidation' })], NOCTX)[0].reason_ko, '보유 중');
});

test('leverage: a trip carries the ledger lev (notional / equity) and lev_set (venue setting); older trips show none', () => {
  const dir = dirIndex([{ mode: 'live', venue: 'lighter', at: T0, kind: 'open', side: 1, coin: 'ETH', vid: 'v1', lev: 0.13, eq_usd: 75, lev_set: 50 },
    { mode: 'live', venue: 'lighter', at: T0 + 60_000, kind: 'close', side: 1, coin: 'ETH', vid: 'v1', reason: 'trail', lev: 0.13, eq_usd: 75, lev_set: 50 }]);
  const t = roundTrips([f('lighter', 1, 'buy', 1, 100, T0), f('lighter', 2, 'sell', 1, 101, T0 + 60_000)], { idx: { pos: new Map(), cids: new Set(), dir }, windows: [] });
  assert.equal(t[0].lev, 0.13);
  assert.equal(t[0].lev_set, 50);
  assert.equal(t[0].eq_usd, 75);
  const o = roundTrips([f('bybit', 1, 'buy', 1, 100, T0), f('bybit', 2, 'sell', 1, 101, T0 + 60_000)], NOCTX);
  assert.equal(o[0].lev, null);
  assert.equal(o[0].lev_set, null);
});

// ── fc-plan stage 1 item 2: one ledger, one profit function (fixtures only) ──
import { realPnl, appendTripFixes, ledgerTrips, readTripFixes, hlCloid, DIR_MATCH_MS } from '../lib/fcreal/fills.mjs';
import { cumulative } from '../lib/fcreal/cum.mjs';

test('item 2: an HL fill carrying the engine cloid is strategy; a cid less fill matches only inside the late window', () => {
  const at = REAL_SINCE + 3_600_000;
  const idx = { pos: new Map(), cids: new Set(), dir: dirIndex([{ mode: 'live', venue: 'hyperliquid', coin: 'VVV', kind: 'open', side: 1, at, cid: 'scalp-x-1', explore: true }]) };
  const withCid = f('hyperliquid', 'h1', 'buy', 1, 10, at + 900_000, { sym: 'VVV', client_id: hlCloid('scalp-x-1') });
  assert.equal(dirMatch(withCid, idx)?.explore, true);
  assert.equal(sourceOf(withCid, idx, []), 'strategy');
  assert.equal(DIR_MATCH_MS.after, 180_000);
  assert.ok(dirMatch(f('hyperliquid', 'h2', 'buy', 1, 10, at + 170_000, { sym: 'VVV' }), idx));
  assert.equal(dirMatch(f('hyperliquid', 'h3', 'buy', 1, 10, at + 200_000, { sym: 'VVV' }), idx), null);
  assert.equal(sourceOf(f('hyperliquid', 'h3', 'buy', 1, 10, at + 200_000, { sym: 'VVV' }), idx, []), 'manual');
});

test('item 2: attribution fix is one appended row, the stored trip stays frozen', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  ensureSchema(db);
  const at = REAL_SINCE + 3_600_000;
  const t = { trip_id: 'hyperliquid|VVV|1', venue: 'hyperliquid', sym: 'VVV', side: 'long', source: 'manual', reason: null, status: 'closed',
    opened_at: at, closed_at: at + 60_000, gross_usd: 0.1, fees_usd: 0.02, net_usd: 0.08, notional_usd: 12 };
  assert.equal(appendTrips(db, [t]), 1);
  const fixed = { ...t, source: 'strategy', engine: 'scalp', explore: true, exec_id: 'scalp-x-1' };
  assert.equal(appendTripFixes(db, [fixed], 'now'), 1);
  assert.equal(appendTripFixes(db, [fixed], 'later'), 0);
  assert.match(readTripFixes(db)[0].why, /manual→strategy/);
  const { trips } = ledgerTrips(db, NOCTX);
  assert.equal(trips.length, 1);
  assert.equal(trips[0].source, 'strategy'); assert.equal(trips[0].engine, 'scalp'); assert.equal(trips[0].explore, true);
  assert.equal(trips[0].fixed.was, 'manual'); assert.equal(trips[0].stored, true);
  assert.throws(() => db.exec("UPDATE real_trip_fix SET source = 'manual'"), /append-only/);
  assert.throws(() => db.exec('DELETE FROM real_trip_fix'), /append-only/);
  assert.throws(() => db.exec('DELETE FROM real_trips'), /append-only/);
  assert.equal(JSON.parse(db.prepare('SELECT payload FROM real_trips').get().payload).source, 'manual');
  db.close();
});

const tripFx = (id, source, closedAt, net, extra = {}) => ({ trip_id: id, venue: 'hyperliquid', sym: 'ETH', side: 'long', source, reason: null, status: 'closed',
  opened_at: closedAt - 600_000, closed_at: closedAt, gross_usd: net + 0.02, fees_usd: 0.02, rebates_usd: 0, net_usd: net, notional_usd: 100, ...extra });

test('item 2: realPnl counts fees, rebates and funding once, keeps measure apart, refuses paper', () => {
  const a = REAL_SINCE + 3_600_000;
  const trips = [
    tripFx('s1', 'strategy', a, 1, { engine: 'scalp' }),
    tripFx('s2', 'strategy', a + 3_600_000, -0.5, { engine: 'arb', rebates_usd: 0.01 }),
    tripFx('m1', 'strategy', a + 7_200_000, -0.2, { engine: 'scalp', measure: true }),
    tripFx('old', 'strategy', REAL_SINCE - 1000, 50),
    tripFx('man', 'manual', a, 3),
    tripFx('cv', 'convert', a, 9),
    { ...tripFx('open', 'strategy', a, 0), status: 'open', closed_at: null },
  ];
  const funding = [{ venue: 'hyperliquid', sym: 'ETH', usd: 0.05, at: a - 60_000 }, { venue: 'hyperliquid', sym: 'BTC', usd: -0.3, at: a }];
  const p = realPnl(trips, { funding });
  assert.equal(p.n, 3);
  assert.equal(p.realized_usd, 0.3);
  assert.equal(p.fees_usd, 0.06);
  assert.equal(p.rebates_usd, 0.01);
  assert.equal(p.funding_usd, 0.05);           // BTC funding is outside every strategy hold
  assert.equal(p.net_usd, 0.35);
  assert.equal(p.gross_usd, 0.36);             // gross − fees = realized: spread and slippage live in the fill prices only
  assert.equal(p.measure.n, 1); assert.equal(p.measure.net_usd, -0.2);
  assert.equal(p.by_engine.scalp.n, 2); assert.equal(p.by_engine.arb.n, 1);
  const sc = realPnl(trips, { funding, engine: 'scalp' }), ar = realPnl(trips, { funding, engine: 'arb' });
  assert.equal(sc.funding_usd, 0.05); assert.equal(ar.funding_usd, 0);              // ETH funding fell in the scalp hold s1 only
  assert.equal(Math.round((sc.net_usd + ar.net_usd) * 1e4) / 1e4, p.net_usd);    // engines add up to the strategy total
  const acc = realPnl(trips, { funding, source: 'account' });
  assert.equal(acc.n, 4); assert.equal(acc.funding_usd, -0.25); assert.equal(acc.net_usd, 3.05);
  assert.ok(realPnl(trips, { source: 'paper' }).error);
  assert.equal(headline(trips, REAL_SINCE, funding).net_usd, p.net_usd);
  assert.equal(cumulative(trips, { funding, now: a + 1e8 }).net_usd, p.net_usd);
  assert.equal(cumulative(trips, { funding, now: a + 1e8, scope: 'account' }).net_usd, acc.net_usd);
});

test('item 2: the view, the TUI and the 8749 headline show the same strategy net', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const dir = process.env.FCOPP_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'fcreal-'));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `item2-${process.pid}.db`);
  fs.rmSync(file, { force: true });
  const db = new DatabaseSync(file);
  ensureSchema(db);
  const a = REAL_SINCE + 3_600_000;
  appendTrips(db, [tripFx('s1', 'strategy', a, 1.25, { engine: 'scalp' }), tripFx('s2', 'manual', a + 1000, -0.5), tripFx('s3', 'strategy', a + 2000, -0.13, { engine: 'arb' })]);
  appendTripFixes(db, [{ ...tripFx('s2', 'manual', a + 1000, -0.5), source: 'strategy', engine: 'scalp', explore: true }], 'now');
  db.close();
  const v = await realTradesView(file, NOCTX, {}, { now: a + 86_400_000 });
  fs.rmSync(file, { force: true });
  assert.equal(v.pnl.strategy.n, 3);
  assert.equal(v.pnl.strategy.net_usd, 0.62);
  assert.equal(v.headline.net_usd, 0.62);
  assert.equal(v.cum.strategy.net_usd, 0.62);
  assert.equal(v.pnl.scalp.net_usd + v.pnl.arb.net_usd, 0.62);
  const { nowBox, realTab } = await import('../lib/fctui/render.mjs');
  const strip = (s) => String(s).replace(/\x1b\[[0-9;]*m/g, '');
  const d = { trips: v, real: { exec: { mode: 'live', exit_check: 'x' }, strategy: { totals: {}, open: [], closed: [] } }, now: a + 86_400_000 };
  assert.match(strip(nowBox(d, 120).join?.('\n') ?? nowBox(d, 120)), /\+\$0\.62/);
  assert.match(strip(realTab(d, {}, 120).join?.('\n') ?? realTab(d, {}, 120)), /\+\$0\.62/);
});

// ── fc-plan stage 1 item 7: no 익절 label on a trip that loses after costs ──
test('item 7: take profit and trail exits that lose after fees are not labelled 익절', async () => {
  const { reasonKo, applyFix } = await import('../lib/fcreal/fills.mjs');
  assert.equal(reasonKo('take_profit', 0.3), '익절');
  assert.equal(reasonKo('cell_trail', 0.01), '되돌림 익절');
  assert.equal(reasonKo('take_profit', -0.02), '익절 기준 도달 (비용 뒤 손실)');
  assert.equal(reasonKo('trail', 0), '되돌림 익절 기준 도달 (비용 뒤 손실)');
  assert.equal(reasonKo('tp', null), '익절');                   // open trip: no net yet
  assert.equal(reasonKo('stop_loss', -1), '손절');
  assert.doesNotMatch(reasonKo('cell_trail', -0.001), /^되돌림 익절$/);
  const t = { trip_id: 'x', source: 'manual', reason: null, net_usd: -0.05, status: 'closed' };
  assert.equal(applyFix(t, { source: 'strategy', reason: 'cell_trail', engine: 'scalp', why: 'w', fixed_at: 'now' }).reason_ko, '되돌림 익절 기준 도달 (비용 뒤 손실)');
  assert.equal(applyFix({ ...t, net_usd: 0.05 }, { source: 'strategy', reason: 'cell_trail', engine: 'scalp', why: 'w', fixed_at: 'now' }).reason_ko, '되돌림 익절');
});

// fc-plan stage 1 item 3: the ledger trip carries the rule versions its strategy trade ran under
test('item 3: a strategy trip takes rules from the dir rows or the pair book; a manual trip and an old trip have none', async () => {
  const { pairRules, EXEC } = await import('../lib/fcopp/exec.mjs');
  const at = REAL_SINCE + 3_600_000;
  const R = { entry: 'aaaaaaaaaa', exit: 'bbbbbbbbbb', cost: 'cccccccccc', code: 'deadbeef00' };
  const dir = dirIndex([
    { mode: 'live', venue: 'lighter', coin: 'ETH', kind: 'open', side: 1, at, cid: 'scalp-1', rules: R },
    { mode: 'live', venue: 'lighter', coin: 'ETH', kind: 'close', side: 1, at: at + 60_000, cid: 'scalp-1c', reason: 'cell_trail', rules: R },
  ]);
  const idx = { pos: new Map(), cids: new Set(), dir };
  const [t] = roundTrips([f('lighter', 'a', 'buy', 1, 100, at), f('lighter', 'b', 'sell', 1, 101, at + 60_000)], { idx, windows: [] });
  assert.equal(t.source, 'strategy');
  assert.deepEqual(t.rules, R);
  const [old] = roundTrips([f('lighter', 'a', 'buy', 1, 100, at), f('lighter', 'b', 'sell', 1, 101, at + 60_000)], { idx: { pos: new Map(), cids: new Set(), dir: dirIndex([{ mode: 'live', venue: 'lighter', coin: 'ETH', kind: 'open', side: 1, at }, { mode: 'live', venue: 'lighter', coin: 'ETH', kind: 'close', side: 1, at: at + 60_000 }]) }, windows: [] });
  assert.equal(old.source, 'strategy'); assert.equal(old.rules, null);
  const [man] = roundTrips([f('lighter', 'a', 'buy', 1, 100, at), f('lighter', 'b', 'sell', 1, 101, at + 60_000)], NOCTX);
  assert.equal(man.source, 'manual'); assert.equal('rules' in man, false);
  // pair: the exec book position carries p.rules, the trip finds it by the order cid
  const P = pairRules(EXEC, null, 'lighter', 'extended');
  const pidx = { pos: new Map([['7', { id: 7, rules: P }]]), cids: new Set(['fc-e7', 'fc-x7']), dir: new Map() };
  const [pt] = roundTrips([f('lighter', 'p1', 'buy', 1, 100, at, { client_id: 'fc-e7' }), f('lighter', 'p2', 'sell', 1, 100.5, at + 60_000, { client_id: 'fc-x7' })], { idx: pidx, windows: [] });
  assert.equal(pt.source, 'strategy'); assert.equal(pt.engine, 'arb'); assert.deepEqual(pt.rules, P);
  // pair versions: a tested variant changes the exit version only, another venue changes the cost version only
  const Ps = pairRules(EXEC, { variant: 'tp20', ver: 1, tp_bps: 20, sl_bps: 30, max_hold_h: 8 }, 'lighter', 'extended');
  assert.notEqual(Ps.exit, P.exit); assert.equal(Ps.entry, P.entry); assert.equal(Ps.cost, P.cost);
  const Pv = pairRules(EXEC, null, 'lighter', 'hyperliquid');
  assert.notEqual(Pv.cost, P.cost); assert.equal(Pv.exit, P.exit);
  assert.equal(P.code, Pv.code);
});

test('marginOf: engine margin = notional / chosen leverage, venue lock = notional / setting', async () => {
  const { marginOf } = await import('../lib/fcreal/fills.mjs');
  assert.deepEqual(marginOf(140, { lev_pick: 7, lev_set: 10 }, true), { margin_usd: 20, venue_lock_usd: 14, lev_used: 7 });
  assert.deepEqual(marginOf(19.64, { lev_set: 10 }, true), { margin_usd: 19.64, venue_lock_usd: 1.96, lev_used: 1 });
  assert.deepEqual(marginOf(50, { lev_set: 5 }, false), { margin_usd: null, venue_lock_usd: 10, lev_used: null });
  assert.deepEqual(marginOf(null, {}, true), { margin_usd: null, venue_lock_usd: null, lev_used: null });
  const at = Date.parse('2026-11-23T05:17:10Z');
  assert.deepEqual(marginOf(139.97, { lev_set: 10, measure: true, opened_at: at }, true), { margin_usd: 20, venue_lock_usd: 14, lev_used: 7, lev_est: true });
  assert.equal(marginOf(27.57, { measure: true, opened_at: Date.parse('2026-11-23T04:30:30Z') }, true).lev_used, 1);
});
