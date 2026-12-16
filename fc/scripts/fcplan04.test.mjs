// fc-plan 04 (owner 2026-11-22 승인): cost assumptions, dropped cells, measurement family, venue rotation, 2 stage promotion.
// Fixtures only, no exchange calls, no live files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.FCOPP_KEYCHAIN = '0';
process.env.FCOPP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fcplan04-test-'));

const C = await import('../lib/fcscalp/costs.mjs');
const O = await import('../lib/fcopp/orders.mjs');
const { measureVenueOrder, MEASURE_TARGET } = await import('../lib/fcscalp/explore.mjs');
const { stageOf, PROMOTION, ENOUGH_CLUSTERS } = await import('../lib/fcjournal/verdict.mjs');

test('costs: approved conservative values until a venue is measured', () => {
  assert.deepEqual({ ...C.ROUND_TRIP_BPS }, { hyperliquid: 22.1, lighter: 18.7, extended: 18.1, binance: 23.1, bybit: 24.1 });
  assert.equal(C.roundTripBps('lighter', null).bps, 18.7);
  assert.equal(C.roundTripBps('pacifica', null), null);
  const m = { rows: { lighter: { status: '실측', measured_rt: 5.77, trips: 22 }, hyperliquid: { status: '표본 부족', measured_rt: 18.48, trips: 9 } } };
  assert.equal(C.roundTripBps('lighter', m).bps, 5.77);
  assert.equal(C.roundTripBps('hyperliquid', m).bps, 22.1);
});

test('costs: stale or missing measured file falls back to conservative', () => {
  const f = path.join(process.env.FCOPP_DIR, 'cm.json');
  const now = Date.parse('2026-11-22T00:00:00Z');
  fs.writeFileSync(f, JSON.stringify({ at: '2026-11-10T00:00:00Z', rows: { lighter: { status: '실측', measured_rt: 5 } } }));
  assert.equal(C.readMeasured(f, now), null);
  fs.writeFileSync(f, JSON.stringify({ at: '2026-11-21T00:00:00Z', rows: {} }));
  assert.ok(C.readMeasured(f, now));
  assert.equal(C.readMeasured(path.join(process.env.FCOPP_DIR, 'none.json'), now), null);
});

test('orders: dropped cells are out of the order route, extra drop_cells honored', () => {
  assert.equal(O.DROP_CELLS.length, 3);
  assert.match(O.cellStop('lighter', 'scalp K mom L6 z2.5 X4h long', null), /탈락 칸/);
  assert.match(O.cellStop('hyperliquid', { id: 'scalp K rev L30 z2.5 X4h long' }, null), /탈락 칸/);
  assert.equal(O.cellStop('extended', 'scalp K mom L6 z2.5 X4h long', null), null);
  assert.match(O.cellStop('extended', 'x', { allow: [], drop_cells: ['extended|x'] }), /탈락 칸/);
});

test('orders: scalp_measure is a known family and obeys the allowlist', () => {
  assert.ok(O.FAMILIES.scalp_measure);
  const cfg = { allow: ['points', 'scalp_measure'] };
  assert.equal(O.familyStop('scalp_measure', cfg), null);
  assert.equal(O.familyStop('points', cfg), null);
  for (const f of ['scalp_explore', 'scalp_gate', 'dir', 'dir2', 'price_gap', 'funding_carry', 'spot_perp']) assert.ok(O.familyStop(f, cfg), f);
});

test('measure: fewest measured closes first, venues at target drop out', () => {
  const vs = [{ v: 'hyperliquid' }, { v: 'lighter' }, { v: 'extended' }];
  const rows = [
    ...Array.from({ length: MEASURE_TARGET }, () => ({ kind: 'close', venue: 'lighter' })),
    { kind: 'close' }, { kind: 'close' }, { kind: 'open', venue: 'extended' }, { kind: 'close', venue: 'extended' },
  ];
  assert.deepEqual(measureVenueOrder(vs, rows).map((x) => x.v), ['extended', 'hyperliquid']);
  assert.deepEqual(measureVenueOrder(vs, []).map((x) => x.v), ['hyperliquid', 'lighter', 'extended']);
});

