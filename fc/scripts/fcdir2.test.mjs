// dir2: regime aware tsmom cells, the OOS gate with the 14 day brake, auto promote / demote, and the fam handed to stepDir.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.FCOPP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fcdir2-test-'));
const { prep, signalAt, runCoin, judge, promoOk, cfgId, COST_BPS } = await import('../lib/fcdir2/strategy.mjs');
const { judgeCell, buildFam, transitions, saveState, readState } = await import('../lib/fcdir2/engine.mjs');
const { pickUniverse, closedOnly, mergeBars } = await import('../lib/fcdir2/data.mjs');
const { cellLine } = await import('./fcdir2/run.mjs');

const H = 3600_000;
const T0 = Date.UTC(2026, 0, 1);
// closes -> bars with a 0.2% range
const bars = (cl) => cl.map((c, i) => [T0 + i * H, i ? cl[i - 1] : c, Math.max(c, i ? cl[i - 1] : c) * 1.002, Math.min(c, i ? cl[i - 1] : c) * 0.998, c, 1]);
const ramp = (n, from, step) => Array.from({ length: n }, (_, i) => from * (1 + step) ** i);

test('signal: up move over L bars is long, regime own blocks a long below the EMA', () => {
  const p = prep(bars([...ramp(200, 100, -0.003), ...ramp(10, 100 * 0.997 ** 199, 0.01)]));
  const i = p.n - 1;
  assert.equal(signalAt(p, i, { L: 4, th: 0.5, R: 'none' }), 1);
  assert.equal(p.c[i] < p.ema[i], true);
  assert.equal(signalAt(p, i, { L: 4, th: 0.5, R: 'own' }), 0);
});

test('runCoin: entry at the next open, time exit after H bars, cost taken off', () => {
  const p = prep(bars(ramp(60, 100, 0.005)));
  const tr = runCoin('X', p, { L: 4, th: 0.5, R: 'none', H: 6, S: 2 }, { only: 1 });
  const t = tr.find((x) => !x.open);
  assert.equal(t.side, 1);
  assert.equal(t.why, 'time');
  assert.equal(t.bps, +(t.gross_bps - COST_BPS).toFixed(2));
  assert.equal(t.ts_in * 1000 - T0, 14 * H);   // first signal once ATR14 exists (bar 13), entry at the open of bar 14
});

test('runCoin tail: a signal on the last closed bar opens now and keeps its ts_in once the next bar exists', () => {
  const cl = [...ramp(40, 100, 0), ...ramp(5, 100, 0.01)];
  const cfg = { L: 4, th: 0.5, R: 'none', H: 6, S: 2 };
  const a = runCoin('X', prep(bars(cl)), cfg, { only: 1, tail: true }).find((x) => x.open);
  const b = runCoin('X', prep(bars([...cl, cl.at(-1) * 1.01])), cfg, { only: 1, tail: true }).find((x) => x.open);
  assert.ok(a && b);
  assert.equal(a.ts_in, b.ts_in);
  assert.equal(runCoin('X', prep(bars(cl)), cfg, { only: 1 }).filter((x) => x.open).length < 2, true);
});

test('stop: a long is stopped intrabar before the time exit', () => {
  const cl = [...ramp(30, 100, 0.01), 120, 100, 100, 100, 100, 100, 100];
  const tr = runCoin('X', prep(bars(cl)), { L: 4, th: 0.5, R: 'none', H: 24, S: 2 }, { only: 1 });
  assert.ok(tr.some((x) => x.why === 'stop'));
});

test('judge: OOS gate, top 3 removal, brake', () => {
  const mk = (b) => b.map((bps, i) => ({ ts_in: i, ts_out: i + 1, bps }));
  const good = mk(Array.from({ length: 40 }, (_, i) => (i % 3 ? 30 : -10)));
  assert.equal(judge({ is: [], oos: good, recent: mk([10, 10]) }).live, true);
  assert.equal(judge({ is: [], oos: good, recent: mk([-10, -10]) }).live, false);
  assert.equal(judge({ is: [], oos: good, recent: mk([-10, -10]) }).validated, true);
  const lucky = mk([...Array(37).fill(-5), 5000, 5000, 5000]);
  const v = judge({ is: [], oos: lucky, recent: mk([1]) });
  assert.equal(v.validated, false);
  assert.match(v.why, /상위3/);
  assert.equal(judge({ is: [], oos: mk(Array(10).fill(50)), recent: mk([1]) }).validated, false);
});

test('promoOk: needs n, t, no top 3 dependence, recent positive', () => {
  const ok = Array.from({ length: 20 }, (_, i) => ({ bps: i % 4 ? 40 : -10 }));
  assert.equal(promoOk(ok), true);
  assert.equal(promoOk(ok.slice(0, 10)), false);
  assert.equal(promoOk([...ok.slice(0, 12), ...Array(8).fill({ bps: -100 })]), false);
});

