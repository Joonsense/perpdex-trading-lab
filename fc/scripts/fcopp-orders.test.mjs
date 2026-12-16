// fc-plan stage 3: order allowlist, points engine (separate ledger, fund side, fee split, cost metrics). Fixtures only, no HL calls.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.FCOPP_KEYCHAIN = '0';
process.env.FCOPP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fcopp-orders-test-'));

const O = await import('../lib/fcopp/orders.mjs');
const P = await import('../lib/fcopp/points.mjs');
const F = await import('../lib/fcreal/fills.mjs');
const { moneyView } = await import('../lib/fcopp/money.mjs');

const tmp = (name, body) => { const file = path.join(process.env.FCOPP_DIR, name); if (body != null) fs.writeFileSync(file, body); return file; };

test('orders: no file allows every family (ships with no live change)', () => {
  const cfg = O.readOrders(tmp('none.json'));
  assert.equal(cfg, null);
  for (const fam of Object.keys(O.FAMILIES)) assert.equal(O.familyStop(fam, cfg), null);
});

test('orders: allow list blocks families outside it, unknown family blocked', () => {
  const cfg = O.readOrders(tmp('ok.json', JSON.stringify({ version: 1, allow: ['funding_carry', 'points'] })));
  assert.equal(O.familyStop('points', cfg), null);
  assert.equal(O.familyStop('funding_carry', cfg), null);
  assert.match(O.familyStop('price_gap', cfg), /허용 목록 밖/);
  assert.match(O.familyStop('scalp_explore', cfg), /허용 목록 밖/);
  assert.match(O.familyStop('nope', cfg), /알 수 없는/);
});

test('orders: a broken or allow less file blocks every family (fail closed)', () => {
  for (const body of ['{not json', JSON.stringify({ version: 1 })]) {
    const cfg = O.readOrders(tmp('bad.json', body));
    assert.ok(cfg.broken);
    for (const fam of ['points', 'funding_carry', 'price_gap']) assert.match(O.familyStop(fam, cfg), /차단/);
  }
});

test('orders: entryStop keeps the account guard first, then the family', () => {
  const cfg = { allow: ['points'] };
  assert.equal(O.entryStop('계정 손실 한도', 'points', cfg), '계정 손실 한도');
  assert.equal(O.entryStop(null, 'points', cfg), null);
  assert.match(O.entryStop(null, 'dir2', cfg), /dir2/);
  assert.deepEqual(O.ORDERS_PROPOSED.allow, ['funding_carry', 'spot_perp', 'points']);
});

test('orders: every live planner routes its entry block through the allowlist', () => {
  const src = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
  // fc-plan 04 item 8: HL only jobs pass the account guard through guardStop (warn only on missing marks), then the allowlist
  assert.match(src('lib/fcopp/exec.mjs'), /entryStop\(gs\.stop, 'price_gap'\)/);
  assert.match(src('scripts/fcopp/dirwatch.mjs'), /entryStop\(gs\.stop, 'dir'\)/);
  assert.match(src('scripts/fcdir2/run.mjs'), /entryStop\(gs\.stop, 'dir2'\)/);
  for (const p of ['lib/fcopp/exec.mjs', 'scripts/fcopp/dirwatch.mjs', 'scripts/fcdir2/run.mjs']) assert.match(src(p), /guardStop\(await readAccountGuard\([^)]*\), \{ hlOnly: true \}\)/);
  assert.equal((src('scripts/fcscalp/run.mjs').match(/accountStop\(isM \? 'scalp_measure' : isEx \? 'scalp_explore' : 'scalp_gate', [^)]*p\.side\)/g) || []).length, 2);
});

// two markets: AAA hedge earns funding, BBB hedge pays funding
const mk = (sym, coreH, rhH) => ({ sym, rh: { funding_h: rhH, funding_7d_h: rhH, spread_bps: 2, volume: 1e9, mmf: 0.01 }, core: { funding_h: coreH, funding_7d_h: coreH, spread_bps: 2, volume: 1e9, mmf: 0.01 } });
const boost = { rh: 'long', core: 'short', mult: 2.5 };
const markets = [mk('AAA', 0.0002, 0.0001), mk('BBB', 0.0001, 0.0003)];

test('points: fund side flags the pair whose hedge pays funding, fee splits from spread', () => {
  const rows = P.rankPairs(markets, boost, 1000, { fundSide: P.FUND_SIDE_PROPOSED, feeBps: 1 });
  const a = rows.find((r) => r.sym === 'AAA'), b = rows.find((r) => r.sym === 'BBB');
  assert.equal(a.ok, true);
  assert.deepEqual(b.flags, ['pays_funding']);
  assert.equal(rows[0].sym, 'AAA');
  assert.equal(a.rt_cost_bps, 8);                 // spread 2+2, fee 4 × 1bp
  assert.equal(a.spread_rt_usd, 0.4); assert.equal(a.fee_rt_usd, 0.4); assert.equal(a.rt_cost_usd, 0.8);
  const off = P.rankPairs(markets, boost, 1000);   // fund side off = today's behaviour, fee 0 assumption
  assert.equal(off.find((r) => r.sym === 'BBB').flags.includes('pays_funding'), false);
  assert.equal(off[0].fee_rt_usd, 0);
});

