// Venue minimum order specs (lib/fcopp/minorder.mjs) and the desk refusing a leg under the venue minimum. No network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.FCOPP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fcopp-minorder-test-'));
const { HOUR } = await import('../lib/fcopp/config.mjs');
const { extendedRows, lighterRows, minUsd, fetchSpecs, legCheck, MINORDER } = await import('../lib/fcopp/minorder.mjs');
const { newDesk, syncAccounts, stepDesk, deskText, missedRows } = await import('../lib/fcopp/desk.mjs');

const T0 = Date.parse('2026-11-19T00:00:00Z');
const EXT = { data: [
  { name: 'ETH-USD', status: 'ACTIVE', active: true, tradingConfig: { minOrderSize: '0.01', minOrderSizeChange: '0.001' }, marketStats: { markPrice: '1800' } },
  { name: 'BTC-USD', status: 'ACTIVE', active: true, tradingConfig: { minOrderSize: '0.0001', minOrderSizeChange: '0.00001' }, marketStats: { lastPrice: '63600' } },
  { name: 'OLD-USD', status: 'DELISTED', active: false, tradingConfig: { minOrderSize: '1' }, marketStats: { markPrice: '1' } },
] };
const LIT = { order_book_details: [
  { symbol: 'ETH', status: 'active', min_base_amount: '0.005', min_quote_amount: '10', supported_size_decimals: 4, last_trade_price: 1800 },
  { symbol: 'BTC', status: 'inactive', min_base_amount: '0.0002', min_quote_amount: '10', supported_size_decimals: 5, last_trade_price: 63600 },
] };

test('minorder: rows keep active markets, minimum = max(base x own price, quote minimum)', () => {
  const e = extendedRows(EXT), l = lighterRows(LIT);
  assert.deepEqual(e.map((r) => r.canonical).sort(), ['BTC', 'ETH']);
  assert.equal(l.length, 1);
  assert.equal(minUsd(e.find((r) => r.canonical === 'ETH')), 18);
  assert.equal(minUsd(l[0]), 10); // 0.005 x 1800 = 9 < quote minimum 10
  assert.equal(minUsd({ min_base: 1, px: null }), null);
});

test('minorder: fetchSpecs keys by canonical coin, one failing venue is an error not a crash', async () => {
  const fetchImpl = async (url) => (url.includes('extended') ? { ok: true, json: async () => EXT } : { ok: false, status: 503 });
  const s = await fetchSpecs({ fetchImpl, now: T0 });
  assert.equal(s.venues.extended.ETH.min_usd, 18);
  assert.equal(s.venues.lighter, undefined);
  assert.equal(s.errors.length, 2); // lighter and paradex both 503 here
});

test('minorder: legCheck says below, ok, or unchecked (no venue, no coin, stale specs)', () => {
  const specs = { at: T0, venues: { extended: { ETH: { min_usd: 18 } } } };
  assert.equal(legCheck(specs, 'extended', 'ETH', 14, T0).state, 'below');
  assert.equal(legCheck(specs, 'extended', 'ETH', 18, T0).state, 'ok');
  assert.equal(legCheck(specs, 'lighter', 'ETH', 1, T0).state, 'unchecked');
  assert.equal(legCheck(specs, 'extended', 'SOL', 1, T0).state, 'unchecked');
  assert.equal(legCheck(specs, 'extended', 'ETH', 1, T0 + (MINORDER.max_age_h + 1) * HOUR).state, 'unchecked');
  assert.equal(legCheck(null, 'extended', 'ETH', 1, T0).state, 'unchecked');
});

