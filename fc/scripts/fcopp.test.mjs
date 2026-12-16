// Opportunity engine (lib/fcopp): pure detectors, the paper book, the status bucket, the registry merge and the read
// only API against a temp FCOPP_DIR. No DB, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fcopp-test-'));
process.env.FCOPP_DIR = TMP;
const { HOUR, RULES } = await import('../lib/fcopp/config.mjs');
const { detectPriceGap, detectFundingCarry, detectStablePeg, detectAll, NOT_DETECTABLE } = await import('../lib/fcopp/detect.mjs');
const { newBook, stepPaper, paperStats, SHOCK_RULE } = await import('../lib/fcopp/paper.mjs');
const { statusOf, REASON } = await import('../lib/fcopp/analyze.mjs');
const { mergeScan, writeJ, fp, appendL } = await import('../lib/fcopp/store.mjs');
const { oppsApi, healthView } = await import('../lib/fcopp/api.mjs');

const T0 = Date.parse('2026-11-01T00:00:00Z');
const q = (venue, bid, ask, T, extra = {}) => ({ c: 'ABC', venue, sym: 'ABC', bid, ask, mark: (bid + ask) / 2, oi: 5e6, ts: T, spread_src: 'book', ...extra });
const snapGap = (T, bBid = 100.5, bAsk = 100.51) => ({ T, quotes: [q('binance', 99.99, 100.0, T), q('okx', bBid, bAsk, T)], gaps: [], stables: {}, yields: [] });

test('price gap: executable gap above fees is detected, net = gap - cost', () => {
  const { opps, stats } = detectPriceGap(snapGap(T0));
  assert.equal(opps.length, 1);
  const o = opps[0];
  assert.equal(o.id, 'price_gap:ABC:binance>okx');
  assert.equal(o.instruments[0].side, 'long');
  assert.equal(o.instruments[0].venue, 'binance');
  assert.ok(o.gap_bps > 45 && o.gap_bps < 55, `gap ${o.gap_bps}`);
  assert.ok(Math.abs(o.net_bps - (o.gap_bps - o.cost_bps)) < 0.02);
  assert.ok(o.quality.flags.includes('fee_assumed'));
  assert.equal(o.quality.fresh, true);
  assert.equal(stats.recorded, 1);
});

test('price gap: a gap above the suspect bar is excluded, not recorded', () => {
  const { opps, stats } = detectPriceGap(snapGap(T0, 110, 110.01));
  assert.equal(opps.length, 0);
  assert.equal(stats.suspect_count, 1);
});

test('price gap: a gap smaller than round trip cost is not an opportunity', () => {
  assert.equal(detectPriceGap(snapGap(T0, 100.05, 100.06)).opps.length, 0);
});

test('funding carry: unexecutable pairs are flagged, stale rows grade C', () => {
  const g = { canonical: 'ABC', long_venue: 'binance', short_venue: 'okx', gap_1h: 0.0002, cost_bps: 20, executable: false, ts: T0 - 5 * HOUR };
  const { opps } = detectFundingCarry({ T: T0, gaps: [g] });
  assert.equal(opps[0].gap_bps, 0.0002 * 1e4 * RULES.fc_hold_h);
  assert.ok(opps[0].quality.flags.includes('not_executable'));
  assert.equal(opps[0].quality.fresh, false);
  assert.equal(opps[0].quality.grade, 'C');
});

test('stable peg: only deviations above the threshold, short side needs inventory', () => {
  const k = T0 - HOUR;
  const { opps } = detectStablePeg({ T: T0, stables: { AAA: [[k, 1.004]], BBB: [[k, 1.0005]] } });
  assert.equal(opps.length, 1);
  assert.equal(opps[0].key, 'AAA:short');
  assert.ok(opps[0].quality.flags.includes('needs_inventory'));
});

test('detectAll: never throws, lists the kinds this data cannot detect', () => {
  const out = detectAll({ T: T0, quotes: [], gaps: [], stables: {}, yields: [], dvol: {}, rv: {} });
  for (const k of Object.keys(NOT_DETECTABLE)) assert.equal(out.stats[k].not_detectable, true);
  assert.equal(out.opps.length, 0);
});

test('paper: fill at the next hour, close on gap close, costs charged', () => {
  const book = newBook('forward');
  const o = detectPriceGap(snapGap(T0)).opps[0];
  assert.equal(stepPaper(book, T0, snapGap(T0), [o]).queued, 1);
  assert.equal(book.open.length, 0, 'never filled at the signal hour');
  assert.equal(stepPaper(book, T0 + HOUR, snapGap(T0 + HOUR), []).opened, 1);
  assert.equal(book.open[0].e.a, 100.0, 'long leg fills at the ask');
  // gap gone: okx ask below binance bid
  const ev = stepPaper(book, T0 + 2 * HOUR, snapGap(T0 + 2 * HOUR, 99.98, 99.985), []);
  assert.equal(ev.closed, 1);
  const tr = book.trades[0];
  assert.equal(tr.reason, 'gap_closed');
  assert.ok(tr.cost_bps > 0);
  assert.ok(Math.abs(tr.pnl_bps - (tr.mark_bps + tr.funding_bps - tr.cost_bps)) < 0.02);
  const st = paperStats(book).price_gap;
  assert.equal(st.trades, 1);
  assert.equal(st.episodes, 1);
});

test('paper: shock stop loss closes a tagged position at the hourly mark, untagged ones keep only max hold', () => {
  const qs = (T, m) => ({ T, quotes: [{ venue: 'binance', c: 'ABC', mark: m, bid: m, ask: m, cat: 'perp', oi: 5e6, spread: 0 }], gaps: [], stables: {}, yields: [] });
  const o = { id: 'shock:ABC:binance', key: 'ABC:binance', type: 'shock', c: 'ABC', quality: { fresh: true, flags: [] }, instruments: [{ venue: 'binance' }], metrics: { d_px_pct: 6 } };
  const book = newBook('forward');
  stepPaper(book, T0, qs(T0, 100), [o]);
  assert.equal(book.pending[0].rule, SHOCK_RULE);
  stepPaper(book, T0 + HOUR, qs(T0 + HOUR, 100), []);
  // fade after an up move: price keeps rising 1% = mark -100bp, past the 50bp stop
  stepPaper(book, T0 + 2 * HOUR, qs(T0 + 2 * HOUR, 101), []);
  assert.equal(book.trades.length, 1);
  assert.equal(book.trades[0].reason, 'stop_loss');
  assert.equal(book.trades[0].rule, SHOCK_RULE);
  assert.ok(book.trades[0].mark_bps <= -RULES.shock_stop_bps);
  // an old untagged position rides the same move to max hold
  const old = newBook('forward');
  stepPaper(old, T0, qs(T0, 100), [o]);
  delete old.pending[0].rule;
  stepPaper(old, T0 + HOUR, qs(T0 + HOUR, 100), []);
  stepPaper(old, T0 + 2 * HOUR, qs(T0 + 2 * HOUR, 101), []);
  assert.equal(old.trades.length, 0);
  stepPaper(old, T0 + (1 + RULES.shock_follow_h) * HOUR, qs(T0 + (1 + RULES.shock_follow_h) * HOUR, 101), []);
  assert.equal(old.trades[0].reason, 'max_hold');
  const st = paperStats(book, old).shock.by_rule;
  assert.equal(st[SHOCK_RULE].trades, 1);
  assert.equal(st[SHOCK_RULE].stops, 1);
  assert.equal(st.before.trades, 1);
});

