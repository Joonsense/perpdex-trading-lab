import test from 'node:test';
import assert from 'node:assert/strict';
import { tagTitle, parseRss, newRows, tagsAt, normTitle } from '../lib/fcnews/tags.mjs';
import { slice } from './fcnews/slice.mjs';

test('tagTitle: headline rules and coins', () => {
  const a = tagTitle('Bitcoin plunges below $80K as $1.2B in longs liquidated');
  assert.deepEqual(a.tags, ['liquidation', 'crash']);
  assert.deepEqual(a.coins, ['BTC']);
  const b = tagTitle('Hyperliquid exploit drains vault; HYPE tumbles');
  assert.ok(b.tags.includes('hack') && b.tags.includes('crash'));
  assert.deepEqual(b.coins, ['HYPE']);
  assert.deepEqual(tagTitle('Fed holds rates, Powell speaks').tags, ['macro']);
  assert.deepEqual(tagTitle('A quiet day').tags, []);
  assert.deepEqual(tagTitle('Solar panels sold out').coins, []);
});

test('parseRss: title source pub, strips the source suffix', () => {
  const xml = `<rss><channel><item><title>Ether surges 8% &amp; more - CoinDesk</title><pubDate>Fri, 21 Nov 2026 09:00:00 GMT</pubDate><source url="x">CoinDesk</source></item><item><title>no date</title></item></channel></rss>`;
  const r = parseRss(xml);
  assert.equal(r.length, 1);
  assert.equal(r[0].title, 'Ether surges 8% & more');
  assert.equal(r[0].src, 'CoinDesk');
  assert.equal(r[0].pub, Date.parse('2026-11-21T09:00:00Z'));
});

test('newRows: dedupe, age cut, backfill flag', () => {
  const now = Date.parse('2026-11-21T10:00:00Z');
  const known = new Set([normTitle('Old one')]);
  const items = [{ title: 'Old one', pub: now }, { title: 'BTC crash', pub: now - 1000 }, { title: 'btc  CRASH', pub: now }, { title: 'stale', pub: now - 3 * 86400_000 }];
  const r = newRows(items, known, { now, backfill: true });
  assert.equal(r.length, 1);
  assert.equal(r[0].backfill, true);
  assert.equal(r[0].seen, now);
  assert.equal(newRows([{ title: 'x rally', pub: now }], new Set(), { now })[0].backfill, undefined);
});

test('tagsAt: window on known time, coin or market wide', () => {
  const t0 = 1_800_000_000;
  const rows = [
    { pub: 0, seen: (t0 - 600) * 1000, tags: ['crash'], coins: ['BTC'] },
    { pub: 0, seen: (t0 - 300) * 1000, tags: ['hack'], coins: ['SOL'] },
    { pub: 0, seen: (t0 - 100) * 1000, tags: ['macro'], coins: [] },
    { pub: 0, seen: (t0 + 60) * 1000, tags: ['rally'], coins: [] },          // after entry: unknown then
    { pub: (t0 - 200) * 1000, seen: (t0 + 900) * 1000, backfill: true, tags: ['etf'], coins: [] }, // backfill uses pub
    { pub: 0, seen: (t0 - 7200) * 1000, tags: ['outage'], coins: [] },        // too old
  ];
  assert.deepEqual(tagsAt(rows, 'ETH', t0).sort(), ['crash', 'etf', 'macro']);
  assert.deepEqual(tagsAt(rows, 'SOL', t0).sort(), ['crash', 'etf', 'hack', 'macro']);
});

test('slice: per regime tag rows vs none, min events', () => {
  const t0 = 1_800_000_000;
  const rows = [{ pub: 0, seen: (t0 - 60) * 1000, tags: ['crash'], coins: [] }];
  const trades = [];
  for (let i = 0; i < 12; i++) trades.push({ cell: `c${i}`, coin: 'BTC', ts_in: t0 + i, ts_out: t0 + 100, bps: 10, guard: null });
  for (let i = 0; i < 5; i++) trades.push({ cell: `d${i}`, coin: 'BTC', ts_in: t0 + 7200, ts_out: t0 + 7300, bps: -4, guard: null });
  const r = slice(trades, rows, { win: 3600, min: 10 });
  assert.equal(r.A.crash.n_ev, 12);
  assert.equal(r.A.crash.avg_bps, 10);
  assert.equal(r.A.none.n_ev, 5);
  assert.equal(r.C.crash, undefined);
});