test('desk: size guard (minsize-4) lifts to max(minimum x 1.5, $15), no fixed cap (balance and lev-1 decide), unchecked assumes $10', () => {
  const d = syncAccounts(newDesk(T0), { extended: 49, lighter: 49 });
  const pos = (c) => ({ id: `price_gap:${c}:extended>lighter`, key: `${c}:extended>lighter`, c, type: 'price_gap', entry_T: T0 + HOUR, e: { a: 10, s: 10.1 }, edge_bps: 25, last: { mark: 5 }, cost_bps: 2 });
  const specs = { at: T0, venues: { extended: { ETH: { min_usd: 12 }, BTC: { min_usd: 6.36 }, DOGE: { min_usd: 21 } }, lighter: { ETH: { min_usd: 10 }, BTC: { min_usd: 10 }, DOGE: { min_usd: 10 } } } };
  const { events } = stepDesk(d, { open: [pos('ETH'), pos('BTC'), pos('DOGE')], trades: [] }, () => 'discover:x', T0 + HOUR, 14, specs);
  const open = Object.fromEntries(events.filter((e) => e.kind === 'open').map((e) => [e.c, e]));
  assert.deepEqual(open.ETH.legs.map((l) => l.notional), [18, 18], 'extended min 12 x 1.5 = 18, both legs the same size');
  assert.equal(open.ETH.bumped_from, 14);
  assert.equal(open.BTC.legs[0].notional, 15, 'min 10 x 1.5 = 15 = the $15 floor');
  // no fixed cap (minsize-4): DOGE min 21 x 1.5 = 31.5 opens; free $16 left after ETH and BTC, so lev-1 picks 2x on the hedged pair
  assert.deepEqual(open.DOGE.legs.map((l) => l.notional), [31.5, 31.5]);
  assert.equal(open.DOGE.lev, 2);
  assert.equal(events.filter((e) => e.kind === 'skip').length, 0);
  assert.deepEqual(missedRows(d), []);
  assert.match(deskText(events, d), /최소 주문 넉넉하게 ETH: \$14 → \$18 \(하한 \$18 = max\(최소 \$12 x1.5, \$15\)\)/);
  assert.equal(d.positions[open.ETH.id].legs[0].notional, 18, 'the position keeps its lifted size for pnl');
  // without specs the venue minimum is unknown: assume $10, so $14 -> $15
  const d2 = syncAccounts(newDesk(T0), { extended: 49, lighter: 49 });
  const e2 = stepDesk(d2, { open: [pos('ETH')], trades: [] }, () => 'discover:x', T0 + HOUR, 14).events[0];
  assert.equal(e2.kind, 'open');
  assert.equal(e2.legs[0].notional, 15);
  assert.equal(e2.min_unchecked, true);
  // a big enough target is not touched
  const d3 = syncAccounts(newDesk(T0), { extended: 99, lighter: 99 });
  const e3 = stepDesk(d3, { open: [pos('ETH')], trades: [] }, () => 'discover:x', T0 + HOUR, 40, specs).events[0];
  assert.equal(e3.legs[0].notional, 40);
  assert.equal(e3.bumped_from, undefined);
});

test('generousUsd and generousBase: floor, round down, recheck, cap, unchecked', async () => {
  const { generousUsd, generousBase, MIN_SIZE } = await import('../lib/fcopp/minorder.mjs');
  assert.deepEqual([MIN_SIZE.buffer, MIN_SIZE.floor_usd, MIN_SIZE.recheck_x, MIN_SIZE.risk_cap_usd], [1.5, 15, 1.2, null]);
  assert.equal(generousUsd(14, [{ min_usd: 9.99, step_usd: 2 }, { min_usd: 5 }]).usd, 14, 'floor 15 down to the $2 step = 14 >= 11.99');
  assert.equal(generousUsd(14, [null, null]).usd, 15);
  assert.equal(generousUsd(10, [{ min_usd: 21 }]).usd, 31.5, 'no fixed cap: 21 x 1.5 = 31.5 is taken');
  assert.equal(generousUsd(10, [{ min_usd: 21 }], { ...MIN_SIZE, risk_cap_usd: 30 }).why, 'REJECT_SIZE', 'a cap passed in (the balance) still rejects 31.5 > 30');
  assert.equal(generousUsd(10, [{ min_usd: 10, step_usd: 8 }]).reject, 'below_recheck', 'floor 15 down to 8 < 12');
  const b = generousBase(0.1234, 10, [{ size_step: '1', min_size: '50', min_notional: '10' }]);
  assert.equal(b.size, 121, 'min $10 x 1.5 = $15 / 0.1234 = 121.56 -> 121 down');
  assert.ok(b.size * 0.1234 >= 10 * 1.2);
  assert.equal(b.why, null);
});

test('desk compound-1: target grows with realized profit and shrinks with loss, relative to the deposits', () => {
  const pos = (c) => ({ id: `price_gap:${c}:extended>lighter`, key: `${c}:extended>lighter`, c, type: 'price_gap', entry_T: T0 + HOUR, e: { a: 10, s: 10.1 }, edge_bps: 25, last: { mark: 5 }, cost_bps: 2 });
  const up = syncAccounts(newDesk(T0), { extended: 100, lighter: 100 });
  up.realized_usd = 100; // +50% on $200 deposits -> $20 target becomes $30
  const e = stepDesk(up, { open: [pos('ETH')], trades: [] }, () => 'discover:x', T0 + HOUR, 20).events[0];
  assert.equal(e.legs[0].notional, 30); assert.equal(e.size_eff, 30); assert.equal(e.compound_rule, 'compound-1');
  const down = syncAccounts(newDesk(T0), { extended: 100, lighter: 100 });
  down.realized_usd = -50; // -25% -> $40 target becomes $30
  assert.equal(stepDesk(down, { open: [pos('ETH')], trades: [] }, () => 'discover:x', T0 + HOUR, 40).events[0].legs[0].notional, 30);
});