test('paper: a missed entry window is skipped and counted, not filled late', () => {
  const book = newBook('forward');
  stepPaper(book, T0, snapGap(T0), detectPriceGap(snapGap(T0)).opps);
  stepPaper(book, T0 + 3 * HOUR, snapGap(T0 + 3 * HOUR), []);
  assert.equal(book.open.length, 0);
  assert.equal(book.skipped.entry_window_missed, 1);
});

test('paper: no quote at entry is skipped', () => {
  const book = newBook('forward');
  stepPaper(book, T0, snapGap(T0), detectPriceGap(snapGap(T0)).opps);
  stepPaper(book, T0 + HOUR, { T: T0 + HOUR, quotes: [], stables: {} }, []);
  assert.equal(book.skipped.no_quote_at_entry, 1);
});

const fresh = { fresh: true, flags: [] };
const hist = (mean, win, completed = 20) => ({ episodes: completed, completed, by_delay: [{ mean }, { mean, win }, { mean }] });
test('statusOf: buckets follow the rules, validated only when the paper bar and a non rejected verdict hold', () => {
  assert.equal(statusOf({ quality: { fresh: false, flags: [] } }, hist(5, 0.6)).status, 'insufficient');
  assert.equal(statusOf({ quality: fresh }, hist(5, 0.6, 2)).status, 'insufficient');
  assert.equal(statusOf({ quality: fresh, net_bps: 10 }, hist(-1, 0.6)).status, 'unprofitable');
  assert.equal(statusOf({ quality: fresh, net_bps: -1 }, hist(5, 0.6)).status, 'unprofitable');
  assert.deepEqual(statusOf({ quality: fresh, net_bps: 10 }, hist(5, 0.4)), { status: 'analyzing', why: ['win_rate_le_50'] });
  const bar = { trades: 40, episodes: 12, ci: [1, 5] };
  assert.equal(statusOf({ quality: fresh, net_bps: 10 }, hist(5, 0.6), bar, { status: 'rejected' }).status, 'paper_ready');
  assert.equal(statusOf({ quality: fresh, net_bps: 10 }, hist(5, 0.6), { ...bar, ci: [-1, 5] }, { status: 'candidate' }).status, 'paper_ready');
  assert.equal(statusOf({ quality: fresh, net_bps: 10 }, hist(5, 0.6), bar, { status: 'candidate' }).status, 'validated');
  for (const r of ['stale', 'win_rate_le_50', 'paper_bar_not_met', 'research_verdict_rejected']) assert.ok(REASON[r]?.ko && REASON[r]?.en, r);
});

test('mergeScan: re-running the same hour does not double count, missing ones go inactive', () => {
  const a = { id: 'x', status: 'analyzing', net_bps: 5 }, b = { id: 'y', status: 'new', net_bps: 1 };
  let r = mergeScan(null, T0, [a, b]);
  r = mergeScan(r, T0, [a, b]);
  assert.equal(r.opps.x.scans, 1);
  assert.equal(r.opps.x.trail.length, 1);
  r = mergeScan(r, T0 + HOUR, [{ ...a, status: 'unprofitable' }]);
  assert.equal(r.opps.x.scans, 2);
  assert.deepEqual(r.opps.x.status_changed, { from: 'analyzing', at: T0 + HOUR });
  assert.equal(r.opps.y.active, false);
  r = mergeScan(r, T0 + 9 * 24 * HOUR, []);
  assert.equal(r.opps.y, undefined, 'dropped after a week inactive');
});

test('api: empty store says so, then serves overview, list, item, compare, paper and health from files', () => {
  const api = (p) => oppsApi(new URL('http://x' + p));
  assert.equal(healthView().state, 'no_scan');
  assert.equal(api('/api/opps/overview').body.empty, true);

  const now = Date.now(), T = now - 0.5 * HOUR;
  const o = { ...detectPriceGap(snapGap(T)).opps[0], status: 'paper_ready', status_why: ['paper_bar_not_met'], strategy: { id: 'basis_xv' } };
  const reg = mergeScan(null, T, [o]);
  writeJ(fp('opps.json'), { ...reg, engine: 'opp-1', counts: { by_status: { paper_ready: 1 } }, validated_strategies: 0, paper: {}, verdicts: { basis_xv: { status: 'rejected' } } });
  const scan = { T: new Date(T).toISOString(), at: new Date(now).toISOString(), ms: 10, data_lag_h: 0.5, counts: { by_status: { paper_ready: 1 } }, sources_bad: ['stable_USDP'], fetch_errors: [] };
  appendL(fp('scans.jsonl'), scan);
  writeJ(fp('health.json'), { last_scan: scan, sources: { venue_market_hourly: { ok: true }, stable_USDP: { ok: false, lag_h: 30 } } });
  const book = newBook('forward');
  book.trades.push({ id: o.id, key: o.key, type: 'price_gap', c: 'ABC', exit_T: T, pnl_bps: -3 });
  writeJ(fp('paper.json'), book);

  const ov = api('/api/opps/overview').body;
  assert.equal(ov.validated_strategies, 0);
  assert.equal(ov.total_active, 1);
  assert.ok(ov.labels.reason.paper_bar_not_met.ko);
  assert.match(ov.guard.ko, /0개/);
  assert.equal(ov.top.paper_ready[0].id, o.id);

  assert.equal(api('/api/opps/list?type=price_gap').body.total, 1);
  assert.equal(api('/api/opps/list?type=shock').body.total, 0);
  assert.throws(() => api('/api/opps/list?status=nope'), /bad status/);
  assert.throws(() => api('/api/opps/list?sort=__proto__'), /bad sort/);

  const it = api('/api/opps/item?id=' + encodeURIComponent(o.id));
  assert.equal(it.code, 200);
  assert.equal(it.body.verdict.status, 'rejected');
  assert.equal(it.body.paper_trades.length, 1);
  assert.equal(it.body.why_text[0].en, REASON.paper_bar_not_met.en);
  assert.equal(api('/api/opps/item?id=price_gap:NOPE').code, 404);
  assert.throws(() => api('/api/opps/item?id=' + encodeURIComponent('<script>')), /bad id/);

  assert.equal(api('/api/opps/compare?ids=' + encodeURIComponent(o.id)).body.items.length, 1);
  assert.throws(() => api('/api/opps/compare?ids=a,b,c,d,e'), /1 to 4/);

  const pp = api('/api/opps/paper?type=price_gap').body;
  assert.equal(pp.total, 1);
  assert.equal(pp.curve.price_gap.at(-1)[1], -3);
  assert.throws(() => api('/api/opps/paper?mode=live'), /bad mode/);

  const h = healthView();
  assert.equal(h.state, 'degraded');
  assert.deepEqual(h.bad_sources.map((b) => b.source), ['stable_USDP']);
  assert.equal(h.scans[0].bad, 1, 'scan rows carry counts, the UI renders numbers');
  assert.equal(api('/api/opps/nope'), null);
});

