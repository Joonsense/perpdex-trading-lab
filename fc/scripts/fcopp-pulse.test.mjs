// Pulse watcher (lib/fcopp/pulse.mjs): quotes from the gap recorder, exit rule, heat levels, paper variants. No network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.FCOPP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fcopp-pulse-test-'));
const { PULSE, tobQuotes, armList, pairPnlBps, exitOf, heatOf, settle, hotter, newPulseBook, paperStep, oppsOf, sameUnit, championPulseTrades } = await import('../lib/fcopp/pulse.mjs');
const { newRegistry } = await import('../lib/fcopp/strategy.mjs');
const { takerOf } = await import('../lib/fcopp/config.mjs');

const now = Date.parse('2026-11-20T12:00:00Z');
const q = (venue, sym, c, bid, ask, extra = {}) => ({ src: 'live_bbo', venue, sym, c, ts: now, bid, ask, mark: (bid + ask) / 2, f1h: null, oi: 1e6, spread: ((ask - bid) / ((ask + bid) / 2)) * 1e4, spread_src: 'book', cat: null, ...extra });

test('tobQuotes: fresh legs only, stale file gives nothing', () => {
  const tob = { at: now - 1000, v: 1, q: {
    ETH: { cat: null, extended: { sym: 'ETH-USD', bid: 3000, ask: 3000.5, ts: now - 500 }, lighter: { sym: 'ETH', bid: 3001, ask: 3001.4, ts: now - 9000 } },
    BTC: { cat: null, extended: { sym: 'BTC-USD', bid: 0, ask: 1, ts: now } },
  } };
  const out = tobQuotes(tob, now);
  assert.equal(out.length, 1);
  assert.deepEqual([out[0].venue, out[0].sym, out[0].c], ['extended', 'ETH-USD', 'ETH']);
  assert.equal(tobQuotes({ ...tob, at: now - 60_000 }, now).length, 0);
});

test('pairPnlBps: long sells at bid, short buys at ask, taker fees round trip', () => {
  const a = q('lighter', 'ETH', 'ETH', 3030, 3030.3), s = q('extended', 'ETH-USD', 'ETH', 3029.7, 3030);
  const fees = 2 * (takerOf('lighter').bps + takerOf('extended').bps);
  const want = ((3030 - 3000) / 3000 + (3060 - 3030) / 3060) * 1e4 - fees;
  assert.ok(Math.abs(pairPnlBps(3000, 3060, a, s) - want) < 1e-9);
  assert.equal(pairPnlBps(3000, 3060, null, s), null);
});

test('exitOf: target, stop, gap closed without target, max hold', () => {
  const a = q('lighter', 'X', 'X', 100, 100.01), s = q('extended', 'X-USD', 'X', 99.99, 100);
  assert.equal(exitOf({ pnl: 12, a, s, held_h: 1, params: { tp_bps: 10, sl_bps: 150, max_hold_h: 24 } }), 'take_profit');
  assert.equal(exitOf({ pnl: -151, a, s, held_h: 1, params: { tp_bps: 10, sl_bps: 150, max_hold_h: 24 } }), 'stop_loss');
  assert.equal(exitOf({ pnl: 2, a, s, held_h: 1, params: { tp_bps: 10, sl_bps: 150, max_hold_h: 24 } }), null);
  assert.equal(exitOf({ pnl: -1, a, s, held_h: 1, params: { tp_bps: null, sl_bps: null, max_hold_h: 24 } }), 'gap_closed');
  const s2 = q('extended', 'X-USD', 'X', 100.4, 100.5);
  assert.equal(exitOf({ pnl: -1, a, s: s2, held_h: 1, params: { tp_bps: null, sl_bps: null, max_hold_h: 24 } }), null);
  assert.equal(exitOf({ pnl: 1, a, s: s2, held_h: 25, params: { tp_bps: 10, sl_bps: 150, max_hold_h: 24 } }), 'max_hold');
  assert.equal(exitOf({ pnl: null, a: null, s: null, held_h: 25, params: { max_hold_h: 24 } }), 'max_hold_no_quote');
});