test('promotion: BH observe, Bonferroni size, under 20 clusters nothing', () => {
  assert.deepEqual({ ...PROMOTION }, { observe: 'B', size: 'A' });
  assert.equal(stageOf({ A: true, B: true }, { clusters: ENOUGH_CLUSTERS }), 'size');
  assert.equal(stageOf({ A: false, B: true }, { clusters: 25 }), 'observe');
  assert.equal(stageOf({ A: false, B: false }, { clusters: 25 }), null);
  assert.equal(stageOf({ A: true, B: true }, { clusters: 19 }), null);
});

test('measure size: per venue equity, floor $22, grows with equity, capped, thin venue skipped', async () => {
  const { measureUsdFor, MEASURE_SIZE } = await import('../lib/fcscalp/explore.mjs');
  const caps = { usd: 22 };
  assert.deepEqual({ ...MEASURE_SIZE }, { frac: 0.25, max_usd: 100, max_share: 0.6 });
  assert.equal(measureUsdFor(caps, 42.08, 10).usd, 22);     // pacifica: 25% is $10.5, floor $22 (52% of equity)
  assert.equal(measureUsdFor(caps, 94.16, 0).usd, 23);      // lighter
  assert.equal(measureUsdFor(caps, 114.26, 20).usd, 28);    // binance (min $20 x 1.1 = $22)
  assert.equal(measureUsdFor(caps, 200, 0).usd, 50);        // grows with equity
  assert.equal(measureUsdFor(caps, 1000, 0).usd, 100);      // ceiling
  assert.equal(measureUsdFor(caps, 30, 0).usd, null);       // $22 would be 73% of $30
  assert.equal(measureUsdFor(caps, null, 0).usd, 22);       // unknown equity keeps the floor
  assert.equal(measureUsdFor({ usd: 22, max_usd: 40 }, 1000, 0).usd, 40);
  assert.equal(measureUsdFor({ usd: 11 }, 40, 20).usd, 22); // venue minimum raises the floor
});

test('measure room: per venue, a busy venue does not block the others (owner 2026-11-23)', async () => {
  const { measureRoom } = await import('../lib/fcscalp/explore.mjs');
  const pac = { open: { NEAR: { fam: 'scalp', measure: true }, AAVE: { fam: 'scalp', measure: true } } };
  const lig = { open: {} };
  assert.equal(measureRoom([pac, lig], lig), true);                                   // Pacifica full, Lighter free
  assert.equal(measureRoom([pac, lig], pac), false);                                  // Pacifica itself full
  assert.equal(measureRoom([lig], { open: { ETH: { fam: 'scalp', measure: true } } }), false);   // default 1 per venue
  assert.equal(measureRoom([lig], { open: { ETH: { fam: 'scalp', measure: true } } }, { venue_open: 2 }), true);
  assert.equal(measureRoom([{ open: { SOL: { fam: 'scalp' } } }, lig], lig), false);  // a gate scalp position open anywhere
  assert.equal(measureRoom([{ open: { BTC: { fam: 'dir' } } }], lig), true);          // other families do not count
});

