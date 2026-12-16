import { test } from 'node:test';
import assert from 'node:assert/strict';
import { multiPickOrder, MULTI_PICK } from '../lib/fcscalp/explore.mjs';

const p = (coin, ct) => ({ coin, ct });
const ctOk = (x) => !!x.ct;

test('mp-1: first pick always, then only counter trend extras', () => {
  const out = multiPickOrder([p('A', false), p('B', false), p('C', true), p('D', true)], ctOk);
  assert.deepEqual(out.map((x) => x.coin), ['A', 'C', 'D']);
});

test('mp-1: no repeated coin, empty input', () => {
  assert.deepEqual(multiPickOrder([], ctOk), []);
  assert.deepEqual(multiPickOrder([p('A', true), p('A', true), p('B', true)], ctOk).map((x) => x.coin), ['A', 'B']);
});

test('mp-1: max_sent 1 keeps the old one pick behaviour', () => {
  assert.deepEqual(multiPickOrder([p('A', true), p('B', true)], ctOk, { max_sent: 1 }).map((x) => x.coin), ['A']);
  assert.equal(MULTI_PICK.max_sent, 2);
});
