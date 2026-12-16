import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DAY } from '../lib/fcunlock/unlock.mjs';
import { UB, entryTs, exitTs, snapFromPremium, basketRet, basketChain, upcoming, newBook, step, summary } from '../lib/fcunlock/forward.mjs';

const T0 = Date.UTC(2026, 10, 20);
const ALTS = Array.from({ length: 12 }, (_, i) => `A${i}USDT`);
// snapshot at day i: alts grow by g per day, token TOKUSDT at px
// the token itself is in the basket (flat here), so the daily basket return is 12 x 1% / 13 names
const R = 0.12 / 13;
const snap = (i, tok, g = 0.01, fr = 0) => ({ t: T0 + i * DAY, px: { BTCUSDT: 1, TOKUSDT: tok, ...Object.fromEntries(ALTS.map((s) => [s, (1 + g) ** i])) }, fr: { TOKUSDT: fr, ...Object.fromEntries(ALTS.map((s) => [s, 0])) } });

test('entry and exit times follow the past test clock (close of day = day + DAY)', () => {
  assert.equal(entryTs(T0 + 10 * DAY), T0 + 4 * DAY);
  assert.equal(exitTs(T0 + 10 * DAY), T0 + 12 * DAY);
});

test('premiumIndex rows become a USDT snapshot; basket excludes BTC and needs 10 names', () => {
  const s = snapFromPremium([{ symbol: 'ETHUSDT', markPrice: '2', lastFundingRate: '0.0001' }, { symbol: 'ETHUSDC', markPrice: '2' }, { symbol: 'X', markPrice: '0' }], 1);
  assert.deepEqual(Object.keys(s.px), ['ETHUSDT']);
  assert.equal(s.fr.ETHUSDT, 0.0001);
  assert.ok(Math.abs(basketRet(snap(0, 1), snap(1, 1)) - R) < 1e-12);
  const few = { t: 0, px: { A: 1, B: 1 }, fr: {} };
  assert.equal(basketRet(few, few), null);
  assert.ok(Math.abs(basketChain([snap(0, 1), snap(1, 1), snap(2, 1)], T0, T0 + 2 * DAY) - ((1 + R) ** 2 - 1)) < 1e-12);
  assert.equal(basketChain([snap(0, 1), snap(2, 1)], T0, T0 + DAY), null, 'end snapshot missing');
});

test('upcoming only keeps events whose entry is still ahead and matches a perp', () => {
  const ev = (day) => ({ timestamp: (T0 + day * DAY) / 1000, cliffAllocations: [{ category: 'insiders', amount: 50, recipient: 'team' }] });
  const doc = { name: 'tok', metadata: { token: 'c:tok', unlockEvents: [ev(5), ev(20)] }, documentedData: { data: [{ data: [{ timestamp: (T0 - 100 * DAY) / 1000, unlocked: 1000 }] }] } };
  const out = upcoming([doc], { 'c:tok': { symbol: 'TOK', price: 1 } }, snap(0, 1), T0);
  assert.deepEqual(out.map((e) => e.ev_day), [T0 + 20 * DAY], 'day 5 entry (day -1 close) already passed');
  assert.equal(out[0].sym, 'TOKUSDT');
  assert.equal(upcoming([doc], { 'c:tok': { symbol: 'NOPE', price: 1 } }, snap(0, 1), T0).length, 0);
});

test('step: register, enter at the entry snapshot, mark, exit with basket minus token minus cost', () => {
  const evDay = T0 + 8 * DAY; // entry close = day 2 snapshot, exit close = day 10 snapshot
  const e = { id: 'TOKUSDT:x', sym: 'TOKUSDT', ev_day: evDay, frac: 0.05, entry_ts: entryTs(evDay), exit_ts: exitTs(evDay) };
  const book = newBook(T0), snaps = [];
  for (let i = 0; i <= 10; i++) {
    const s = snap(i, i < 2 ? 1 : 0.9, 0.01, 0.0001);
    snaps.push(s);
    step(book, s, snaps, i === 0 ? [e] : [], s.t);
    if (i === 0) assert.ok(book.pending[e.id]);
    if (i === 2) assert.equal(book.open[e.id].entry_px, 0.9);
  }
  assert.equal(book.closed.length, 1);
  const c = book.closed[0];
  const bk = (1 + R) ** 8 - 1;
  assert.ok(Math.abs(c.price_bp - bk * 1e4) < 1e-6, 'token flat after entry, so price pnl = basket');
  // funding: 8 marks x (token 0.0001 - basket mean 0.0001/13) x 3 x 1e4
  assert.ok(Math.abs(c.funding_bp_est - 24 * 12 / 13) < 1e-6);
  assert.ok(Math.abs(c.net_bp - (bk * 1e4 + 24 * 12 / 13 - UB.cost_bp)) < 1e-6);
  assert.equal(summary(book).verdict, `표본 부족 1/${UB.min_trades}`);
});

test('step: late snapshots skip the entry instead of entering at a worse time', () => {
  const evDay = T0 + 8 * DAY;
  const e = { id: 'T:y', sym: 'TOKUSDT', ev_day: evDay, frac: 0.05, entry_ts: entryTs(evDay), exit_ts: exitTs(evDay) };
  const book = newBook(T0);
  step(book, snap(0, 1), [snap(0, 1)], [e], T0);
  step(book, snap(4, 1), [snap(0, 1), snap(4, 1)], [], T0 + 4 * DAY);
  assert.equal(Object.keys(book.open).length, 0);
  assert.equal(book.skipped.missed_entry, 1);
  // events first seen after their entry time are ignored
  step(book, snap(5, 1), [snap(5, 1)], [e], T0 + 5 * DAY);
  assert.equal(book.pending[e.id], undefined, 'an event past its entry time is never registered (pre registration only)');
});