test('heatOf and settle: fast move or near stop speeds up, calm cools down after cool_ms', () => {
  const p = { tp_bps: 10, sl_bps: 150, max_hold_h: 24 };
  assert.equal(heatOf({ pnl: 1, hist: [{ t: now - 30_000, pnl: 0 }], params: p, held_h: 1, now }), 'open');
  assert.equal(heatOf({ pnl: 20, hist: [{ t: now - 30_000, pnl: 0 }], params: p, held_h: 1, now }), 'hot');
  assert.equal(heatOf({ pnl: -80, hist: [], params: p, held_h: 1, now }), 'hot');
  assert.equal(heatOf({ pnl: -125, hist: [], params: p, held_h: 1, now }), 'extreme');
  assert.equal(heatOf({ pnl: 45, hist: [{ t: now - 10_000, pnl: 0 }], params: p, held_h: 1, now }), 'extreme');
  assert.equal(heatOf({ pnl: 8, hist: [], params: p, held_h: 1, now }), 'hot'); // near target
  assert.equal(heatOf({ pnl: 0, hist: [], params: p, held_h: 23.9, now }), 'hot'); // near max hold
  let s = settle(null, 'extreme', now);
  s = settle(s, 'open', now + 60_000); assert.equal(s.level, 'extreme');
  s = settle(s, 'open', now + PULSE.cool_ms + 1); assert.equal(s.level, 'open');
  assert.equal(hotter('open', 'hot'), 'hot'); assert.equal(hotter('extreme', 'idle'), 'extreme');
});

test('armList: HL pairs near the bar only, best first', () => {
  const quotes = [q('hyperliquid', 'SOL', 'SOL', 100, 100.01), q('lighter', 'SOL', 'SOL', 100.3, 100.31), q('extended', 'SOL-USD', 'SOL', 100.0, 100.01),
    q('lighter', 'ADA', 'ADA', 1, 1.0001), q('extended', 'ADA-USD', 'ADA', 1.01, 1.0101)];
  const out = armList(quotes, { bar: 10 });
  assert.ok(out.length >= 1);
  assert.ok(out.every((o) => o.legs.some((l) => l.venue === 'hyperliquid')));
  assert.equal(out[0].key, 'SOL:hyperliquid>lighter');
  for (let i = 1; i < out.length; i++) assert.ok(out[i - 1].net_bps >= out[i].net_bps);
});

test('sameUnit rejects a 1000x quote', () => {
  assert.ok(sameUnit({ bid: 100, ask: 100.1 }, 100));
  assert.ok(!sameUnit({ bid: 0.1, ask: 0.1001 }, 100));
});