test('source health: a pair the venue stopped trading is retired, not stale', async () => {
  const { sourceHealth } = await import('../lib/fcopp/scan.mjs');
  const now = Date.now(), old = now - 1000 * HOUR, fresh = now - 2 * HOUR;
  const sql = { unsafe: async () => [{ t: new Date(now - HOUR) }] };
  const ext = { stables: { USDP: [[old, 1]], TUSD: [[old, 1]], USDC: [[fresh, 1]] }, dvol: {}, stable_status: { USDP: 'BREAK', TUSD: 'TRADING', USDC: 'TRADING' } };
  const h = await sourceHealth(sql, now, ext);
  assert.deepEqual([h.stable_USDP.ok, h.stable_USDP.retired], [true, 'BREAK']);
  assert.equal(h.stable_TUSD.ok, false, 'a trading pair that went silent is still a broken source');
  assert.equal(h.stable_TUSD.retired, undefined);
  assert.equal(h.stable_USDC.ok, true);
});

test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

// ---------- real order gate (probability weighted EV) ----------
const EV = await import('../lib/fcopp/ev.mjs');
const mkT = (type, pnl, extra = {}) => ({ type, pnl_bps: pnl, held_h: 4, flags: [], edge_bps: 15, ...extra });

test('ev: win rate, avg win and loss, EV and opportunity cost are computed from trades', () => {
  const tr = [mkT('price_gap', 30), mkT('price_gap', 30), mkT('price_gap', -10), mkT('price_gap', -10)];
  const s = EV.evStats(tr);
  assert.equal(s.p_win, 0.5); assert.equal(s.avg_win, 30); assert.equal(s.avg_loss, -10); assert.equal(s.ev_bps, 10);
  // 5% a year on 2x notional (two perp legs at 1x, owner 2026-11-20) for 4h is about 0.46bp
  assert.ok(s.hurdle_bps > 0.4 && s.hurdle_bps < 0.5);
  assert.deepEqual([EV.CAPITAL_FRAC.price_gap, EV.CAPITAL_FRAC.shock, EV.CAPITAL_FRAC.spot_perp], [2, 1, 2]);
  assert.ok(Math.abs(s.excess_bps - (10 - s.hurdle_bps)) < 0.02);
});

test('ev: tier and edge band buckets; executable flags block a bucket', () => {
  assert.equal(EV.tierOf([]), 'clean');
  assert.equal(EV.tierOf(['no_order_api']), 'flagged');
  assert.equal(EV.tierOf(['index_as_spot']), 'flagged');
  assert.equal(EV.bandOf(null), 'unknown'); assert.equal(EV.bandOf(-1), 'lt0'); assert.equal(EV.bandOf(12), 'ge10'); assert.equal(EV.bandOf(150), 'ge100');
  assert.equal(EV.bucketKey(mkT('price_gap', 1)), 'price_gap|clean|ge10');
});

test('ev gate: go only when replay and forward both prove EV > hurdle on an executable bucket', () => {
  const good = (n, mode) => Array.from({ length: n }, (_, i) => mkT('price_gap', i % 4 === 0 ? -8 : 20, { mode }));
  const t1 = EV.evTable(good(40), good(200));
  assert.deepEqual(t1.go, ['price_gap|clean|ge10']);
  // too few forward trades: watch, not go
  const t2 = EV.evTable(good(5), good(200));
  assert.equal(t2.rows[0].verdict, 'watch'); assert.ok(t2.rows[0].why.includes('forward_thin'));
  // same numbers but flagged: never go
  const flag = (xs) => xs.map((x) => ({ ...x, flags: ['no_order_api'] }));
  const t3 = EV.evTable(flag(good(40)), flag(good(200)));
  assert.equal(t3.rows[0].verdict, 'no'); assert.ok(t3.rows[0].why.includes('tier_flagged'));
  // a coin flip with fat tails (EV about 0): no
  const flip = Array.from({ length: 300 }, (_, i) => mkT('shock', i % 2 ? 400 : -405, { edge_bps: null }));
  const t4 = EV.evTable(flip.slice(0, 40), flip);
  assert.equal(t4.rows[0].verdict, 'no'); assert.ok(t4.rows[0].replay.p_beats_hurdle < 0.95);
});

test('ev: per opportunity verdict follows its bucket, unknown bucket is no', () => {
  const tbl = EV.evTable([], []);
  const o = { type: 'price_gap', net_bps: 12, quality: { flags: [] } };
  assert.equal(EV.evForOpp(o, tbl).verdict, 'no');
  assert.deepEqual(EV.evForOpp(o, tbl).why, ['no_bucket_history']);
});

test('paper: trades carry the signal edge and execution tier for the EV gate', () => {
  const b = newBook('forward');
  const T = Date.UTC(2026, 10, 1, 0);
  const q = (venue, bid, ask) => ({ venue, c: 'SOL', sym: 'SOL', bid, ask, mark: (bid + ask) / 2, oi: 5e6, ts: T, spread_src: 'book' });
  const opp = { id: 'price_gap:SOL:a>b', key: 'SOL:a>b', type: 'price_gap', c: 'SOL', net_bps: 22, cost_bps: 10, instruments: [{ venue: 'a' }, { venue: 'b' }], quality: { fresh: true, flags: [] } };
  stepPaper(b, T, { quotes: [q('a', 99, 100), q('b', 101, 102)] }, [opp]);
  assert.equal(b.pending[0].edge_bps, 22); assert.equal(b.pending[0].tier, 'clean');
  stepPaper(b, T + HOUR, { quotes: [q('a', 99, 100), q('b', 101, 102)] }, []);
  stepPaper(b, T + 2 * HOUR, { quotes: [q('a', 101, 102), q('b', 100, 101)] }, []);
  assert.equal(b.trades.length, 1); assert.equal(b.trades[0].edge_bps, 22); assert.equal(b.trades[0].tier, 'clean');
});

const { realCandidates, stepReal, newRealBook, REAL_TYPE } = await import('../lib/fcopp/spreal.mjs');
const spOpp = (c, venue, perpSide, net, sym = `${c}USDT`) => ({ type: 'spot_perp', c, net_bps: net, instruments: [{ venue, sym, side: perpSide, kind: 'perp' }, { venue: 'spot', sym: c, side: perpSide === 'long' ? 'short' : 'long', kind: 'spot' }] });
const mktOf = (at, over = {}) => ({ at, spot: { AAAUSDT: { bid: 99.9, ask: 100 }, CCCUSDT: { bid: 10, ask: 10.01 }, ...over.spot }, perp: { AAAUSDT: { bid: 100, ask: 100.1 }, BBBUSDT: { bid: 5, ask: 5.01 }, CCCUSDT: { bid: 10, ask: 10.01 }, DDDUSDT: { bid: 1, ask: 1.01 }, ...over.perp }, borrow: { AAA: { ok: true, hourly: 0.00001 }, CCC: { ok: false, hourly: null }, ...over.borrow } });

test('spot_perp_real: only Bybit signals with a Bybit spot pair, and a borrowable coin for the short spot leg, are tradable', () => {
  const opps = [spOpp('AAA', 'bybit', 'long', 150), spOpp('BBB', 'bybit', 'long', 150), spOpp('CCC', 'bybit', 'long', 150), spOpp('CCC', 'bybit', 'short', 40),
    spOpp('AAA', 'hyperliquid', 'long', 150), spOpp('DDD', 'bybit', 'long', 150, '1000DDDUSDT'), { type: 'price_gap', c: 'AAA' }];
  const { cands, why } = realCandidates(opps, mktOf(T0));
  assert.deepEqual(cands.map((x) => `${x.o.c}:${x.side}`), ['AAA:1', 'CCC:-1']);
  assert.deepEqual(why, { no_bybit_spot: 1, not_borrowable: 1, not_bybit: 1, perp_symbol_scaled: 1 });
});

