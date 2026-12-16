import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeBook, snapshot, delta, levels, vwap, view } from '../lib/fcarb/book.mjs';
import { makeBasis, update, ready, zOf, expectedGap } from '../lib/fcarb/basis.mjs';
import { makerQuote, evTT, pickMaker, lnBp } from '../lib/fcarb/edge.mjs';
import { createEngine } from '../lib/fcarb/engine.mjs';
import { P } from '../lib/fcarb/config.mjs';
import { summarize, bootP } from '../lib/fcarb/stats.mjs';

test('book: deltas with size 0 delete, crossed levels are trimmed, vwap walks the levels', () => {
  const b = makeBook();
  snapshot(b, [[100, 1], [99, 2]], [[101, 1], [102, 5]], 0);
  delta(b, [[99, 0], [100.5, 1]], [], 1);
  assert.deepEqual(levels(b).bids.map((x) => x[0]), [100.5, 100]);
  delta(b, [[101.5, 1]], [], 2);                       // stale bid crossing the ask
  const lv = levels(b);
  assert.equal(lv.crossed, true);
  assert.ok(lv.bids[0][0] < lv.asks[0][0]);
  assert.equal(vwap([[100, 1], [110, 1]], 150), 150 / (1 + 50 / 110));
  assert.equal(vwap([[100, 0.1]], 50), null);
  const v = view(b, 50, 10);
  assert.ok(v.depthUsd > 0 && v.tick > 0);
});

test('basis: AR(1) half life recovers a known mean reversion and z is measured from the fair offset', () => {
  const p = { ...P, ar_sample_ms: 1000, ar_window: 2000, ar_min: 100, warm_samples: 100, mu_half_life_s: 3600, var_half_life_s: 3600 };
  const m = makeBasis();
  let s = 1, x = 0;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32 - 0.5);
  const phi = 0.9;                                       // half life = ln2 / -ln 0.9 = 6.58 s
  for (let t = 0; t < 4000; t++) { x = phi * x + rnd() * 4; update(m, 25 + x, t * 1000, p); }
  assert.ok(ready(m, p));
  assert.ok(Math.abs(m.mu - 25) < 2, `mu ${m.mu}`);
  assert.ok(m.hl_s > 4 && m.hl_s < 10, `hl ${m.hl_s}`);
  assert.ok(Math.abs(zOf(m, 25)) < 1);
  const e = expectedGap(m, m.mu + 10, 1000);
  assert.ok(Math.abs(e - m.mu) < 0.01);                 // long hold: fully back to the offset
});

const V = (mid, sprBp = 2, tick = 0.01) => {
  const h = (mid * sprBp) / 2e4;
  return { bid: mid - h, ask: mid + h, mid, vbuy: mid + h, vsell: mid - h, spr: sprBp, tick, age: 0, depthUsd: 1e6 };
};

test('edge: maker quote clears every cost and never crosses; HL is never the maker when the other venue can be', () => {
  assert.equal(pickMaker('hyperliquid', 'lighter'), 'lighter');
  assert.equal(pickMaker('extended', 'lighter'), 'extended');      // maker 0 beats 0.4
  const vL = V(100), vS = V(100.3);                                  // S rich by 30bp
  const q = makerQuote({ maker: 'extended', vL, vS, expMid: 0, fL: 0, fS: 0, holdH: 0.25, sig1s: 0.5, L: 'extended', S: 'lighter' });
  assert.equal(q.side, 'buy');
  assert.ok(q.px < vL.ask);
  assert.ok(lnBp(vS.vsell, q.px) >= q.need - 0.02);
  const tt = evTT({ vL, vS, expMid: 0, fL: 0, fS: 0, holdH: 0.25, sig1s: 0.5, L: 'extended', S: 'lighter' });
  assert.ok(tt.ev > 0 && tt.ev < 30);
  const t2 = evTT({ vL, vS, expMid: 0, fL: 10, fS: 0, holdH: 1, sig1s: 0.5, L: 'extended', S: 'lighter' }); // long pays 10 bp/h
  assert.ok(Math.abs(tt.ev - t2.ev - 10) < 1e-9);
});

