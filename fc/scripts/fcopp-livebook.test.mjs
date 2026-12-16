// Paradex live gap book (lib/fcopp/livebook.mjs): parsers, one moment snapshot, Paradex only signals. No network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.FCOPP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fcopp-live-test-'));
const { canonicalize } = await import('../lib/venues.mjs');
const { takerOf, orderApi, feeKnown } = await import('../lib/fcopp/config.mjs');
const { paradexQuotes, extendedQuotes, bybitQuotes, liveSnap, withParadex, bboRows, LIVE } = await import('../lib/fcopp/livebook.mjs');
const { detectPriceGap } = await import('../lib/fcopp/detect.mjs');
const { paradexRows } = await import('../lib/fcopp/minorder.mjs');
const { newBook, stepPaper } = await import('../lib/fcopp/paper.mjs');

const T = Date.parse('2026-11-19T08:00:00Z'), at = T + 20 * 60_000;
const PDX = { results: [
  { symbol: 'ETH-USD-PERP', bid: '1800', ask: '1800.2', mark_price: '1800.1', funding_rate: '0.00008', funding_interval_minutes: 480, open_interest: '2000', volume_24h: '1e6' },
  { symbol: 'kBONK-USD-PERP', bid: '0.010', ask: '0.0101', mark_price: '0.01005', funding_rate: '0', open_interest: '1e6' },
  { symbol: 'ETH-USD-29NOV26-2000-C', bid: '1', ask: '2', mark_price: '1.5' },
] };
const EXT = [{ venue_symbol: 'ETH-USD', canonical: 'ETH', bid_px: 1806, ask_px: 1806.1, mark_px: 1806, index_px: 1806, funding_1h: 0.00001, oi_usd: 5e7, vol24_usd: 1e8, category: 'L1' },
  { venue_symbol: 'SOL-USD', canonical: 'SOL', bid_px: 80, ask_px: 80.01, mark_px: 80, oi_usd: 1e7 }];
const BYB = { ETHUSDT: { bid: 1800.1, ask: 1800.15, oi: 1e9 }, '1000BONKUSDT': { bid: 0.0100, ask: 0.01001 } };

test('paradex: perps only, kBONK per coin, funding per hour, fee from the market spec (API taker 2bp), order API', () => {
  assert.deepEqual(canonicalize('paradex', 'ETH-USD-PERP'), { canonical: 'ETH', multiplier: 1, session: null });
  assert.equal(canonicalize('paradex', 'ETH-USD-29NOV26-2000-C'), null);
  assert.equal(canonicalize('paradex', 'kBONK-USD-PERP').multiplier, 1000);
  const q = paradexQuotes(PDX, at);
  assert.equal(q.length, 2);
  const eth = q.find((x) => x.c === 'ETH');
  assert.equal(eth.f1h, 0.00001); // 8h rate / 8
  assert.equal(eth.oi, 2000 * 1800.1);
  assert.ok(Math.abs(q.find((x) => x.c === 'BONK').bid - 0.00001) < 1e-12);
  assert.deepEqual(takerOf('paradex'), { bps: 2, basis: 'venue_market_spec' });
  assert.ok(feeKnown(takerOf('paradex')) && !feeKnown(takerOf('okx')));
  assert.equal(orderApi('paradex'), true);
});

test('live snap: one moment, coins outside Paradex dropped, a late venue left out', () => {
  const parts = [{ venue: 'paradex', at, quotes: paradexQuotes(PDX, at) }, { venue: 'extended', at: at + 1000, quotes: extendedQuotes(EXT, at + 1000) },
    { venue: 'bybit', at: at + LIVE.max_skew_ms + 1, quotes: bybitQuotes(BYB, at) }];
  const s = liveSnap(T, parts);
  assert.deepEqual(Object.keys(s.live.venues).sort(), ['extended', 'paradex']);
  assert.match(s.live.dropped[0], /bybit: skew/);
  assert.ok(!s.quotes.some((x) => x.c === 'SOL'));
  assert.equal(bboRows(s).length, s.quotes.length);
  assert.equal(liveSnap(T, [{ venue: 'paradex', at, quotes: [] }]).quotes.length, 0);
});

