// Simulated desk (lib/fcopp/desk.mjs) and paper points farm (lib/fcopp/points.mjs). Pure, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.FCOPP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fcopp-desk-test-'));
const { HOUR, RULES } = await import('../lib/fcopp/config.mjs');
const { newDesk, syncAccounts, stepDesk, freeOf, deskText, liveReady, accountRows } = await import('../lib/fcopp/desk.mjs');
const { FARM_LIVE_CAPS, bookGaps, boostAt, farmLiveReady, CRYPTO, signedRate, rankPairs, newFarm, stepFarm, farmSummary, farmText, farmCfg, liqDistPct, deskOnPrograms, PROGRAMS } = await import('../lib/fcopp/points.mjs');

const T0 = Date.parse('2026-11-10T00:00:00Z');
const pos = (c, entry, extra = {}) => ({ id: `price_gap:${c}:extended>lighter`, key: `${c}:extended>lighter`, c, type: 'price_gap', entry_T: entry, e: { a: 10, s: 10.1 }, edge_bps: 25, last: { mark: 5 }, accrued_bps: 0, cost_bps: 2, flags: [], ...extra });
const whyAll = () => 'discover:x';
const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

test('desk: opens a target bucket trade with leg margin, then closes with the paper result', () => {
  const d = syncAccounts(newDesk(T0), { extended: 3500, lighter: 3500 });
  const p = pos('ABC', T0 + HOUR);
  let r = stepDesk(d, { open: [p], trades: [] }, whyAll, T0 + HOUR);
  assert.equal(r.events[0].kind, 'open');
  assert.deepEqual(r.events[0].legs.map((l) => [l.venue, l.side]), [['extended', 'buy'], ['lighter', 'sell']]);
  const m = RULES.notional_usd; // lev-1: 1x margin (a perp leg ties up its notional) when the balance fits
  assert.ok(Math.abs(freeOf(d, 'extended') - (3500 - m)) < 1e-6);
  assert.equal(r.desk.equity.at(-1).open, 1);
  r = stepDesk(d, { open: [], trades: [{ ...p, exit_T: T0 + 3 * HOUR, held_h: 2, pnl_bps: 20, pnl_usd: 2, reason: 'converged' }] }, whyAll, T0 + 3 * HOUR);
  assert.equal(r.events[0].kind, 'close');
  assert.equal(d.realized_usd, 2); assert.equal(d.wins, 1);
  assert.equal(accountRows(d).find((a) => a.venue === 'extended').realized, 1);
  assert.equal(freeOf(d, 'extended'), 3501);
  const txt = deskText(r.events, d);
  assert.match(txt, /\[모의\] 청산 ABC/); assert.ok(!EMOJI.test(txt));
});

test('desk: ignores non target buckets, does not take positions opened before it started, skips on short balance', () => {
  const d = syncAccounts(newDesk(T0), { extended: 100, lighter: 3500 });
  const r = stepDesk(d, { open: [pos('OLD', T0 - 5 * HOUR), pos('NEW', T0 + HOUR), pos('NOT', T0 + HOUR, { id: 'price_gap:NOT:a>b' })], trades: [] }, (t) => (t.c === 'NOT' ? null : 'ev:x'), T0 + HOUR);
  assert.equal(d.skipped.before_start, 1);
  assert.deepEqual(r.events.map((e) => [e.kind, e.c]), [['skip', 'NEW']]);
  assert.equal(r.events[0].short[0].venue, 'extended');
  assert.equal(Object.keys(d.positions).length, 0);
  // a position the desk already looked at is not retried on the next tick
  assert.equal(stepDesk(d, { open: [pos('NEW', T0 + HOUR)], trades: [] }, whyAll, T0 + 2 * HOUR).events.length, 0);
});

test('desk: a smaller trade size scales margin, unrealized and realized, a position keeps its opening size', () => {
  const d = syncAccounts(newDesk(T0), { extended: 500, lighter: 500 });
  const p = pos('SML', T0 + HOUR);
  let r = stepDesk(d, { open: [p], trades: [] }, whyAll, T0 + HOUR, 150);
  assert.equal(r.events[0].legs[0].notional, 150);
  assert.ok(Math.abs(freeOf(d, 'extended') - (500 - 150)) < 1e-6);
  assert.equal(d.equity.at(-1).unreal, 0.05); // (5 mark - 2 cost) bp on 150
  r = stepDesk(d, { open: [], trades: [{ ...p, exit_T: T0 + 3 * HOUR, held_h: 2, pnl_bps: 20, pnl_usd: 2, reason: 'converged' }] }, whyAll, T0 + 3 * HOUR, 1000);
  assert.equal(d.realized_usd, 0.3); // 20 bp on the 150 it opened at, not on the paper book's 1000
});