// synthetic two venue market: B carries a persistent +20bp premium plus noise; a spike then reverts
function fakeMarket() {
  const st = { A: V(100), B: V(100.2), fund: {} };
  return {
    st,
    view: (v, c) => (v === 'extended' ? { ...st.A } : st.B && { ...st.B }),
    lag: () => 10,
    funding: () => 0,
    offHours: () => false,
  };
}
const fastP = { ...P, warm_samples: 120, ar_min: 30, ar_sample_ms: 2000, mu_half_life_s: 600, var_half_life_s: 600, persist_ms: 0, reentry_cooldown_s: 0, max_half_life_s: 600, z_enter: 2, min_edge_bps: 1, z_max: 1e9 };

function warm(eng, mk, T0, n) {
  let s = 3;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32 - 0.5);
  let x = 0, T = T0;
  for (let i = 0; i < n; i++) {
    x = 0.8 * x + rnd() * 2;
    mk.st.B = V(100 * Math.exp((20 + x) / 1e4));
    T += 1000; eng.sample(T); eng.step(T);
  }
  return T;
}

test('engine TT: a deviation from the fair offset enters, reverts, and books a positive trade', () => {
  const mk = fakeMarket(), trades = [];
  const eng = createEngine({ market: mk, p: { ...fastP, z_enter: 3 }, onTrade: (t) => trades.push(t) });
  eng.addPair('ETH', 'extended', 'lighter');
  let T = warm(eng, mk, 0, 400);
  const sizeOK = eng.census()[0];
  assert.ok(Math.abs(sizeOK.mu - 20) < 3, `mu ${sizeOK.mu}`);     // the persistent premium is the offset, not an edge
  assert.equal(trades.length, 0);
  mk.st.B = V(100 * Math.exp(70 / 1e4));                            // +50bp over the offset
  for (let i = 0; i < 10; i++) { T += 100; eng.step(T); }
  mk.st.B = V(100 * Math.exp(20 / 1e4));                            // back to the offset
  for (let i = 0; i < 30; i++) { T += 100; eng.step(T); }
  const tt = trades.filter((t) => t.mode === 'TT');
  assert.equal(tt.length, 1, JSON.stringify(trades));
  assert.ok(tt[0].pnl_bp > 20, `pnl ${tt[0].pnl_bp}`);
  assert.equal(tt[0].L, 'extended'); assert.equal(tt[0].S, 'lighter');
});

test('engine MT: a quote at the touch never fills; it fills only when the book trades through it, then hedges', () => {
  const mk = fakeMarket(), trades = [];
  const eng = createEngine({ market: mk, p: fastP, onTrade: (t) => trades.push(t) });
  eng.addPair('ETH', 'extended', 'lighter');
  let T = warm(eng, mk, 0, 400);
  mk.st.B = V(100 * Math.exp(60 / 1e4));
  for (let i = 0; i < 10; i++) { T += 100; eng.step(T); }
  const q = [...eng.positions.values()].find((x) => x.mode === 'MT' && x.state === 'quoting');
  assert.ok(q, 'an MT quote rests');
  const px = q.qs[0].px;
  assert.equal(q.maker, 'extended');
  mk.st.A = { ...V(100), ask: px, vbuy: px };                        // ask exactly at our bid: no fill
  T += 100; eng.step(T);
  assert.equal(eng.positions.get(q.id).state, 'quoting');
  mk.st.A = { ...V(px), ask: px - 0.01, bid: px - 0.03, vbuy: px - 0.01, vsell: px - 0.03, mid: px - 0.02 }; // through
  T += 100; eng.step(T);
  assert.equal(eng.positions.get(q.id).state, 'hedging');
  for (let i = 0; i < 10; i++) { T += 100; eng.step(T); }
  assert.equal(q.legs.L.in, px);                                     // maker leg at our own price, not the touch
  assert.ok(q.legs.S.in != null, 'hedge filled after the taker latency');
  assert.ok(q.legs.S.tIn - q.legs.L.tIn >= 700);                     // lighter taker latency
});