test('live gap: Paradex pairs only, judged with the 2bp Paradex fee, filled by the paper book an hour later', () => {
  const s = liveSnap(T, [{ venue: 'paradex', at, quotes: paradexQuotes(PDX, at) }, { venue: 'extended', at, quotes: extendedQuotes(EXT, at) }]);
  const opps = withParadex(detectPriceGap(s).opps);
  assert.equal(opps.length, 1);
  assert.equal(opps[0].key, 'ETH:paradex>extended');
  assert.equal(opps[0].src, 'live_bbo');
  assert.ok(!opps[0].quality.flags.includes('fee_assumed'));
  assert.equal(withParadex([{ type: 'price_gap', key: 'ETH:extended>lighter' }, { type: 'price_gap', key: 'ETH:lighter>paradex' }]).length, 1);
  const book = newBook('live');
  stepPaper(book, T, s, opps);
  const s2 = liveSnap(T + 3_600_000, [{ venue: 'paradex', at: at + 3_600_000, quotes: paradexQuotes(PDX, at + 3_600_000) }, { venue: 'extended', at: at + 3_600_000, quotes: extendedQuotes(EXT, at + 3_600_000) }]);
  stepPaper(book, T + 3_600_000, s2, []);
  assert.equal(book.open.length, 1);
  assert.equal(book.open[0].key, 'ETH:paradex>extended');
});

test('minorder: paradex rows take min_notional as the USD minimum', () => {
  const r = paradexRows({ results: [{ symbol: 'ETH-USD-PERP', asset_kind: 'PERP', min_notional: '10' }, { symbol: 'ETH-USD-29NOV26-2000-C', asset_kind: 'OPTION', min_notional: '1' }] });
  assert.deepEqual(r.map((x) => [x.canonical, x.min_quote]), [['ETH', 10]]);
});

// Variational (live-2): $1k quote with its own age, Lighter books only where Variational points, manual signals gated
const L2 = await import('../lib/fcopp/livebook.mjs');
const iso = (t) => new Date(t).toISOString();
const VAR = { listings: [
  { ticker: 'ZRO', mark_price: '1.43', funding_rate: '0.0876', open_interest: { long_open_interest: '900000', short_open_interest: '800000' },
    quotes: { updated_at: iso(at - 40_000), base: { bid: '1.4291', ask: '1.4293' }, size_1k: { bid: '1.4290', ask: '1.4293' } } },
  { ticker: 'OLD', mark_price: '2', quotes: { updated_at: iso(at - 200_000), size_1k: { bid: '1.99', ask: '2.01' } } },
  { ticker: 'ETH', mark_price: '1800', open_interest: { long_open_interest: '1e7', short_open_interest: '1e7' }, quotes: { updated_at: iso(at - 10_000), size_1k: { bid: '1800', ask: '1800.3' } } },
] };
const LM = [{ venue_symbol: 'ZRO', canonical: 'ZRO', market_id: 1, mark_px: 1.4329, funding_1h: 0, oi_usd: 5e6 },
  { venue_symbol: 'ETH', canonical: 'ETH', market_id: 2, mark_px: 1800.2, oi_usd: 1e9 }, { venue_symbol: 'SOL', canonical: 'SOL', market_id: 3, mark_px: 80, oi_usd: 1e8 }];

test('variational: size_1k quote, yearly funding per hour, stale quotes left out, age kept', () => {
  const q = L2.variationalQuotes(VAR, at);
  assert.deepEqual(q.map((x) => x.c), ['ZRO', 'ETH']);
  const z = q[0];
  assert.equal(z.bid, 1.429); assert.equal(z.ask, 1.4293); assert.equal(z.age_s, 40); assert.equal(z.oi, 1700000);
  assert.ok(Math.abs(z.f1h - 0.0876 / 8760) < 1e-15);
  assert.deepEqual(takerOf('variational'), { bps: 0, basis: 'venue_table' });
  assert.equal(orderApi('variational'), false);
});

test('lighter picks: only coins Variational points at, plus coins the book holds', () => {
  const vq = L2.variationalQuotes(VAR, at);
  assert.deepEqual(L2.lighterPicks(vq, LM).map((m) => m.canonical), ['ZRO']); // ETH is 0.3bp off, SOL not on Variational
  assert.deepEqual(L2.lighterPicks(vq, LM, new Set(['SOL'])).map((m) => m.canonical), ['SOL', 'ZRO']);
});

