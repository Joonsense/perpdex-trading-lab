// Wallet entry follow (lib/fcopp/follow.mjs): the exit rule on synthetic 1m paths, filters, verdicts and the read only
// /api/opps/follow against a temp FCOPP_DIR. No DB, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fcopp-follow-test-'));
process.env.FCOPP_DIR = TMP;
const F = await import('../lib/fcopp/follow.mjs');
const { oppsApi } = await import('../lib/fcopp/api.mjs');
const { writeJ, fp } = await import('../lib/fcopp/store.mjs');

const H = 3_600_000, M = 60_000, DAYMS = 24 * H;
const T0 = Date.parse('2026-11-01T00:01:00Z');
const RT = 2 * (F.FEE_SIDE_BPS + F.SLIP_SIDE_BPS); // taker round trip
// path from a list of [hi, lo, cl] minutes
const P = (mins) => ({ hi: Int16Array.from(mins.map((x) => x[0])), lo: Int16Array.from(mins.map((x) => x[1])), cl: Int16Array.from(mins.map((x) => x[2])) });
const flat = (n, v = 0) => Array.from({ length: n }, () => [v + 2, v - 2, v]);
const E = (o = {}) => ({ id: 'x', coin: 'BTC', dir: 'long', labels: ['whale'], address: '0xa', t0: T0, hour: T0 - 21 * M, len: 60, f: [], ...o });
const rule = (o = {}) => ({ tp_bps: 30, sl_bps: 40, hold_min: 60, lag_min: 0, tp_maker: false, ...o });

test('tradeOf: take profit on the minute the high reaches it, costs both sides', () => {
  const p = P([...flat(3), [31, 0, 20], ...flat(56, 20)]);
  const t = F.tradeOf(E(), p, rule());
  assert.equal(t.reason, 'tp');
  assert.equal(t.gross_bps, 30);
  assert.equal(t.held_min, 4);
  assert.equal(t.net_bps, Math.round((30 - RT) * 10) / 10);
});

test('tradeOf: short mirrors, stop first when one minute touches both', () => {
  const both = P([[50, -50, 0], ...flat(59)]);
  assert.equal(F.tradeOf(E(), both, rule()).reason, 'sl');
  assert.equal(F.tradeOf(E({ dir: 'short' }), both, rule()).reason, 'sl');
  const down = P([...flat(2), [0, -35, -30], ...flat(57, -30)]);
  const s = F.tradeOf(E({ dir: 'short' }), down, rule());
  assert.equal(s.reason, 'tp');
  assert.equal(s.gross_bps, 30);
});

test('tradeOf: a jump past the stop fills inside that minute, not at the stop', () => {
  const jump = P([...flat(5), [-60, -80, -70], ...flat(54, -70)]);
  const t = F.tradeOf(E(), jump, rule());
  assert.equal(t.reason, 'sl');
  assert.equal(t.gross_bps, -70);
  const touch = P([...flat(5), [0, -45, -10], ...flat(54, -10)]);
  assert.equal(F.tradeOf(E(), touch, rule()).gross_bps, -40);
});

test('tradeOf: time stop at the last close; maker take profit is cheaper; too short a path is pending', () => {
  const t = F.tradeOf(E(), P(flat(60, 7)), rule());
  assert.equal(t.reason, 'time');
  assert.equal(t.gross_bps, 7);
  assert.equal(t.held_min, 60);
  const tp = P([[31, 0, 30], ...flat(59, 30)]);
  const mk = F.tradeOf(E(), tp, rule({ tp_maker: true }));
  assert.equal(mk.cost_bps, F.FEE_SIDE_BPS + F.SLIP_SIDE_BPS + F.MAKER_SIDE_BPS);
  assert.equal(F.tradeOf(E({ len: 30 }), P(flat(30)), rule()), null);
});

test('tradeOf: funding for each hour boundary crossed, long pays positive', () => {
  // t0 = 00:01, a 120 minute hold crosses 01:00 and 02:00
  const t = F.tradeOf(E({ len: 120, f: [2, 3, 5] }), P(flat(120)), rule({ hold_min: 120 }));
  assert.equal(t.funding_bps, -5);
  const s = F.tradeOf(E({ len: 120, dir: 'short', f: [2, 3, 5] }), P(flat(120)), rule({ hold_min: 120 }));
  assert.equal(s.funding_bps, 5);
});