test('engine MT: a hedge past the cap misses, and a dark hedge venue does not fill and the maker leg is unwound as an orphan', () => {
  const mk = fakeMarket(), trades = [];
  const eng = createEngine({ market: mk, p: fastP, onTrade: (t) => trades.push(t) });
  eng.addPair('ETH', 'extended', 'lighter');
  let T = warm(eng, mk, 0, 400);
  mk.st.B = V(100 * Math.exp(60 / 1e4));
  for (let i = 0; i < 10; i++) { T += 100; eng.step(T); }
  const q = [...eng.positions.values()].find((x) => x.mode === 'MT');
  const px = q.qs[0].px;
  mk.st.A = { ...V(px), ask: px - 0.01, vbuy: px - 0.01 };
  T += 100; eng.step(T);                                             // filled, hedge sent at the B VWAP seen now
  mk.st.B = V(100 * Math.exp(-20 / 1e4));                           // B collapses 80bp inside the hedge latency
  T += 100; eng.step(T);
  mk.st.B = null;                                                    // then the hedge venue goes dark: every retry misses
  for (let i = 0; i < 60; i++) { T += 100; eng.step(T); }
  const o = trades.find((t) => t.mode === 'MT');
  assert.ok(o, 'trade recorded');
  assert.equal(o.reason, 'orphan');
  assert.ok(eng.counters.hedgeMiss >= 1);
});

test('stats: gate needs n >= 30, mean > 0, bootstrap >= 0.9 and both halves positive', () => {
  const mk = (bp, i) => ({ mode: 'MT', L: 'extended', S: 'lighter', cls: 'crypto', pnl_bp: bp, pnl_usd: bp / 100, t_close: i, hold_s: 60, reason: 'revert' });
  const good = Array.from({ length: 40 }, (_, i) => mk(3 + (i % 3), i));
  assert.equal(summarize(good)[0].verdict, 'candidate');
  const few = good.slice(0, 10);
  assert.equal(summarize(few)[0].verdict, 'collect');
  const decay = Array.from({ length: 40 }, (_, i) => mk(i < 20 ? 8 : -2, i));
  assert.equal(summarize(decay)[0].verdict, 'reject');
  assert.ok(bootP([1, 2, 3]) === 1);
});

// spike helper: warm, then a +50bp jump over the offset held for 1 s, then back
function spike(eng, mk, T) {
  mk.st.B = V(100 * Math.exp(70 / 1e4));
  for (let i = 0; i < 10; i++) { T += 100; eng.step(T); eng.sample(T); }
  mk.st.B = V(100 * Math.exp(20 / 1e4));
  for (let i = 0; i < 30; i++) { T += 100; eng.step(T); }
  return T;
}

test('engine z_max: a gap far beyond the noise is treated as a broken quote, not an entry', () => {
  const mk = fakeMarket(), trades = [];
  const eng = createEngine({ market: mk, p: { ...fastP, z_enter: 3, z_max: 12 }, onTrade: (t) => trades.push(t) });
  eng.addPair('ETH', 'extended', 'lighter');
  spike(eng, mk, warm(eng, mk, 0, 400));
  assert.equal(trades.length, 0, JSON.stringify(trades));
  assert.ok(eng.census()[0].z_far > 0);
});

test('engine spot: a spot venue is never the short leg; that direction is blocked and counted', () => {
  // B (lighter here) is the spot venue: B rich vs A means short B, which spot cannot do
  const mk = { ...fakeMarket(), kind: (v) => (v === 'lighter' ? 'spot' : 'perp') };
  const trades = [];
  const eng = createEngine({ market: mk, p: { ...fastP, z_enter: 3 }, onTrade: (t) => trades.push(t) });
  eng.addPair('ETH', 'extended', 'lighter', 'basis', { noShort: ['lighter'] });
  spike(eng, mk, warm(eng, mk, 0, 400));
  assert.equal(trades.length, 0, JSON.stringify(trades));
  assert.ok(eng.census()[0].blocked > 0);
});