test('judgeCell: forward closes after frozen_at join the frozen OOS record', () => {
  const cell = { id: 'c L', side: 1, frozen_at: 1000, is: { t: 3 }, oos_trades: Array.from({ length: 30 }, (_, i) => [i, i + 1, 40]) };
  const trades = [{ coin: 'A', ts_in: 500, ts_out: 600, bps: -999 }, { coin: 'A', ts_in: 2000, ts_out: 3000, bps: -50 }, { coin: 'B', ts_in: 4000, open: true }];
  const v = judgeCell(cell, trades, 3000 * 1000);
  assert.equal(v.fwd_n, 1);
  assert.equal(v.oos.n, 31);
  assert.equal(v.open.length, 1);
});

const cellOf = (id, side, live, open, t = 3) => ({ id, side, is: { t }, verdict: { live, open: open.map(([coin, ts_in]) => ({ coin, side, ts_in, entry: 1 })) } });

test('buildFam: live cells only, best IS t per coin, conflict = none, cap respects held', () => {
  const cells = [cellOf('a L', 1, true, [['BTC', 10], ['ETH', 11]], 4), cellOf('b L', 1, true, [['BTC', 12]], 2), cellOf('c S', -1, true, [['ETH', 13]]), cellOf('d L', 1, false, [['SOL', 14]])];
  const fam = buildFam({ cells, universe: ['BTC', 'ETH', 'SOL'], maxOpen: 5 });
  assert.deepEqual(Object.keys(fam.signals), ['BTC']);
  assert.equal(fam.signals.BTC.vid, 'a L');
  assert.equal(fam.signals.BTC.ts_in, 10);
  assert.equal(fam.sides[1].on, true);
  assert.equal(fam.sides['-1'].on, true);
  const capped = buildFam({ cells: [cellOf('a L', 1, true, [['BTC', 10], ['SOL', 11]])], universe: ['BTC', 'SOL'], bookOpen: { BTC: {} }, maxOpen: 1 });
  assert.deepEqual(Object.keys(capped.signals), ['BTC']);
  const none = buildFam({ cells: [cellOf('d L', 1, false, [['SOL', 14]])], universe: ['SOL'], bookOpen: { DOGE: {} } });
  assert.deepEqual(none.signals, {});
  assert.equal(none.on, false);
  assert.ok(none.coins.includes('DOGE'));   // held coin stays in coins so a demotion closes it
});

test('transitions + saveState: promote and demote rows, state round trip', () => {
  const c1 = { ...cellOf('a L', 1, true, []), verdict: { live: true, validated: true, why: null, open: [], oos: {}, recent: {}, fwd_n: 0 } };
  assert.equal(transitions(null, [c1])[0].to, 'live');
  const st = saveState([c1]);
  assert.equal(readState().cells[0].live, true);
  const c2 = { ...c1, verdict: { ...c1.verdict, live: false, why: '최근 8건 합 -20bp' } };
  assert.equal(transitions(st, [c2])[0].to, 'rest');
  assert.equal(transitions(st, [c1]).length, 0);
  assert.match(cellLine(st.cells[0]), /^LIVE a L/);
});

test('universe: top n by notional, delisted dropped; closed bars only; merge replaces the last bar', () => {
  const meta = { universe: [{ name: 'A' }, { name: 'B', isDelisted: true }, { name: 'C' }] };
  const u = pickUniverse(meta, [{ dayNtlVlm: '5' }, { dayNtlVlm: '9' }, { dayNtlVlm: '7' }], 2);
  assert.deepEqual(u.map((x) => x.coin), ['C', 'A']);
  assert.equal(closedOnly([[0], [H]], 2 * H - 1).length, 1);
  assert.deepEqual(mergeBars([[0, 1], [H, 2]], [[H, 3]]), [[0, 1], [H, 3]]);
  assert.equal(cfgId({ L: 72, th: 0, R: 'none', H: 72, S: 8 }), 'tsmom L72 th0 none H72 S8');
});

// minute signals (owner 2026-11-21 "진입신호가 오면 즉시 진입 ... 청산 신호가 보여지면 즉시")
const { withForming, crashState, minuteCells, minuteFam, liveCells, makeTracker, HOUR } = await import('../lib/fcdir2/live.mjs');

