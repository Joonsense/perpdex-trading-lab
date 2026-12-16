import test from 'node:test';
import assert from 'node:assert/strict';
import { arDecide } from '../lib/fcscalp/autorestart.mjs';

const s0 = { start: 'aaaaaaaa1', seen: null, seenAt: null };
test('same head never restarts', () => { assert.equal(arDecide(s0, { head: 'aaaaaaaa1', now: 1e9 }).restart, false); });
test('new head waits for settle then restarts', () => {
  let r = arDecide(s0, { head: 'bbbbbbbb2', now: 0 }); assert.equal(r.restart, false);
  r = arDecide(r.st, { head: 'bbbbbbbb2', now: 60_000 }); assert.equal(r.restart, false);
  r = arDecide(r.st, { head: 'bbbbbbbb2', now: 120_000 }); assert.equal(r.restart, true); assert.match(r.reason, /aaaaaaaa -> bbbbbbbb/);
});
test('another commit resets the settle clock', () => {
  let r = arDecide(s0, { head: 'b', now: 0 });
  r = arDecide(r.st, { head: 'c', now: 119_000 }); r = arDecide(r.st, { head: 'c', now: 200_000 }); assert.equal(r.restart, false);
  r = arDecide(r.st, { head: 'c', now: 239_000 }); assert.equal(r.restart, true);
});
test('busy bar or off switch holds', () => {
  let r = arDecide(s0, { head: 'b', now: 0 });
  assert.equal(arDecide(r.st, { head: 'b', now: 1e6, busy: true }).restart, false);
  assert.equal(arDecide(r.st, { head: 'b', now: 1e6, off: true }).restart, false);
});
test('git failure never restarts', () => { assert.equal(arDecide(s0, { head: null, now: 1e9 }).restart, false); });