test('engine track: a KRW tracking pair is census only and never trades', () => {
  const mk = { ...fakeMarket(), kind: (v) => (v === 'lighter' ? 'track' : 'perp') };
  const trades = [];
  const eng = createEngine({ market: mk, p: { ...fastP, z_enter: 3 }, onTrade: (t) => trades.push(t) });
  eng.addPair('ETH', 'extended', 'lighter', 'krw', { track: true });
  spike(eng, mk, warm(eng, mk, 0, 400));
  const c = eng.census()[0];
  assert.equal(trades.length, 0);
  assert.equal(c.track, true);
  assert.ok(c.ready > 0 && Math.abs(c.mu - 20) < 3, `mu ${c.mu}`);   // the premium is measured
});

test('engine opportunities: a spike that clears every cost is logged once as an episode with length, peak and depth; quiet noise logs none', () => {
  const mk = fakeMarket(), opps = [];
  const eng = createEngine({ market: mk, p: { ...fastP, z_enter: 3 }, onOpp: (o) => opps.push(o) });
  eng.addPair('ETH', 'extended', 'lighter');
  let T = warm(eng, mk, 0, 400);
  assert.equal(opps.filter((o) => o.kind === 'TT').length, 0, JSON.stringify(opps.slice(0, 3)));
  mk.st.B = V(100 * Math.exp(70 / 1e4));
  for (let i = 0; i < 5; i++) { T += 1000; eng.sample(T); eng.step(T); }
  const live = eng.live(T);
  assert.ok(live.open.some((o) => o.kind === 'TT' && o.peak_bp > 0), JSON.stringify(live.open));
  assert.ok(live.near[0].ev > 0);
  mk.st.B = V(100 * Math.exp(20 / 1e4));
  for (let i = 0; i < 5; i++) { T += 1000; eng.sample(T); eng.step(T); }
  const tt = opps.filter((o) => o.kind === 'TT');
  assert.equal(tt.length, 1, JSON.stringify(opps));
  assert.ok(tt[0].dur_s >= 4 && tt[0].peak_bp > 0 && tt[0].mean_bp > 0 && tt[0].depth_usd > 0 && tt[0].L && tt[0].S, JSON.stringify(tt[0]));
  const c = eng.census()[0];
  assert.ok(c.opp_n >= 1 && c.opp_s >= 4 && c.opp_best > 0);
});

test('engine opportunities: a book dropping out closes the open episode at once', () => {
  const mk = fakeMarket(), opps = [];
  const eng = createEngine({ market: mk, p: { ...fastP, z_enter: 3 }, onOpp: (o) => opps.push(o) });
  eng.addPair('ETH', 'extended', 'lighter');
  let T = warm(eng, mk, 0, 400);
  mk.st.B = V(100 * Math.exp(70 / 1e4));
  for (let i = 0; i < 3; i++) { T += 1000; eng.sample(T); }
  mk.st.B = null;
  T += 1000; eng.sample(T);
  assert.equal(opps.filter((o) => o.kind === 'TT').length, 1);
  assert.equal(eng.live(T).open.length, 0);
});

// ---- carry qualification (lib/fcarb/qualify.mjs)
import { QP, stress, indexPolls, judge, forward, windowStats, keyOf, costBp } from '../lib/fcarb/qualify.mjs';
const mkPolls = (hours, rowsAt) => { const out = []; for (let i = 1; i <= hours * 6; i++) { const t = i * 600_000; out.push({ t, rows: rowsAt(t, i) }); } return out; };