test('points: farmCfg reads fund_side, fee_bps and separate; defaults keep today', () => {
  const d = P.farmCfg({});
  assert.equal(d.fund_side, null); assert.equal(d.separate, false); assert.equal(d.fee_bps, P.FARM.fee_bps); assert.equal(d.fee_assumed, true);
  const c = P.farmCfg({ fund_side: { min_carry_7d_bph: 0.1 }, fee_bps: 0, separate: true, budget_usd: 1000, leverage: 2 });
  assert.deepEqual(c.fund_side, { min_carry_7d_bph: 0.1, min_carry_now_bph: 0 });
  assert.equal(c.fee_bps, 0); assert.equal(c.fee_assumed, false); assert.equal(c.separate, true); assert.equal(c.notional, 1000);
});

test('points: a held pair that turns to paying funding is closed and the earning pair entered', () => {
  const cfg = { budget_usd: 1000, leverage: 2, fund_side: P.FUND_SIDE_PROPOSED, fee_bps: 1 };
  const t0 = Date.parse('2026-11-22T00:00:00Z');
  const farm = P.newFarm(t0);
  farm.pos = { sym: 'BBB', rh: 'long', core: 'short', notional: 1000, entry_at: t0, entry_cost_usd: 0.4, hours: 0, funding_usd: 0 };
  farm.last_at = t0;
  const ranked = P.rankPairs(markets, boost, 1000, { fundSide: P.FUND_SIDE_PROPOSED, feeBps: 1 });
  const { events } = P.stepFarm(farm, ranked, boost, cfg, t0 + 3_600_000);
  assert.deepEqual(events.map((e) => e.kind), ['exit', 'enter']);
  assert.equal(events[0].why, 'pays_funding');
  assert.equal(farm.pos.sym, 'AAA');
  assert.equal(farm.totals.rotations, 1);
  assert.ok(farm.totals.funding_usd < 0);          // the hour held on BBB paid funding, booked as a cost
  assert.equal(Math.round(farm.totals.fee_usd * 1e4) / 1e4, 0.4);   // half fee out of BBB + half fee into AAA
  assert.equal(Math.round(farm.totals.spread_usd * 1e4) / 1e4, 0.4);
});

test('points: summary shows costs only; observed points never change net and no USD value field exists', () => {
  const farm = P.newFarm(0);
  Object.assign(farm.totals, { hours: 10, oi_usd_h: 20_000, boosted_oi_usd_h: 50_000, funding_usd: 0.5, spread_usd: 1.5, fee_usd: 1, volume_usd: 4000 });
  const s0 = P.farmSummary(farm);
  assert.equal(s0.net_usd, -2);
  assert.equal(s0.net_cost_per_k_volume, 0.5);
  assert.equal(s0.cost_per_k_boosted_h, 0.04);
  assert.equal(s0.notional_x_hours, 20_000);
  assert.equal(s0.points_observed, null); assert.equal(s0.cost_per_point, null);
  const s1 = P.farmSummary(farm, [{ program: 'lighter_rh', week: 'W15', points: 40 }, { points: -3 }]);
  assert.equal(s1.net_usd, -2);
  assert.equal(s1.points_observed, 40); assert.equal(s1.cost_per_point, 0.05);
  for (const k of Object.keys(s1)) assert.doesNotMatch(k, /value|worth|points_usd/);
});

test('points: real fills tagged by the points engine are their own ledger, outside strategy profit', () => {
  const idx = { pos: new Map(), cids: new Set(['pt-1']), points: F.pointsIndex([{ client_id: 'pt-1', legs: [{ client_id: 'pt-1b' }] }]) };
  const at = F.REAL_SINCE + 3_600_000;
  const fill = (id, side, at, cid) => ({ venue: 'lighter', fill_id: id, order_id: null, client_id: cid, sym: 'BTC', side, size: 0.01, px: 100000, usd: 1000, fee_usd: 0.1, pnl_usd: null, is_taker: true, at, kind: 'trade' });
  assert.equal(F.sourceOf(fill('a', 'buy', at, 'pt-1'), idx, []), 'points');   // points wins over a strategy cid
  assert.equal(F.sourceOf(fill('b', 'buy', at, 'pt-1b'), idx, []), 'points');
  const rt = F.roundTrips([fill('c', 'buy', at, 'pt-1'), fill('d', 'sell', at + 60_000, 'pt-1b')], { idx });
  assert.equal((rt.trips ?? rt)[0].source, 'points');
  const all = [{ trip_id: 'p', venue: 'lighter', sym: 'BTC', source: 'points', status: 'closed', opened_at: at, closed_at: at + 60_000, gross_usd: 0, fees_usd: 0.2, net_usd: -0.2, notional_usd: 1000 },
    { trip_id: 's', venue: 'lighter', sym: 'ETH', source: 'strategy', status: 'closed', opened_at: at, closed_at: at + 60_000, gross_usd: 0.3, fees_usd: 0.1, net_usd: 0.2, notional_usd: 500 }];
  assert.equal(F.realPnl(all).net_usd, 0.2);
  assert.equal(F.realPnl(all, { source: 'points' }).net_usd, -0.2);
  assert.equal(F.realPnl(all, { source: 'account' }).net_usd, 0);
});

test('points: the money row shows the points net after funding, spread and fee', () => {
  const v = moneyView({ capital: null, real: null, ev: null, points: { totals: { hours: 5, funding_usd: 0.3, spread_usd: 0.5, fee_usd: 0.2 } }, now: Date.parse('2026-11-22T00:00:00Z') });
  const row = v.bots.find((b) => b.key === 'points');
  assert.equal(v.bots.find((b) => b.key === 'var_long').paper_usd, undefined);   // a gate row with no gate data does not borrow the farm number
  assert.ok(row, 'points row present');
  assert.equal(row.paper_usd, -0.4);
});