test('spot_perp_real: entry at the touch, hourly borrow accrues, close after the hold with settled funding', async () => {
  const b = newRealBook();
  await stepReal(b, mktOf(T0), [spOpp('AAA', 'bybit', 'long', 150)], async () => []);
  assert.equal(b.open.length, 1); assert.deepEqual(b.open[0].e, { perp: 100.1, spot: 99.9 });
  await stepReal(b, mktOf(T0 + 12 * HOUR), [], async () => []);
  assert.equal(b.open.length, 1); assert.ok(Math.abs(b.open[0].borrow_bps - 1.2) < 1e-9); // 1e-5 per h x 12 h
  let asked = null;
  const settled = async (sym, from, to) => { asked = [sym, from, to]; return [[T0 + 8 * HOUR, -0.01], [T0 + 16 * HOUR, -0.01]]; };
  await stepReal(b, mktOf(T0 + 24 * HOUR, { perp: { AAAUSDT: { bid: 100.1, ask: 100.2 } }, spot: { AAAUSDT: { bid: 99.8, ask: 99.9 } } }), [], settled);
  assert.deepEqual(asked, ['AAAUSDT', T0, T0 + 24 * HOUR]);
  assert.equal(b.open.length, 0); assert.equal(b.trades.length, 1);
  const t = b.trades[0];
  assert.equal(t.type, REAL_TYPE); assert.equal(t.tier, 'clean'); assert.equal(t.side, 'long_perp'); assert.equal(t.held_h, 24);
  assert.equal(t.funding_bps, 200); // long perp receives minus two -1% settlements
  assert.equal(t.borrow_bps, 2.4);
  assert.equal(t.perp_bps, 0); assert.equal(t.spot_bps, 0); // sold perp at 100.1 = bought 100.1, covered spot at 99.9 = sold 99.9
  assert.equal(t.pnl_bps, Math.round((200 - t.cost_bps - 2.4) * 100) / 100);
});

test('spot_perp_real: funding history unavailable waits through the grace period, then closes flagged', async () => {
  const b = newRealBook();
  await stepReal(b, mktOf(T0), [spOpp('CCC', 'bybit', 'short', 40)], async () => []);
  const fail = async () => { throw new Error('down'); };
  await stepReal(b, mktOf(T0 + 24 * HOUR), [], fail);
  assert.equal(b.open.length, 1); assert.equal(b.trades.length, 0);
  await stepReal(b, mktOf(T0 + 30 * HOUR), [], fail);
  assert.equal(b.trades.length, 1); assert.equal(b.trades[0].tier, 'flagged'); assert.deepEqual(b.trades[0].flags, ['funding_unavailable']);
  assert.equal(b.trades[0].borrow_bps, 0); // long spot leg borrows nothing
});

// continuous discovery (lib/fcopp/discover.mjs)
const DISC = await import('../lib/fcopp/discover.mjs');
const dTrade = (i, o = {}) => ({ id: `d${i}`, type: 'price_gap', key: `C${i % 6}:extended>lighter`, c: `C${i % 6}`, tier: 'clean', flags: [], edge_bps: 20, held_h: 1, entry_T: T0 + i * HOUR, pnl_bps: 10 + (i % 5), ...o });
const noise = (i) => ({ ...dTrade(i), key: `N${i % 7}:binance>okx`, c: `N${i % 7}`, pnl_bps: (i % 2 ? 30 : -31) + (i % 3) });

test('discover: features and buckets come from the key and entry hour only', () => {
  const t = dTrade(0, { entry_T: Date.parse('2026-11-01T09:00:00Z'), reason: 'gap_closed' });
  assert.deepEqual(DISC.features(t), { venue: 'extended>lighter', side: null, session: 'europe' });
  const ks = DISC.bucketsOf(t);
  assert.ok(ks.includes('price_gap|clean|ge10'));
  assert.ok(ks.includes('price_gap|clean|ge10|venue=extended>lighter|session=europe'));
  assert.ok(!ks.some((k) => k.includes('side='))); // missing feature is skipped, never bucketed as null
  assert.ok(!ks.some((k) => k.includes('gap_closed'))); // outcome fields never bucket
  const sp = DISC.bucketsOf({ type: 'spot_perp', key: 'X:bybit:long_perp', tier: 'clean', edge_bps: 120, entry_T: Date.parse('2026-11-01T20:00:00Z') });
  assert.ok(sp.includes('spot_perp|clean|ge100|venue=bybit|side=long_perp'));
  assert.ok(sp.includes('spot_perp|clean|ge100|session=us'));
});

test('discover: a steady bucket passes discovery and confirmation, noise does not', () => {
  const R = [...Array.from({ length: 120 }, (_, i) => dTrade(i)), ...Array.from({ length: 120 }, (_, i) => noise(i))];
  const s = DISC.search(R);
  const base = s.rows.find((r) => r.key === 'price_gap|clean|ge10|venue=extended>lighter');
  assert.ok(base.pass, JSON.stringify(base.why));
  assert.ok(base.disc.n >= 30 && base.conf.n >= 15);
  assert.ok(!s.rows.find((r) => r.key === 'price_gap|clean|ge10|venue=binance>okx').pass);
  assert.ok(s.tested > 1 && s.z_bar === Math.round(DISC.zOf(1 - 0.05 / s.tested) * 100) / 100 && s.z_bar > 1.65); // Bonferroni over every tested bucket
  assert.equal(s.rows[0].pass, true); // passing rows first
});

test('discover: flagged trades are never searched, one coin can not carry a bucket', () => {
  const flagged = Array.from({ length: 120 }, (_, i) => dTrade(i, { tier: 'flagged', flags: ['low_oi'] }));
  assert.equal(DISC.search(flagged).rows.length, 0);
  // one coin earns 400bp, the other five lose a little: mean positive, without the best coin negative
  const carried = Array.from({ length: 120 }, (_, i) => dTrade(i, { pnl_bps: i % 6 === 0 ? 400 : -5 }));
  const r = DISC.search(carried).rows.find((x) => x.key === 'price_gap|clean|ge10');
  assert.ok(r.disc.excess_bps > 0 && r.disc.excess_wo_top_bps < 0);
  assert.ok(r.why.includes('one_coin_carries') && !r.pass);
});

test('discover: thin confirmation fails even with a strong discovery half', () => {
  // 100 trades early, 5 late: the late third holds the time split but too few trades
  const R = [...Array.from({ length: 100 }, (_, i) => dTrade(i)), ...Array.from({ length: 5 }, (_, i) => dTrade(400 + i * 20))];
  const r = DISC.search(R).rows.find((x) => x.key === 'price_gap|clean|ge10');
  assert.deepEqual(r.why, ['conf_thin']);
});

