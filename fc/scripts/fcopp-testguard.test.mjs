// 2026-12-03: fixture books and trades landed in the live FCOPP_DIR when a test imported config.mjs before it set
// FCOPP_DIR. Under node --test an unset FCOPP_DIR must resolve to a temp folder, and a book lacking days must load.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

delete process.env.FCOPP_DIR;   // on purpose: import with it unset
const { FCOPP_DIR } = await import('../lib/fcopp/config.mjs');
const { MONEY_DIR } = await import('../lib/fcopp/money.mjs');
const D = await import('../lib/fcopp/direxec.mjs');
const LIVE = path.join(os.homedir(), '.perpdex-lab', 'fcopp');

test('under the test runner an unset FCOPP_DIR is a temp folder, never the live one', () => {
  assert.ok(process.env.NODE_TEST_CONTEXT, 'run with node --test');
  assert.notEqual(path.resolve(FCOPP_DIR), path.resolve(LIVE));
  assert.ok(FCOPP_DIR.startsWith(fs.realpathSync(os.tmpdir())) || FCOPP_DIR.startsWith(os.tmpdir()));
  assert.equal(MONEY_DIR, FCOPP_DIR);
});

test('a book file with open but no days / used / closed loads with them filled', () => {
  const f = path.join(FCOPP_DIR, 'dir_book_nodays.json');
  fs.writeFileSync(f, JSON.stringify({ open: { BTC: { venue: 'hyperliquid', side: 1, size: 0.001 } } }));
  const b = D.loadDirBook(f);
  assert.deepEqual(b.days, {}); assert.deepEqual(b.used, {}); assert.deepEqual(b.closed, []);
  assert.equal(b.open.BTC.size, 0.001);
  assert.equal(b.corrupt, undefined);
});
