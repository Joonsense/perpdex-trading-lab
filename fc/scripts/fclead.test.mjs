import { test } from 'node:test';
import assert from 'node:assert/strict';
import { moveOf, LEAD } from './fclead/rec.mjs';
import { summarize } from './fclead/report.mjs';
test('moveOf fires on 8bp within 2s and not on slower moves', () => {
  assert.equal(moveOf([[0, 100], [1500, 100.09]], 1500).side, 1);
  assert.equal(moveOf([[0, 100], [2500, 100.09]], 2500), null);
  assert.equal(moveOf([[0, 100], [1000, 99.9]], 1000).side, -1);
  assert.equal(moveOf([[0, 100], [1000, 100.05]], 1000), null);
  assert.equal(LEAD.move_bps, 8);
});
test('summarize signs follower moves by the Binance side', () => {
  const r = summarize([{ side: -1, t0: { binance: 100, pacifica: 100 }, marks: { 5: { pacifica: 99.9 } } }]);
  assert.equal(r.pacifica.later[5].avg_bps, 10); assert.equal(r.pacifica.later[5].pos_pct, 100);
});