test('discover: advance moves found -> candidate on forward trades after found_at, retires on failure', () => {
  const R = Array.from({ length: 120 }, (_, i) => dTrade(i));
  const s = DISC.search(R);
  const key = 'price_gap|clean|ge10|venue=extended>lighter';
  const t1 = T0 + 200 * HOUR;
  let { state, events } = DISC.advance(null, s, [], t1);
  assert.equal(state.items[key].status, 'found');
  assert.ok(events.some((e) => e.kind === 'found' && e.key === key));
  // same day again: no event
  assert.equal(DISC.advance(state, s, [], t1 + HOUR).events.filter((e) => e.key === key).length, 0);
  // trades before found_at never count
  const before = Array.from({ length: 40 }, (_, i) => dTrade(i, { entry_T: t1 - (i + 1) * HOUR }));
  assert.equal(DISC.advance(state, s, before, t1 + HOUR).state.items[key].forward.n, 0);
  const good = Array.from({ length: 30 }, (_, i) => dTrade(i, { entry_T: t1 + (i + 1) * HOUR }));
  ({ state, events } = DISC.advance(state, s, good, t1 + 40 * HOUR));
  assert.equal(state.items[key].status, 'candidate');
  assert.ok(events.some((e) => e.kind === 'candidate' && e.key === key));
  assert.match(DISC.eventText(events.find((e) => e.key === key)), /실주문 후보 승격/);
  // candidate stays candidate without a second event
  assert.equal(DISC.advance(state, s, good, t1 + 41 * HOUR).events.filter((e) => e.key === key).length, 0);
  // the longer history stops passing: retired with the reason
  const r2 = DISC.advance(state, { rows: [] }, good, t1 + 42 * HOUR);
  assert.equal(r2.state.items[key].status, 'retired');
  assert.match(DISC.eventText(r2.events.find((e) => e.key === key)), /더는 통과 못 함/);
  // a fresh found after retirement restarts the forward clock
  const r3 = DISC.advance(r2.state, s, good, t1 + 100 * HOUR);
  assert.equal(r3.state.items[key].status, 'found');
  assert.equal(r3.state.items[key].forward.n, 0);
  assert.ok(r3.state.items[key].history.length >= 3);
});

test('discover: forward losers retire with forward_fails', () => {
  const s = DISC.search(Array.from({ length: 120 }, (_, i) => dTrade(i)));
  const key = 'price_gap|clean|ge10|venue=extended>lighter';
  const { state } = DISC.advance(null, s, [], T0);
  const bad = Array.from({ length: 30 }, (_, i) => dTrade(i, { entry_T: T0 + (i + 1) * HOUR, pnl_bps: -20 - (i % 4) }));
  const r = DISC.advance(state, s, bad, T0 + 40 * HOUR);
  assert.equal(r.state.items[key].status, 'retired');
  assert.equal(r.state.items[key].why, 'forward_fails');
});

test('discover: zOf matches the normal quantiles used for the bar', () => {
  assert.ok(Math.abs(DISC.zOf(0.95) - 1.6449) < 1e-3);
  assert.ok(Math.abs(DISC.zOf(1 - 0.05 / 64) - 3.1618) < 2e-3);
});

// capital placement (lib/fcopp/placement.mjs)
const PL = await import('../lib/fcopp/placement.mjs');
const PH = 3_600_000, PT0 = Date.UTC(2026, 9, 25);
const gapT = (i, venues, pnl, extra = {}) => ({ type: 'price_gap', c: `C${i % 7}`, key: `C${i % 7}:${venues}`, entry_T: PT0 + i * 5 * PH, exit_T: PT0 + i * 5 * PH + 2 * PH, held_h: 2, pnl_bps: pnl, flags: [], tier: 'clean', edge_bps: 15, ...extra });
const activeItem = (key) => ({ [key]: { key, status: 'found', found_at: PT0 } });

test('placement: legs split by type with perp margin and full spot leg', () => {
  assert.deepEqual(PL.legsOf({ type: 'price_gap', key: 'X:extended>lighter' }).map((l) => l.venue), ['extended', 'lighter']);
  const sp = PL.legsOf({ type: 'spot_perp_real', key: 'X:bybit:long_perp' });
  assert.equal(sp.length, 1); assert.equal(sp[0].venue, 'bybit'); assert.ok(sp[0].usd > 1000);
  assert.equal(PL.legsOf({ type: 'shock', key: 'X:mexc' })[0].usd < 1000, true);
  assert.deepEqual(PL.legsOf({ type: 'stable_peg', key: 'X' }), []);
});

test('placement: only clean trades in an active bucket count, rails give chain and token, hub reaches both', () => {
  const tr = [...Array.from({ length: 60 }, (_, i) => gapT(i, 'extended>lighter', 20)), ...Array.from({ length: 60 }, (_, i) => gapT(i, 'variational>bybit', 50, { flags: ['low_oi'], tier: 'flagged' }))];
  const key = 'price_gap|clean|ge10|venue=extended>lighter';
  const p = PL.buildPlan({ replay: tr, forward: [], discoverItems: activeItem(key), budgetUsd: 10_000 });
  assert.deepEqual(p.venues.map((x) => x.venue).sort(), ['extended', 'lighter']);
  const ext = p.venues.find((x) => x.venue === 'extended');
  assert.equal(ext.chain, 'Starknet'); assert.equal(ext.asset, 'USDC');
  assert.ok(['Arbitrum', 'Ethereum', 'Base', 'Polygon', 'BNB'].includes(p.hub));
  assert.equal(p.placed_usd + p.idle_usd, 10_000);
  assert.ok(p.moves.every((m) => m.dir === 'deposit' && m.route === 'direct' && m.check_on_device.max_usd === m.usd));
  // no evidence: nothing placed
  const none = PL.buildPlan({ replay: tr, forward: [], discoverItems: {}, budgetUsd: 10_000 });
  assert.equal(none.venues.length, 0); assert.equal(none.idle_usd, 10_000);
});

test('placement: a short budget fills the venue with more excess per dollar first, losers get nothing', () => {
  const tr = [...Array.from({ length: 60 }, (_, i) => gapT(i, 'extended>lighter', 40)), ...Array.from({ length: 60 }, (_, i) => gapT(i, 'variational>pacifica', 5)), ...Array.from({ length: 60 }, (_, i) => gapT(i, 'hyperliquid>dydx', -30))];
  const items = { ...activeItem('price_gap|clean|ge10|venue=extended>lighter'), ...activeItem('price_gap|clean|ge10|venue=variational>pacifica'), ...activeItem('price_gap|clean|ge10|venue=hyperliquid>dydx') };
  const full = PL.buildPlan({ replay: tr, forward: [], discoverItems: items, budgetUsd: 1e6 });
  assert.ok(!full.venues.some((x) => x.venue === 'hyperliquid'));
  assert.equal(full.skipped.find((x) => x.venue === 'hyperliquid').why, 'no_excess');
  const need = full.venues.find((x) => x.venue === 'extended').need_usd;
  const short = PL.buildPlan({ replay: tr, forward: [], discoverItems: items, budgetUsd: need * 2 });
  assert.deepEqual(short.venues.map((x) => x.venue).sort(), ['extended', 'lighter']);
  // pacifica needs a bridge from an EVM hub
  const m = full.moves.find((x) => x.venue === 'pacifica');
  assert.equal(m.route, 'bridge_first');
});

