import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DAY_MS, PARK, VAULTS, hlpIndex, llpIndex, pdxIndex, aprOver, cagr, maxDrawdown, worstStep, vaultRow, effective, netFor,
  idleOf, choose, newPark, stepPark, capitalReturn, reportMd } from '../lib/fcvault/vaults.mjs';

const T0 = Date.UTC(2026, 6, 1);
// daily index growing at `apr` simple per day, with an optional dip
const series = (days, apr, dip = null) => Array.from({ length: days + 1 }, (_, i) => ({ t: T0 + i * DAY_MS, v: (1 + apr / 365) ** i * (dip && i >= dip.at && i < dip.at + dip.len ? 1 - dip.size : 1) }));
const NOW = T0 + 120 * DAY_MS;
const LIT = { price: 3, vol_ann: 1.1, short_funding_apr: 0 };

test('parsers turn venue json into sorted index points', () => {
  const h = hlpIndex({ accountValueHistory: [[1000, '100'], [2000, '200'], [3000, '210']], pnlHistory: [[1000, '0'], [2000, '10'], [3000, '20']] });
  // deposit 100 -> 200 between points moves account value but the return is pnl / previous value
  assert.deepEqual(h.map((p) => +p.v.toFixed(4)), [1, 1.1, 1.155]);
  assert.deepEqual(llpIndex({ share_prices: [{ timestamp: 20, share_price: 2 }, { timestamp: 10, share_price: 1 }] }).map((p) => p.t), [10000, 20000]);
  assert.equal(pdxIndex({ timestamps: [1, 2], data: [1, 0] }).length, 1, 'non positive prices dropped');
});

test('stats: apr, cagr, drawdown, worst step', () => {
  const s = series(120, 0.1);
  assert.ok(Math.abs(aprOver(s, 30) - 0.1) < 0.002);
  assert.ok(Math.abs(cagr(s) - ((1 + 0.1 / 365) ** 365 - 1)) < 1e-6);
  const d = series(120, 0.1, { at: 60, len: 3, size: 0.05 });
  assert.ok(Math.abs(maxDrawdown(d) + 0.05) < 0.002);
  assert.ok(worstStep(d).worst < -0.04);
  assert.equal(worstStep(d).step_days, 1);
});

test('apr_use is the lower of 30 and 90 days; Extended uses base APR only', () => {
  // hot last month: 30d high, 90d lower -> take the 90d
  const pts = [...series(90, 0.05), ...series(30, 0.4).slice(1).map((p, i) => ({ t: T0 + (91 + i) * DAY_MS, v: (1 + 0.05 / 365) ** 90 * p.v }))];
  const r = vaultRow('llp', { pts }, pts.at(-1).t);
  assert.ok(r.apr_30d > 0.3 && r.apr_use < r.apr_30d && r.apr_use === r.apr_90d);
  const x = vaultRow('xvs', { pts: [], apr_30d: '0.086', base_apr: 0.0252, mdd_all: -0.0268 }, NOW);
  assert.equal(x.apr_use, 0.0252);
  assert.equal(x.apr_30d, 0.086);
});

test('LLP needs LIT: unhedged carries LIT risk and is filtered, hedged keeps the yield minus the extra capital', () => {
  const r = vaultRow('llp', { pts: series(120, 0.13) }, NOW);
  const rh = vaultRow('llp_h', { pts: series(120, 0.13) }, NOW);
  const u = effective(r, LIT), h = effective(rh, LIT);
  assert.ok(Math.abs(u.access_frac - 0.3) < 1e-9);
  assert.ok(u.risk_vol > 0.2, 'about 0.3/1.3 * 110%');
  assert.ok(h.risk_vol < 0.05);
  assert.ok(h.apr_eff < u.apr_eff && h.apr_eff > 0.1);
  assert.equal(netFor(r, 1000, 'lighter', LIT).eligible, false);
  assert.equal(netFor(rh, 1000, 'lighter', LIT).eligible, true);
  assert.equal(effective(r, null).apr_eff, null, 'no LIT price -> no LLP yield claimed');
});

test('costs: same venue free, cross venue pays both ways, lockup and other venues are filtered', () => {
  const hlp = vaultRow('hlp', { pts: series(120, 0.2) }, NOW);
  const xvs = vaultRow('xvs', { pts: [], base_apr: 0.03 }, NOW);
  const n = netFor(hlp, 1000, 'extended', LIT);
  assert.equal(n.move_usd, 2 * PARK.move_cost_usd);
  assert.equal(n.eligible, false);
  assert.match(n.why_not, /다른 거래소|잠김/);
  const lock = netFor(hlp, 1000, 'hyperliquid', LIT);
  assert.match(lock.why_not, /잠김 4일/);
  const own = netFor(xvs, 1000, 'extended', LIT);
  assert.equal(own.move_usd, 0);
  assert.equal(own.eligible, true);
  const cross = netFor(xvs, 1000, 'lighter', LIT, { ...PARK, cross_venue: true });
  assert.ok(cross.eligible && cross.breakeven_days > 0);
});