test('tradeOf: extra lag re-bases the entry at the close before', () => {
  const p = P([[10, -10, 20], ...flat(10, 20), [51, 20, 45], ...flat(60, 45)]);
  const t = F.tradeOf(E({ len: 72 }), p, rule({ lag_min: 1 }));
  assert.equal(t.reason, 'tp');
  assert.equal(t.t_in, T0 + M);
});

test('selectEntries: cohort reliability bar needs 30 known outcomes before the entry', () => {
  const es = [
    E({ id: 'a', cohort_prior: { whale: { n: 29, hit: 0.9 } } }),
    E({ id: 'b', cohort_prior: { whale: { n: 40, hit: 0.6 } } }),
    E({ id: 'c', cohort_prior: { whale: { n: 40, hit: 0.4 } } }),
    E({ id: 'd', coin: 'ZEC', dir: 'short', labels: ['small_sharp'], cohort_prior: { small_sharp: { n: 50, hit: 0.7 } } }),
  ];
  assert.deepEqual(F.selectEntries(es, { c_min_hit: 0.55 }).map((e) => e.id), ['b', 'd']);
  assert.deepEqual(F.selectEntries(es, { c_min_hit: 0.55, cohorts: ['whale'] }).map((e) => e.id), ['b']);
  assert.deepEqual(F.selectEntries(es, { majors: true }).map((e) => e.id), ['a', 'b', 'c']);
  assert.deepEqual(F.selectEntries(es, { dir: 'short' }).map((e) => e.id), ['d']);
});

test('verdictOf: never passes in sample; forward needs n 30 and 10 days', () => {
  assert.equal(F.verdictOf({ n: 0 }), 'no_trades');
  assert.equal(F.verdictOf({ n: 20, days: 12, ci: [1, 2] }), 'insufficient');
  assert.equal(F.verdictOf({ n: 50, days: 12, ci: [-5, -1] }), 'loses');
  assert.equal(F.verdictOf({ n: 50, days: 12, ci: [1, 5] }), 'in_sample_only');
  assert.equal(F.verdictOf({ n: 50, days: 12, ci: [1, 5] }, { forward: true }), 'passes');
  assert.equal(F.verdictOf({ n: 50, days: 12, ci: [-1, 5] }, { forward: true }), 'not_distinguishable');
});

test('mergeWindows and sanitizeRule', () => {
  assert.deepEqual(F.mergeWindows([[5, 9], [0, 3], [2, 6], [10, 12]]), [[0, 9], [10, 12]]);
  const r = F.sanitizeRule({ tp: 'x', sl: '-3', hold: '999999', lag: '7', maker: '1' });
  assert.deepEqual(r, { tp_bps: F.DEFAULT_RULE.tp_bps, sl_bps: 5, hold_min: F.PATH_MIN, lag_min: 7, tp_maker: true });
  assert.equal(F.binanceBase('kPEPE'), '1000PEPE');
  assert.equal(F.binanceBase('BTC'), 'BTC');
});

test('regimeAt: bull = last closed BTC daily above its 50 day mean and above 7 days before, no lookahead', () => {
  const D0 = Date.parse('2026-09-01T00:00:00Z');
  // 60 rising days then a crash day (index 60)
  const daily = Array.from({ length: 60 }, (_, i) => [D0 + i * DAYMS, 100 + i]).concat([[D0 + 60 * DAYMS, 50]]);
  // t0 inside day 60: day 60 not closed yet, so the crash is not seen
  const r = F.regimeAt(daily, D0 + 60 * DAYMS + 5 * H);
  assert.equal(r.bull, true);
  assert.equal(r.day, D0 + 59 * DAYMS);
  assert.equal(r.ret7d_bps, Math.round((159 / 152 - 1) * 1e4));
  // after day 60 closes the crash counts
  const r2 = F.regimeAt(daily, D0 + 61 * DAYMS);
  assert.equal(r2.bull, false);
  assert.equal(r2.above_ma50, false);
  // too little history
  assert.equal(F.regimeAt(daily, D0 + 40 * DAYMS), null);
  // above the mean but down over 7 days is not bull
  const d2 = Array.from({ length: 60 }, (_, i) => [D0 + i * DAYMS, i < 52 ? 100 + i : 200 - i]);
  const r3 = F.regimeAt(d2, D0 + 60 * DAYMS);
  assert.equal(r3.above_ma50, true);
  assert.equal(r3.bull, false);
});

