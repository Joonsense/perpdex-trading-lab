import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MIN, validateComp, compStatus, eligible, costPerVolumeBps, planComp, newBot, setBotMode, effectiveMode, stepBot, botSummary } from '../lib/fccomp/comp.mjs';

const T0 = Date.UTC(2026, 10, 19, 12);
const comp = { id: 'lt-vol-1', venue: 'lighter', hedge_venue: 'extended', name: 'test volume', source: 'test', checked_on: '2026-11-19',
  start: '2026-11-19T00:00:00Z', end: '2026-11-26T00:00:00Z', symbols: ['BTC', 'ETH'], metric: 'volume',
  est_cutoff: { volume_usd: 1000, prize_usd: 10, basis: 'test' } };
const Q = (bid, ask) => ({ bid, ask, venue_symbol: 'BTC', mult: 1 });
const quotes = (cb, ca, hb, ha) => ({ lighter: { BTC: Q(cb, ca) }, extended: { BTC: Q(hb, ha) } });

test('validate: required fields, wash hedge refused, status and eligibility', () => {
  assert.deepEqual(validateComp(comp), []);
  assert.ok(validateComp({ ...comp, hedge_venue: 'lighter' }).some((e) => /wash/.test(e)));
  assert.ok(validateComp({ ...comp, metric: 'x', symbols: [] }).length >= 2);
  assert.equal(compStatus(comp, T0), 'live');
  assert.equal(compStatus(comp, Date.parse(comp.end)), 'ended');
  assert.equal(compStatus(comp, Date.parse(comp.start) - 1), 'upcoming');
  assert.ok(eligible(comp, 'eth') && !eligible(comp, 'SOL') && eligible({ symbols: ['*'] }, 'SOL'));
  assert.throws(() => newBot(comp, { sym: 'SOL' }), /not eligible/);
  assert.throws(() => newBot(comp, { sym: 'BTC', mode: 'live' }), /approval/);
});

test('plan: hedged volume cost vs prize; pnl contest refused without a validated strategy', () => {
  // lighter 2.8 (this account's measured taker, config ACCOUNT_TAKER) + 1bp/2, extended 2.5 + 2bp/2 = 6.8bp per $ volume
  assert.equal(costPerVolumeBps(comp, 1, 2), 6.8);
  const p = planComp(comp, { spreads: { comp: 1, hedge: 2 } });
  assert.equal(p.cost_usd, 0.68);
  assert.equal(p.ev_usd, 9.32);
  assert.equal(p.verdict, '참가');
  assert.equal(planComp({ ...comp, est_cutoff: { volume_usd: 1e6, prize_usd: 100 } }, { spreads: { comp: 1, hedge: 2 } }).verdict, '불참');
  assert.equal(planComp({ ...comp, est_cutoff: { volume_usd: 1e5, prize_usd: 1000 } }, { spreads: { comp: 1, hedge: 2 } }).verdict, '조건부');
  assert.equal(planComp({ ...comp, metric: 'pnl_usd' }).verdict, '불참');
  assert.equal(planComp({ ...comp, metric: 'roi_pct', strategy: 's1' }, { validated: ['s1'] }).verdict, '조건부');
  assert.equal(planComp({ ...comp, fees: { extended: 0 } }, { spreads: { comp: 0, hedge: 0 } }).cost_bps, 2.8);   // the hedge fee override; lighter keeps the account's 2.8
  assert.equal(planComp({ ...comp, fees: { lighter: 0, extended: 0 } }, { spreads: { comp: 0, hedge: 0 } }).cost_bps, 0);
});

test('mode: live needs approval; STOP and no signer downgrade', () => {
  const b = newBot(comp, { sym: 'BTC' });
  assert.throws(() => setBotMode(b, 'live', { approved_by_owner: '' , approved_at: '2026-11-19' }), /refused/);
  const live = setBotMode(b, 'live', { approved_by_owner: '대회 실주문 승인', approved_at: '2026-11-19' });
  assert.equal(effectiveMode(live, { signable: true }).mode, 'live');
  assert.equal(effectiveMode(live, { signable: true, stopFile: true }).mode, 'off');
  assert.equal(effectiveMode(live, { signable: false }).mode, 'paper');
  assert.equal(setBotMode(live, 'dry').approved_by_owner, null, 'mode change drops approval');
});