test('placement: moves net out holdings and send dropped venues back; capacity counts missed trades', () => {
  const tr = Array.from({ length: 60 }, (_, i) => gapT(i, 'extended>lighter', 20));
  const items = activeItem('price_gap|clean|ge10|venue=extended>lighter');
  const p = PL.buildPlan({ replay: tr, forward: [], discoverItems: items, budgetUsd: 10_000, holdings: [{ where: 'extended', usd: p0(tr, items) }, { where: 'bybit', usd: 500 }] });
  assert.ok(!p.moves.some((m) => m.venue === 'extended'));
  assert.equal(p.moves.find((m) => m.venue === 'bybit').dir, 'withdraw');
  // capacity: balances fit one trade at a time, two overlapping forward trades -> one missed
  const fw = [gapT(1000, 'extended>lighter', 20), { ...gapT(1000, 'extended>lighter', 20), c: 'Z', key: 'Z:extended>lighter' }];
  const one = 1000 / 3 + 1;
  const cap = PL.capacity({ at: PT0, venues: { extended: one, lighter: one } }, fw, () => 'x');
  assert.equal(cap.captured, 1); assert.equal(cap.missed, 1);
  assert.equal(PL.capacity(null, fw, () => 'x').applied, false);
});
test('placement: trade size scales the need linearly and the capacity check uses the applied size', () => {
  const tr = Array.from({ length: 60 }, (_, i) => gapT(i, 'extended>lighter', 20));
  const items = activeItem('price_gap|clean|ge10|venue=extended>lighter');
  const big = PL.buildPlan({ replay: tr, forward: [], discoverItems: items, budgetUsd: 1e6 });
  const small = PL.buildPlan({ replay: tr, forward: [], discoverItems: items, budgetUsd: 1e6, tradeUsd: 400 });
  assert.equal(small.trade_usd, 400);
  const need = (p) => p.venues.find((x) => x.venue === 'extended').need_usd;
  assert.ok(Math.abs(need(small) - need(big) * 0.4) <= 1);
  assert.deepEqual(PL.legsOf({ type: 'price_gap', key: 'X:extended>lighter' }, 300).map((l) => Math.round(l.usd)), [100, 100]);
});

test('placement: auto size fits the budget, a small pilot needs a lower venue minimum, the ladder is linear until the cap', () => {
  const tr = Array.from({ length: 60 }, (_, i) => gapT(i, 'extended>lighter', 20));
  const items = activeItem('price_gap|clean|ge10|venue=extended>lighter');
  const ref = PL.buildPlan({ replay: tr, forward: [], discoverItems: items, budgetUsd: 1e6 });
  const needPer = ref.venues.reduce((a, x) => a + x.need_usd, 0) / 1000;
  const p = PL.buildPlan({ replay: tr, forward: [], discoverItems: items, budgetUsd: 1000, tradeUsd: 'auto' });
  assert.equal(p.trade_usd, Math.floor(1000 / needPer));
  assert.ok(p.placed_usd <= 1000 && p.venues.length === 2);
  const tiny = PL.buildPlan({ replay: tr, forward: [], discoverItems: items, budgetUsd: 100, tradeUsd: 'auto' });
  if (needPer * tiny.trade_usd / 2 < 100) assert.equal(tiny.venues.length, 0); // default 100 dollar venue minimum blocks it
  const pilot = PL.buildPlan({ replay: tr, forward: [], discoverItems: items, budgetUsd: 100, tradeUsd: 'auto', minVenueUsd: 5 });
  assert.equal(pilot.venues.length, 2);
  assert.equal(pilot.min_venue_usd, 5);
  const L = pilot.sizing.ladder, at = (b) => L.find((r) => r.budget_usd === b);
  assert.ok(at(10000).trade_usd <= 1000);
  assert.ok(Math.abs(at(500).excess_usd_day - 2 * at(250).excess_usd_day) <= 0.02); // linear below the cap
  assert.ok(at(10000).excess_usd_day >= at(1000).excess_usd_day && at(10000).apy_pct < at(1000).apy_pct); // flat after the cap
});

function p0(tr, items) { return PL.buildPlan({ replay: tr, forward: [], discoverItems: items, budgetUsd: 10_000 }).venues.find((x) => x.venue === 'extended').target_usd; }

test('placement: signature changes only with the venue set or hub, text has no emoji', () => {
  const a = { hub: 'Arbitrum', venues: [{ venue: 'lighter', asset: 'USDC', target_usd: 1 }, { venue: 'extended', asset: 'USDC', target_usd: 2 }], idle_usd: 0, hub_asset: 'USDC', budget_usd: 3 };
  const b = { ...a, venues: [{ ...a.venues[1], target_usd: 99 }, a.venues[0]] };
  assert.equal(PL.planSig(a), PL.planSig(b));
  assert.notEqual(PL.planSig(a), PL.planSig({ ...a, hub: 'Base' }));
  assert.doesNotMatch(PL.planText(a), /\p{Extended_Pictographic}/u);
});

// Robustness: ledgers never get silently replaced, the watch alerts once per change of state.
const { readLedger, snapshotLedgers, ledgerIssues, backupDir } = await import('../lib/fcopp/store.mjs');
const { evaluate, transitions, WATCH } = await import('../lib/fcopp/watch.mjs');

test('ledger: missing file gives a fresh one, a corrupt file is kept and restored from the newest good backup', () => {
  const f = fp('desk.json');
  fs.rmSync(f, { force: true });
  assert.deepEqual(readLedger(f, () => ({ fresh: 1 })), { fresh: 1 });
  writeJ(f, { v: 1 });
  const d1 = Date.parse('2026-11-10T01:00:00Z');
  assert.equal(snapshotLedgers(d1).skipped, false);
  assert.equal(snapshotLedgers(d1 + 3600e3).skipped, true, 'one snapshot per UTC day');
  writeJ(f, { v: 2 });
  snapshotLedgers(d1 + 86400e3);
  fs.writeFileSync(f, '{"v":3,'); // torn write
  ledgerIssues.splice(0);
  const got = readLedger(f, () => ({ fresh: 1 }));
  assert.deepEqual(got, { v: 2 }, 'newest backup wins, never the fresh ledger');
  assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')), { v: 2 });
  assert.equal(ledgerIssues.length, 1);
  assert.equal(ledgerIssues[0].restored_from, '2026-11-11');
  assert.ok(fs.readdirSync(TMP).some((x) => x.startsWith('desk.json.corrupt-')), 'corrupt original kept');
});

test('ledger: corrupt with no parsable backup throws instead of overwriting history', () => {
  const f = fp('hypotheses.json');
  fs.writeFileSync(f, 'not json');
  for (const d of fs.readdirSync(backupDir())) fs.rmSync(path.join(backupDir(), d, 'hypotheses.json'), { force: true });
  ledgerIssues.splice(0);
  assert.throws(() => readLedger(f, () => ({ items: {} })), /refusing/);
  assert.equal(fs.readFileSync(f, 'utf8'), 'not json', 'file left as is');
  assert.equal(ledgerIssues[0].restored_from, null);
});

