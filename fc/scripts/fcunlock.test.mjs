import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DAY, UNLOCK, supplyAt, extractEvents, matchPerp, closes, fundingSum, trade, gridConfigs, drawdown,
  placeboDays, matchedDiff, altIndex, excessVsBasket } from '../lib/fcunlock/unlock.mjs';

const T0 = Date.UTC(2025, 0, 1);
const s = (ms) => ms / 1000;
// two sections; supply 1,000 until T0+10d, then 1,100 (section a gets +100)
const doc = {
  documentedData: { data: [
    { data: [{ timestamp: s(T0), unlocked: 600 }, { timestamp: s(T0 + 10 * DAY), unlocked: 700 }] },
    { data: [{ timestamp: s(T0), unlocked: 400 }] },
  ] },
  metadata: { unlockEvents: [
    { timestamp: s(T0 + 10 * DAY), cliffAllocations: [{ category: 'insiders', amount: 6, recipient: 'team' }, { category: 'staking', amount: 500, recipient: 'x' }] },
    { timestamp: s(T0 + 12 * DAY), cliffAllocations: [{ category: 'privateSale', amount: 6, recipient: 'vc' }] },
    { timestamp: s(T0 + 40 * DAY), cliffAllocations: [{ category: 'insiders', amount: 5, recipient: 'team' }] },
  ] },
};

test('supplyAt sums each section at the last point <= t', () => {
  assert.equal(supplyAt(doc, T0 - 1), 0);
  assert.equal(supplyAt(doc, T0 + DAY), 1000);
  assert.equal(supplyAt(doc, T0 + 10 * DAY), 1100);
});

test('extractEvents: only chosen categories, merges within 3 days, drops under 1%', () => {
  const ev = extractEvents(doc);
  assert.equal(ev.length, 1, 'day 10 and 12 merge to 12 (1.2%), day 40 is 5/1100 < 1%');
  assert.equal(ev[0].amount, 12);
  assert.equal(ev[0].prior_supply, 1000);
  assert.deepEqual(ev[0].recipients.sort(), ['team', 'vc']);
  assert.equal(ev[0].day, T0 + 10 * DAY);
  assert.equal(extractEvents(doc, { ...UNLOCK, min_frac: 0 }).length, 2);
});

test('matchPerp: 1000x scaling, price reject, stale perp unchecked', () => {
  const now = T0 + 100 * DAY;
  const uni = { '1000PEPEUSDT': { k: [[now - DAY, 0, 0, 0, 0.01]] }, ABCUSDT: { k: [[now - DAY, 0, 0, 0, 5]] }, OLDUSDT: { k: [[now - 90 * DAY, 0, 0, 0, 1]] } };
  assert.deepEqual(matchPerp('pepe', 0.00001, uni, now), { sym: '1000PEPEUSDT', mult: 1000, checked: true });
  assert.match(matchPerp('ABC', 1, uni, now).rejected, /price ratio 5\.00/);
  assert.equal(matchPerp('OLD', 50, uni, now).checked, false);
  assert.equal(matchPerp('NONE', 1, uni, now), null);
});

const mk = (prices, start = T0) => prices.map((p, i) => [start + i * DAY, 0, 0, 0, p]);

test('trade: short return, funding received over (in, out], cost per side per leg, hedge leg pays funding', () => {
  const perp = { closeMap: closes(mk([100, 100, 90, 90])), f: [[T0 + 1 * DAY, 0.5], [T0 + 2 * DAY, 0.001], [T0 + 3 * DAY, 0.002]] };
  const btc = { closeMap: closes(mk([100, 100, 110, 110])), f: [[T0 + 3 * DAY, 0.001]] };
  const ev = { day: T0 + 2 * DAY };
  const u = trade(ev, perp, btc, 1, 0, false);
  assert.equal(u.entry_ts, T0 + 2 * DAY);
  assert.ok(Math.abs(u.short_ret - 0.1) < 1e-12);
  assert.ok(Math.abs(u.funding - 0.002) < 1e-12, 'funding at entry ts excluded, at exit included');
  assert.ok(Math.abs(u.net_bp - (1000 + 20 - 20)) < 1e-9);
  const h = trade(ev, perp, btc, 1, 0, true);
  assert.ok(Math.abs(h.hedge_ret - 0.1) < 1e-12);
  assert.ok(Math.abs(h.hedge_funding + 0.001) < 1e-12);
  assert.ok(Math.abs(h.net_bp - (1000 + 20 + 1000 - 10 - 40)) < 1e-9);
  assert.equal(trade({ day: T0 + 30 * DAY }, perp, btc, 1, 0, false), null, 'missing close');
  assert.equal(gridConfigs().length, 32);
  assert.equal(fundingSum(perp.f, T0, T0 + DAY), 0.5);
});

test('drawdown uses peak overlapping legs as capital', () => {
  const t = (a, b, usd, legs = 1) => ({ entry_ts: a, exit_ts: b, net_usd: usd, legs });
  const d = drawdown([t(0, 10, -100), t(5, 15, -100, 2), t(20, 30, 50)]);
  assert.equal(d.capital, 3000);
  assert.ok(Math.abs(d.mdd - (-200 / 3000)) < 1e-12);
  assert.equal(drawdown([]).mdd, null);
});

test('placeboDays drops offsets within the gap of any real event', () => {
  const ev = T0 + 200 * DAY;
  const days = placeboDays(ev, [ev, ev + 55 * DAY]);
  assert.deepEqual(days.map((d) => (d - ev) / DAY), [-90, -60, -40, 90]);
  const md = matchedDiff([1, 2, 3, 4].map((i) => ({ real: { exit_ts: i, net_bp: 10 + i }, placebo: [{ net_bp: i }] })), 3);
  assert.equal(md.all.n, 4);
  assert.equal(md.all.mean, 10);
  assert.equal(md.placebo_mean_bp, 2.5);
});

test('altIndex is equal weighted, clipped, needs 10 names; excessVsBasket is basket minus token', () => {
  const perps = Array.from({ length: 10 }, (_, i) => ({ k: mk(i === 0 ? [1, 100, 100] : [1, 1.1, 1.1]) }));
  const idx = altIndex(perps);
  assert.ok(Math.abs(idx.get(T0 + DAY) - (1 + (0.5 + 9 * 0.1) / 10)) < 1e-12, 'one bad print clipped to +50%');
  assert.equal(altIndex(perps.slice(0, 9)).get(T0 + DAY), 1, 'under 10 names the level holds');
  const perp = { closeMap: closes(mk([100, 100, 90])) };
  const x = excessVsBasket({ day: T0 + 2 * DAY }, perp, idx, 1, 0);
  assert.ok(Math.abs(x.bp - 1000) < 1e-6, 'basket flat on day 2, token -10%');
  assert.equal(excessVsBasket({ day: T0 + DAY }, perp, idx, 1, 0), null, 'no index level before the first return');
});