test('paperStep: each variant enters on its own bar and exits on its own rule; champion trades feed the gate', () => {
  const reg = newRegistry(now);
  const book = newPulseBook();
  // a 60bp gap on ETH: long lighter, short extended
  const L = q('lighter', 'ETH', 'ETH', 3000, 3000.3), E = q('extended', 'ETH-USD', 'ETH', 3018, 3018.3);
  const opps = oppsOf([L, E], now);
  assert.ok(opps.length >= 1, 'detector finds the gap');
  const o = opps[0];
  assert.ok(o.net_bps > 15);
  let Q = new Map([[`lighter:ETH`, L], [`extended:ETH-USD`, E]]);
  const closed0 = paperStep(book, Object.values(reg.variants), opps, Q, now);
  assert.equal(closed0.length, 0);
  for (const id of Object.keys(reg.variants)) assert.equal(Object.keys(book.open[id]).length, reg.variants[id].params.rwa ? 0 : 1, id); // rwa lab variant: RWA pairs only
  // gap narrows by about 20bp: tp5 and tp10 take profit, tp20 not yet (fees), base waits for the gap to close
  const L2 = q('lighter', 'ETH', 'ETH', 3004, 3004.3), E2 = q('extended', 'ETH-USD', 'ETH', 3014, 3014.3);
  Q = new Map([[`lighter:ETH`, L2], [`extended:ETH-USD`, E2]]);
  const closed1 = paperStep(book, Object.values(reg.variants), [], Q, now + 60_000);
  const ids = closed1.map((t) => t.variant).sort();
  assert.ok(ids.includes('tp5_sl100'));
  assert.ok(!ids.includes('base'));
  for (const t of closed1) { assert.equal(t.reason, 'take_profit'); assert.equal(t.src, 'pulse'); assert.equal(t.sync, true); }
  // re-entry wait after an exit
  const again = paperStep(book, Object.values(reg.variants), opps, new Map([[`lighter:ETH`, L], [`extended:ETH-USD`, E]]), now + 120_000);
  assert.equal(again.length, 0);
  for (const t of closed1) assert.equal(Object.keys(book.open[t.variant]).length, 0);
  // gap fully closed: base exits too
  const L3 = q('lighter', 'ETH', 'ETH', 3010, 3010.3), E3 = q('extended', 'ETH-USD', 'ETH', 3009, 3009.3);
  const closed2 = paperStep(book, Object.values(reg.variants), [], new Map([[`lighter:ETH`, L3], [`extended:ETH-USD`, E3]]), now + 180_000);
  assert.ok(closed2.some((t) => t.variant === 'base' && t.reason === 'gap_closed'));
  // retired variants neither trade nor hold
  reg.variants.tp20_sl200.state = 'retired';
  const b2 = newPulseBook();
  paperStep(b2, Object.values(reg.variants), opps, new Map([[`lighter:ETH`, L], [`extended:ETH-USD`, E]]), now);
  assert.equal(Object.keys(b2.open.tp20_sl200 || {}).length, 0);
  // gate evidence: only the champion's current version, marked sync
  const ct = championPulseTrades(reg, book);
  assert.ok(ct.every((t) => t.variant === reg.champion && t.sync === true));
  // open positions of the champion count as marks at their last read; other variants and old versions do not
  const mb = { trades: [{ type: 'price_gap', key: 'A:lighter>extended', variant: reg.champion, ver: reg.variants[reg.champion].ver, exit_T: 1, pnl_bps: 10 }],
    open: { [reg.champion]: { 'B:lighter>extended': { c: 'B', entry_T: 0, ver: reg.variants[reg.champion].ver, last_pnl: -4, long: {}, short: {} },
      'C:lighter>extended': { c: 'C', entry_T: 0, ver: -1, last_pnl: -50, long: {}, short: {} }, 'D:lighter>extended': { c: 'D', entry_T: 0, ver: reg.variants[reg.champion].ver, long: {}, short: {} } },
    other: { 'E:lighter>extended': { c: 'E', entry_T: 0, ver: 1, last_pnl: -9 } } } };
  const withMarks = championPulseTrades(reg, mb, { now: 600_000 });
  assert.equal(withMarks.length, 2);
  const mk = withMarks.find((t) => t.mark);
  assert.equal(mk.pnl_bps, -4); assert.equal(mk.exit_T, 600_000); assert.equal(mk.reason, 'open_mark'); assert.equal(mk.sync, true);
  assert.equal(championPulseTrades(reg, mb, { marks: false }).length, 1);
});

test('venue reads: fast while a position is open, slow otherwise; a difference counts on 2 quiet reads', async () => {
  const { venueEvery, venueMismatch } = await import('../lib/fcopp/pulse.mjs');
  assert.equal(venueEvery('idle', 0), 15 * 60_000);
  assert.equal(venueEvery('open', 1), 60_000);
  assert.equal(venueEvery('extreme', 2), 30_000);
  const now = 1_000_000;
  const d = ['lighter:ETH book 1 venue 0'];
  assert.equal(venueMismatch({ diff: d, prev: [], bookAtBefore: 1, bookAtAfter: 1, lastExec: 0, now }).confirmed, false); // first sight
  assert.equal(venueMismatch({ diff: d, prev: d, bookAtBefore: 1, bookAtAfter: 1, lastExec: 0, now }).confirmed, true);
  assert.equal(venueMismatch({ diff: d, prev: d, bookAtBefore: 1, bookAtAfter: 2, lastExec: 0, now }).confirmed, false); // book moved
  assert.equal(venueMismatch({ diff: d, prev: d, bookAtBefore: 1, bookAtAfter: 1, lastExec: now - 5_000, now }).confirmed, false); // exec just ran
  assert.equal(venueMismatch({ diff: [], prev: d, bookAtBefore: 1, bookAtAfter: 1, lastExec: 0, now }).confirmed, false);
});