test('evidence slot: a proven venue gets one more measurement slot, the room cap still bounds its notional (owner 2026-11-23)', async () => {
  const { measureRoom, venueSlots, ladderPlan, marginLev, MARGIN } = await import('../lib/fcscalp/explore.mjs');
  const caps = { venue_open: 2 };
  assert.equal(venueSlots(caps, { n: 10, avg_bps: 48.4 }), 3);           // Extended 11-23
  assert.equal(venueSlots(caps, { n: 9, avg_bps: 48.4 }), 2);            // not enough closes
  assert.equal(venueSlots(caps, { n: 15, avg_bps: -9.1 }), 2);           // HL 11-23, negative
  assert.equal(venueSlots(caps, { n: 40, avg_bps: 12 }, 'last 20 avg -3bp'), 2);   // stepped down
  const two = { open: { ETH: { fam: 'scalp', measure: true }, SOL: { fam: 'scalp', measure: true } } };
  assert.equal(measureRoom([two], two, caps), false);
  assert.equal(measureRoom([two], two, caps, 3), true);
  assert.equal(measureRoom([two], { open: { ...two.open, BTC: { fam: 'scalp', measure: true } } }, caps, 3), false);
  // the size per trade stays the 2 slot size; 3 slots together stay under 1.5 x venue_x x equity
  const rows = Array.from({ length: 10 }, (_, i) => ({ kind: 'close', venue: 'extended', at: i, bps: 48, pnl_usd: 0.5 }));
  const p = ladderPlan({ rows, venues: [{ v: 'extended', eq: 102, min: 0 }, { v: 'lighter', eq: 94, min: 0 }], caps });
  assert.equal(p.by.extended.slots, 3);
  assert.equal(p.by.lighter.slots, 2);
  assert.equal(p.by.extended.usd, marginLev({ st: { n: 10, avg_bps: 48 }, eq: 102, total: 196, slots: 2 }).usd);
  assert.ok(p.by.extended.slots * p.by.extended.usd <= 1.5 * MARGIN.venue_x * 102);
});

test('measure day cap: day_n 0 = no count cap, the daily loss stop stays (owner 2026-11-23)', async () => {
  const { exploreLiveKind } = await import('../lib/fcscalp/explore.mjs');
  const now = Date.parse('2026-11-23T05:00:00Z');
  const opens = Array.from({ length: 9 }, (_, i) => ({ measure: true, kind: 'open', at: now - i * 60_000 }));
  const proof = { proven: false, n_ev: 5, need: 20 };
  assert.equal(exploreLiveKind({ proof, measure: { on: true, caps: { day_n: 0 } }, rows: opens, now }).kind, 'measure');
  assert.equal(exploreLiveKind({ proof, measure: { on: true, caps: { day_n: 4 } }, rows: opens, now }).kind, null);
  const loss = [...opens, { measure: true, kind: 'close', at: now, pnl_usd: -2.1 }];
  assert.equal(exploreLiveKind({ proof, measure: { on: true, caps: { day_n: 0, day_loss_usd: 2 } }, rows: loss, now }).kind, null);
});