test('qualify stress: positive funding is never credited, and leverage decides whether the leg survives the shock', () => {
  const a = stress({ notional: 1000, leverage: 2, maintBps: 50, costBps: 20, shockPct: 20 });
  assert.ok(a.ok); assert.ok(Math.abs(a.buffer - (500 - 2 - 200 - 6)) < 1e-9);
  const withFund = stress({ notional: 1000, leverage: 2, maintBps: 50, costBps: 20, shockPct: 20, fundingBps: 500 });
  assert.equal(withFund.buffer, a.buffer);
  const paid = stress({ notional: 1000, leverage: 2, maintBps: 50, costBps: 20, shockPct: 20, fundingBps: -100 });
  assert.ok(paid.buffer < a.buffer);
  const hot = stress({ notional: 1000, leverage: 10, maintBps: 50, costBps: 20, shockPct: 20 });
  assert.equal(hot.ok, false); assert.ok(hot.liq_move_pct < 10 && hot.liq_move_pct > 9);
  assert.throws(() => stress({ notional: 0, leverage: 2, maintBps: 50, costBps: 0, shockPct: 20 }));
});

test('qualify judge: incomplete history, a rate over the cap, thin net and a failed stress each block; a steady payer passes', () => {
  const K = (c) => keyOf(c, 'perp_perp', 'hyperliquid', 'bybit');
  const polls = mkPolls(24, (t, i) => [
    ['GOOD', 'perp_perp', 'hyperliquid', 'bybit', 2],
    ...(i % 2 ? [['GAPPY', 'perp_perp', 'hyperliquid', 'bybit', 5]] : []),
    ['SPIKE', 'perp_perp', 'hyperliquid', 'bybit', i === 50 ? 40 : 2],
    ['THIN', 'perp_perp', 'hyperliquid', 'bybit', 0.8],
  ]);
  const idx = indexPolls(polls), t = polls.at(-1).t;
  const g = judge(idx, K('GOOD'), t);
  assert.equal(g.verdict, 'QUALIFIED'); assert.ok(Math.abs(g.fund_bp - 48) < 1e-6); assert.ok(Math.abs(g.net_bp - (48 - costBp('hyperliquid', 'bybit'))) < 1e-6);
  assert.equal(judge(idx, K('GAPPY'), t).verdict, 'INCOMPLETE');
  assert.equal(judge(idx, K('SPIKE'), t).verdict, 'RATE_CAP');
  assert.equal(judge(idx, K('THIN'), t).verdict, 'NET');
  assert.equal(judge(idx, K('GOOD'), t, { ...QP, leverage: 10 }).verdict, 'STRESS');
  assert.equal(judge(idx, K('NOPE'), t), null);
});

test('qualify forward: a pair is scored only on the window after the decision, and a pair that vanishes is credited 0', () => {
  const D = 24 * 6;
  const polls = mkPolls(72, (t, i) => [
    ['HOLD', 'perp_perp', 'hyperliquid', 'bybit', 2],
    ...(i <= D ? [['FADE', 'perp_perp', 'hyperliquid', 'bybit', 3]] : []),
    ...(i > D ? [['LATE', 'perp_perp', 'hyperliquid', 'bybit', 9]] : []),
  ]);
  const fw = forward(polls);
  const f0 = fw.folds[0];
  const row = (c) => f0.rows.find((x) => x.key.startsWith(`${c}|`));
  assert.ok(Math.abs(row('HOLD').fwd_net_bp - (48 - costBp('hyperliquid', 'bybit'))) < 1e-6);
  assert.equal(row('FADE').fwd_fund_bp, 0); assert.equal(row('FADE').fwd_coverage, 0); assert.ok(row('FADE').fwd_net_bp < 0);
  assert.equal(row('LATE'), undefined);              // not listed before the decision, so never picked at it
  assert.equal(fw.folds.length, 1); assert.equal(fw.overlapping, false);   // 72h of polls starting at +10m: only one decision has a full window on both sides
  const w = windowStats(indexPolls(polls), keyOf('HOLD', 'perp_perp', 'hyperliquid', 'bybit'), polls[0].t, polls[6].t);
  assert.equal(w.n, 6);                               // (t0, t1]: the poll at t0 is not counted
});
