// live_epoch.json starts the live record from zero (owner 2026-12-15); paper rows and the file itself are untouched
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fcepoch-'));
process.env.FCOPP_DIR = dir;
const { readLedger, sinceEpoch, liveEpoch, LIVE_EPOCH_FILE } = await import('../lib/fcopp/direxec.mjs');

const rows = [{ at: 100, kind: 'close' }, { at: 200, kind: 'open' }, { at: 300, kind: 'close' }];
const put = (f, rs) => fs.writeFileSync(path.join(dir, f), rs.map((r) => JSON.stringify(r)).join('\n') + '\n');

test('sinceEpoch keeps rows at or after the epoch, all rows without one', () => {
  assert.deepEqual(sinceEpoch(rows, 200).map((r) => r.at), [200, 300]);
  assert.equal(sinceEpoch(rows, 0).length, 3);
});

test('readLedger live follows live_epoch.json, dry ignores it, no file = full history', () => {
  put('dir_trades.jsonl', rows); put('dir_trades_dry.jsonl', rows);
  assert.equal(liveEpoch(), 0);
  assert.equal(readLedger('live').length, 3);
  fs.writeFileSync(LIVE_EPOCH_FILE(), JSON.stringify({ at: 250 }));
  assert.equal(liveEpoch(), 250);
  assert.deepEqual(readLedger('live').map((r) => r.at), [300]);
  assert.equal(readLedger('dry').length, 3);
  assert.equal(fs.readFileSync(path.join(dir, 'dir_trades.jsonl'), 'utf8').trim().split('\n').length, 3);
  fs.writeFileSync(LIVE_EPOCH_FILE(), JSON.stringify({ at: 'x' }));
  assert.equal(readLedger('live').length, 3);
});