test('lighter picks: a second quota from Extended, only where its mid is off the Lighter mark', () => {
  const vq = L2.variationalQuotes(VAR, at);
  const ext = [{ c: 'SOL', bid: 80.9, ask: 81.1 }, { c: 'ETH', bid: 1800.1, ask: 1800.3 }];
  assert.deepEqual(L2.lighterPicks(vq, LM, new Set(), ext).map((m) => m.canonical), ['ZRO', 'SOL']); // SOL ~125bp off, ETH within 5bp
  assert.deepEqual(L2.lighterPicks([], LM, new Set(), ext).map((m) => m.canonical), ['SOL']);
});

test('variational gap: one moment, manual signal, alerts off until the live book backs it, once a day per pair', () => {
  const vq = L2.variationalQuotes(VAR, at);
  const lq = [L2.lighterQuote(LM[0], { bid: 1.4329, ask: 1.4331 }, at + 2000)];
  const s = L2.liveSnap(T, [{ venue: 'variational', at, quotes: vq }, { venue: 'lighter', at: at + 2000, quotes: lq }]);
  assert.equal(s.quotes.filter((x) => x.venue === 'variational').length, 2); // 40 s old quote kept (age bound, not skew)
  const opps = L2.withAnchor(detectPriceGap(s).opps);
  assert.equal(opps[0].key, 'ZRO:variational>lighter');
  const sig = L2.manualSignals(opps, orderApi, at);
  assert.equal(sig.length, 1);
  assert.deepEqual(sig[0].manual, ['variational']);
  assert.ok(sig[0].net_bps >= L2.LIVE.manual_min_net_bps);
  assert.equal(L2.manualSignals([{ ...opps[0], key: 'ZRO:extended>lighter' }], orderApi).length, 0); // both legs have an order API
  const trades = (n, pnl) => Array.from({ length: n }, () => ({ type: 'price_gap', key: 'ZRO:variational>lighter', pnl_bps: pnl }));
  assert.equal(L2.manualGate(trades(19, 5), orderApi).on, false);
  assert.equal(L2.manualGate(trades(20, -1), orderApi).on, false);
  assert.equal(L2.manualGate([...trades(20, 5), { type: 'price_gap', key: 'X:extended>lighter', pnl_bps: -999 }], orderApi).on, true);
  const c1 = L2.manualChange({}, sig, at);
  assert.equal(c1.fresh.length, 1);
  assert.equal(L2.manualChange(c1.sent, sig, at + 3_600_000).fresh.length, 0);
  assert.equal(L2.manualChange(c1.sent, sig, at + L2.LIVE.manual_repeat_ms + 1).fresh.length, 1);
  const txt = L2.manualText({ manual_fresh: sig });
  assert.match(txt, /수동 신호 1건/); assert.match(txt, /ZRO: variational 롱/);
  assert.equal(L2.manualText({ manual_fresh: [] }), null);
});

test('live snap: Variational alone anchors, a slow Lighter book left out', () => {
  const vq = L2.variationalQuotes(VAR, at);
  const late = L2.lighterQuote(LM[0], { bid: 1.4329, ask: 1.4331 }, at + L2.LIVE.max_skew_ms + 5000);
  const s = L2.liveSnap(T, [{ venue: 'paradex', at, quotes: [], error: 'down' }, { venue: 'variational', at, quotes: vq }, { venue: 'lighter', at: at + 1000, quotes: [late] }]);
  assert.equal(s.quotes.filter((x) => x.venue === 'lighter').length, 0);
  assert.ok(s.live.dropped.some((x) => /paradex: down/.test(x)) && s.live.dropped.some((x) => /lighter: 1 stale/.test(x)));
});

test('splitMismatch: a gap above max_gap_bps is two products, not a price gap', async () => {
  const { splitMismatch, LIVE } = await import('../lib/fcopp/livebook.mjs');
  const opps = [{ key: 'OPENAI:variational>bybit', gap_bps: 138 }, { key: 'ZRO:variational>lighter', gap_bps: 35 }, { key: 'X:a>b', gap_bps: -LIVE.max_gap_bps - 1 }];
  const { kept, mismatch } = splitMismatch(opps);
  assert.deepEqual(kept.map((o) => o.key), ['ZRO:variational>lighter']);
  assert.deepEqual(mismatch.map((o) => o.key), ['OPENAI:variational>bybit', 'X:a>b']);
});
