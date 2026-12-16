// Global live kill switch (owner 2026-12-03, ops review B9): ~/.perpdex-lab/KILL stops new risk in scripts/fcexec/fcexec.py.
// Runs the real main() with the venue order functions stubbed, so nothing is signed or sent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DIR = path.join(path.dirname(new URL(import.meta.url).pathname), 'fcexec');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fckill-'));
const KILL = path.join(tmp, 'KILL');

const run = (req, { kill = false, send = '1' } = {}) => {
  if (kill) fs.writeFileSync(KILL, ''); else fs.rmSync(KILL, { force: true });
  const code = `
import asyncio, json, sys
sys.path.insert(0, ${JSON.stringify(DIR)})
import fcexec as F
F.need_env = lambda names: []
F.bybit_orders = lambda orders, send: [{"client_id": o["client_id"], "sent": send} for o in orders]
F.pacifica_cancel = lambda orders, send: [{"client_id": o["client_id"], "cancel_sent": send} for o in orders]
async def lv(venue, syms, want, send): return {"sent": send}
F.levcfg = lv
asyncio.run(F.main())`;
  return JSON.parse(execFileSync('python3', ['-c', code], { input: JSON.stringify(req), encoding: 'utf8',
    env: { ...process.env, FCEXEC_SEND: send, FC_KILL_FILE: KILL } }));
};
const order = (orders) => ({ cmd: 'order', venue: 'bybit', send: true, orders });
const open = { sym: 'BTCUSDT', side: 'buy', size: '0.001', limit_px: '1', client_id: 'a', reduce_only: false };
const close = { ...open, side: 'sell', client_id: 'b', reduce_only: true };

test('kill off: orders go through unchanged', () => {
  const r = run(order([open]));
  assert.equal(r.ok, true); assert.equal(r.result[0].sent, true);
});

test('kill on: a new risk order is refused with the reason', () => {
  const r = run(order([open]), { kill: true });
  assert.equal(r.ok, false); assert.match(r.error, /KILL switch on .*1 new risk order/);
});

test('kill on: a mixed request is refused whole (no partial send)', () => {
  const r = run(order([open, close]), { kill: true });
  assert.equal(r.ok, false);
});

test('kill on: reduce_only closes still go out', () => {
  const r = run(order([close]), { kill: true });
  assert.equal(r.ok, true); assert.equal(r.result[0].sent, true);
});

test('kill on: cancels still go out, leverage changes are refused', () => {
  assert.equal(run({ cmd: 'cancel', venue: 'pacifica', send: true, orders: [{ client_id: 'c' }] }, { kill: true }).ok, true);
  const lv = run({ cmd: 'levcfg', venue: 'bybit', send: true, syms: ['BTCUSDT'], want: 3 }, { kill: true });
  assert.equal(lv.ok, false); assert.match(lv.error, /leverage change refused/);
});

test('kill on: dry runs (send false or FCEXEC_SEND unset) are untouched', () => {
  assert.equal(run({ ...order([open]), send: false }, { kill: true }).ok, true);
  assert.equal(run(order([open]), { kill: true, send: '0' }).ok, true);
});

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
