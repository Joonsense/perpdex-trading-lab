// Strategy lifecycle (lib/fcopp/strategy.mjs): champion switch, pause, revive, revert, params edits. No network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.FCOPP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fcopp-strat-test-'));
const { newRegistry, evaluate, championParams, setParams, addVariant, setState, registryText, variantStats } = await import('../lib/fcopp/strategy.mjs');

const DAY = 86_400_000, now = Date.parse('2026-11-20T12:00:00Z');
// n trades for a variant spread over `days` days, pnl from f(i)
const mk = (variant, ver, n, f, days = 10, end = now) => Array.from({ length: n }, (_, i) => ({ variant, ver, pnl_bps: f(i), exit_T: end - (i % days) * DAY - i * 60_000 }));
const good = (i) => 8 + (i % 5);           // steady positive
const bad = (i) => -10 - (i % 4);          // steady negative
const flat = (i) => (i % 2 ? 3 : -3);      // around zero

test('new registry: tp10_sl150 is champion, its params go to live', () => {
  const reg = newRegistry(now);
  const c = championParams(reg);
  assert.equal(c.variant, 'tp10_sl150');
  assert.equal(c.tp_bps, 10); assert.equal(c.sl_bps, 150); assert.equal(c.ver, 1);
});

test('champion with too few trades keeps the seat', () => {
  const reg = newRegistry(now);
  const { events } = evaluate(reg, [...mk('tp5_sl100', 1, 40, good)], { now, log: false });
  assert.equal(reg.champion, 'tp10_sl150');
  assert.ok(!events.some((e) => e.kind === 'champion'));
});

test('clearly better challenger takes the seat from a settled champion', () => {
  const reg = newRegistry(now);
  const { events } = evaluate(reg, [...mk('tp10_sl150', 1, 40, flat), ...mk('tp5_sl100', 1, 40, good)], { now, log: false });
  assert.equal(reg.champion, 'tp5_sl100');
  assert.equal(reg.variants.tp10_sl150.state, 'challenger');
  assert.ok(events.some((e) => e.kind === 'champion' && e.variant === 'tp5_sl100' && e.from === 'tp10_sl150'));
});

test('losing variant is paused; paused champion hands over to base fallback when nothing qualifies', () => {
  const reg = newRegistry(now);
  const { events } = evaluate(reg, mk('tp10_sl150', 1, 40, bad), { now, log: false });
  assert.equal(reg.variants.tp10_sl150.state, 'paused');
  assert.equal(reg.champion, 'base');
  assert.ok(events.some((e) => e.kind === 'pause'));
  assert.equal(championParams(reg).variant, 'base');
});

test('paused variant revives when its record since the pause is good', () => {
  const reg = newRegistry(now - 5 * DAY);
  evaluate(reg, mk('tp20_sl200', 1, 30, bad, 5, now - 5 * DAY), { now: now - 5 * DAY, log: false });
  assert.equal(reg.variants.tp20_sl200.state, 'paused');
  const after = mk('tp20_sl200', 1, 30, good, 4, now);
  const { events } = evaluate(reg, [...mk('tp20_sl200', 1, 30, bad, 5, now - 5 * DAY), ...after], { now, log: false });
  assert.equal(reg.variants.tp20_sl200.state, 'challenger');
  assert.ok(events.some((e) => e.kind === 'revive'));
});

test('edited params that do worse are reverted to the previous version', () => {
  const reg = newRegistry(now - 20 * DAY);
  setParams(reg, 'tp5_sl100', { tp_bps: 3 }, 'test edit', now - 10 * DAY);
  assert.equal(reg.variants.tp5_sl100.ver, 2);
  const tr = [...mk('tp5_sl100', 1, 30, good, 8, now - 10 * DAY), ...mk('tp5_sl100', 2, 30, flat, 8, now)];
  const { events } = evaluate(reg, tr, { now, log: false });
  const v = reg.variants.tp5_sl100;
  assert.ok(events.some((e) => e.kind === 'revert'));
  assert.equal(v.ver, 3);
  assert.equal(v.params.tp_bps, 5);
});

test('add, set state, text', () => {
  const reg = newRegistry(now);
  addVariant(reg, 'tp15_sl120', { tp_bps: 15, sl_bps: 120, max_hold_h: 24, min_net_bps: 12 }, 'test', now);
  assert.equal(reg.variants.tp15_sl120.state, 'challenger');
  setState(reg, 'tp15_sl120', 'champion', 'manual', now);
  assert.equal(reg.champion, 'tp15_sl120');
  assert.equal(reg.variants.tp10_sl150.state, 'challenger');
  setState(reg, 'tp20_sl200', 'paused', 'manual', now);
  assert.equal(reg.variants.tp20_sl200.state, 'paused');
  const txt = registryText(reg, variantStats(reg, [], now));
  assert.match(txt, /tp15_sl120/);
});