test('ladder: stages from real closes, demotion, sizing cap, route keep, day loss', async () => {
  const E = await import('../lib/fcscalp/explore.mjs');
  const mk = (venue, n, bps, usd = 0.01) => Array.from({ length: n }, (_, i) => ({ kind: 'close', venue, at: i + 1, net_bps: bps, pnl_usd: usd }));
  // 29 closes = stage 0, 30 positive = stage 1, 60 at +12bp = stage 2, 120 at +12bp = stage 3, 60 at +5bp = stage 1
  assert.equal(E.ladderStage(E.ladderStats(mk('lighter', 29, 5), 'lighter'), 100).stage, 0);
  assert.equal(E.ladderStage(E.ladderStats(mk('lighter', 30, 5), 'lighter'), 100).stage, 1);
  assert.equal(E.ladderStage(E.ladderStats(mk('lighter', 60, 12), 'lighter'), 100).stage, 2);
  assert.equal(E.ladderStage(E.ladderStats(mk('lighter', 120, 12), 'lighter'), 100).stage, 3);
  assert.equal(E.ladderStage(E.ladderStats(mk('lighter', 60, 5), 'lighter'), 100).stage, 1);
  // other venues' closes do not count
  assert.equal(E.ladderStats([...mk('binance', 50, 9), ...mk('lighter', 3, 1)], 'lighter').n, 3);
  // last 20 negative = one stage down
  const down = [...mk('lighter', 50, 30), ...mk('lighter', 20, -5).map((r) => ({ ...r, at: r.at + 100 }))];
  const g = E.ladderStage(E.ladderStats(down, 'lighter'), 1000);
  assert.equal(g.earned, 2); assert.equal(g.stage, 1); assert.match(g.down, /last 20/);
  // drawdown above 8% of venue equity = one stage down
  const dd = [...mk('lighter', 30, 5, 1), { kind: 'close', venue: 'lighter', at: 99, net_bps: 5, pnl_usd: -20 }];
  assert.equal(E.ladderStage(E.ladderStats(dd, 'lighter'), 100).stage, 0);
  // plan: stage 1 lighter gets 10% of total (500) = 50, capped by 3 x venue eq; stage 0 binance keeps the equity size
  const caps = { usd: 22, frac: 0.25, max_usd: 100, max_share: 0.6, day_loss_usd: 2 };
  const p = E.ladderPlan({ rows: mk('lighter', 30, 5), venues: [{ v: 'lighter', eq: 100 }, { v: 'binance', eq: 400, min: 20 }], caps, M: { on: false } });
  assert.equal(p.by.lighter.stage, 1); assert.equal(p.by.lighter.usd, 50);
  assert.equal(p.by.binance.stage, 0); assert.equal(p.by.binance.usd, 100);
  assert.equal(p.day_loss_usd, 10); assert.equal(p.top, 1);
  const thin = E.ladderPlan({ rows: mk('lighter', 30, 5), venues: [{ v: 'lighter', eq: 10 }, { v: 'binance', eq: 990 }], caps, M: { on: false } });
  assert.equal(thin.by.lighter.usd, null); // floor 22 > 0.6 x 10: too thin, ladder never forces size
  const p0 = E.ladderPlan({ rows: [], venues: [{ v: 'lighter', eq: 100 }], caps, M: { on: false } });
  assert.equal(p0.day_loss_usd, 2);
  // route: a staged venue stays past the target and goes first
  const v = [{ v: 'lighter' }, { v: 'binance' }, { v: 'pacifica' }];
  const rows = [...mk('lighter', 25, 5), ...mk('binance', 3, 5)];
  assert.deepEqual(E.measureVenueOrder(v, rows).map((x) => x.v), ['pacifica', 'binance']);
  assert.deepEqual(E.measureVenueOrder(v, rows, 20, { lighter: 1 }).map((x) => x.v), ['lighter', 'pacifica', 'binance']);
  // goal path ruler
  const gp = E.goalPath(538.71, E.GOAL.start_at);
  assert.equal(gp.path_usd, 538.71); assert.equal(gp.ratio, 1); assert.equal(gp.days_left, 17);
  assert.ok(gp.day_rate_pct > 13 && gp.day_rate_pct < 15);
  assert.equal(E.goalPath(5000, E.GOAL.end_at).path_usd, 5000);
  // owner 2026-11-24: a withdrawal after the start is not a trading loss; flows before the start are ignored
  const flows = [{ venue: 'binance', dir: 'in', usd: 114.36, at: '2026-11-20T12:55:00Z' }, { venue: 'binance', dir: 'out', usd: 115.02, at: '2026-11-24T12:15:00Z' }];
  const w = E.goalPath(423.69, E.GOAL.start_at + 86400_000 * 2, E.GOAL, flows);
  assert.equal(w.net_flow_usd, -115.02); assert.equal(w.trade_total_usd, 538.71); assert.equal(w.total_usd, 423.69);
  assert.equal(E.goalPath(423.69, Date.parse('2026-11-24T12:00:00Z'), E.GOAL, flows).net_flow_usd, 0);   // not yet withdrawn
});

