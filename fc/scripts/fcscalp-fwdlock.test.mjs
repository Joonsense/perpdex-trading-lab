import test from 'node:test';
import assert from 'node:assert/strict';
import { FWDLOCK, eventsOf, episodesOf, judge, fwdReport } from '../lib/fcscalp/fwdlock.mjs';

const C = FWDLOCK.cells[0];
const H = 3600, D = 86400;
const tr = (ts, bps, o = {}) => ({ cell: C, coin: 'X', rgk: 'dn-hi', ts_in: ts, bps, ...o });

test('eventsOf keeps locked regime, dedupes coin×hour, respects from/to', () => {
  const rows = [tr(100, 5), tr(200, 9), tr(100 + H, 7), tr(5 * H, 1, { rgk: 'dn-lo' }), tr(6 * H, 1, { cell: 'other' }), tr(7 * H, 3, { coin: 'Y' })];
  const ev = eventsOf(rows, { cell: C });
  assert.deepEqual(ev.map((e) => e.bps), [5, 7, 3]);
  assert.equal(eventsOf(rows, { cell: C, from_s: H }).length, 2);
  assert.equal(eventsOf(rows, { cell: C, to_s: H }).length, 1);
});

test('episodes split on gaps over 48h', () => {
  const ev = [{ ts_in: 0, bps: 1 }, { ts_in: 10 * H, bps: 3 }, { ts_in: 10 * H + 49 * H, bps: -2 }];
  const eps = episodesOf(ev);
  assert.equal(eps.length, 2);
  assert.deepEqual(eps.map((e) => e.n), [2, 1]);
});

const mk = (n, start, f) => Array.from({ length: n }, (_, i) => ({ ts_in: start + i * H, coin: `c${i}`, bps: f(i) }));

test('pass needs n, two episodes, t, ex top3, every episode positive', () => {
  const good = [...mk(20, 0, (i) => 40 + (i % 5) * 10), ...mk(20, 10 * D, (i) => 30 + (i % 4) * 10)];
  assert.equal(judge(good).verdict, 'pass');
  const one = mk(40, 0, (i) => 40 + (i % 5) * 10);
  const j1 = judge(one);
  assert.equal(j1.verdict, 'collecting');
  assert.ok(j1.missing.includes('episodes'));
  const badEp = [...mk(30, 0, (i) => 80 + (i % 5) * 10), ...mk(10, 10 * D, (i) => -20 - i)];
  const j2 = judge(badEp);
  assert.ok(j2.missing.includes('each_episode'));
  assert.notEqual(j2.verdict, 'pass');
});

test('fail once n reached with mean <= 0; few events stay collecting', () => {
  assert.equal(judge(mk(30, 0, (i) => (i % 2 ? -50 : 10))).verdict, 'fail');
  assert.equal(judge(mk(8, 0, () => 200)).verdict, 'collecting');
});

test('fwdReport counts only trades after locked_at, in-sample kept apart', () => {
  const lockAt = 1000 * D;
  const rows = [tr(10 * H, 500), tr(lockAt + 2 * H, -10), tr(lockAt + 3 * H, 20, { coin: 'Z' })];
  const lock = { version: 'fl-1', locked_at: lockAt * 1000, cells: [C], regimes: ['dn-hi'] };
  const r = fwdReport(lock, rows, 0).cells[C];
  assert.equal(r.forward.n, 2);
  assert.equal(r.forward.mean_bps, 5);
  assert.equal(r.in_sample.n, 1);
});

test('events continuing the crash running at lock time are skipped', () => {
  const lockAt = 1000 * D;
  const rows = [tr(lockAt - 2 * H, 50), tr(lockAt + 5 * H, 60, { coin: 'Z' }), tr(lockAt + 40 * H, 70, { coin: 'Q' }), tr(lockAt + 200 * H, 30, { coin: 'W' })];
  const lock = { version: 'fl-1', locked_at: lockAt * 1000, cells: [C], regimes: ['dn-hi'] };
  const f = fwdReport(lock, rows, 0).cells[C].forward;
  assert.equal(f.skipped_running, 2);
  assert.equal(f.n, 1);
  assert.equal(f.mean_bps, 30);
});
