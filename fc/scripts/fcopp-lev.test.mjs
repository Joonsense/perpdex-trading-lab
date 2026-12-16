import { test } from 'node:test';
import assert from 'node:assert/strict';
const { HOUR } = await import('../lib/fcopp/config.mjs');
const { newDesk, syncAccounts, stepDesk, deskText, freeOf, pickLev, LEV, liqDist } = await import('../lib/fcopp/desk.mjs');

const T0 = Date.UTC(2026, 10, 20, 0);
const pos = (c, type = 'price_gap', x = {}) => ({ id: `${type}:${c}:extended>lighter`, key: `${c}:extended>lighter`, c, type, entry_T: T0 + HOUR, e: { a: 10, s: 10.1, m: 10 }, dir: 1, edge_bps: 25, last: { mark: 5 }, cost_bps: 2, ...x });

test('lev-1: 1x when the balance fits, no leverage fields', () => {
  const d = syncAccounts(newDesk(T0), { extended: 49, lighter: 49 });
  const e = stepDesk(d, { open: [pos('ETH')], trades: [] }, () => 'discover:x', T0 + HOUR, 20).events[0];
  assert.equal(e.kind, 'open');
  assert.equal(e.lev, undefined);
  assert.deepEqual(e.legs.map((l) => l.margin), [20, 20]);
});

test('lev-1: hedged pair short on balance takes the smallest lev that fits; dollars and pnl stay notional', () => {
  const d = syncAccounts(newDesk(T0), { extended: 12, lighter: 12 });
  const { events } = stepDesk(d, { open: [pos('ETH')], trades: [] }, () => 'discover:x', T0 + HOUR, 20);
  const e = events[0];
  assert.equal(e.kind, 'open');
  assert.equal(e.lev, 2, '$20 at 2x = $10 margin fits $12');
  assert.deepEqual(e.legs.map((l) => [l.notional, l.margin]), [[20, 10], [20, 10]]);
  assert.equal(e.liq_pct, 49);
  assert.equal(e.move_assumed, true);
  assert.equal(freeOf(d, 'extended'), 2);
  assert.match(deskText(events, d), /레버리지 2x 진입 ETH: 증거금 다리당 \$10 \(명목 \$20\), 청산 거리 49% vs 하루 변동 10% 가정/);
  // close books pnl on the notional, not on the margin
  const t = { ...pos('ETH'), exit_T: T0 + 2 * HOUR, pnl_bps: 50, reason: 'gap_closed' };
  const c = stepDesk(d, { open: [], trades: [t] }, () => 'discover:x', T0 + 2 * HOUR, 20).events.find((x) => x.kind === 'close');
  assert.equal(c.pnl_usd, 0.1, '50bp of $20');
  // 3x when 2x is not enough
  const d3 = syncAccounts(newDesk(T0), { extended: 7, lighter: 7 });
  assert.equal(stepDesk(d3, { open: [pos('ETH')], trades: [] }, () => 'discover:x', T0 + HOUR, 20).events[0].lev, 3);
});

test('lev-1: directional, over max, volatile coin and lev_off fall back to no_balance', () => {
  const sh = syncAccounts(newDesk(T0), { extended: 12, lighter: 12 });
  const s = stepDesk(sh, { open: [pos('X', 'shock', { id: 'shock:X:mexc', key: 'X:mexc' })], trades: [] }, () => 'discover:x', T0 + HOUR, 20).events[0];
  assert.equal(s.kind, 'skip');
  // over max: $20 / 3 = 6.67 > 5
  const om = stepDesk(syncAccounts(newDesk(T0), { extended: 5, lighter: 5 }), { open: [pos('ETH')], trades: [] }, () => 'discover:x', T0 + HOUR, 20).events[0];
  assert.deepEqual([om.why, om.lev_why], ['no_balance', 'over_max']);
  // daily move 15%: needs 37.5% liquidation distance, 2x (49%) ok, 3x (32.3%) refused
  const v = { ...pos('ETH'), vol_24h_bp: 1500 };
  assert.equal(stepDesk(syncAccounts(newDesk(T0), { extended: 12, lighter: 12 }), { open: [v], trades: [] }, () => 'discover:x', T0 + HOUR, 20).events[0].lev, 2);
  const vv = stepDesk(syncAccounts(newDesk(T0), { extended: 7, lighter: 7 }), { open: [v], trades: [] }, () => 'discover:x', T0 + HOUR, 20).events[0];
  assert.deepEqual([vv.why, vv.lev_why], ['no_balance', 'liq_too_close']);
  assert.match(deskText([vv], syncAccounts(newDesk(T0), {})) ?? '', /레버리지 불가: 청산 거리 부족/);
  const off = syncAccounts(newDesk(T0), { extended: 12, lighter: 12 }); off.lev_off = true;
  assert.equal(stepDesk(off, { open: [pos('ETH')], trades: [] }, () => 'discover:x', T0 + HOUR, 20).events[0].lev_why, 'lev_off');
});

test('lev-1: constants and helpers', () => {
  assert.deepEqual([LEV.version, LEV.max, LEV.mmf, LEV.liq_k, LEV.assumed_move], ['lev-1', 3, 0.01, 2.5, 0.1]);
  assert.ok(Math.abs(liqDist(3) - 0.3233) < 1e-3);
  assert.deepEqual(pickLev(pos('ETH'), [{ venue: 'a', notional: 20 }, { venue: 'b', notional: 20 }], () => 100), { lev: 1 });
  assert.equal(pickLev(pos('ETH', 'spot_perp'), [{ venue: 'a', notional: 20 }, { venue: 'b', notional: 20 }], () => 1).why, 'not_hedged');
});