test('margin mode: $30 margin x situational leverage (owner 2026-11-23, $30 2026-11-24)', async () => {
  const E = await import('../lib/fcscalp/explore.mjs');
  // margin-7 (owner 2026-12-03): live margin floor $60, lev_max 10; the leverage caps below are checked on the margin-5 shape
  assert.equal(E.MARGIN.margin_usd, 60); assert.equal(E.MARGIN.lev_max, 10);
  const M = { ...E.MARGIN, margin_usd: 50, grow_ref: 538.71, lev_max: 10, new_lev: 3 };
  // these leverage checks hold the margin-3 numbers ($30, linear growth) so the leverage caps read the same; margin-4
  // growth is tested in fcscalp.test.mjs
  const M3 = { ...M, margin_usd: 30, grow_pow: 1, max_share: 0 };
  const M20 = { ...M3, grow_ref: 0 };
  // thin evidence: positive -> new_lev 3, non positive -> 1
  assert.equal(E.marginLev({ st: { n: 5, avg_bps: 20 }, eq: 1000, total: 5000, M: M20 }).lev, 3);
  assert.equal(E.marginLev({ st: { n: 5, avg_bps: -3 }, eq: 1000, total: 5000, M: M20 }).lev, 1);
  assert.equal(E.marginLev({ st: {}, eq: 1000, total: 5000, M: M20 }).lev, 3);
  // enough evidence: positive -> lev_max, negative or stepped down -> 1
  assert.equal(E.marginLev({ st: { n: 30, avg_bps: 20 }, eq: 1000, total: 5000, M: M20 }).lev, 10);
  assert.equal(E.marginLev({ st: { n: 30, avg_bps: -1 }, eq: 1000, total: 5000, M: M20 }).lev, 1);
  assert.equal(E.marginLev({ st: { n: 30, avg_bps: 20 }, down: 'last 20 negative', eq: 1000, total: 5000, M: M20 }).lev, 1);
  // risk cap: 1% of 542 = 5.42 at a 600bp stop on $30.18 margin -> floor(5.42 / 1.81) = 2
  assert.equal(E.marginLev({ st: { n: 30, avg_bps: 20 }, eq: 1000, total: 542, stop_bps: 600, M: M3, SB: { on: false } }).lev, 2);   // the 1% cap itself; sb-1 is tested in fcscalp.test.mjs
  assert.match(E.marginLev({ st: { n: 30, avg_bps: 20 }, eq: 1000, total: 542, stop_bps: 600, M: M3 }).why, /risk cap/);
  // room cap: 3 x 92 / 2 slots / 30.18 = 4
  const r = E.marginLev({ st: { n: 11, avg_bps: 28 }, eq: 92, total: 542, slots: 2, M: M3 });
  assert.equal(r.lev, 4); assert.equal(r.usd, 4 * 30.18); assert.match(r.why, /venue room/); // margin at $542 = $30.18 (cent steps, owner 2026-11-24)
  // never below 1
  assert.equal(E.marginLev({ st: { n: 30, avg_bps: 20 }, eq: 1, total: 542, stop_bps: 5000, M: M3 }).lev, 1);
  // plan: notional = margin x lev, venue min floor, day loss = base x top lev
  const mk = (venue, n, bps) => Array.from({ length: n }, (_, i) => ({ kind: 'close', venue, at: i + 1, net_bps: bps, pnl_usd: 0.01 }));
  const caps = { usd: 22, frac: 0.25, max_usd: 100, max_share: 0.6, day_loss_usd: 2, venue_open: 2 };
  const p = E.ladderPlan({ rows: [...mk('lighter', 11, 28), ...mk('hyperliquid', 13, -0.35)], venues: [{ v: 'lighter', eq: 92 }, { v: 'hyperliquid', eq: 80, min: 10 }, { v: 'pacifica', eq: 88, min: 10 }], caps, M: M20 });
  assert.equal(p.by.lighter.lev, 4); assert.equal(p.by.lighter.usd, 120);
  assert.equal(p.by.hyperliquid.lev, 1); assert.equal(p.by.hyperliquid.usd, 30);
  assert.equal(p.by.pacifica.lev, 3); assert.equal(p.by.pacifica.usd, 90);
  assert.equal(p.lev_top, 4); assert.equal(p.day_loss_usd, 12); // 2 x 4 x (30 / day_ref 20)
  // exploreLim carries lev_x only above 1
  assert.equal(E.exploreLim({}, E.EXPLORE, 60, 3).lev_x, 3);
  assert.equal('lev_x' in E.exploreLim({}, E.EXPLORE, 60), false);
});