test('ledger backup: corrupt files are not copied over good backups, only 14 days are kept', () => {
  fs.rmSync(backupDir(), { recursive: true, force: true });
  writeJ(fp('paper.json'), { ok: 1 });
  const d0 = Date.parse('2026-10-01T00:00:00Z');
  for (let i = 0; i < 20; i++) snapshotLedgers(d0 + i * 86400e3);
  const days = fs.readdirSync(backupDir()).filter((d) => /^\d{4}/.test(d));
  assert.equal(days.length, 14);
  assert.equal(days.sort()[0], '2026-10-07');
  fs.writeFileSync(fp('paper.json'), '{bad');
  snapshotLedgers(d0 + 20 * 86400e3);
  assert.ok(!fs.existsSync(path.join(backupDir(), '2026-10-21', 'paper.json')), 'corrupt file skipped');
});

test('watch: scalp collector, 1s dirwatch and hourly dir run go bad when stale or disconnected', () => {
  const now = Date.parse('2026-11-21T12:00:00Z');
  const base = { now, bad_sources: [], scalp: { at: now - 60e3, ws_up: true, ws_last_ms: 40, rss_mb: 80 }, dirwatch_at: now - 3e3, dir_at: now - 0.5 * HOUR };
  const ok = evaluate(base);
  for (const k of ['scalp_age', 'scalp_ws', 'scalp_rss', 'dirwatch_age', 'dir_age']) assert.ok(ok.find((c) => c.key === k)?.ok, k);
  const bad = evaluate({ ...base, scalp: { at: now - 20 * 60e3, ws_up: false, ws_last_ms: null, rss_mb: 900 }, dirwatch_at: now - 10 * 60e3, dir_at: now - 3 * HOUR });
  for (const k of ['scalp_age', 'scalp_ws', 'scalp_rss', 'dirwatch_age', 'dir_age']) assert.equal(bad.find((c) => c.key === k)?.ok, false, k);
  assert.equal(evaluate({ ...base, scalp: { ...base.scalp, ws_last_ms: 300e3 } }).find((c) => c.key === 'scalp_ws').ok, false, 'stream silent 5 min');
  assert.ok(!evaluate({ now, bad_sources: [] }).some((c) => c.key.startsWith('scalp') || c.key.startsWith('dir')), 'no files = no check');
});

test('watch: alert once on going bad, no repeat, one recovery line; ledger alerts every time', () => {
  const now = Date.parse('2026-11-19T12:00:00Z');
  const g = (o = {}) => ({ now, scan_at: now - 0.5 * HOUR, scan_T: now - 1 * HOUR, bad_sources: [], discover_at: now - 5 * HOUR, forward_at: now - 0.2 * HOUR, micro_at: now - 0.3 * HOUR, disk_free_gb: 200, ...o });
  const ok = evaluate(g(), { loop: { fail_streak: 0 } });
  assert.ok(ok.every((c) => c.ok), JSON.stringify(ok.filter((c) => !c.ok)));
  let t = transitions(null, ok, now);
  assert.equal(t.msgs.length, 0, 'healthy start is silent');
  const bad = evaluate(g({ scan_at: now - 3 * HOUR, scan_T: now - 4 * HOUR }), { loop: { fail_streak: 2, last_error: 'ECONNRESET' } });
  t = transitions(t.state, bad, now);
  assert.equal(t.msgs.length, 3, t.msgs.join('|'));
  assert.ok(t.msgs.some((m) => m.includes('ECONNRESET')));
  t = transitions(t.state, bad, now + HOUR);
  assert.equal(t.msgs.length, 0, 'no repeats while still bad');
  t = transitions(t.state, ok, now + 2 * HOUR);
  assert.equal(t.msgs.length, 3);
  assert.ok(t.msgs.every((m) => m.startsWith('회복')));
  const led = evaluate(g(), { ledger: [{ file: 'desk.json', kept: 'x', restored_from: '2026-11-18' }] });
  t = transitions(t.state, led, now);
  assert.equal(t.msgs.length, 1);
  t = transitions(t.state, led, now);
  assert.equal(t.msgs.length, 1, 'ledger is an event');
});

test('watch: a source bad in every one of the last N scans alerts, a one off does not', () => {
  const now = Date.parse('2026-11-19T12:00:00Z');
  const base = { now, scan_at: now, scan_T: now, discover_at: null, forward_at: null, micro_at: null, disk_free_gb: null };
  const n = WATCH.bad_source_n;
  const persistent = evaluate({ ...base, bad_sources: Array.from({ length: n }, () => ['okx']) }).find((c) => c.key === 'bad_source');
  assert.equal(persistent.ok, false);
  const oneoff = evaluate({ ...base, bad_sources: [['okx'], [], ['okx']] }).find((c) => c.key === 'bad_source');
  assert.equal(oneoff.ok, true);
});

test('appendL: a torn tail gets a fresh line so the next record survives', async () => {
  const { readL, tornTail } = await import('../lib/fcopp/store.mjs');
  const f = fp('torn.jsonl');
  fs.writeFileSync(f, '{"a":1}\n{"b":');
  assert.equal(tornTail(f), true);
  appendL(f, { c: 3 });
  assert.equal(tornTail(f), false);
  assert.deepEqual(readL(f), [{ a: 1 }, { c: 3 }]);
});

test('watch: fcpaper forward fail streak alerts at the same bar as the scan loop', () => {
  const now = Date.parse('2026-11-19T12:00:00Z');
  const base = { now, scan_at: now, scan_T: now, bad_sources: [], discover_at: null, forward_at: now, micro_at: null, disk_free_gb: null };
  assert.equal(evaluate({ ...base, forward_fail: { n: 1, err: null } }).find((c) => c.key === 'forward_fail').ok, true);
  const bad = evaluate({ ...base, forward_fail: { n: 2, err: 'timeout' } }).find((c) => c.key === 'forward_fail');
  assert.equal(bad.ok, false);
  assert.ok(bad.detail.includes('timeout'));
  assert.equal(evaluate(base).some((c) => c.key === 'forward_fail'), false, 'old loop.json without the field: no check');
});

test('watch: manual control recorder stalled or a record left open alerts, a fresh book does not', () => {
  const now = Date.parse('2026-11-20T08:30:00Z'), H = 3_600_000;
  const base = { now, scan_at: now, scan_T: now, bad_sources: [], discover_at: null, forward_at: null, micro_at: null, disk_free_gb: null };
  const get = (g, k) => evaluate({ ...base, ...g }).find((c) => c.key === k);
  assert.equal(get({ mctl_at: now - 60_000, mctl_open: [now - 2 * H] }, 'mctl_age').ok, true);
  assert.equal(get({ mctl_at: now - 60_000, mctl_open: [now - 2 * H] }, 'mctl_stuck').ok, true);
  assert.equal(get({ mctl_at: now - 0.5 * H, mctl_open: [] }, 'mctl_age').ok, false, 'recorder runs every 60 s, 30 min old is stalled');
  const stuck = get({ mctl_at: now, mctl_open: [now - 12 * H, now - H] }, 'mctl_stuck');
  assert.equal(stuck.ok, false);
  assert.ok(stuck.detail.includes('1건'));
  assert.equal(evaluate(base).some((c) => c.key.startsWith('mctl')), false, 'no book yet: no check');
});