test('desk: never ready for live without candidate, keys, approval and order code', () => {
  const r = liveReady({ discoverItems: { a: { key: 'k', status: 'candidate' } }, cfg: { trade_keys_registered: true, live_approved: true } });
  assert.equal(r.ready, false);
  assert.deepEqual(r.missing, ['no_live_order_code']);
});

test('points: hedge week rule, signed funding and ranking by 72h net', () => {
  assert.equal(boostAt(Date.parse('2026-11-18T12:00:00Z')).rh, 'long');
  assert.equal(boostAt(Date.parse('2026-11-28T12:00:00Z')), null);
  // W15: crypto keeps RH long, RWA flips to RH short
  assert.equal(boostAt(Date.parse('2026-11-25T12:00:00Z')).week, 'W15');
  assert.equal(boostAt(Date.parse('2026-11-25T12:00:00Z')).rh, 'long');
  assert.equal(boostAt(Date.parse('2026-11-25T12:00:00Z'), PROGRAMS.lighter_rh, 'rwa_commodity_etf').rh, 'short');
  assert.equal(boostAt(Date.parse('2026-11-18T12:00:00Z'), PROGRAMS.lighter_rh, 'rwa_preipo_equity').rh, 'long');
  assert.ok(Math.abs(signedRate({ rate: '0.0012', direction: 'long' }) - 0.000012) < 1e-15);
  assert.ok(Math.abs(signedRate({ rate: '0.0012', direction: 'short' }) + 0.000012) < 1e-15);
  const side = (f, spread, vol = 1e8) => ({ funding_h: f, funding_7d_h: f, spread_bps: spread, volume: vol, mmf: 0.012 });
  const markets = [
    { sym: 'PAY', rh: side(0.0001, 1), core: side(0, 1) },    // long RH pays 1bp/h
    { sym: 'EARN', rh: side(0, 2), core: side(0.00002, 2) },  // short Core receives 0.2bp/h
    { sym: 'THIN', rh: side(0, 1, 10), core: side(0.001, 1) },
  ];
  const r = rankPairs(markets, boostAt(Date.parse('2026-11-18T00:00:00Z')), 1000);
  assert.deepEqual(r.map((x) => x.sym), ['EARN', 'PAY', 'THIN']);
  assert.ok(r[0].carry_7d_bph > 0 && r[1].carry_7d_bph < 0);
  assert.deepEqual(r[2].flags, ['thin_rh']);
  const c = rankPairs([{ sym: 'BTC', rh: side(0, 1), core: side(0, 1) }, { sym: 'TSLA', rh: side(0, 1), core: side(0, 1) }], null, 1000, { crypto: CRYPTO });
  assert.deepEqual(c.map((x) => [x.sym, x.ok]), [['BTC', true], ['TSLA', false]]);
  assert.deepEqual(c[1].flags, ['class_unknown']);
});

test('points: live farm readiness blocks without RH keys and funds, ready only when all present', () => {
  const now = Date.parse('2026-11-21T00:00:00Z');
  const zero = { day_usd: 0, total_usd: 0 };
  const b = farmLiveReady({ now, keys: ['LIGHTER_API_KEY', 'EXTENDED_API_KEY'], funded: { lighter: 93.9, extended: 101 }, cost: zero });
  assert.equal(b.ok, false);
  assert.ok(b.why.some((w) => /RH account keys/.test(w)) && b.why.some((w) => /USDG/.test(w)));
  assert.ok(b.idle_programs.includes('lighter:none') && b.idle_programs.includes('extended:ended'));
  const ready = { now, keys: ['LIGHTER_RH_API_KEY'], funded: { lighter: 50, lighter_rh: 50 } };
  assert.equal(farmLiveReady({ ...ready, cost: zero }).ok, true);
  assert.ok(farmLiveReady({ now: Date.parse('2026-11-28T00:00:00Z'), keys: ['LIGHTER_RH_API_KEY'], funded: { lighter: 50, lighter_rh: 50 }, cost: zero }).why.includes('no hedge rule published for this week'));
  // stage 3 items 9-10: spend caps, unknown cost is not zero
  assert.deepEqual(FARM_LIVE_CAPS, { leg_usd: 1000, day_cost_usd: 1, total_cost_usd: 10 });
  const unk = farmLiveReady(ready);
  assert.equal(unk.ok, false); assert.ok(unk.why.some((w) => /미확인/.test(w)));
  const day = farmLiveReady({ ...ready, cost: { day_usd: 1.2, total_usd: 3 } });
  assert.equal(day.ok, false); assert.ok(day.why.some((w) => /day cost cap/.test(w)) && !day.why.some((w) => /total cost cap/.test(w)));
  const tot = farmLiveReady({ ...ready, cost: { day_usd: 0.1, total_usd: 10 } });
  assert.equal(tot.ok, false); assert.ok(tot.why.some((w) => /total cost cap/.test(w)));
  assert.equal(farmLiveReady({ ...ready, cost: { day_usd: 0.99, total_usd: 9.99 } }).ok, true);
  assert.equal(PROGRAMS.lighter_core.status, 'none');
});