test('selectEntries and parseFilters: regime filter drops untagged entries', () => {
  const es = [E({ id: 'a', regime: { bull: true } }), E({ id: 'b', regime: { bull: false } }), E({ id: 'c', regime: null })];
  assert.deepEqual(F.selectEntries(es, { regime: 'bull' }).map((e) => e.id), ['a']);
  assert.deepEqual(F.selectEntries(es, { regime: 'notbull' }).map((e) => e.id), ['b']);
  assert.deepEqual(F.selectEntries(es, { regime: 'all' }).map((e) => e.id), ['a', 'b', 'c']);
  assert.equal(F.parseFilters({ regime: 'bull' }).regime, 'bull');
  assert.equal(F.parseFilters({ regime: 'moon' }).regime, 'all');
});

test('api: follow says not ready without files, then simulates, mirrors and keeps the locked forward record apart', () => {
  assert.deepEqual(oppsApi(new URL('http://x/api/opps/follow')).body, { ready: false });
  // 40 days, 2 entries a day: long ones go up 50bp, short ones also go up (lose)
  const entries = [], parts = [];
  let off = 0;
  for (let d = 0; d < 40; d++) for (const dir of ['long', 'short']) {
    const t0 = T0 + d * DAYMS + (dir === 'short' ? H : 0);
    const mins = [...flat(10), [55, 0, 50], ...flat(F.PATH_MIN - 11, 50)];
    const p = P(mins);
    entries.push({ id: `${d}${dir}`, hour: t0 - 21 * M, t0, seen_at: t0 - M, address: '0xa', coin: 'BTC', dir, ntl: 5000, labels: [dir === 'long' ? 'whale' : 'small_sharp'],
      wallet_prior: { n: 0, hit: null }, cohort_prior: {}, px: 100, off, len: F.PATH_MIN, f: [] });
    parts.push(Buffer.from(Int16Array.from([...p.hi, ...p.lo, ...p.cl]).buffer)); off += 3 * F.PATH_MIN;
  }
  fs.mkdirSync(fp('follow'), { recursive: true });
  fs.writeFileSync(fp('follow', 'paths.bin'), Buffer.concat(parts));
  writeJ(fp('follow', 'entries.json'), { built_at: new Date(T0).toISOString(), entries: entries.length, with_path: entries.length, no_price_coins: [], entries });
  const b = oppsApi(new URL('http://x/api/opps/follow?tp=30&sl=40&hold=240&cohorts=whale')).body;
  assert.equal(b.ready, true);
  assert.equal(b.summary.n, 40);
  assert.equal(b.summary.reasons.tp, 40);
  assert.equal(b.verdict, 'in_sample_only');
  assert.ok(b.mirror.mean < 0);
  assert.equal(b.grid.length, F.GRID.tp.length);
  assert.equal(b.forward, null);
  assert.equal(b.by_cohort.find((x) => x.label === 'small_sharp').verdict, 'loses');
  assert.deepEqual(b.by_regime.map((x) => [x.regime, x.n, x.grid.length]), [['bull', 0, F.GRID.tp.length], ['notbull', 0, F.GRID.tp.length]]);
  assert.equal(b.regime_untagged, 80);
  // lock after day 30: forward counts only the 10 later long entries
  F.writeLock(F.sanitizeRule({ tp: 30, sl: 40, hold: 240 }), F.parseFilters({ cohorts: 'whale' }), 'test', T0 + 30 * DAYMS - M);
  const b2 = oppsApi(new URL('http://x/api/opps/follow')).body;
  assert.equal(b2.forward.summary.n, 10);
  assert.equal(b2.forward.verdict, 'insufficient');
  assert.equal(F.writeLock(F.DEFAULT_RULE, {}, '', T0 + 31 * DAYMS).history.length, 1);
});

test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));