test('withForming: stale closed bars give null, the forming bar opens at the last close and spans the mids seen', () => {
  const b = bars(ramp(5, 100, 0.01));
  const tLast = b.at(-1)[0];
  assert.equal(withForming(b, tLast + 3 * H, 110), null);              // last closed hour missing
  const tr = makeTracker();
  const now = tLast + H + 10 * 60_000;
  tr.see('X', 120, now); tr.see('X', 90, now + 1000);
  const f = withForming(b, now + 2000, 105, tr.see('X', 105, now + 2000));
  assert.deepEqual(f.at(-1), [tLast + H, b.at(-1)[4], 120, 90, 105, 0]);
  assert.equal(tr.see('X', 101, now + H).h, 101);                      // next hour resets
});

test('crashState: BTC win_h return at or below ret turns the guard on', () => {
  const down = bars([...Array(10).fill(100), 89]);
  assert.deepEqual(crashState(down, { ret: -0.10, win_h: 10 }), { on: true, r: -0.11 });
  assert.equal(crashState(bars([...Array(10).fill(100), 95]), { ret: -0.10, win_h: 10 }).on, false);
  assert.equal(crashState(bars([100, 90]), { win_h: 10 }).on, false);
});

test('minuteCells: a signal on the forming bar gets the ts_in the hourly replay gives once that bar closes', () => {
  const cl = [...ramp(40, 100, 0), 105];                                // flat, then the jump only on the last (forming) bar
  const cfg = { L: 4, th: 0.5, R: 'none', H: 6, S: 2 };
  const P = { X: prep(bars(cl)) };                                       // last bar = forming bar with the live mid as close
  const cell = { id: 'a L', side: 1, cfg, is: { t: 3 }, live: true, open: [] };
  const [m] = minuteCells({ cells: [cell], P });
  assert.equal(m.verdict.open.length, 1);
  const x = m.verdict.open[0];
  assert.equal(x.src, 'signal');
  assert.ok(x.stop < x.entry);
  const replay = runCoin('X', prep(bars(cl)), cfg, { only: 1, tail: true }).find((y) => y.open && y.bars_held === 0);
  assert.equal(x.ts_in, replay.ts_in);
  assert.equal(minuteCells({ cells: [{ ...cell, open: [{ coin: 'X' }] }], P })[0].verdict.open.length, 0);   // replay holds it
  assert.equal(minuteCells({ cells: [{ ...cell, side: -1 }], P })[0].verdict.open.length, 0);                // wrong side
  assert.equal(minuteCells({ cells: [{ ...cell, live: false }], P }).length, 0);
});

test('minuteFam: held coins mirror their own position, new coins carry stop, hold and src', () => {
  const cl = [...ramp(40, 100, 0), ...ramp(5, 100, 0.01)];
  const cfg = { L: 4, th: 0.5, R: 'none', H: 6, S: 2 };
  const P = { X: prep(bars(cl)), Y: prep(bars(cl)) };
  const book = { open: { Y: { side: -1, vid: 'old S', lab_ts: 123 } } };
  const fam = minuteFam({ cells: [{ id: 'a L', side: 1, cfg, is: { t: 3 }, live: true, open: [] }], P, universe: ['X', 'Y'], book, maxOpen: 5 });
  assert.deepEqual(fam.signals.Y, { vid: 'old S', side: -1, ts_in: 123 });
  assert.equal(fam.signals.X.src, 'signal');
  assert.equal(fam.signals.X.hold_h, 6);
  assert.ok(fam.signals.X.stop > 0);
  assert.equal(HOUR, H);
});

test('liveCells: promoted state cells joined with their cfg', () => {
  const st = { cells: [{ id: 'a', live: true }, { id: 'b', live: false }, { id: 'c', live: true }] };
  const cand = { cells: [{ id: 'a', cfg: { L: 1 } }, { id: 'b', cfg: { L: 2 } }] };
  assert.deepEqual(liveCells(st, cand), [{ id: 'a', live: true, cfg: { L: 1 } }]);
});

const { crashGuard, makeRing } = await import('../lib/fcdir2/live.mjs');
const { DIR_EXEC: GL } = await import('../lib/fcopp/direxec.mjs');

test('makeRing: drop from the highest mid inside the window, old mids fall out', () => {
  const r = makeRing(30);
  const t0 = 1_800_000_000_000;
  r.push(100, t0); r.push(101, t0 + 5 * 60_000); r.push(99.9, t0 + 10 * 60_000);
  assert.ok(Math.abs(r.drop(15, t0 + 10 * 60_000) - (99.9 / 101 - 1)) < 1e-12);
  assert.equal(r.drop(15, t0 + 60 * 60_000), null);   // nothing inside the last 15 minutes
});