test('market state from 5 min moves, paper trades carry it, stats split by it', async () => {
  const { trackMoves, regimeOf } = await import('../lib/fcopp/pulse.mjs');
  const { variantStats, registryText } = await import('../lib/fcopp/strategy.mjs');
  const hist = {}, coins = ['A', 'B', 'C', 'D', 'E', 'F'];
  let moves = [];
  for (let i = 0; i <= 30; i++) moves = trackMoves(hist, coins.map((c) => ({ venue: 'lighter', c, mark: 100 * (1 + 0.00015 * i) })), i * 10_000);
  assert.equal(regimeOf(moves).level, 'wild'); // about 45bp over the window
  assert.equal(regimeOf([1, 2, 3, 2, 1]).level, 'calm');
  assert.equal(regimeOf([10, 12, 15, 9, 20]).level, 'normal');
  assert.equal(regimeOf([1, 2]), null);
  const reg = newRegistry();
  const trades = [...Array(12)].map((_, i) => ({ variant: 'base', ver: 1, pnl_bps: 5, regime: 'calm', exit_T: i })).concat([{ variant: 'base', ver: 1, pnl_bps: -20, regime: 'wild', exit_T: 99 }]);
  const s = variantStats(reg, trades, 100);
  assert.equal(s.base.by_regime.calm.n, 12);
  assert.equal(s.base.by_regime.wild.mean_bps, -20);
  assert.match(registryText(reg, s), /시장별 1위 \(10건 이상\) 잔잔 base 5bp/);
});

test('lab variants: leverage liquidation per leg, RWA session, paper only never champion, old registry gets them', async () => {
  const { liqOf, sessionOf, pruneLogs } = await import('../lib/fcopp/pulse.mjs');
  const { newRegistry, withDefaults, evaluate } = await import('../lib/fcopp/strategy.mjs');
  const p = { params: { lev: 10 }, long: { px: 100 }, short: { px: 100 } };
  assert.equal(liqOf(p, { bid: 95, ask: 95.1 }, { bid: 99, ask: 99.1 }), false);  // long leg -5%: 10x liq at -9%
  assert.equal(liqOf(p, { bid: 90.5, ask: 90.6 }, { bid: 99, ask: 99.1 }), true);
  assert.equal(liqOf(p, { bid: 100, ask: 100.1 }, { bid: 109, ask: 109.2 }), true); // short leg +9.2%
  assert.equal(liqOf({ ...p, params: {} }, { bid: 50, ask: 50 }, { bid: 99, ask: 99 }), false);
  assert.equal(sessionOf(Date.parse('2026-11-21T12:00:00Z')), 'weekend');   // Saturday
  assert.equal(sessionOf(Date.parse('2026-11-20T15:00:00Z')), 'us_hours');  // Friday 15:00 UTC
  assert.equal(sessionOf(Date.parse('2026-11-20T03:00:00Z')), 'off_hours');
  const old = newRegistry(); for (const id of ['lev3_tp10', 'lev10_tp10', 'rwa_tp10']) delete old.variants[id];
  const reg = withDefaults(old);
  assert.equal(reg.variants.rwa_tp10.state, 'challenger');
  assert.equal(reg.variants.lev10_tp10.params.lev, 10);
  // a paper only variant with a far better record still does not take the champion seat
  const trades = [...Array(40)].map((_, i) => ({ variant: 'rwa_tp10', ver: 1, pnl_bps: 30, exit_T: i * 3_600_000 }));
  evaluate(reg, trades, { now: 41 * 3_600_000, log: false });
  assert.equal(reg.champion, 'tp10_sl150');
  assert.equal(pruneLogs(), 0);
});

test('paper: rwa variant takes RWA pairs (flagged ones too), the others skip them', () => {
  const reg = newRegistry();
  const book = newPulseBook(), now = Date.parse('2026-11-21T12:00:00Z');
  const o = { key: 'XAU:extended>lighter', c: 'XAU', net_bps: 20, quality: { flags: ['rwa_market_hours'] },
    instruments: [{ venue: 'lighter', sym: 'XAU', px: 4000 }, { venue: 'extended', sym: 'XAU-USD', px: 4010 }] };
  paperStep(book, Object.values(reg.variants), [o], new Map(), now);
  assert.deepEqual(Object.entries(book.open).filter(([, v]) => Object.keys(v).length).map(([k]) => k), ['rwa_tp10']);
  assert.equal(book.open.rwa_tp10['XAU:extended>lighter'].session, 'weekend');
});