test('control group: rejected snapshot families queue at most new_per_hour, labelled, live book uncapped', async () => {
  const { stepPaper, newBook } = await import('../lib/fcopp/paper.mjs');
  const { CONTROL_GROUP } = await import('../lib/fcopp/config.mjs');
  const T = Date.UTC(2026, 10, 19, 10);
  const opp = (i) => ({ id: `price_gap:C${i}:a>b`, key: `C${i}:a>b`, type: 'price_gap', c: `C${i}`, net_bps: 10, cost_bps: 4, quality: { fresh: true, flags: [] }, instruments: [{ venue: 'a' }, { venue: 'b' }], metrics: {} });
  const opps = Array.from({ length: 6 }, (_, i) => opp(i));
  const fwd = newBook('forward');
  const ev = stepPaper(fwd, T, { quotes: [] }, opps);
  assert.equal(ev.queued, CONTROL_GROUP.types.price_gap.new_per_hour);
  assert.equal(ev.control_capped, 6 - CONTROL_GROUP.types.price_gap.new_per_hour);
  assert.ok(fwd.pending.every((p) => p.group === '대조군'));
  const live = newBook('live');
  assert.equal(stepPaper(live, T, { quotes: [] }, opps).queued, 6, 'live quote book is not a control group');
  assert.ok(live.pending.every((p) => !p.group));
});

// ── spexec: Bybit carry executor follows the 100bp+ tier of paper_real (dry only in spx-1) ──
const SPXM = await import('../lib/fcopp/spexec.mjs');
test('spexec: gate counts only clean 100bp+ paper trades and drops the top 3', () => {
  const t = (pnl, edge = 150, tier = 'clean') => ({ type: 'spot_perp_real', tier, edge_bps: edge, pnl_bps: pnl });
  const g = SPXM.spGate([t(500), t(400), t(300), t(10), t(-5), t(-900, 50), t(999, 200, 'flagged')]);
  assert.equal(g.n, 5); assert.equal(g.ex_top_bps, 2.5); assert.equal(g.pass, false, 'n below 30');
  const many = Array.from({ length: 30 }, (_, i) => t(i < 3 ? 900 : i % 2 ? 20 : -10));
  assert.equal(SPXM.spGate(many).pass, true);
  assert.equal(SPXM.spGate(Array.from({ length: 30 }, (_, i) => t(i < 3 ? 900 : -1))).pass, false, 'winners only in the top 3');
});
test('spexec: plan follows fresh 100bp+ paper opens, closes when the paper twin closes, honours caps', () => {
  const now = 1_800_000_000_000;
  const mkt = { perp: { AUSDT: { bid: 1, ask: 1.001 }, BUSDT: { bid: 2, ask: 2.002 }, CUSDT: { bid: 3, ask: 3.003 } },
    spot: { AUSDT: { bid: 1, ask: 1.001 }, BUSDT: { bid: 2, ask: 2.002 }, CUSDT: { bid: 3, ask: 3.003 } }, borrow: { A: { ok: true }, B: { ok: false }, C: { ok: true } } };
  const pp = (c, edge, age = 0, side = 1) => ({ id: `p:${c}:${age}`, c, sym: `${c}USDT`, side, edge_bps: edge, entry_at: now - age });
  const paper = { open: [pp('A', 150), pp('B', 300), pp('C', 90), pp('D', 500, 3 * HOUR)] };
  const book = SPXM.newSpBook();
  const p1 = SPXM.planSp({ paper, book, mkt, now });
  assert.deepEqual(p1.entries.map((e) => e.p.c), ['A']);
  assert.equal(p1.skipped.not_borrowable, 1); assert.equal(p1.skipped.edge_below_tier, 1); assert.equal(p1.skipped.paper_not_fresh, 1);
  book.open.push({ id: 'x', paper_id: 'gone', c: 'Z', sym: 'ZUSDT', side: 1, entry_at: now - 25 * HOUR });
  assert.equal(SPXM.planSp({ paper, book, mkt, now }).exits[0].why, 'paper_closed');
  book.days[new Date(now).toISOString().slice(0, 10)] = { pnl_usd: -5 };
  assert.equal(SPXM.planSp({ paper, book, mkt, now }).entries.length, 0, 'day loss cap blocks entries, exits still run');
});
test('spexec: legs are perp + spot margin with the same qty, closes flip both sides', () => {
  const pq = { bid: 1, ask: 1.01 }, sq = { bid: 0.99, ask: 1 };
  const [p, s] = SPXM.legOrders({ c: 'A', sym: 'AUSDT', side: 1, qty: 10, pq, sq, cap_bps: 15, id: 'A-1' });
  assert.equal(p.category, 'linear'); assert.equal(p.side, 'buy'); assert.equal(s.category, 'spot'); assert.equal(s.side, 'sell'); assert.equal(s.margin, true);
  assert.equal(p.size, s.size);
  const [px, sx] = SPXM.legOrders({ c: 'A', sym: 'AUSDT', side: 1, qty: 10, pq, sq, close: true, cap_bps: 15, id: 'A-1' });
  assert.equal(px.side, 'sell'); assert.equal(px.reduce_only, true); assert.equal(sx.side, 'buy');
  const [, s2] = SPXM.legOrders({ c: 'A', sym: 'AUSDT', side: -1, qty: 10, pq, sq, cap_bps: 15, id: 'A-2' });
  assert.equal(s2.side, 'buy'); assert.equal(s2.margin, false, 'long spot needs no borrow');
});
test('spexec: dry step opens and closes in its own book, off and STOP do nothing, live refused', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'spx-'));
  const dir = (...a) => path.join(d, ...a);
  const now = 1_800_000_000_000;
  const mkt = { at: now, perp: { AUSDT: { bid: 1, ask: 1.001 } }, spot: { AUSDT: { bid: 1, ask: 1.001 } }, borrow: { A: { ok: true } } };
  const paper = { open: [{ id: 'p:A', c: 'A', sym: 'AUSDT', side: 1, edge_bps: 200, entry_at: now }] };
  let calls = 0;
  const call = async (req) => { calls++; return { ok: true, result: req.orders.map((o) => ({ client_id: o.client_id, size: o.category === 'spot' ? '24.9' : '24.97', status: 'dry' })) }; };
  assert.equal((await SPXM.stepSp({ paper, mkt, call, dir })).mode, 'off'); assert.equal(calls, 0);
  fs.writeFileSync(dir('spexec.json'), JSON.stringify({ mode: 'live' }));
  assert.equal(SPXM.readSpMode(dir).mode, 'off'); assert.ok(SPXM.readSpMode(dir).refused);
  fs.writeFileSync(dir('spexec.json'), JSON.stringify({ mode: 'dry' }));
  const e1 = await SPXM.stepSp({ paper, mkt, call, dir });
  assert.equal(e1.opened, 1); assert.equal(calls, 1);
  const b1 = JSON.parse(fs.readFileSync(dir('spexec_book.json'), 'utf8'));
  assert.equal(b1.open[0].qty, 24.9, 'coarser leg wins');
  assert.equal((await SPXM.stepSp({ paper, mkt, call, dir })).opened, 0, 'no double open');
  const e3 = await SPXM.stepSp({ paper: { open: [] }, mkt: { ...mkt, at: now + 24 * HOUR }, call, dir });
  assert.equal(e3.closed, 1);
  fs.writeFileSync(dir('spexec.STOP'), 'x');
  assert.equal((await SPXM.stepSp({ paper, mkt, call, dir })).mode, 'off');
  assert.throws(() => SPXM.setSpMode('live'));
});