test('crashGuard: each window fires on its own, a fast hit sets a cooldown, the slow 168h does not', () => {
  const flat = bars(Array(200).fill(100));
  const now = 1_800_000_000_000;
  assert.equal(crashGuard({ btcBars: flat, now, lim: GL }).on, false);
  // 1h -1.5%
  let g = crashGuard({ btcBars: bars([...Array(200).fill(100), 98.5]), now, lim: GL });
  assert.equal(g.on, true); assert.match(g.why, /1h -1\.5%/); assert.equal(g.cool_until, now + GL.crash_cool_h * HOUR);
  // 4h -2.5% spread over 4 bars (no single hour past -1.25%)
  g = crashGuard({ btcBars: bars([...Array(200).fill(100), 99.4, 98.8, 98.2, 97.5]), now, lim: GL });
  assert.deepEqual(g.hits.map((h) => h.win), ['4h']);
  // 24h -6% in 24 small steps
  g = crashGuard({ btcBars: bars([...Array(200).fill(100), ...Array.from({ length: 24 }, (_, i) => 100 * (1 - 0.06 * (i + 1) / 24))]), now, lim: GL });
  assert.deepEqual(g.hits.map((h) => h.win), ['24h']);
  // 168h -11% slowly: on, but no cooldown
  g = crashGuard({ btcBars: bars([...Array(200).fill(100), ...Array.from({ length: 168 }, (_, i) => 100 * (1 - 0.11 * (i + 1) / 168))]), now, lim: GL });
  assert.deepEqual(g.hits.map((h) => h.win), ['168h']); assert.equal(g.cool_until, 0);
  // 15m from the ring only
  const ring = makeRing(30); ring.push(100, now - 10 * 60_000); ring.push(98.9, now);
  g = crashGuard({ btcBars: flat, ring, now, lim: GL });
  assert.deepEqual(g.hits.map((h) => h.win), ['15m']);
  // cooldown alone keeps it on, then lets go
  g = crashGuard({ btcBars: flat, now, lim: GL, coolUntil: now + 30 * 60_000 });
  assert.equal(g.on, true); assert.match(g.why, /cooling down/);
  assert.equal(crashGuard({ btcBars: flat, now, lim: GL, coolUntil: now - 1 }).on, false);
});

test('crashGuard: a coin down past crash_coin_1h is blocked alone, the guard stays off', () => {
  const now = 1_800_000_000_000;
  const g = crashGuard({ btcBars: bars(Array(200).fill(100)), now, lim: GL, coinBars: { SOL: bars([100, 100, 96.5]), ETH: bars([100, 100, 98]) } });
  assert.equal(g.on, false);
  assert.deepEqual(Object.keys(g.coins), ['SOL']);
});

// 2026-11-21 upgrade round: funding family (stage 4) and carry
test('funding: intervals inferred from the gap, signal is contrarian to the crowd, carry follows the side', async () => {
  const { withIntervals } = await import('../lib/fcdir2/data.mjs');
  const { carryBps, grid } = await import('../lib/fcdir2/strategy.mjs');
  const w = withIntervals([[0, 1e-4], [8 * H, 1e-4], [12 * H, 1e-4]]);
  assert.deepEqual(w.map((r) => r[2]), [8, 8, 4]);
  assert.equal(grid(4).length, 32);
  const cl = ramp(200, 100, 0);
  const b = bars(cl);
  // settlements every 8h; first half crowded longs (+0.1%/8h), second half crowded shorts (-0.1%/8h)
  const fund = [];
  for (let t = T0; t < T0 + 200 * H; t += 8 * H) fund.push([t, t < T0 + 100 * H ? 0.001 : -0.001, 8]);
  const p = prep(b, fund);
  const cfg = { fam: 'fund', F: 3, th: 0.0005, R: 'none', H: 24, S: 4 };
  assert.match(cfgId(cfg), /^fund F3 th5 none H24 S4$/);
  assert.equal(signalAt(p, 60, cfg), -1);
  assert.equal(signalAt(p, 180, cfg), 1);
  // no funding -> no signal; tsmom prep without funding unchanged
  assert.equal(signalAt(prep(b), 60, cfg), 0);
  // short through two +0.1% settlements receives 20bp; long pays it
  assert.equal(carryBps(p, -1, T0 + 1 * H, T0 + 17 * H), 20);
  assert.equal(carryBps(p, 1, T0 + 1 * H, T0 + 17 * H), -20);
  // a stale feed (no settlement in the last day) gives no signal
  const stale = prep(b, fund.filter((r) => r[0] < T0 + 40 * H));
  assert.equal(signalAt(stale, 100, cfg), 0);
  // carry is in the trade's bps for the fund family only
  const tr = runCoin('X', p, cfg, { only: -1 }).filter((x) => !x.open);
  assert.ok(tr.length > 0 && tr.every((x) => Math.abs(x.bps - (x.gross_bps + (x.carry_bps || 0) - COST_BPS)) < 0.02));
  assert.ok(tr.some((x) => x.carry_bps > 0));
});
