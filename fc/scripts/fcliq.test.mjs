import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MIN, LQ, bucketLiq, parseTardis, parseKlines, events, trade, gridConfigs } from '../lib/fcliq/liq.mjs';

const T = Date.UTC(2026, 9, 1);

test('parseTardis reads microsecond timestamps; bucketLiq sums USD per side per minute', () => {
  const csv = 'exchange,symbol,timestamp,local_timestamp,id,side,price,amount\n'
    + `binance-futures,XUSDT,${T * 1000 + 5_000_000},0,,sell,2,100\n`
    + `binance-futures,XUSDT,${T * 1000 + 30_000_000},0,,buy,2,50\n`
    + `binance-futures,XUSDT,${(T + MIN) * 1000},0,,sell,2,10\n`;
  const rows = parseTardis(csv);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].ts, T + 5000);
  const b = bucketLiq(rows).get('XUSDT');
  assert.deepEqual(b.get(T), { buy: 100, sell: 200 });
  assert.deepEqual(b.get(T + MIN), { buy: 0, sell: 20 });
});

test('parseKlines accepts header or no header', () => {
  const k = parseKlines(`open_time,open,high,low,close\n${T},1,2,0.5,1.5\n${T + MIN},1.5,2,1,1.2`);
  assert.deepEqual(k.get(T), { o: 1, c: 1.5 });
  assert.equal(k.size, 2);
});

test('events need threshold, dominance, volume floor; cooldown blocks overlap', () => {
  const pv = 100e6;
  const m = new Map([[T, { buy: 0, sell: 150_000 }], [T + MIN, { buy: 0, sell: 10_000 }], [T + 20 * MIN, { buy: 300_000, sell: 0 }]]);
  const ev = events(m, pv, 0.001, 15);
  assert.equal(ev.length, 2);
  assert.equal(ev[0].m, T);
  assert.equal(ev[0].push, -1, 'longs liquidated push price down');
  assert.equal(ev[1].push, 1);
  assert.equal(events(m, pv, 0.001, 60).length, 1, 'second burst inside cooldown');
  assert.equal(events(m, 10e6, 0.0001, 15).length, 0, 'volume floor');
  const mixed = new Map([[T, { buy: 100_000, sell: 100_000 }]]);
  assert.equal(events(mixed, pv, 0.0005, 15).length, 0, 'no dominance');
});

test('trade enters next minute open, exits close of minute m+H, fade is against the push', () => {
  const k = new Map([[T + MIN, { o: 100, c: 100 }], [T + 15 * MIN, { o: 101, c: 101 }]]);
  const ev = { m: T, push: -1 };
  const f = trade(ev, k, 15, 'fade');
  assert.ok(Math.abs(f.gross_bp - 100) < 1e-9);
  assert.ok(Math.abs(f.net_bp - (100 - LQ.cost_bp)) < 1e-9);
  assert.equal(f.entry_ts, T + MIN);
  assert.equal(f.exit_ts, T + 16 * MIN);
  assert.ok(Math.abs(trade(ev, k, 15, 'follow').gross_bp + 100) < 1e-9);
  assert.equal(trade(ev, k, 60, 'fade'), null, 'exit kline missing');
  assert.equal(gridConfigs().length, 18);
});