test('idle keeps a reserve; choose keeps the current vault unless the switch clearly pays', () => {
  assert.equal(idleOf(49), 39);
  assert.equal(idleOf(1000), 800);
  assert.equal(idleOf(5), 0);
  const rows = [vaultRow('llp_h', { pts: series(120, 0.13) }, NOW), vaultRow('xvs', { pts: [], base_apr: 0.03 }, NOW)];
  const c = choose(rows, { lighter: 1000, extended: 1000 }, LIT);
  assert.equal(c.lighter.pick.vault, 'llp_h');
  assert.equal(c.extended.pick.vault, 'xvs');
  // cross venue allowed, extended currently in xvs, llp_h better by more than 2x switch cost on $8,000 over 30 days
  const p = { ...PARK, cross_venue: true };
  const c2 = choose(rows, { extended: 10000 }, LIT, { extended: { vault: 'xvs' } }, p);
  assert.match(c2.extended.reason, /교체 xvs → llp_h/);
  const c3 = choose(rows, { extended: 60 }, LIT, { extended: { vault: 'xvs' } }, p);
  // small balance: the $4 round trip eats the extra yield, so staying is simply the best net
  assert.equal(c3.extended.pick.vault, 'xvs');
});

test('paper ledger: opens, accrues on the index, resizes, closes on switch, alerts on drops', () => {
  const pts = series(120, 0.1);
  let rows = [vaultRow('xvs', { pts: [], base_apr: 0.0365 }, NOW), vaultRow('llp_h', { pts: pts.slice(0, 100) }, NOW)];
  const book = newPark(NOW);
  let ch = choose(rows, { extended: 100, lighter: 100 }, LIT);
  let st = stepPark(book, rows, ch, NOW, PARK, LIT);
  assert.equal(Object.keys(book.positions).length, 2);
  assert.equal(st.events.length, 2);
  // 10 days later: xvs accrues base APR on our own clock, llp_h accrues the index on the vault part plus LIT stake carry
  const later = NOW + 10 * DAY_MS;
  rows = [vaultRow('xvs', { pts: [], base_apr: 0.0365 }, later), vaultRow('llp_h', { pts: pts.slice(0, 110) }, later)];
  ch = choose(rows, { extended: 100, lighter: 100 }, LIT, book.positions);
  st = stepPark(book, rows, ch, later, PARK, LIT);
  assert.ok(Math.abs(book.positions.extended.value_usd - 80 * (1 + 0.0365 * 10 / 365)) < 1e-6);
  const l = book.positions.lighter;
  const expect = 80 * (1 + capitalReturn({ vault: 'llp_h', split: l.split }, pts[109].v / pts[99].v, LIT, 10));
  assert.ok(Math.abs(l.value_usd - expect) < 1e-6);
  assert.ok(st.mark.pnl_usd > 0);
  // drop: index falls 3% -> alert
  const dropT = later + DAY_MS;
  const dropped = [...pts.slice(0, 110), { t: dropT, v: pts[109].v * 0.97 }];
  rows = [vaultRow('xvs', { pts: [], base_apr: 0.0365 }, dropT), vaultRow('llp_h', { pts: dropped }, dropT)];
  st = stepPark(book, rows, choose(rows, { extended: 100, lighter: 100 }, LIT, book.positions), dropT, PARK, LIT);
  assert.ok(st.alerts.some((a) => /lighter llp_h/.test(a)));
  // nothing eligible (balance below reserve) -> position closed and booked
  st = stepPark(book, rows, choose(rows, { extended: 5 }, LIT, book.positions), dropT + DAY_MS, PARK, LIT);
  // lighter has no balance this run either, so both positions close and are booked
  assert.equal(book.positions.extended, undefined);
  assert.equal(book.positions.lighter, undefined);
  assert.equal(book.closed.length, 2);
  assert.match(reportMd({ t: dropT, park: PARK, rows, lit: LIT, choice: choose(rows, { lighter: 100 }, LIT), book }), /페이퍼 주차 장부/);
});

test('every vault has the facts the table needs', () => {
  for (const [k, v] of Object.entries(VAULTS)) {
    assert.ok(v.name && v.venue && Number.isFinite(v.lockup_days) && Number.isFinite(v.collateral_frac), k);
  }
});
