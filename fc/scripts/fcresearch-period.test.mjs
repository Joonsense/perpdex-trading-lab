import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('studyEnd rolls to UTC midnight and FC_END pins it', async () => {
  const { studyEnd } = await import('../lib/fcresearch/period.mjs');
  assert.equal(studyEnd({}, Date.UTC(2026, 10, 25, 4, 30)), Date.UTC(2026, 10, 25));
  assert.equal(studyEnd({ FC_END: '2026-11-18' }), Date.UTC(2026, 10, 18));
  assert.throws(() => studyEnd({ FC_END: 'nope' }));
});

test('writeSeries merge keeps old rows the refetch no longer covers, new rows win', async () => {
  process.env.FCRESEARCH_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fcr-'));
  const { writeSeries, readSeries } = await import('../lib/fcresearch/store.mjs');
  const meta = { venue: 'hyperliquid', symbol: 'BTC', kind: 'ohlcv', res: '1h', cols: ['ts', 'c'], step_ms: 3_600_000 };
  writeSeries(meta, [[1, 10], [2, 20], [3, 30]]);
  const m = writeSeries({ ...meta, merge: true }, [[2, 21], [3, 31], [4, 40]]);
  assert.equal(m.merged_old_rows, 1);
  assert.equal('merge' in m, false);
  const s = readSeries('hyperliquid', 'BTC', 'ohlcv', '1h');
  assert.deepEqual([...s.col.ts], [1, 2, 3, 4]);
  assert.deepEqual([...s.col.c], [10, 21, 31, 40]);
  const plain = writeSeries(meta, [[5, 50]]);
  assert.equal(plain.rows, 1);
});
