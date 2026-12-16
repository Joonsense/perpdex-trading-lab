import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tally, programOf } from './fcscalp/points-own.mjs';
test('tally counts live closes since the epoch per funded venue', () => {
  const t = tally([
    { mode: 'live', kind: 'close', at: 10, venue: 'pacifica', size: 100, entry: 1, px: 1.1, held_h: 2, pnl_usd: 0.5 },
    { mode: 'live', kind: 'close', at: 1, venue: 'pacifica', size: 100, entry: 1, px: 1, held_h: 2 },
    { mode: 'dry', kind: 'close', at: 10, venue: 'ondo', size: 1, entry: 1 },
    { mode: 'live', kind: 'close', at: 10, venue: 'binance', size: 1, entry: 1 },
  ], 5);
  assert.deepEqual(t.pacifica, { trades: 1, volume_usd: 210, pos_usd_h: 200, pnl_usd: 0.5 });
  assert.equal(t.ondo.trades, 0); assert.equal(t.binance, undefined);
});
test('programOf reads the registry and never converts points', () => {
  assert.equal(programOf('pacifica').status, 'active'); assert.equal(programOf('extended').status, 'ended');
});