test('points: farm enters, accrues boosted OI hours and funding, rotates only when it pays, counts gaps', () => {
  const now = Date.parse('2026-11-18T00:00:00Z');
  const b = boostAt(now);
  const row = (sym, carry, cost) => ({ sym, ok: true, flags: [], carry_7d_bph: carry, carry_now_bph: carry, rt_cost_bps: cost, rt_cost_usd: cost / 1e4 * 3000, mmf: 0.012 });
  const f = newFarm(now);
  let r = stepFarm(f, [row('BTC', 0.1, 2)], b, {}, now);
  assert.equal(r.events[0].kind, 'enter'); assert.equal(f.pos.notional, farmCfg({}).notional);
  r = stepFarm(f, [row('BTC', 0.1, 2)], b, {}, now + HOUR);
  const s = farmSummary(f);
  assert.equal(s.hours, 1); assert.equal(s.boosted_oi_usd_h, 2 * 3000 * 2.5); assert.ok(Math.abs(s.funding_usd - 0.03) < 1e-9);
  // a slightly better pair does not pay back the switch cost: hold
  r = stepFarm(f, [row('ETH', 0.11, 4), row('BTC', 0.1, 2)], b, {}, now + 2 * HOUR);
  assert.equal(f.pos.sym, 'BTC'); assert.equal(r.events.length, 0);
  // a much better pair does: rotate
  r = stepFarm(f, [row('ETH', 2, 4), row('BTC', 0.1, 2)], b, {}, now + 3 * HOUR);
  assert.deepEqual(r.events.map((e) => e.kind), ['exit', 'rotate']);
  assert.equal(f.pos.sym, 'ETH'); assert.equal(farmSummary(f).rotations, 1);
  const txt = farmText(r.events, f); assert.match(txt, /교체 ETH/); assert.ok(!EMOJI.test(txt));
  // a 5 hour hole is not counted
  r = stepFarm(f, [row('ETH', 2, 4)], b, {}, now + 8 * HOUR);
  assert.equal(r.events[0].kind, 'gap'); assert.equal(farmSummary(f).hours, 3);
});

test('points: liquidation distance, config defaults flagged, desk venues mapped to programs', () => {
  assert.equal(liqDistPct(3, 0.012), 32.13);
  assert.equal(farmCfg({}).assumed, true);
  assert.deepEqual(farmCfg({ budget_usd: 1000, leverage: 2 }), { budget_usd: 1000, leverage: 2, notional: 1000, assumed: false, fund_side: null, fee_bps: 0, fee_assumed: true, separate: false });
  const v = deskOnPrograms([{ kind: 'open', legs: [{ venue: 'extended', notional: 1000 }, { venue: 'variational', notional: 1000 }] }], null);
  assert.equal(v.find((x) => x.venue === 'extended').status, 'ended');
  assert.equal(v.find((x) => x.venue === 'variational').status, 'active');
  assert.equal(PROGRAMS.extended.status, 'ended');
});

test('points: executable Core vs RH gap uses the opposite sides of the books', () => {
  const g = bookGaps([{ sym: 'X', rh: { bid: 100.2, ask: 100.3 }, core: { bid: 99.9, ask: 100.0 } }, { sym: 'Y', rh: { bid: 99.9, ask: 100.1 }, core: { bid: 99.9, ask: 100.1 } }], 1);
  assert.equal(g[0].sym, 'X'); assert.equal(g[0].rich, 'rh'); assert.ok(Math.abs(g[0].gap_bps - 20) < 0.2);
  assert.ok(g[1].gap_bps < 0);
});