test('paper bot: open hedged cycle, hold, close; volume counted on the contest venue; fees from takerOf', async () => {
  let b = newBot(comp, { sym: 'BTC', limits: { leg_usd: 100, hold_min: 5 } });
  let r = await stepBot({ bot: b, comp, quotes: quotes(99.99, 100.01, 99.98, 100.02), now: T0, mode: 'paper' });
  b = r.bot;
  assert.equal(r.ev.opened.side, 'buy');
  assert.equal(b.open.length, 1);
  assert.equal(b.open[0].comp.side, 'buy');
  assert.equal(b.open[0].hedge.side, 'sell');
  // before hold: nothing closes, max_open blocks a second
  r = await stepBot({ bot: b, comp, quotes: quotes(99.99, 100.01, 99.98, 100.02), now: T0 + MIN, mode: 'paper' });
  assert.equal(r.ev.skip, 'max_open');
  // price moved +1%: hedged, so pnl ~ -(spreads + extended fee), not +1%
  r = await stepBot({ bot: r.bot, comp, quotes: quotes(100.99, 101.01, 100.98, 101.02), now: T0 + 5 * MIN, mode: 'paper' });
  b = r.bot;
  assert.equal(r.ev.closed.length, 1);
  assert.ok(r.ev.opened && r.ev.opened.side === 'sell', 'next cycle alternates side');
  const c = b.closed[0];
  assert.ok(c.pnl_usd < 0 && c.pnl_usd > -0.2, `hedged pnl small negative, got ${c.pnl_usd}`);
  // both legs pay taker: lighter 2.8bp (account measured) on 100.01 + 100.99, extended 2.5bp on 99.98 + 101.02
  assert.ok(Math.abs(b.closed[0].fees_usd - ((100.01 + 100.99) * 2.8e-4 + (99.98 + 101.02) * 2.5e-4)) < 0.01);
  assert.ok(b.volume_usd > 200 && b.volume_usd < 302);
  const s = botSummary(b);
  assert.ok(s.cost_per_10k_usd > 0);
});

test('caps: spread, max loss, ended contest closes open cycles and opens none', async () => {
  let b = newBot(comp, { sym: 'BTC' });
  let r = await stepBot({ bot: b, comp, quotes: quotes(99, 101, 99.98, 100.02), now: T0, mode: 'paper' });
  assert.match(r.ev.skip, /spread/);
  b = { ...newBot(comp, { sym: 'BTC' }), pnl_usd: -5 };
  r = await stepBot({ bot: b, comp, quotes: quotes(99.99, 100.01, 99.98, 100.02), now: T0, mode: 'paper' });
  assert.equal(r.ev.skip, 'max_loss reached');
  b = newBot(comp, { sym: 'BTC' });
  r = await stepBot({ bot: b, comp, quotes: quotes(99.99, 100.01, 99.98, 100.02), now: T0, mode: 'paper' });
  r = await stepBot({ bot: r.bot, comp, quotes: quotes(99.99, 100.01, 99.98, 100.02), now: Date.parse(comp.end), mode: 'paper' });
  assert.equal(r.ev.closed.length, 1);
  assert.equal(r.ev.skip, 'contest ended');
  assert.equal(r.bot.open.length, 0);
});

test('dry/live: orders carry venue symbols and caps; a leg that does not fill stops the bot and unwinds next tick', async () => {
  const calls = [];
  const specs = { lighter: { size_step: '0.001', min_size: '0.001' }, extended: { size_step: '0.001', min_size: '0.001' } };
  const q = { lighter: { BTC: { ...Q(99.99, 100.01), venue_symbol: 'BTC' } }, extended: { BTC: { ...Q(99.98, 100.02), venue_symbol: 'BTC-USD' } } };
  const call = async (req, { live }) => {
    calls.push({ ...req, live });
    return { ok: true, result: req.orders.map((o) => ({ client_id: o.client_id, status: 'sent', filled: req.venue === 'extended' ? '0' : o.size, avg_px: o.limit_px })) };
  };
  let b = setBotMode(newBot(comp, { sym: 'BTC', limits: { leg_usd: 25 } }), 'live', { approved_by_owner: 'test', approved_at: '2026-11-19' });
  let r = await stepBot({ bot: b, comp, quotes: q, now: T0, mode: 'live', call, specs });
  assert.equal(calls.length, 2);
  assert.ok(calls.every((c) => c.live));
  assert.equal(calls.find((c) => c.venue === 'extended').orders[0].sym, 'BTC-USD');
  assert.equal(calls.find((c) => c.venue === 'lighter').orders[0].size, '0.25');
  assert.match(r.bot.stopped, /did not fill/);
  assert.equal(r.bot.open[0].naked, true);
  r = await stepBot({ bot: r.bot, comp, quotes: q, now: T0 + MIN, mode: 'live', call, specs });
  assert.equal(r.ev.closed.length, 1, 'filled leg closed at once');
  const unwind = calls.at(-1);
  assert.equal(unwind.venue, 'lighter');
  assert.equal(unwind.orders[0].reduce_only, true);
  assert.equal(unwind.orders[0].side, 'sell');
  assert.ok(r.ev.skip.startsWith('stopped'));
  // dry never sends live
  calls.length = 0;
  await stepBot({ bot: newBot(comp, { sym: 'BTC', mode: 'dry' }), comp, quotes: q, now: T0, mode: 'dry', call, specs });
  assert.ok(calls.length === 2 && calls.every((c) => !c.live));
});