test('margin mode: unknown equity means 1x, never uncapped', async () => {
  const E = await import('../lib/fcscalp/explore.mjs');
  assert.equal(E.marginLev({ st: { n: 30, avg_bps: 20 }, eq: null, total: 500 }).lev, 1);
  assert.equal(E.marginLev({ st: { n: 30, avg_bps: 20 }, eq: 100, total: 0 }).lev, 1);
});

test('margin mode: the pick never exceeds the venue leverage setting', async () => {
  const E = await import('../lib/fcscalp/explore.mjs');
  const M20 = { ...E.MARGIN, margin_usd: 30, grow_ref: 0, lev_max: 10, new_lev: 3, down_share: false };
  const r = E.marginLev({ st: { n: 30, avg_bps: 20 }, eq: 1000, total: 5000, M: M20, set_lev: 5 });
  assert.equal(r.lev, 5); assert.equal(r.usd, 150); assert.match(r.why, /venue setting 5x/); assert.equal(r.caps.setting, 5);
  assert.equal(E.marginLev({ st: { n: 30, avg_bps: 20 }, eq: 1000, total: 5000, M: M20, set_lev: 1 }).lev, 1);
  assert.equal(E.marginLev({ st: { n: 30, avg_bps: 20 }, eq: 1000, total: 5000, M: M20, set_lev: 15.02 }).lev, 10);
  assert.equal(E.marginLev({ st: { n: 30, avg_bps: 20 }, eq: 1000, total: 5000, M: M20, set_lev: null }).lev, 10);
});

test('measure route goes best live record first (family on venue, else venue), order only', async () => {
  const E = await import('../lib/fcscalp/explore.mjs');
  const c = (venue, vid, net_bps) => ({ kind: 'close', venue, vid, net_bps });
  const rows = [
    c('hyperliquid', 'scalp E rev L6 z4 X4h none', -80), c('hyperliquid', 'scalp E rev L6 z4 X4h none', -60), c('hyperliquid', 'scalp E rev L6 z3 X2h none', -70),
    c('bybit', 'scalp E rev L6 z4 X4h none', 60), c('bybit', 'scalp E rev L6 z4 X4h none', 70), c('bybit', 'scalp E rev L3 z4 X2h none', 65),
    c('lighter', 'scalp K rev L30 X4h', -50), c('lighter', 'scalp K rev L30 X4h', -40), c('lighter', 'scalp K rev L30 X4h', -30),
    { kind: 'close', mode: 'dry', venue: 'extended', vid: 'scalp E rev L6 z4 X4h none', net_bps: -999 },
  ];
  const venues = { hyperliquid: { all_mean_bps: 10 }, lighter: { all_mean_bps: 15 }, extended: { all_mean_bps: 34 }, pacifica: { all_mean_bps: -55 } };
  const perf = E.venuePerf(rows, 'scalp E rev L6 z3 X2h none hold', venues, 3);
  // E record (n3) overrides the venue mean on HL and Bybit; Lighter keeps its venue mean (its 3 closes are K); dry ignored
  assert.deepEqual(perf, { hyperliquid: -70, lighter: 15, extended: 34, pacifica: -55, bybit: 65 });
  const vs = ['hyperliquid', 'lighter', 'extended', 'pacifica', 'bybit', 'binance'].map((v) => ({ v, cost: 1 }));
  assert.deepEqual(E.measureVenueOrder(vs, [], 20, {}, perf).map((x) => x.v), ['bybit', 'extended', 'lighter', 'binance', 'pacifica', 'hyperliquid']);
  // without perf the old rotation (fewest measured closes, then given order) is unchanged
  assert.deepEqual(E.measureVenueOrder(vs, []).map((x) => x.v), vs.map((x) => x.v));
  // a staged venue still goes first
  assert.deepEqual(E.measureVenueOrder(vs, [], 20, { hyperliquid: 1 }, perf)[0].v, 'hyperliquid');
  assert.equal(E.venuePerf(rows, 'scalp K rev L30 X4h', venues).lighter, -40);
});