test('vf-1 volume farm: plan cost, hedged pair opens, closes, swaps sides, books volume and cost', async () => {
  const { VOLFARM, volPlan, newVolBook, stepVolBook, volSummary, pickCoin } = await import('../lib/fcopp/volfarm.mjs');
  assert.equal(PROGRAMS.pacifica.status, 'active');
  assert.equal(PROGRAMS.ondo.status, 'active');
  const p = volPlan({ day_usd: 20_000, leg_usd: 100, rt_bps: { pacifica: 14, ondo: 14 } });
  assert.equal(p.bp_per_usd, 7);              // round trip 14bp per leg over 2 x notional volume
  assert.equal(p.cycles_per_day, 50);          // 20k / (4 x 100)
  assert.equal(p.cost_day, 14);
  const q = (bid, ask) => ({ bid, ask });
  const Q1 = { pacifica: { BTC: q(100, 100.02), ETH: q(10, 10.05) }, ondo: { BTC: q(100.01, 100.03), ETH: q(10, 10.01) } };
  assert.equal(pickCoin(Q1), 'BTC');
  assert.equal(pickCoin({ pacifica: { BTC: q(1, 1.01) }, ondo: {} }), null);
  let { book, events } = stepVolBook(newVolBook(0), Q1, 1000);
  assert.deepEqual(events, [{ kind: 'open', coin: 'BTC', long: 'pacifica' }]);
  assert.deepEqual(book.open.legs.map((l) => [l.venue, l.side, l.px]), [['pacifica', 1, 100.02], ['ondo', -1, 100.01]]);
  // price moves +1 on both venues: the hedge cancels, basis = 0
  const Q2 = { pacifica: { BTC: q(101, 101.02) }, ondo: { BTC: q(101.01, 101.03) } };
  ({ book, events } = stepVolBook(book, Q2, 2000));
  assert.equal(events[0].kind, 'close');
  assert.ok(Math.abs(events[0].basis) < 0.02);
  assert.equal(events[1].long, 'ondo');        // sides swapped
  const s = volSummary(book.tot);
  assert.equal(s.cycles, 1);
  assert.equal(s.vol, 600);                    // 2 legs open + 2 close + 2 legs open, $100 each
  assert.deepEqual(Object.keys(s.vol_by_venue).sort(), ['ondo', 'pacifica']);
  assert.ok(s.taker_cost > 0 && s.taker_per_1m > s.maker_per_1m);
  // a missing quote for the held coin waits instead of closing at a guess
  const w = stepVolBook(book, { pacifica: {}, ondo: {} }, 3000);
  assert.equal(w.events[0].kind, 'wait');
  assert.equal(w.book.open.coin, 'BTC');
  assert.equal(VOLFARM.version, 'vf-1');
});

test('vf-2 carry farm: picks the funding gap coin, long on the lower funding venue, keeps direction, books funding', async () => {
  const { VOLFARM2, newVolBook, stepVolBook, volSummary, fundGapBph } = await import('../lib/fcopp/volfarm.mjs');
  const q = (bid, ask) => ({ bid, ask });
  // SOL: pacifica +1bp/h, ondo -1bp/h -> gap 2bp/h, long ondo short pacifica receives it. BTC tighter spread, no gap.
  const Q = (px) => ({
    pacifica: { BTC: q(100, 100.01), SOL: q(px, px + 0.01) }, ondo: { BTC: q(100, 100.01), SOL: q(px, px + 0.01) },
    funding: { pacifica: { BTC: 0.00001, SOL: 0.0001 }, ondo: { BTC: 0.00001, SOL: -0.0001 } },
  });
  assert.equal(fundGapBph(Q(10), 'SOL'), 2);
  let { book, events } = stepVolBook(newVolBook(0, VOLFARM2), Q(10), 0, VOLFARM2);
  assert.equal(book.version, 'vf-2');
  assert.deepEqual(events, [{ kind: 'open', coin: 'SOL', long: 'ondo' }]);
  ({ book, events } = stepVolBook(book, Q(10), 3.6e6, VOLFARM2)); // one hour held
  assert.equal(events[0].kind, 'close');
  assert.equal(events[0].funding, 0.02);         // $100 x 1bp received on each leg
  assert.equal(events[1].long, 'ondo');          // kept, not swapped
  const s = volSummary(book.tot);
  assert.equal(s.funding, 0.02);
  assert.ok(s.taker_cost < book.tot.fee + book.tot.spread);
});
