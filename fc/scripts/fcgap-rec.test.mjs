import test from 'node:test';
import assert from 'node:assert/strict';
import { vwap, quote, gapOf, step, accrueFunding, summarize, GAPREC } from '../lib/fcgap/rec.mjs';

const bk = (bid, ask, sz = 10) => quote({ bids: [{ px: bid, sz }], asks: [{ px: ask, sz }] });

test('vwap walks levels and returns null when the book is thinner than the notional', () => {
  assert.equal(vwap([{ px: 10, sz: 5 }, { px: 11, sz: 100 }], 50), 10);
  const v = vwap([{ px: 10, sz: 5 }, { px: 11, sz: 100 }], 100); // 50 at 10 + 50 at 11
  assert.ok(Math.abs(v - 100 / (5 + 50 / 11)) < 1e-9);
  assert.equal(vwap([{ px: 10, sz: 1 }], 100), null);
});

test('quote rejects crossed books', () => {
  assert.equal(quote({ bids: [{ px: 10, sz: 100 }], asks: [{ px: 9, sz: 100 }] }), null);
});

test('gapOf uses the detector rule: gap - (2*fees + half spreads) >= 10bp', () => {
  const a = bk(99.99, 100), b = bk(100.2, 100.21); // gap ~ 20bp, spreads ~1bp each, fees 2.5+0 -> cost ~6
  const g = gapOf(a, b, 2.5, 0);
  assert.ok(g.signal && g.excess > 10 && g.fillable);
  assert.equal(gapOf(a, bk(100.1, 100.11), 2.5, 0).signal, false);
});

test('step fills one sample after the signal, exits when the close is executable, charges fees', () => {
  const st = {}, key = 'X:extended>lighter';
  const B = (a, b) => ({ [key]: { a, b, feeA: 2.5, feeB: 0, cat: 'Crypto' } });
  assert.deepEqual(step(st, B(bk(99.99, 100), bk(100.2, 100.21)), 0), []);
  assert.ok(st.pending[key] && !st.open[key]);
  step(st, B(bk(100.04, 100.05), bk(100.2, 100.21)), 10_000); // filled at the NEXT sample's prices
  assert.equal(st.open[key].e.a, 100.05);
  assert.equal(st.open[key].e.b, 100.2);
  step(st, B(bk(100.1, 100.11), bk(100.05, 100.06)), 20_000); // B ask 100.06 <= A bid 100.1 -> exit decided
  assert.equal(st.pending[key].reason, 'gap_closed');
  const [t] = step(st, B(bk(100.1, 100.11), bk(100.05, 100.06)), 30_000);
  assert.equal(t.reason, 'gap_closed');
  const mark = ((100.1 / 100.05 - 1) - (100.06 / 100.2 - 1)) * 1e4;
  assert.equal(t.pnl_bps, Math.round((mark - 5) * 100) / 100);
  assert.equal(st.counts.entries, 1);
});

test('thin books count as thin, not entries; max hold forces exit', () => {
  const st = {}, key = 'Y:extended>lighter';
  const thin = { bids: [{ px: 100.2, sz: 0.1 }], asks: [{ px: 100.21, sz: 0.1 }] };
  step(st, { [key]: { a: bk(99.99, 100), b: quote(thin), feeA: 2.5, feeB: 0 } }, 0);
  assert.equal(st.counts.thin, 1);
  assert.deepEqual(st.pending, {});
  const s2 = { open: { [key]: { key, c: 'Y', entry_T: 0, e: { a: 100, b: 100.2 }, sig: { gap: 20, excess: 12 }, fee: 5, funding_bps: 0 } } };
  const B = { [key]: { a: bk(100, 100.01), b: bk(100.3, 100.31), feeA: 2.5, feeB: 0 } };
  step(s2, B, GAPREC.max_hold_h * 3_600_000);
  assert.equal(s2.pending[key].reason, 'max_hold');
});

test('accrueFunding: short funding minus long funding, once per hour', () => {
  const st = { open: { k: { key: 'Z:extended>lighter', c: 'Z', entry_T: 0, funding_bps: 0, funding_h: 0 } } };
  const rows = [['extended', 'Z', 1, 1, 1, 0.0001, 0], ['lighter', 'Z', 1, 1, 1, 0.0003, 0]];
  accrueFunding(st, rows, 3_600_000);
  accrueFunding(st, rows, 3_600_000);
  assert.ok(Math.abs(st.open.k.funding_bps - 2) < 1e-9);
  assert.equal(st.open.k.funding_h, 1);
});

test('summarize groups by direction', () => {
  const s = summarize([{ dir: 'a>b', pnl_bps: 10, held_h: 1, reason: 'gap_closed' }, { dir: 'a>b', pnl_bps: -4, held_h: 3, reason: 'max_hold' }]);
  assert.equal(s[0].n, 2); assert.equal(s[0].mean, 3); assert.equal(s[0].win, 50); assert.equal(s[0].closed_pct, 50);
});

test('take profit variant exits as soon as the executable net reaches tp, then the coin can enter again', async () => {
  const { variantLim } = await import('../lib/fcgap/rec.mjs');
  const lim = variantLim('tp2_4h');
  assert.equal(lim.tp_bps, 2); assert.equal(lim.max_hold_h, 4); assert.equal(lim.version, 'gaprec-1:tp2_4h');
  const key = 'Q:extended>lighter';
  // entered at A 100, B 100.2, fees 5bp; now A vbid 100.09 / B vask 100.21 -> mark ~ 9 - 1 = 8bp, net ~3 >= 2 (not closable: 100.21 > 100.09)
  const st = { open: { [key]: { key, c: 'Q', entry_T: 0, e: { a: 100, b: 100.2 }, sig: { gap: 20, excess: 12 }, fee: 5, funding_bps: 0 } } };
  const B = { [key]: { a: bk(100.09, 100.1), b: bk(100.2, 100.21), feeA: 2.5, feeB: 0 } };
  step(st, B, 10_000, lim);
  assert.equal(st.pending[key].reason, 'take_profit');
  const [t] = step(st, B, 20_000, lim);
  assert.equal(t.reason, 'take_profit'); assert.ok(t.pnl_bps >= 2); assert.equal(t.v, 'gaprec-1:tp2_4h');
  assert.equal(st.open[key], undefined);
  // baseline (no tp) keeps holding on the same books
  const base = { open: { [key]: { ...structuredClone(t), key, c: 'Q', entry_T: 0, e: { a: 100, b: 100.2 }, sig: { gap: 20, excess: 12 }, fee: 5, funding_bps: 0 } } };
  step(base, B, 10_000);
  assert.deepEqual(base.pending, {});
});
