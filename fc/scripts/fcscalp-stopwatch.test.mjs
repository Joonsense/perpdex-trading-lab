import test from 'node:test';
import assert from 'node:assert/strict';
import { stopAlerts, STOP_WATCH } from '../lib/fcscalp/stopwatch.mjs';

const H = 3600_000;
test('a new STOP sends one line, a quiet repeat sends nothing', () => {
  const a = stopAlerts({ 'dir_exec.STOP': 'x reconcile', 'exec.STOP': null }, {}, 0);
  assert.equal(a.lines.length, 1);
  assert.match(a.lines[0], /dir_exec\.STOP = x reconcile/);
  const b = stopAlerts({ 'dir_exec.STOP': 'x reconcile', 'exec.STOP': null }, a.state, H);
  assert.equal(b.lines.length, 0);
  assert.deepEqual(b.state, a.state);
});
test('a STOP that stays is reminded every 6 h with its age', () => {
  const a = stopAlerts({ 'dir_exec.STOP': 'n' }, {}, 0);
  const b = stopAlerts({ 'dir_exec.STOP': 'n' }, a.state, STOP_WATCH.remind_ms);
  assert.equal(b.lines.length, 1);
  assert.match(b.lines[0], /6\.0시간째/);
  assert.equal(b.state['dir_exec.STOP'].first_at, 0);
});
test('a changed note alerts again, a cleared STOP sends one line then nothing', () => {
  const a = stopAlerts({ 'exec.STOP': 'a' }, {}, 0);
  const b = stopAlerts({ 'exec.STOP': 'b' }, a.state, 1);
  assert.equal(b.lines.length, 1);
  const c = stopAlerts({ 'exec.STOP': null }, b.state, 2);
  assert.deepEqual(c.lines, ['실거래 정지 해제됨: exec.STOP']);
  assert.deepEqual(c.state, {});
  assert.equal(stopAlerts({ 'exec.STOP': null }, c.state, 3).lines.length, 0);
});
