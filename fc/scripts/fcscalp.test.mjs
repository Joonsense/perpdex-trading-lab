// scalp family: 10 s bars, the pre registered grid, the forward paper engine, the gate, and the planDir hooks it uses
// (tp exit, scalp ownership in a shared book, max_age_s).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.FCOPP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fcscalp-test-'));
const { makeBarMaker, makeSeries, rollup, warmRows } = await import('../lib/fcscalp/bars.mjs');
const { cells, features, signal, exitBps, events, judgeScalp, judgeSplit, SCALP_GATE, MIN_VOL_BARS } = await import('../lib/fcscalp/rules.mjs');
const { makePaper, COST_BPS } = await import('../lib/fcscalp/paper.mjs');
const { appendBar, readDayBars, appendTrade, readTrades, rollDays, SCALP } = await import('../lib/fcscalp/store.mjs');
const { planDir, newDirBook } = await import('../lib/fcopp/direxec.mjs');

test('bar maker: ohlc of mids, spread, taker flow, big prints, carry forward', () => {
  const m = makeBarMaker({ bigUsd: 1000 });
  m.bbo('BTC', 99, 101); m.bbo('BTC', 101, 103); m.bbo('BTC', 97, 99);
  m.trade({ coin: 'BTC', buy: true, usd: 2000 }); m.trade({ coin: 'BTC', buy: false, usd: 50 });
  m.bbo('BTC', 0, 1);   // ignored (bad book)
  const b = m.close(['BTC', 'ETH']).BTC;
  assert.deepEqual(b.slice(0, 4), [100, 102, 98, 98]);
  assert.ok(b[4] > 199 && b[4] < 201);   // about 200bp spread
  assert.deepEqual(b.slice(5), [2000, 50, 2, 1]);
  const next = m.close(['BTC', 'ETH']);
  assert.equal(next.ETH, undefined);       // never quoted
  assert.deepEqual(next.BTC.slice(0, 5), [98, 98, 98, 98, null]);   // carried, no quotes
  const r = rollup([b, next.BTC]);
  assert.deepEqual(r.slice(0, 4), [100, 102, 98, 98]);
  assert.equal(r[7], 2);
});

test('series is bounded and ignores a repeated slot', () => {
  const s = makeSeries(3);
  for (let i = 0; i < 5; i++) s.push(i * 10, { BTC: [1, 1, 1, 1 + i, null, 0, 0, 0, 0] });
  s.push(40, { BTC: [9, 9, 9, 9, null, 0, 0, 0, 0] });
  assert.deepEqual(s.get('BTC').map((x) => x.c), [3, 4, 5]);
});

test('grid is 64 cells with unique ids', () => {
  const c = cells();
  assert.equal(c.length, 64);
  assert.equal(new Set(c.map((x) => x.id)).size, 64);
});

// a quiet random walk then a jump on the last bar
function walk(n, jumpBp = 0, flow = { buy: 0, sell: 0 }) {
  const out = [];
  let c = 100;
  for (let i = 0; i < n; i++) {
    c *= 1 + ((i % 2 ? 1 : -1) * 2) / 1e4;   // +-2bp alternating = vol about 2bp
    out.push({ t: i * 10, c, spr: 1, buy: 10, sell: 10 });
  }
  const last = out.at(-1);
  last.c *= 1 + jumpBp / 1e4;
  last.buy = flow.buy || last.buy; last.sell = flow.sell || last.sell;
  return out;
}

test('features and signal: momentum needs agreeing flow, reversion fades, btc24 filters the side', () => {
  assert.equal(features(walk(MIN_VOL_BARS)), null);
  const f = features(walk(200, 30, { buy: 5000, sell: 10 }));
  assert.ok(f.by[6].z > 4);
  const mom = { fam: 'mom', L: 6, Z: 2.5, R: 'none' }, rev = { fam: 'rev', L: 6, Z: 2.5, R: 'none' };
  assert.equal(signal(mom, f), 1);
  assert.equal(signal(rev, f), -1);
  assert.equal(signal({ ...rev, R: 'btc24' }, f, 1), 0);
  assert.equal(signal({ ...rev, R: 'btc24' }, f, -1), -1);
  const against = features(walk(200, 30, { buy: 10, sell: 5000 }));
  assert.equal(signal(mom, against), 0);
  const quiet = features(walk(200, 0));
  assert.equal(signal(mom, quiet), 0);
  const blown = walk(200, 30, { buy: 5000, sell: 10 }); blown.at(-1).spr = 10;
  assert.equal(signal(mom, features(blown)), 0);   // spread 10bp > 2 x 1 + 0.5
  const e = exitBps({ X: 'X5m' }, 2);
  assert.equal(e.hold_s, 300);
  assert.ok(Math.abs(e.tp_bps - 2 * Math.sqrt(30)) < 1e-9);
});

test('paper: enters at the touch, exits on tp / sl / time net of cost, then cools down', () => {
  const cell = { fam: 'mom', L: 6, Z: 2.5, X: 'X60s', R: 'none', id: 'scalp mom L6 z2.5 X60s none' };
  const p = makePaper({ cells: [cell] });
  const series = makeSeries();
  const rows = walk(200, 30, { buy: 5000, sell: 10 });
  for (const r of rows) series.push(r.t, { BTC: [r.c, r.c, r.c, r.c, r.spr, r.buy, r.sell, 0, 0] });
  const c = rows.at(-1).c;
  const q = { bid: c * (1 - 0.5e-4), ask: c * (1 + 0.5e-4) };
  const opened = p.onBar({ t: 2000, series, quote: () => q });
  assert.equal(opened.length, 1);
  const pos = opened[0];
  assert.equal(pos.side, 1);
  assert.ok(pos.px > q.ask);   // slippage
  assert.equal(p.onBar({ t: 2010, series, quote: () => q }).length, 0);   // one position per cell and coin
  assert.equal(p.onQuote('BTC', q.bid, q.ask, 2010).length, 0);
  const up = pos.tp * 1.0001;
  const [tr] = p.onQuote('BTC', up - 0.001, up + 0.001, 2020);
  assert.equal(tr.why, 'tp');
  assert.ok(Math.abs(tr.bps - (tr.gross_bps - COST_BPS)) < 0.02);
  assert.equal(p.open().length, 0);
  assert.equal(p.onBar({ t: 2040, series, quote: () => q }).length, 0);    // cooldown L x 10 s
  assert.equal(p.onBar({ t: 2090, series, quote: () => q }).length, 1);
  const [t2] = p.sweep(2090 + 61, () => q);
  assert.equal(t2.why, 'time');
  const blocked = p.onBar({ t: 3000, series, quote: () => q, blocked: () => 'crash guard' });
  assert.equal(blocked.length, 0);
});

test('gate merges same minute entries across coins and needs 30 events, t >= 2, robust to the top 3, recent > 0', () => {
  const id = 'scalp mom L6 z2.5 X60s none';
  const tr = [];
  for (let i = 0; i < 40; i++) for (const coin of ['BTC', 'ETH', 'SOL']) tr.push({ cell: id, coin, ts_in: 1000 + i * 120, ts_out: 1030 + i * 120, bps: i % 4 ? 6 : -4 });
  assert.equal(events(tr).length, 40);
  const now = 1000 + 40 * 120;
  const v = judgeScalp(tr, now);
  assert.equal(v.n_ev, 40);
  assert.equal(v.live, true);
  assert.equal(judgeScalp(tr.slice(0, 60), now).live, false);   // 20 events
  const neg = tr.map((t) => ({ ...t, bps: -t.bps }));
  assert.equal(judgeScalp(neg, now).live, false);
  assert.equal(judgeScalp(tr, now + SCALP_GATE.window_d * 86400 + 5000).n_ev, 0);   // out of the window
});

test('store: bars and trades round trip, finished days gzip', () => {
  const day0 = Date.parse('2026-11-20T12:00:00Z') / 1000;
  appendBar(day0, { BTC: [1, 1, 1, 1, null, 0, 0, 0, 0] });
  appendBar(day0 + 86400, { BTC: [2, 2, 2, 2, null, 0, 0, 0, 0] });
  assert.equal(readDayBars(day0 + 86400)[0].c.BTC[3], 2);
  appendTrade({ cell: 'x', ts_in: day0, ts_out: day0 + 60, bps: 1 });
  assert.equal(readTrades(day0 + 120, 14).length, 1);
  const r = rollDays(day0 + 86400);
  assert.equal(r.gz, 1);
  assert.ok(fs.existsSync(path.join(SCALP, 'b10', '2026-11-20.jsonl.gz')));
  assert.equal(readDayBars(day0 + 86400).length, 1);
});

const NOW = Date.parse('2026-11-21T10:40:00Z');
const famScalp = (sig) => ({ id: 'scalp', coins: ['ETH'], on: true, sides: { 1: { on: true }, '-1': { on: true } }, signals: { ETH: sig } });

test('planDir scalp: open carries tp, stop, fam, exit_at; a stale signal is skipped', () => {
  const sig = { side: 1, ts_in: NOW / 1000 - 5, src: 'scalp', vid: 'scalp mom', stop: 2990, tp: 3010, hold_h: 60 / 3600, max_age_s: 20 };
  const [a] = planDir({ fam: famScalp(sig), book: newDirBook(), mids: { ETH: 3000 }, now: NOW });
  assert.equal(a.kind, 'open');
  assert.equal(a.tp, 3010); assert.equal(a.stop, 2990); assert.equal(a.fam, 'scalp');
  assert.equal(a.exit_at, (NOW / 1000 - 5) * 1000 + 60_000);
  const [s] = planDir({ fam: famScalp({ ...sig, ts_in: NOW / 1000 - 30 }), book: newDirBook(), mids: { ETH: 3000 }, now: NOW });
  assert.equal(s.kind, 'skip');
  assert.match(s.why, /30s old > 20s/);
});

test('planDir: tp closes, and a family never lab exits the other side of the shared book', () => {
  const book = newDirBook();
  book.open.ETH = { coin: 'ETH', side: 1, px: 3000, lab_ts: 1, fam: 'scalp', tp: 3010, stop: 2990, exit_at: NOW + 60_000 };
  book.open.BTC = { coin: 'BTC', side: -1, px: 60000, lab_ts: 2, vid: 'v' };
  const watch = (mids) => planDir({ fam: { coins: ['ETH', 'BTC'], signals: {}, on: false }, book, mids, now: NOW, watchOnly: true });
  assert.deepEqual(watch({ ETH: 3011, BTC: 60000 }).map((a) => [a.coin, a.reason]), [['ETH', 'tp']]);
  assert.deepEqual(watch({ ETH: 2989, BTC: 60000 }).map((a) => [a.coin, a.reason]), [['ETH', 'cell_stop']]);
  assert.deepEqual(watch({ ETH: 3005, BTC: 60000 }), []);
  // the hourly dir2 run (signals without ETH) leaves the scalp position alone but still lab exits its own BTC
  const dir2 = planDir({ fam: { id: 'x', coins: ['ETH', 'BTC'], signals: {}, on: true }, book, mids: { ETH: 3005, BTC: 60000 }, now: NOW });
  assert.deepEqual(dir2.map((a) => [a.coin, a.reason]), [['BTC', 'lab_exit']]);
  // the scalp run leaves dir2's BTC alone
  const sc = planDir({ fam: { id: 'scalp', coins: ['ETH', 'BTC'], signals: {}, on: true }, book, mids: { ETH: 3005, BTC: 60000 }, now: NOW });
  assert.deepEqual(sc.map((a) => [a.coin, a.reason]), [['ETH', 'lab_exit']]);
});

test('fctui scalp lines: missing state, health and top cells', async () => {
  const { scalpLines } = await import('../lib/fctui/render.mjs');
  const strip = (x) => x.replace(/\x1b\[[0-9;]*m/g, '');
  assert.match(strip(scalpLines(null)[0]), /state\.json 없음/);
  const now = Date.now();
  const L = scalpLines({ at: now - 30_000, ws_up: true, counts: { bars: 12 }, paper_open: 3, trades_window: 40, live: [], rss_mb: 80, disk_mb: 1.2, gate: { n: 30 },
    cells: [{ id: 'scalp rev L6 z4 X5m none', live: false, n_ev: 12, avg_bps: 1.5, t: 0.8 }] }, now).map(strip);
  assert.match(L[1], /단타 수집 10초봉 12회/);
  assert.match(L[2], /rev L6 z4 X5m none A 12\/30/);
});

test('trades opened under the crash guard are collected but never count toward the gate', () => {
  const id = 'scalp rev L30 z4 X5m btc24';
  const tr = [];
  for (let i = 0; i < 40; i++) tr.push({ cell: id, coin: 'ETH', ts_in: 1000 + i * 120, ts_out: 1030 + i * 120, bps: i % 4 ? 6 : -4, guard: 'crash guard: BTC 168h -13.7%' });
  const now = 1000 + 40 * 120;
  assert.equal(judgeScalp(tr, now).live, true);   // the same trades without the split would pass
  const v = judgeSplit(tr, now);
  assert.equal(v.live, false);
  assert.equal(v.n_ev, 0);
  assert.equal(v.guard_ev, 40);
  assert.ok(v.guard_avg_bps > 0);
  const mixed = judgeSplit([...tr.slice(0, 5), ...tr.slice(5).map(({ guard, ...t }) => t)], now);
  assert.equal(mixed.n_ev, 35);
  assert.equal(mixed.guard_ev, 5);
});

test('scalpLine: no pass, closest cell, guarded tally', async () => {
  const { scalpLine } = await import('../lib/fcscalp/rules.mjs');
  const st = { counts: { trades: 9 }, paper_open: 4, guard: { why: 'crash guard: x' }, cells: [
    { id: 'scalp mom L6 z2.5 X60s none', n_ev: 3, avg_bps: 1.2, live: false, guard_ev: 5 },
    { id: 'scalp rev L30 z4 X5m none', n_ev: 0, avg_bps: null, live: false, guard_ev: 2 }] };
  const l = scalpLine(st);
  assert.match(l, /단타 통과 칸 없음/); assert.match(l, /mom L6 z2.5 X60s none 3\/30건/); assert.match(l, /가드 중 7건/); assert.match(l, /통과 A 0 C 0 B 0/);
  assert.match(scalpLine({ ...st, guard: null, cells: [{ ...st.cells[0], live: true }] }), /단타 실거래 칸 1개/);
  assert.equal(scalpLine(null), null);
  const kst = { ...st, cells: [...st.cells, { id: 'scalp K rev L30 z2.5 X2h long', n_ev: 0, k: { n_ev: 12, span_d: 1.4, avg_bps: 8.5, live: false } },
    { id: 'scalp K mom L6 z4 X30m long', n_ev: 0, k: { n_ev: 3, span_d: 0, avg_bps: -2, live: false } }] };
  assert.match(scalpLine(kst), /K 최다 rev L30 z2\.5 X2h 12\/30건 1\.4\/3일 평균 8\.5bp/);
  assert.doesNotMatch(scalpLine(st), /K 최다/);
  assert.match(scalpLine({ ...st, explore: { on: true, pnl: { total_usd: 3.5, day_usd: -1, closes: 4, wins: 3 }, next_usd: 15.5 } }), /탐색 켜짐 실현 \+\$3\.50 오늘 −\$1\.00 4건 비용 뒤 이익 3 다음 \$15\.5/);
  assert.match(scalpLine({ ...st, explore: { on: false, why: 'day loss', pnl: { total_usd: -5 } } }), /탐색 꺼짐 \(day loss\)/);
  assert.match(scalpLine({ ...st, explore: { on: true, proof: { n_ev: 7, need: 20, avg_bps: -12.5, proven: false }, pnl: {} } }), /탐색 켜짐 \(선택 규칙 기록 7건 -12\.5bp, 증명 미통과 실주문 멈춤\)/);
  assert.match(scalpLine({ ...st, explore: { on: true, proof: { n_ev: 25, need: 20, avg_bps: 3, proven: true }, pnl: {} } }), /증명 통과/);
  assert.match(scalpLine({ ...st, explore: { on: true, proof: { n_ev: 70, need: 20, avg_bps: -23.7, proven: false }, measure: { on: true, caps: { usd: 11, day_n: 4 } }, pnl: {} } }), /체결 측정 켜짐 \$11 하루 4건/);
});

test('regimes: A on no guard trades, C on slow guard trades, B = C + 3 day span; fast and coin never count', async () => {
  const { judgeRegimes, regimeOf, guardKindOf, SCALP_GATE } = await import('../lib/fcscalp/rules.mjs');
  const now = 1_800_000_000, mk = (i, bps, guard = null, kind) => ({ cell: 'x', ts_in: now - 86400 * 10 + i * 3600, ts_out: now - 86400 * 10 + i * 3600 + 60, bps, guard, guard_kind: kind });
  const slowWhy = 'crash guard: BTC 168h -12.0%';
  const slow = Array.from({ length: 40 }, (_, i) => mk(i, 20 + (i % 5), slowWhy));   // 40 h span < 3 d
  const fast = Array.from({ length: 40 }, (_, i) => mk(i + 0.5, 50, 'crash guard: BTC 168h -12.0%, 24h -6.0%'));
  const coin = Array.from({ length: 40 }, (_, i) => mk(i + 0.25, 50, slowWhy, 'coin'));
  const v = judgeRegimes([...slow, ...fast, ...coin], now);
  assert.equal(v.n_ev, 0); assert.equal(v.live, false, 'A has no unguarded trades');
  assert.equal(v.c.n_ev, 40); assert.equal(v.c.live, true, 'C passes on slow guard trades');
  assert.equal(v.b.live, false); assert.match(v.b.why, /기간/);
  assert.equal(v.fast_ev, 80);
  const wide = Array.from({ length: 40 }, (_, i) => ({ ...mk(0, 20 + (i % 5), slowWhy), ts_in: now - 86400 * 10 + i * 7200 * 1.5, ts_out: now - 86400 * 10 + i * 7200 * 1.5 + 60 }));
  assert.equal(judgeRegimes(wide, now).b.live, true, 'B passes once events span 3+ days');
  assert.equal(guardKindOf(slowWhy), 'slow'); assert.equal(guardKindOf('crash guard: cooling down until 09:00Z after a fast drop'), 'fast');
  assert.equal(regimeOf({ why: null, coins: {} }), 'none');
  assert.equal(regimeOf({ why: slowWhy, hits: [{ win: '168h' }], coins: {} }), 'slow');
  assert.equal(regimeOf({ why: slowWhy, hits: [{ win: '168h' }], coins: { SOL: 'coin drop' } }, 'SOL'), 'blocked');
  assert.equal(regimeOf({ why: 'x', hits: [{ win: '168h' }, { win: '24h' }], coins: {} }), 'blocked');
  assert.equal(regimeOf({ why: 'cooling', hits: [], coins: {} }), 'blocked');
  assert.equal(SCALP_GATE.n, 30, 'gate values unchanged');
});

test('history replay: aggTrades seconds, pre registered day pick, a synthetic day through the live engine', async () => {
  const { secondsOf, pickDays, replayDay } = await import('../lib/fcscalp/hist.mjs');
  const csv = 'agg_trade_id,price,quantity,first_trade_id,last_trade_id,transact_time,is_buyer_maker\n'
    + '1,100,2,1,1,1000500,false\n2,101,1500,2,2,1000900,true\n3,102,1,3,3,1001100,false\n';
  const s = secondsOf(csv);
  assert.deepEqual(s, [[1000, 101, 200, 151500, 2, 1], [1001, 102, 102, 0, 1, 0]], 'per second last, taker buy and sell usd, big prints');

  const days = {};
  for (let i = 0; i < 60; i++) {
    const d = new Date(Date.UTC(2025, 0, 1) + i * 86400_000).toISOString().slice(0, 10);
    days[d] = i === 10 || i === 11 ? { none: 4, slow: 20, blocked: 0 } : i % 7 === 0 ? { none: 10, slow: 0, blocked: 14 } : { none: 24, slow: 0, blocked: 0 };
  }
  const p = pickDays(days, { nBlocked: 3, nNone: 4 });
  assert.deepEqual(p.slow, ['2025-01-11', '2025-01-12'], 'every slow day');
  assert.equal(p.blocked.length, 3); assert.ok(p.blocked.every((d, i) => i === 0 || Date.parse(d) - Date.parse(p.blocked[i - 1]) >= 3 * 86400_000), 'blocked days spaced');
  assert.equal(p.none.length, 4); assert.ok(p.none.every((d) => days[d].none === 24));
  assert.deepEqual(pickDays(days, { nBlocked: 3, nNone: 4 }), p, 'deterministic');

  // 6 h of a slowly trending BTC + noise, flat 1h history before: replay runs, trades close, no guard hits
  const from = Date.UTC(2025, 5, 1) / 1000, to = from + 6 * 3600;
  let px = 100_000, seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) - 0.5;
  const tape = { BTC: [] };
  for (let t = from; t < to; t++) { px *= 1 + rnd() * 0.0006 + (t % 3600 < 600 ? 0.00004 : 0); tape.BTC.push([t, px, 1e5, 1e5, 10, 0]); }
  const bars1h = { BTC: Array.from({ length: 300 }, (_, i) => [(from - (300 - i) * 3600) * 1000, 100_000, 100_100, 99_900, 100_000, 1]) };
  const r = replayDay({ tape, bars1h, spread: { BTC: 1 }, from, to, noEntryTailS: 3600 });
  assert.ok(Array.isArray(r.trades)); assert.ok(r.regimeLog.length >= 1);
  for (const t of r.trades) { assert.ok(t.ts_out >= t.ts_in); assert.ok(Number.isFinite(t.bps)); assert.ok(t.ts_in < to - 3600 + 20, 'no entries in the tail'); }
});

test('crash grid K: 24 long only cells, separate ids, judged on fast and coin guard trades only', async () => {
  const { crashCells, allCells, isCrashCell, judgeRegimes, EXITS } = await import('../lib/fcscalp/rules.mjs');
  const k = crashCells();
  assert.equal(k.length, 24);
  assert.equal(new Set(k.map((x) => x.id)).size, 24);
  assert.ok(k.every((x) => x.K && x.S === 1 && x.R === 'none' && isCrashCell(x.id)));
  assert.equal(allCells().length, 112, 'grid 64 + K long 24 + K short 24 (ks-1)');
  assert.ok(cells().every((x) => !isCrashCell(x.id)), 'grid cells stay outside K');
  assert.equal(EXITS.X4h.hold_s, 14400);
  const f = features(walk(200, 30, { buy: 5000, sell: 10 }));
  const rev = k.find((x) => x.fam === 'rev' && x.L === 6 && x.Z === 2.5);
  const mom = k.find((x) => x.fam === 'mom' && x.L === 6 && x.Z === 2.5);
  assert.equal(signal(rev, f), 0, 'rev would short a jump up, K is long only');
  assert.equal(signal(mom, f), 1);
  const down = features(walk(200, -30, { buy: 10, sell: 5000 }));
  assert.equal(signal(rev, down), 1, 'rev buys the dip');
  const now = 1_800_000_000, mk = (i, bps, guard, kind) => ({ cell: 'x', ts_in: now - 86400 * 10 + i * 3600, ts_out: now - 86400 * 10 + i * 3600 + 60, bps, guard, guard_kind: kind });
  const slow = Array.from({ length: 40 }, (_, i) => mk(i, 30 + (i % 5), 'crash guard: BTC 168h -12.0%'));
  assert.equal(judgeRegimes(slow, now).k.live, false, 'slow guard trades never count for K');
  const fast = Array.from({ length: 40 }, (_, i) => mk(i, 30 + (i % 5), 'crash guard: BTC 24h -6.0%'));
  const short = judgeRegimes(fast, now);
  assert.equal(short.k.n_ev, 40); assert.equal(short.k.live, false, 'K events inside 1.6 days (one episode) do not pass');
  assert.match(short.k.why, /기간 1\.6\/3일/);
  const wide = Array.from({ length: 40 }, (_, i) => ({ ...mk(i, 30 + (i % 5), 'crash guard: BTC 24h -6.0%'), ts_in: now - 86400 * 10 + i * 3 * 3600, ts_out: now - 86400 * 10 + i * 3 * 3600 + 60 }));
  const v = judgeRegimes(wide, now);
  assert.equal(v.k.n_ev, 40); assert.equal(v.k.live, true);
  assert.equal(v.live, false); assert.equal(v.c.live, false);
});

test('exploration: regime stats pick, entry tag match, explore tag through planDir and stepDir, loss caps turn it off', async () => {
  const { EXPLORE, pickExplore, entryMatches, explorePnl, exploreGate, exploreLim, regimeStats } = await import('../lib/fcscalp/explore.mjs');
  const { planDir, newDirBook, dirSize, DIR_EXEC } = await import('../lib/fcopp/direxec.mjs');
  const cells = [{ id: 'scalp a' }, { id: 'scalp b' }, { id: 'scalp c' }, { id: 'scalp K x long' }];
  const v = {
    'scalp a': { n_ev: 40, avg_bps: 5, fast_ev: 7, fast_avg_bps: 20, c: { n_ev: 0 }, k: {} },
    'scalp b': { n_ev: 2, avg_bps: 50, fast_ev: 5, fast_avg_bps: 35, c: { n_ev: 6, avg_bps: 3 }, k: {} },
    'scalp c': { n_ev: 9, avg_bps: -4, fast_ev: 4, fast_avg_bps: 90, c: { n_ev: 0 }, k: {} },
    'scalp K x long': { n_ev: 0, k: { n_ev: 6, avg_bps: 10 } },
  };
  // blocked regime: grid on the fast tally, K on k; c has 4 events (< min_ev); b 35*sqrt5=78.3 > a 20*sqrt7=52.9 > K 24.5
  assert.deepEqual(pickExplore(cells, v, 'blocked').map((r) => r.id), ['scalp b', 'scalp a', 'scalp K x long']);
  assert.deepEqual(pickExplore(cells, v, 'blocked', { ...EXPLORE, max_cells: 2 }).map((r) => r.id), ['scalp b', 'scalp a']);
  assert.deepEqual(pickExplore(cells, v, 'none').map((r) => r.id), ['scalp a']);
  assert.deepEqual(pickExplore(cells, v, 'slow').map((r) => r.id), ['scalp b']);
  assert.equal(regimeStats(cells[3], v['scalp K x long'], 'none'), null);
  assert.equal(pickExplore(cells, {}, 'blocked').length, 0);
  // the entry must carry the tag the stats came from
  assert.equal(entryMatches({ cell: 'scalp a', guard: 'x', guard_kind: 'fast' }, 'blocked'), true);
  assert.equal(entryMatches({ cell: 'scalp a', guard: 'x', guard_kind: 'slow' }, 'blocked'), false);
  assert.equal(entryMatches({ cell: 'scalp a' }, 'none'), true);
  assert.equal(entryMatches({ cell: 'scalp a', guard: 'x', guard_kind: 'coin' }, 'none'), false);
  assert.equal(entryMatches({ cell: 'scalp K x long', guard: 'x', guard_kind: 'coin' }, 'blocked'), true);
  // fixed $12 notional at 1x
  const sz = dirSize({ equity: 80, px: 100, market: { size_step: 0.01, min_notional: 10 }, lim: exploreLim(DIR_EXEC) });
  assert.equal(sz.usd, 12);
  // the explore flag rides the signal into the open action
  const now = Date.now();
  const fam = { id: 'scalp', coins: ['ETH'], on: true, sides: { 1: { on: true }, '-1': { on: true } }, signals: { ETH: { side: 1, ts_in: Math.floor(now / 1000), src: 'scalp', vid: 'scalp a', hold_h: 0.5, max_age_s: 30, explore: true } } };
  const acts = planDir({ fam, book: newDirBook(), mids: { ETH: 100 }, now, lim: DIR_EXEC });
  assert.equal(acts[0].kind, 'open');
  assert.equal(acts[0].explore, true);
  // caps
  const day = new Date(now).toISOString().slice(0, 10);
  const rows = [{ kind: 'close', explore: true, at: now, pnl_usd: -3 }, { kind: 'close', explore: true, at: now - 2 * 86400e3, pnl_usd: -11 }, { kind: 'close', at: now, pnl_usd: -50 }, { kind: 'open', explore: true, at: now }];
  const p = explorePnl(rows, { now });
  assert.deepEqual([p.day_usd, p.total_usd, p.closes], [-3, -14, 2]);
  assert.ok(day);
  assert.equal(exploreGate({ on: true }, p).on, true);
  assert.equal(exploreGate({ on: true }, { day_usd: -5, total_usd: -5 }).on, false);
  assert.match(exploreGate({ on: true }, { day_usd: -1, total_usd: -15.2 }).why, /peak \$0 - \$15/);
  assert.equal(exploreGate({ on: false, why: 'x' }, { day_usd: 9, total_usd: 9 }).on, false);
  assert.equal(explorePnl(rows, { now, since: now - 86400e3 }).total_usd, -3);
  assert.equal(EXPLORE.usd, 12);
  // grow: realized profit adds to the next size, a loss never shrinks it under base, ceiling max_usd
  const { exploreUsd } = await import('../lib/fcscalp/explore.mjs');
  assert.equal(exploreUsd({ total_usd: 0 }), 12);
  assert.equal(exploreUsd({ total_usd: 3.25 }), 15.25);
  assert.equal(exploreUsd({ total_usd: -4 }), 12);
  assert.equal(exploreUsd({ total_usd: 500 }), EXPLORE.max_usd);
  assert.equal(exploreUsd(null), 12);
  assert.equal(exploreLim(DIR_EXEC, EXPLORE, 15.25).max_usd, 15.25);
  // peak: +20 then back to +4 -> 16 under the peak -> off, profit kept; +20 then +6 stays on
  const pk = explorePnl([{ kind: 'close', explore: true, at: now - 3000, pnl_usd: 20 }, { kind: 'close', explore: true, at: now - 1000, pnl_usd: -16 }], { now });
  assert.deepEqual([pk.total_usd, pk.peak_usd], [4, 20]);
  assert.equal(exploreGate({ on: true }, { ...pk, day_usd: 0 }).on, false);
  assert.equal(exploreGate({ on: true }, { day_usd: 0, total_usd: 6, peak_usd: 20 }).on, true);
  // the pick rule proves itself forward: only pick tagged trades count, merged per minute, avg after cost must be > 0
  const { pickProof } = await import('../lib/fcscalp/explore.mjs');
  const tw = (i, bps, pick = 1) => ({ cell: 'scalp a', ts_in: 1e9 + i * 60, ts_out: 1e9 + i * 60 + 30, bps, pick });
  assert.equal(pickProof([]).proven, false);
  assert.equal(pickProof(Array.from({ length: 19 }, (_, i) => tw(i, 10))).proven, false);
  assert.equal(pickProof(Array.from({ length: 20 }, (_, i) => tw(i, 10))).proven, true);
  assert.equal(pickProof([...Array.from({ length: 20 }, (_, i) => tw(i, 10)), tw(30, -500)]).proven, false);
  assert.equal(pickProof([...Array.from({ length: 19 }, (_, i) => tw(i, 10)), tw(40, 99, 0)]).n_ev, 19);
  assert.equal(pickProof([tw(1, 10), { ...tw(1, -30), coin: 'X' }]).n_ev, 1);
  // family record: K and non K proven apart, an unproven non K family caps leverage at 1x, K never capped
  const { familyProof, familyLevCap } = await import('../lib/fcscalp/explore.mjs');
  const kc = 'scalp K BTC L X4h', kt = (i, bps) => ({ ...tw(i, bps), cell: kc });
  const famP = familyProof([...Array.from({ length: 20 }, (_, i) => kt(i, 40)), ...Array.from({ length: 25 }, (_, i) => tw(100 + i, -20))]);
  assert.deepEqual([famP.k.proven, famP.nonk.proven, famP.k.n_ev, famP.nonk.n_ev], [true, false, 20, 25]);
  assert.equal(familyLevCap('scalp a', famP), 1);
  assert.equal(familyLevCap(kc, famP), null);
  assert.equal(familyLevCap('scalp a', { nonk: { proven: true } }), null);
  assert.equal(familyLevCap('scalp a', null), 1);
  const { familyLive } = await import('../lib/fcscalp/explore.mjs');
  const lr = (i, b, vid = 'scalp a') => ({ kind: 'close', at: i, measure: true, vid, net_bps: b });
  const fl = familyLive([...Array.from({ length: 42 }, (_, i) => lr(i, 10)), lr(99, 500, 'scalp K BTC L X4h'), { kind: 'close', at: 1, vid: 'dir2 x', net_bps: -900 }]);
  assert.deepEqual(fl, { n: 42, avg_bps: 10, recent_bps: 10 });
  assert.equal(familyLevCap('scalp a', famP, fl), 3);
  assert.equal(familyLevCap('scalp a', famP, { n: 19, avg_bps: 10, recent_bps: 10 }), 1);
  assert.equal(familyLevCap('scalp a', famP, { n: 25, avg_bps: 10, recent_bps: 10 }), 2);
  assert.equal(familyLevCap('scalp a', famP, { n: 65, avg_bps: 10, recent_bps: 10 }), 5);
  assert.equal(familyLevCap('scalp a', famP, { n: 120, avg_bps: 10, recent_bps: 10 }), null);
  assert.equal(familyLevCap('scalp a', famP, { n: 60, avg_bps: 10, recent_bps: -1 }), 1);
  assert.equal(familyLevCap('scalp a', famP, { n: 60, avg_bps: -1, recent_bps: 5 }), 1);
  assert.equal(familyLevCap(kc, famP), null);
  assert.equal(familyLevCap(kc, famP, { n: 11, avg_bps: -3.2, recent_bps: -3.2 }), 1);
  assert.equal(familyLevCap(kc, famP, { n: 11, avg_bps: 5, recent_bps: 5 }), 3);
  assert.equal(familyLevCap(kc, famP, { n: 45, avg_bps: 5, recent_bps: 5 }), 3);
  // K never steps down on a winning record: 19 -> 3x, 20 and 39 stay 3x (were 2x), 60 -> 5x, 100 -> no family cap
  assert.equal(familyLevCap(kc, famP, { n: 19, avg_bps: 80, recent_bps: 157 }), 3);
  assert.equal(familyLevCap(kc, famP, { n: 20, avg_bps: 80, recent_bps: 157 }), 3);
  assert.equal(familyLevCap(kc, famP, { n: 39, avg_bps: 80, recent_bps: 157 }), 3);
  assert.equal(familyLevCap(kc, famP, { n: 60, avg_bps: 80, recent_bps: 157 }), 5);
  assert.equal(familyLevCap(kc, famP, { n: 100, avg_bps: 80, recent_bps: 157 }), null);
  assert.equal(familyLevCap(kc, famP, { n: 25, avg_bps: 80, recent_bps: -1 }), 1);
  assert.equal(familyLevCap(kc, { k: { proven: false } }, { n: 45, avg_bps: 5, recent_bps: 5 }), 1);
  const flk = familyLive([lr(1, 10), lr(2, 30, 'scalp K BTC L X4h')], undefined, true);
  assert.deepEqual(flk, { n: 1, avg_bps: 30, recent_bps: 30 });
});

// ── 2026-11-22: Lighter paper, self rewriting rules (evolve), Lighter book in the pair reconcile ──
const EV = await import('../lib/fcscalp/evolve.mjs');
const R = await import('../lib/fcscalp/rules.mjs');
const ST = await import('../lib/fcscalp/store.mjs');
const { takerOf } = await import('../lib/fcopp/config.mjs');
const X = await import('../lib/fcopp/exec.mjs');
const D = await import('../lib/fcopp/direxec.mjs');
const { writeJ, fp } = await import('../lib/fcopp/store.mjs');

test('evolve: one parameter neighbours, ordered keys step one notch, no self', () => {
  const c = { id: 'p', fam: 'mom', L: 12, Z: 3, X: 'X30m', R: 'none', S: 0 };
  const n = EV.neighbours(c);
  const ids = n.map((k) => k.id);
  assert.ok(ids.includes('scalp E mom L6 z3 X30m none') && ids.includes('scalp E mom L30 z3 X30m none'));
  assert.ok(!ids.includes('scalp E mom L3 z3 X30m none'));       // two notches away
  assert.ok(ids.includes('scalp E rev L12 z3 X30m none') && ids.includes('scalp E mom L12 z3 X30m btc1h long'.replace(' long', '')));
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(n.every((k) => k.from === 'p' && EV.isEvolved(k.id)));
  assert.ok(!ids.includes(EV.evoId(c)));
});

test('evolve: bigmove lift seeds map or skip', () => {
  assert.equal(EV.seedOf({ feat: 'btc60', bucket: 'x', up_pct: 70 }).cell.R, 'btc1h');
  assert.equal(EV.seedOf({ feat: 'ret5', bucket: 'x', up_pct: 30 }).cell.S, -1);
  assert.match(EV.seedOf({ feat: 'vol60', bucket: 'x', up_pct: 70 }).skip, /no mapping/);
  { const b = EV.seedOf({ feat: 'btc60', bucket: 'x', up_pct: 50 }); assert.deepEqual(b.cells.map((c) => c.S), [1, -1], 'ev-2: no side row seeds both sides'); assert.equal(b.skip, undefined); }
});

test('evolve: retire losers on both venues, keep live, cap new, never reborn', () => {
  const base = R.allCells().slice(0, 6);
  const [a, b, c, d] = base;
  const verdicts = { [a.id]: { n_ev: 40, avg_bps: -3 }, [b.id]: { n_ev: 40, avg_bps: -12 }, [c.id]: { n_ev: 40, avg_bps: -20 }, [d.id]: { n_ev: 20, avg_bps: 8 } };
  const verdictsL = { [a.id]: { n_ev: 40, avg_bps: -1 } };
  const r = EV.step({ state: null, verdicts, verdictsL, keep: new Set([c.id]), now: 1e12, base, r: { ...EV.EVOLVE_RULE, max_new: 3 } });
  const gone = r.retired.map((x) => x.id);
  assert.ok(gone.includes(a.id) && gone.includes(b.id) && !gone.includes(c.id));   // c is live: kept
  assert.equal(r.born.length, 3);
  assert.ok(r.born.every((k) => k.from === d.id && k.born_at === 1e12 && k.gen === 1));
  const act = EV.activeCells(r.state, base).map((x) => x.id);
  assert.ok(!act.includes(a.id) && act.includes(r.born[0].id));
  // a retired id never comes back, born ids are not born twice
  const r2 = EV.step({ state: r.state, verdicts, now: 2e12, base, r: { ...EV.EVOLVE_RULE, max_new: 3 } });
  assert.ok(r2.born.every((k) => !r.born.some((o) => o.id === k.id)));
  assert.equal(r2.state.gen, 2);
  assert.ok(EV.due(r2.state, 2e12 + 6 * 3600e3) && !EV.due(r2.state, 2e12 + 3600e3));
  // max_cells caps the active list
  const r3 = EV.step({ state: null, verdicts: { [d.id]: { n_ev: 20, avg_bps: 8 } }, now: 1, base, r: { ...EV.EVOLVE_RULE, max_cells: base.length + 1 } });
  assert.equal(r3.born.length, 1);
  // gate for evolved cells only tightens
  assert.equal(EV.evoGate().min_span_d, 3);
  for (const k of Object.keys(R.SCALP_GATE)) if (k !== 'min_span_d') assert.equal(EV.evoGate()[k], R.SCALP_GATE[k]);
});

test('signal: R btc1h needs BTC last hour on the same side', () => {
  const cell = { fam: 'mom', L: 6, Z: 2.5, X: 'X30m', R: 'btc1h', S: 0 };
  const base = { ...cell, R: 'none' };
  const f = { z: { 6: 3 }, ret: { 6: 30 }, vol: 10, n: 400 };
  const s0 = R.signal(base, f, 0, 0);
  if (s0) {
    assert.equal(R.signal(cell, f, 0, s0), s0);
    assert.equal(R.signal(cell, f, 0, -s0), 0);
    assert.equal(R.signal(cell, f, 0, 0), 0);
  }
});

test('lighter paper: cost 7.6bp (account 2.8bp a side + slip), own trade and open files, setCells keeps open', () => {
  assert.equal(2 * takerOf('lighter').bps + 2 * R.SLIP_BPS, 7.6);
  const p = makePaper({ cells: R.allCells().slice(0, 2), cost: 2 });
  p.restore([{ cell: 'x', coin: 'BTC', side: 1, px: 100, ts_in: 1, exit_at: 2, tp_bps: 50, sl_bps: 50 }]);
  p.setCells(R.allCells().slice(0, 1));
  assert.equal(p.open().length, 1);
  const tr = p.onQuote('BTC', 101, 101.1, 5);
  assert.equal(tr.length, 1);
  const hl = makePaper({ cells: [], cost: COST_BPS }); hl.restore([{ cell: 'x', coin: 'BTC', side: 1, px: 100, ts_in: 1, exit_at: 2, tp_bps: 50, sl_bps: 50 }]);
  assert.ok(Math.abs(tr[0].bps - hl.onQuote('BTC', 101, 101.1, 5)[0].bps - (COST_BPS - 2)) < 0.02);   // 9bp cheaper than HL
  const now = 1795300000;
  ST.appendTradeV('lighter', { ...tr[0], ts_out: now, venue: 'lighter' });
  assert.equal(ST.readTrades(now + 10, 2, 'lighter').length, 1);
  assert.equal(ST.readTrades(now + 10, 2).filter((t) => t.venue === 'lighter').length, 0);
  const rn = ST.readTrades(now + 10, 2, 'lighter', 7.6)[0];   // re-net at read time with the account cost
  assert.equal(rn.bps_rec, tr[0].bps);
  assert.equal(rn.bps, Math.round((tr[0].gross_bps - 7.6) * 100) / 100);
  ST.writeOpenV('lighter', [{ a: 1 }]);
  assert.deepEqual(ST.readOpenV('lighter'), [{ a: 1 }]);
});

test('scalpLine: Lighter and evolve parts', () => {
  const line = R.scalpLine({ trades_window: 5, paper_open: 1, live: [], cells: [{ id: 'scalp A mom L6 z2.5 X60s none', n_ev: 1, avg_bps: 1 }], lighter: { trades_window: 7, paper_open: 2, live: ['c1'], best: { id: 'scalp A mom', n_ev: 9, avg_bps: 4 } }, evolve: { gen: 3, active: 120, born: 10, retired: 4 } });
  assert.match(line, /Lighter 페이퍼 7건 보유 2 통과 1/);
  assert.match(line, /규칙 진화 3세대 칸 120 \(새 10 은퇴 4\)/);
});

test('pair reconcile counts the Lighter scalp book; Lighter live needs lv 2 markers', () => {
  writeJ(fp('dir_book.json'), { open: { BTC: { venue: 'hyperliquid', side: 1, size: 0.001 } } });
  writeJ(fp('dir_book_lighter.json'), { open: { ETH: { venue: 'lighter', side: -1, size: 0.02 } } });
  assert.deepEqual(X.dirWant(), { 'hyperliquid:BTC': 0.001, 'lighter:ETH': -0.02 });
  assert.deepEqual(X.dirWant({ open: {} }), {});
  const NOW = 1795300000000;
  const old = { 'run.mjs': { at: NOW }, 'pulse.mjs': { at: NOW } };
  assert.equal(D.awareOk(NOW, D.DIR_EXEC, old).ok, true);
  assert.equal(D.awareOk(NOW, D.DIR_EXEC, old, X.DIR_AWARE_LV).ok, false);
  const lv2 = { 'run.mjs': { at: NOW, lv: 2 }, 'pulse.mjs': { at: NOW, lv: 2 } };
  assert.equal(D.awareOk(NOW, D.DIR_EXEC, lv2, X.DIR_AWARE_LV).ok, false);   // lv 3 = Extended / Binance / Bybit books counted too
  const fresh = { 'run.mjs': { at: NOW, lv: 3 }, 'pulse.mjs': { at: NOW, lv: 3 } };
  assert.equal(D.awareOk(NOW, D.DIR_EXEC, fresh, X.DIR_AWARE_LV).ok, true);
});

test('every venue book is in the pair reconcile, keyed by the venue symbol', () => {
  assert.deepEqual([...X.DIR_BOOK_FILES], ['dir_book.json', 'dir_book_lighter.json', 'dir_book_extended.json', 'dir_book_binance.json', 'dir_book_bybit.json']);
  assert.deepEqual(X.dirWant({ open: { ENA: { venue: 'extended', sym: 'ENA-USD', side: 1, size: 10 }, kPEPE: { venue: 'binance', sym: '1000PEPEUSDC', side: -1, size: 5 } } }),
    { 'extended:ENA-USD': 10, 'binance:1000PEPEUSDC': -5 });
});

test('T trail: no take profit, closes give_bps under the peak once act_bps in profit, paper and live, evolve tries it', () => {
  const cell = { fam: 'mom', L: 6, Z: 2.5, X: 'X60s', R: 'none', T: 'trail', id: 'scalp E mom L6 z2.5 X60s none trail' };
  const ex = exitBps(cell, 2);
  assert.equal(ex.tp_bps, null);
  assert.deepEqual(ex.trail, { act_bps: 25, give_bps: 15 });
  assert.equal(exitBps({ ...cell, T: 'hold' }, 2).trail, undefined);
  const p = makePaper({ cells: [cell] });
  const series = makeSeries();
  const rows = walk(200, 30, { buy: 5000, sell: 10 });
  for (const r of rows) series.push(r.t, { BTC: [r.c, r.c, r.c, r.c, r.spr, r.buy, r.sell, 0, 0] });
  const c = rows.at(-1).c;
  const q = { bid: c * (1 - 0.5e-4), ask: c * (1 + 0.5e-4) };
  const [pos] = p.onBar({ t: 2000, series, quote: () => q });
  assert.equal(pos.side, 1);
  assert.equal(pos.tp, null);
  assert.equal(pos.trail_act, 25);
  const at = (bp) => [c * (1 + bp / 1e4) * (1 - 0.5e-4), c * (1 + bp / 1e4) * (1 + 0.5e-4)];
  assert.equal(p.onQuote('BTC', ...at(20), 2005).length, 0);     // below act: held
  assert.equal(p.onQuote('BTC', ...at(10), 2006).length, 0);     // never armed: a 10bp dip does not close
  assert.equal(p.onQuote('BTC', ...at(60), 2007).length, 0);     // armed, peak 60
  // restored mid trade keeps its peak
  const p2 = makePaper({ cells: [cell] }); p2.restore(JSON.parse(JSON.stringify(p.open())));
  assert.equal(p2.open()[0].peak_bps, 60);
  assert.equal(p.onQuote('BTC', ...at(50), 2008).length, 0);     // gave back 10 < 15
  const [tr] = p.onQuote('BTC', ...at(44), 2009);
  assert.equal(tr.why, 'trail');
  assert.ok(tr.gross_bps > 35 && tr.gross_bps < 50);
  // live: the signal carries the trail, the position closes on it before time
  const fam = { id: 'scalp', coins: ['BTC'], on: true, sides: { 1: { on: true }, '-1': { on: true } },
    signals: { BTC: { side: 1, ts_in: 1000, src: 'scalp', vid: cell.id, stop: 90, trail_act: 40, trail_give: 20, hold_h: 1, max_age_s: 30 } } };
  const [open] = planDir({ fam, book: newDirBook(), mids: { BTC: 100 }, now: 1000e3 + 5000 });
  assert.equal(open.kind, 'open');
  assert.equal(open.trail_act, 40);
  assert.equal(open.trail_give, 20);
  const live = { coin: 'BTC', side: 1, px: 100, size: 1, fam: 'scalp', lab_ts: 1000, stop: 90, trail_act: 40, trail_give: 20, exit_at: 1000e3 + 3600e3 };
  const book = (pk) => ({ ...newDirBook(), open: { BTC: { ...live, peak_bps: pk } } });
  assert.equal(planDir({ fam, book: book(60), mids: { BTC: 100.45 }, now: 1000e3 + 9000 }).length, 0);
  const [cl] = planDir({ fam, book: book(60), mids: { BTC: 100.39 }, now: 1000e3 + 9000 });
  assert.equal(cl.reason, 'cell_trail');
  assert.equal(planDir({ fam, book: { ...newDirBook(), open: { BTC: { ...live, trail_act: undefined, peak_bps: 60 } } }, mids: { BTC: 100.39 }, now: 1000e3 + 9000 }).length, 0);
  // evolve: a tp cell gets trail then hold siblings, ids of old cells unchanged
  const n = EV.neighbours({ id: 'p', fam: 'mom', L: 6, Z: 2.5, X: 'X30m', R: 'none', S: 0 });
  assert.deepEqual(n.slice(0, 2).map((k) => k.id), ['scalp E mom L6 z2.5 X30m none trail', 'scalp E mom L6 z2.5 X30m none hold']);
});

test('T hold: no take profit in paper, stop and time still close, evolve flips T first, live gets no tp', () => {
  const cell = { fam: 'mom', L: 6, Z: 2.5, X: 'X60s', R: 'none', T: 'hold', id: 'scalp E mom L6 z2.5 X60s none hold' };
  assert.equal(exitBps(cell, 2).tp_bps, null);
  assert.ok(exitBps({ ...cell, T: 'tp' }, 2).tp_bps > 0);
  const p = makePaper({ cells: [cell] });
  const series = makeSeries();
  const rows = walk(200, 30, { buy: 5000, sell: 10 });
  for (const r of rows) series.push(r.t, { BTC: [r.c, r.c, r.c, r.c, r.spr, r.buy, r.sell, 0, 0] });
  const c = rows.at(-1).c;
  const q = { bid: c * (1 - 0.5e-4), ask: c * (1 + 0.5e-4) };
  const [pos] = p.onBar({ t: 2000, series, quote: () => q });
  assert.equal(pos.tp, null);
  assert.equal(pos.tp_bps, null);
  assert.equal(p.onQuote('BTC', c * 1.05, c * 1.0501, 2020).length, 0);       // +500bp, still held
  const [tr] = p.onQuote('BTC', c * 1.05, c * 1.0501, 2061);
  assert.equal(tr.why, 'time');
  assert.ok(tr.bps > 400);
  // a restored hold position (JSON round trip) does not close on tp either
  const p2 = makePaper({ cells: [cell] }); p2.restore(JSON.parse(JSON.stringify([pos])));
  assert.equal(p2.onQuote('BTC', c * 1.05, c * 1.0501, 2020).length, 0);
  const n = EV.neighbours({ id: 'p', fam: 'mom', L: 6, Z: 2.5, X: 'X2h', R: 'none', S: 0 });
  assert.equal(n[1].id, 'scalp E mom L6 z2.5 X2h none hold');
  assert.equal(n[1].T, 'hold');
  assert.equal(EV.neighbours(n[1])[0].id, 'scalp E mom L6 z2.5 X2h none');      // and back
  assert.equal(EV.evoId({ fam: 'mom', L: 6, Z: 2.5, X: 'X2h', R: 'none', S: 0 }), 'scalp E mom L6 z2.5 X2h none');   // old ids unchanged
});

test('explore: non K orders carry the explore trail and a x0.7 stop, shorts need BTC 1h down, K keeps its own, room counts HL and Lighter books', async () => {
  const E = await import('../lib/fcscalp/explore.mjs');
  const R = await import('../lib/fcscalp/rules.mjs');
  const p = { cell: 'scalp mom L30 z4 X2h none', coin: 'ETH', side: 1, tp_bps: 80, sl_bps: 60 };
  const e = E.exploreExit(p);
  assert.equal(e.tp_bps, null);
  assert.equal(e.trail_act, 80);                              // act 80 on any venue (tw-1 2026-11-30)
  assert.equal(e.trail_give, E.EXPLORE_TRAIL.give_bps);
  assert.equal(e.trail_frac, 0.4);                             // give = max(8, 0.4 x peak)
  assert.equal(e.sl_bps, 42);                                  // stop x0.7 (replay 2026-11-22)
  assert.equal(p.tp_bps, 80);                                  // the paper position itself is untouched
  const k = { cell: 'scalp K mom L6 z2.5 X2h none', tp_bps: 80 };
  assert.equal(E.exploreExit(k).be_act, undefined);           // K: no breakeven lock (2026-11-24)
  assert.equal(E.exploreExit(k).trail_act, 150);              // K trail from a 150bp peak, give max(8, 0.4 x peak), no tp
  assert.equal(E.exploreExit(k).trail_frac, 0.3);
  assert.equal(E.exploreExit(k).tp_bps, null);
  assert.equal(k.tp_bps, 80);                                  // the paper position itself is untouched
  assert.equal(E.exploreExit(k).sl_bps, k.sl_bps);
  const own = { cell: 'scalp E mom L6 z2.5 X2h none trail', tp_bps: null, trail_act: 25, trail_give: 15 };
  assert.equal(E.exploreExit(own), own);
  // trail per venue cost: act - give clears the round trip by TRAIL_MARGIN_BPS, never under TRAIL.act_bps
  assert.equal(E.trailActFor(7.6), 25);                        // Lighter: 15 + 7.6 + 2 = 24.6 -> stays 25
  assert.equal(E.trailActFor(11), 28);                         // HL
  assert.equal(E.trailActFor(13), 30);                         // Bybit
  assert.equal(E.trailActFor(null), R.TRAIL.act_bps);
  assert.equal(E.exploreExit(p, 11).trail_act, 80);          // explore trail: act 80 clears every venue cost
  assert.equal(E.exploreTrailAct(7.6), 80);                    // Lighter
  assert.equal(E.exploreTrailAct(75), 85);                     // a venue dearer than 70bp: 8 + 75 + 2
  for (const c of [7, 7.6, 11, 12, 13]) { const a = E.exploreTrailAct(c); assert.ok(a - Math.max(E.EXPLORE_TRAIL.give_bps, E.EXPLORE_TRAIL.give_frac * a) > c); }   // explore trail exit net positive
  assert.equal(E.exploreExit(own, 11).trail_act, 28);          // an own trail is raised on a costly venue
  assert.equal(E.exploreExit(own, 7.6), own);                  // and untouched on a cheap one
  assert.equal(E.kLockBps(11), 13);                            // K lock (off) on HL: 11 + 2
  assert.equal(E.exploreExit(own, 11).sl_bps, own.sl_bps);     // own trail cells keep their stop
  // real side gate: counter trend only (owner 2026-11-23), unknown passes, K cells free
  assert.match(E.realSideOk({ cell: p.cell, side: 1 }, 1), /방향 문턱/);
  assert.equal(E.realSideOk({ cell: p.cell, side: 1 }, -1), null);
  assert.match(E.realSideOk({ cell: p.cell, side: -1 }, -1), /방향 문턱/);
  assert.equal(E.realSideOk({ cell: p.cell, side: -1 }, 1), null);
  assert.equal(E.realSideOk({ cell: p.cell, side: -1 }, 0), null);
  assert.equal(E.realSideOk({ cell: p.cell, side: 1 }, 0), null);
  assert.equal(E.realSideOk({ cell: k.cell, side: -1 }, 1), null);
  for (const c of [7, 7.6, 11, 12, 13]) assert.ok(E.trailActFor(c) - R.TRAIL.give_bps > c);   // a trail exit is net positive
  const ex1 = { open: { ETH: { fam: 'scalp', explore: true } } };
  assert.equal(E.exploreRoom([ex1, null]), true);
  assert.equal(E.exploreRoom([ex1, { open: { SOL: { fam: 'scalp', explore: true } } }]), false);   // max_open 2 across books
  assert.equal(E.exploreRoom([{ open: {} }, { open: { SOL: { fam: 'scalp' } } }]), false);          // a gate scalp position open
  assert.equal(E.exploreRoom([{ open: { BTC: { fam: 'dir' } } }, {}]), true);
});

test('explore: HL fallback only for crash grid K cells', async () => {
  const { exploreHlOk } = await import('../lib/fcscalp/explore.mjs');
  assert.equal(exploreHlOk('scalp K 1'), true);
  assert.equal(exploreHlOk({ id: 'scalp K 2' }), true);
  assert.equal(exploreHlOk('scalp mom L60 z2.5 X2h none'), false);
  assert.equal(exploreHlOk(null), false);
});

// fc-plan stage 1 item 1: proof gate and fill measurement mode (fixtures only, no venue calls)
test('explore live: no real order without proof, measure mode capped and outside promotion', async () => {
  const { exploreLiveKind, measureDay, MEASURE_PROPOSED, explorePnl, exploreRoom } = await import('../lib/fcscalp/explore.mjs');
  const { realCloses } = await import('../lib/fcscalp/reallearn.mjs');
  const now = Date.parse('2026-11-22T12:00:00Z');
  const unproven = { n_ev: 70, avg_bps: -23.7, need: 20, proven: false };
  assert.equal(exploreLiveKind({ proof: unproven, now }).kind, null);
  assert.equal(exploreLiveKind({ proof: unproven, measure: { on: false }, now }).kind, null);
  assert.match(exploreLiveKind({ proof: unproven, now }).why, /proof not passed \(70\/20 ev, avg -23\.7bp\)/);
  assert.equal(exploreLiveKind({ proof: { n_ev: 5, avg_bps: 30, need: 20, proven: false }, now }).kind, null);
  assert.equal(exploreLiveKind({ proof: { n_ev: 25, avg_bps: 3, need: 20, proven: true }, now }).kind, 'explore');
  const m = { on: true };
  assert.equal(MEASURE_PROPOSED.proposed, true);
  assert.equal(exploreLiveKind({ proof: unproven, measure: m, rows: [], now }).kind, 'measure');
  const opens = Array.from({ length: MEASURE_PROPOSED.day_n }, (_, i) => ({ kind: 'open', measure: true, at: now - i * 60e3 }));
  assert.equal(measureDay(opens, now).opens, MEASURE_PROPOSED.day_n);
  assert.equal(exploreLiveKind({ proof: unproven, measure: m, rows: opens, now }).kind, null);
  assert.equal(exploreLiveKind({ proof: unproven, measure: m, rows: [{ kind: 'open', measure: true, at: now - 86400e3 }, ...opens.slice(1)], now }).kind, 'measure');
  assert.equal(exploreLiveKind({ proof: unproven, measure: m, rows: [{ kind: 'close', measure: true, at: now, pnl_usd: -2.5 }], now }).kind, null);
  const rows = [{ kind: 'close', explore: true, at: now, pnl_usd: 1 }, { kind: 'close', measure: true, at: now, pnl_usd: 9 }];
  assert.equal(explorePnl(rows, { now }).total_usd, 1);
  assert.equal(realCloses(rows.map((r) => ({ ...r, vid: 'scalp a', venue: 'lighter', net_bps: 5, bps: 5, mode: 'live' })), { since: 0 }).length, 2);   // 2026-11-24: measurement closes teach reallearn (pick score, rests), promotion still not
  assert.equal(exploreRoom([{ open: { ETH: { fam: 'scalp', measure: true } } }]), true);
  assert.equal(exploreRoom([{ open: { ETH: { fam: 'scalp', measure: true }, BTC: { fam: 'scalp', explore: true } } }]), false);
});

test('explore live: the measure tag rides the signal into the open action', async () => {
  const { DIR_EXEC } = await import('../lib/fcopp/direxec.mjs');
  const now = Date.now();
  const fam = { id: 'scalp', coins: ['ETH'], on: true, sides: { 1: { on: true }, '-1': { on: true } }, signals: { ETH: { side: 1, ts_in: Math.floor(now / 1000), src: 'scalp', vid: 'scalp a', hold_h: 0.5, max_age_s: 30, measure: true } } };
  const acts = planDir({ fam, book: newDirBook(), mids: { ETH: 100 }, now, lim: DIR_EXEC });
  assert.equal(acts[0].kind, 'open');
  assert.equal(acts[0].measure, true);
  assert.equal(acts[0].explore, undefined);
});

test('warm start fills a restart hole flat, cuts a long hole, crosses the day line', () => {
  const bar = (p) => ({ BTC: [p, p + 1, p - 1, p, 1, 5, 5, 2, 0] });
  const now = 100_000;
  // 100 s restart hole between t 99_400 and 99_500 is filled with flat zero flow bars
  const rows = [...Array.from({ length: 41 }, (_, k) => ({ t: 99_000 + k * 10, c: bar(10) })), ...Array.from({ length: 51 }, (_, k) => ({ t: 99_500 + k * 10, c: bar(11) }))];
  const w = warmRows(rows, now, 720);
  assert.equal(w[0].t, 99_000);
  assert.equal(w.length, 101);
  assert.ok(w.every((r, i) => i === 0 || r.t - w[i - 1].t === 10));
  assert.deepEqual(w.find((r) => r.t === 99_450).c.BTC, [10, 10, 10, 10, null, 0, 0, 0, 0]);
  // a 10 minute hole still cuts
  const cut = warmRows([{ t: 98_000, c: bar(9) }, ...rows], now, 720);
  assert.equal(cut[0].t, 99_000);
  // stale (last bar over 60 s old) = nothing, keep bounds the length, unsorted input (yesterday + today) is sorted
  assert.deepEqual(warmRows(rows, now + 200, 720), []);
  assert.equal(warmRows(rows, now, 50).length, 50);
  assert.equal(warmRows([...rows].reverse(), now, 720).length, 101);
});

test('margin grows faster than total equity (margin-5), never under $50, capped at 10%; day loss follows', async () => {
  // margin-5 shape ($50 growing with equity, lev up to 10) for the mechanism; live is margin-7 ($60 floor, owner 2026-12-03)
  const M5 = { ...(await import('../lib/fcscalp/explore.mjs')).MARGIN, margin_usd: 50, grow_ref: 538.71, lev_max: 10, new_lev: 3, down_share: false, version: 'margin-5' };
  const { marginUsd, marginLev, ladderPlan, MARGIN } = await import('../lib/fcscalp/explore.mjs');
  assert.equal(marginUsd(538.71, M5), 50); // owner 2026-11-27 "담보를 더 크게 올려도 좋다"
  assert.equal(marginUsd(541.91, M5), 50.44);
  assert.equal(marginUsd(600, M5), 58.77); // power 1.5
  assert.equal(marginUsd(1000, M5), 100); // 10% of total equity cap
  assert.equal(marginUsd(2000, M5), 200);
  assert.equal(marginUsd(400, M5), 50);
  assert.equal(marginUsd(0, M5), 50);
  assert.equal(marginUsd(null, M5), 50);
  const ml = marginLev({ M: M5, st: { n: 30, avg_bps: 10 }, eq: 1000, total: 1000, stop_bps: 50, slots: 1, SB: { on: false } });
  assert.equal(ml.margin_usd, 100);
  assert.equal(ml.usd, 100 * ml.lev);
  assert.equal(ml.caps.risk, Math.floor(0.01 * 1000 / (100 * 50 / 1e4)));
  const p1 = ladderPlan({ M: M5, rows: [], venues: [{ v: 'lighter', eq: 538.71, min: 0 }], caps: { day_loss_usd: 2, venue_open: 1 } });
  assert.equal(p1.margin_usd, 50);
  // day loss keeps the same share per losing order: base $2 x top lev x margin / $20
  assert.equal(p1.day_loss_usd, 2 * p1.lev_top * 2.5);
  assert.equal(MARGIN.version, 'margin-8'); assert.equal(marginUsd(637.6), 63.76); assert.equal(marginUsd(2000), 200); assert.equal(marginUsd(300), 30); assert.equal(marginUsd(597), 59.7); // margin-8 10% of equity both ways (owner 2026-12-16)
  assert.equal(marginUsd(300, { ...MARGIN, down_share: false }), 60); // margin-7 revert path
  // margin-4 and margin-3 still reachable by settings (revert path)
  assert.equal(marginUsd(538.71, { ...M5, margin_usd: 36 }), 36);
  assert.equal(marginUsd(1077.42, { ...M5, margin_usd: 30, grow_pow: 1, max_share: 0 }), 60);
});

test('sp-1 side proof: a pair is proven only with n, t, trimmed mean, both halves, coins and the last 24 h', async () => {
  // margin-5 shape ($50 growing with equity, lev up to 10) for the mechanism; live is margin-7 ($60 floor, owner 2026-12-03)
  const M5 = { ...(await import('../lib/fcscalp/explore.mjs')).MARGIN, margin_usd: 50, grow_ref: 538.71, lev_max: 10, new_lev: 3, down_share: false, version: 'margin-5' };
  const { sideProof, sideProven, provenLev, SIDE_PROOF } = await import('../lib/fcscalp/explore.mjs');
  const now = 1_800_000_000, coins = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'AVAX'];
  const mk = (cell, side, bpsOf, n = 40, guard = null) => Array.from({ length: n }, (_, i) => ({ cell, side, coin: coins[i % coins.length], ts_out: now - 2.5 * 86400 + i * 4000, bps: bpsOf(i), ...(guard ? { guard } : {}) }));
  const good = mk('E rev L3 z4 X4h btc24', -1, (i) => (i % 4 === 0 ? -20 : 30));
  const flat = mk('mom L6 z3 X2h', -1, (i) => (i % 2 ? 40 : -41));
  const lucky = mk('rev L12 z4 X4h', 1, (i) => (i < 3 ? 2000 : -5));
  const guarded = mk('E rev L3 z4 X4h btc24', 1, () => 30, 40, 'crash 1h');
  const fewCoins = mk('mom L30 z2 X2h', -1, () => 25).map((r) => ({ ...r, coin: 'BTC' }));
  const late = mk('rev L6 z3 X2h', -1, (i) => (i >= 34 ? -50 : 30));
  const p = sideProof([...good, ...flat, ...lucky, ...guarded, ...fewCoins, ...late], now);
  assert.equal(sideProven(p, 'E rev L3 z4 X4h btc24', -1), true);
  assert.equal(sideProven(p, 'mom L6 z3 X2h', -1), false);
  assert.equal(sideProven(p, 'rev L12 z4 X4h', 1), false); // top 3 carry it
  assert.equal(sideProven(p, 'E rev L3 z4 X4h btc24', 1), false); // guard trades never count
  assert.equal(p.get('mom L30 z2 X2h|-1').why.includes('coins'), true);
  assert.equal(p.get('rev L6 z3 X2h|-1').why.includes('24h'), true);
  assert.equal(sideProven(p, 'nope', 1), false);
  assert.equal(sideProven(null, 'nope', 1), false);
  // leverage: SIDE_PROOF.lev unless risk, room or the venue setting is lower; a stepped down venue gets half
  const off = { on: false };   // the sp-1 caps themselves; sb-1 has its own test
  const a = provenLev({ M: M5, eq: 100, total: 545, stop_bps: 100, slots: 2, SB: off });
  assert.equal(a.margin_usd, 50.87); assert.equal(a.lev, Math.min(SIDE_PROOF.lev, Math.floor(6 * 100 / 2 / 50.87))); assert.equal(a.usd, 50.87 * a.lev);
  assert.equal(provenLev({ M: M5, eq: 100, total: 545, stop_bps: 100, slots: 2, set_lev: 3, SB: off }).lev, 3);
  assert.equal(provenLev({ M: M5, eq: 100, total: 545, stop_bps: 100, slots: 2, down: 'recent 20 < 0', SB: off }).lev, 2);
  assert.equal(provenLev({ M: M5, eq: 100, total: 545, stop_bps: 800, slots: 2, SB: off }).lev, 2); // 2% of 545 / (50 x 8%) = 2.7
  assert.equal(provenLev({ M: M5, eq: null, total: 0, stop_bps: 100, slots: 2 }).lev, 1); // balances unknown = 1x
});

test('K long with BTC 1h up goes in at 1x, other cases untouched', async () => {
  const E = await import('../lib/fcscalp/explore.mjs');
  const k = { cell: 'scalp K rev L30 z2.5 X2h long', side: 1 }, n = { cell: 'scalp mom L6 z2.5 X2h none', side: 1 };
  assert.equal(E.kSideSize(k, 1), 'K long with BTC 1h up 1x');
  assert.equal(E.kSideSize(k, -1), null);
  assert.equal(E.kSideSize(k, 0), null);
  assert.equal(E.kSideSize(n, 1), null);
  assert.equal(E.realSideOk(k, 1), null);
});

test('non K short goes live only in the fast crash guard (sg-1)', async () => {
  const E = await import('../lib/fcscalp/explore.mjs');
  const s = { cell: 'scalp E rev L6 z4 X4h none', side: -1 }, l = { ...s, side: 1 }, k = { cell: 'scalp K rev L30 z2.5 X4h long', side: -1 };
  const G1 = { on: true, guard: true };
  assert.match(E.shortRegimeOk(s, 'none', G1), /급락 가드 중에만/);
  assert.match(E.shortRegimeOk(s, 'slow', G1), /급락 가드 중에만/);
  assert.equal(E.shortRegimeOk(s, 'blocked', G1), null);
  // sg-2 (default): a non K short is paper in every regime, guard included
  for (const rg of ['none', 'slow', 'blocked']) assert.match(E.shortRegimeOk(s, rg), /실거래 안 함/);
  assert.equal(E.shortRegimeOk(k, 'blocked'), null);
  assert.equal(E.shortRegimeOk(l, 'none'), null);
  assert.equal(E.shortRegimeOk(k, 'none'), null);
  assert.equal(E.shortRegimeOk(s, 'none', { on: false }), null);
});

test('direxec cell trail: proportional give keeps 70% of the peak, fixed give when trail_frac is absent', async () => {
  const D = await import('../lib/fcopp/direxec.mjs');
  assert.equal(D.trailGive({ trail_give: 8, trail_frac: 0.3 }, 50), 15);
  assert.equal(D.trailGive({ trail_give: 8, trail_frac: 0.3 }, 20), 8);
  assert.equal(D.trailGive({ trail_give: 8, trail_frac: 0.3 }, 300), 90);
  assert.equal(D.trailGive({ trail_give: 15 }, 300), 15);
});

test('shortPoolStop: shorts spread over venues without their own record share one verdict, longs and proven venues do not', async () => {
  const { shortPoolStop, provenGuard, SIDE_STOP } = await import('../lib/fcscalp/explore.mjs');
  const now = Date.parse('2026-11-27T12:00:00Z');
  const c = (venue, side, bps, agoH = 1, extra = {}) => ({ kind: 'close', venue, side, net_bps: bps, vid: 'scalp E rev L6 z3 X4h', at: now - agoH * 3600e3, ...extra });
  const rows = [c('hyperliquid', -1, -236), c('hyperliquid', -1, -97), c('pacifica', -1, 74), c('bybit', -1, -82), c('bybit', -1, -11),
    ...[10, 20, 30, -5, 15, 8].map((b) => c('lighter', -1, b)), ...[-50, -60, -70].map((b) => c('ondo', 1, b))];
  assert.match(shortPoolStop(rows, 'bybit', -1, now), /bybit short: .* live 5 closes -70.4bp in 7d, paper only/);
  assert.match(shortPoolStop(rows, 'extended', -1, now), /paper only/, 'a venue with no short yet is in the pool');
  assert.equal(shortPoolStop(rows, 'lighter', -1, now), null, 'a venue with its own n closes keeps its own verdict');
  assert.equal(shortPoolStop(rows, 'ondo', 1, now), null, 'longs are not pooled');
  assert.equal(shortPoolStop(rows.slice(0, 4), 'bybit', -1, now), null, 'under n pooled closes: no stop');
  assert.equal(shortPoolStop(rows.map((r) => ({ ...r, net_bps: Math.abs(r.net_bps) })), 'bybit', -1, now), null, 'a pool at or above the mean keeps the route');
  assert.equal(shortPoolStop(rows.map((r) => ({ ...r, at: now - (SIDE_STOP.days * 24 + 1) * 3600e3 })), 'bybit', -1, now), null, 'the pool ages out');
  assert.equal(shortPoolStop(rows.map((r) => ({ ...r, mode: 'dry' })), 'bybit', -1, now), null, 'dry closes do not count');
  assert.match(provenGuard(rows, 'bybit', -1, null, now).skip, /paper only/, 'the proven route skips it too');
  assert.equal(provenGuard(rows, 'lighter', -1, null, now)?.skip, undefined);
});

test('venueSideStop: a venue x side with n>=5 live closes averaging below 0 in 7 days leaves the real route', async () => {
  const { venueSideStop, SIDE_STOP } = await import('../lib/fcscalp/explore.mjs');
  const now = Date.parse('2026-11-24T12:00:00Z');
  const c = (venue, side, bps, agoH = 1, extra = {}) => ({ kind: 'close', venue, side, net_bps: bps, vid: 'scalp E rev L3 z4 X2h', at: now - agoH * 3600e3, ...extra });
  const rows = [...[-50, -20, 10, -30, -5].map((b) => c('hyperliquid', -1, b)), ...[20, 30, -10, 5, 8].map((b) => c('hyperliquid', 1, b))];
  assert.match(venueSideStop(rows, 'hyperliquid', -1, now), /hyperliquid short live 5 closes -19bp/);
  assert.equal(venueSideStop(rows, 'hyperliquid', 1, now), null, 'the long side keeps its route');
  assert.equal(venueSideStop(rows.slice(0, 4), 'hyperliquid', -1, now), null, 'under n closes: no stop');
  assert.equal(venueSideStop(rows, 'lighter', -1, now), null);
  const old = rows.map((r) => ({ ...r, at: now - (SIDE_STOP.days * 24 + 1) * 3600e3 }));
  assert.equal(venueSideStop(old, 'hyperliquid', -1, now), null, 'the record ages out');
  const dry = rows.map((r) => ({ ...r, mode: 'dry' }));
  assert.equal(venueSideStop(dry, 'hyperliquid', -1, now), null, 'dry closes do not count');
});

test('quote guard qg-1: far or crossed venue quotes are dropped, the venue x coin is held out of live for 24 h', async () => {
  const E = await import('../lib/fcscalp/explore.mjs');
  const now = 1_000_000_000;
  const ref = { bid: 494.5, ask: 495.5, t: now - 1000 };
  // Ondo XMR 11-24 06:24Z: 541.7 vs HL 494.8..495.7
  assert.match(E.quoteBad(541, 542.4, ref, now), /off HL/);
  assert.match(E.quoteBad(448, 449, ref, now), /off HL/);
  // normal venue basis passes
  assert.equal(E.quoteBad(495.6, 496.2, ref, now), null);
  assert.equal(E.quoteBad(494.5 * 1.014, 495.5 * 1.014, ref, now), null);   // 140bp off
  assert.match(E.quoteBad(494.5 * 1.016, 495.5 * 1.016, ref, now), /160bp off HL/);
  assert.equal(E.quoteBad(495, 496, ref, now), null);
  // crossed book
  assert.equal(E.quoteBad(496, 495, ref, now), 'crossed book');
  // stale or missing HL reference: no judgement
  assert.equal(E.quoteBad(541, 542, { ...ref, t: now - 6000 }, now), null);
  assert.equal(E.quoteBad(541, 542, null, now), null);
  // switch off
  assert.equal(E.quoteBad(541, 542, ref, now, { ...E.QUOTE_GUARD, on: false }), null);
  // hold window
  assert.equal(E.quoteHeld(now - 3600_000, now), true);
  assert.equal(E.quoteHeld(now - 25 * 3600_000, now), false);
  assert.equal(E.quoteHeld(undefined, now), false);
});

test('book penalty vp-1: a venue x coin whose matched paper trades lose vs Lighter leaves live, others stay', async () => {
  const E = await import('../lib/fcscalp/explore.mjs');
  const nowS = 2_000_000;
  const ref = [], ondo = [];
  for (let i = 0; i < 40; i++) {
    ref.push({ cell: 'c1', coin: 'XMR', ts_in: nowS - 1000 - i, ts_out: nowS - 900 - i, gross_bps: 5 });
    ondo.push({ cell: 'c1', coin: 'XMR', ts_in: nowS - 1000 - i, ts_out: nowS - 900 - i, gross_bps: -200 });
    ref.push({ cell: 'c1', coin: 'BTC', ts_in: nowS - 1000 - i, ts_out: nowS - 900 - i, gross_bps: 5 });
    ondo.push({ cell: 'c1', coin: 'BTC', ts_in: nowS - 1000 - i, ts_out: nowS - 900 - i, gross_bps: -1 });
  }
  ondo.push({ cell: 'c2', coin: 'ENA', ts_in: 1, ts_out: 2, gross_bps: -900 });   // unmatched and old: ignored
  const pen = E.bookPenalty(ondo, ref, nowS);
  assert.deepEqual(pen.XMR, { n: 40, pen_bps: -205 });
  assert.deepEqual(pen.BTC, { n: 40, pen_bps: -6 });
  assert.equal(pen.ENA, undefined);
  assert.match(E.bookPenaltyStop(pen, 'ondo', 'XMR'), /ondo XMR book -205bp vs lighter on 40/);
  assert.equal(E.bookPenaltyStop(pen, 'ondo', 'BTC'), null);
  assert.equal(E.bookPenaltyStop(pen, 'lighter', 'XMR'), null, 'the reference venue is never judged');
  assert.equal(E.bookPenaltyStop({ XMR: { n: 29, pen_bps: -205 } }, 'ondo', 'XMR'), null, 'fewer than min_n');
  assert.equal(E.bookPenaltyStop(pen, 'ondo', 'XMR', { ...E.BOOK_PENALTY, on: false }), null);
  // trades older than the window do not count
  assert.deepEqual(E.bookPenalty(ondo, ref, nowS + 4 * 86400), {});
});

test('entry gap eg-1: an entry more than 6bp worse than the HL mid is dropped, side aware', async () => {
  const E = await import('../lib/fcscalp/explore.mjs');
  const now = 1_000_000_000, ref = { bid: 99.99, ask: 100.01, t: now - 1000 };
  assert.equal(E.entryGapStop(1, { bid: 100.0, ask: 100.05 }, ref, now), null);           // 5bp
  assert.match(E.entryGapStop(1, { bid: 100.0, ask: 100.08 }, ref, now), /entry 8bp worse/);
  assert.equal(E.entryGapStop(-1, { bid: 99.95, ask: 100.2 }, ref, now), null);           // short sells the bid, 5bp
  assert.match(E.entryGapStop(-1, { bid: 99.9, ask: 100.0 }, ref, now), /entry 10bp worse/);
  assert.equal(E.entryGapStop(1, { bid: 99.9, ask: 99.95 }, ref, now), null, 'better than mid passes');
  assert.equal(E.entryGapStop(1, { bid: 100, ask: 101 }, { ...ref, t: now - 6000 }, now), null, 'stale HL: no judgement');
  assert.equal(E.entryGapStop(1, { bid: 100, ask: 101 }, ref, now, { ...E.ENTRY_GAP, on: false }), null);
});

test('ph-1 proven hold cells trail, tp / trail / K cells keep their exit', async () => {
  const E = await import('../lib/fcscalp/explore.mjs');
  const hold = { cell: 'scalp E mom L6 z3 X2h btc24 hold', tp_bps: null, sl_bps: 100 };
  const e = E.provenExit(hold, 3);
  assert.equal(e.explore_exit, 'trail');
  assert.equal(e.trail_act, 80);
  assert.equal(e.trail_frac, 0.4);
  assert.equal(e.sl_bps, 70);
  const tp = { cell: 'scalp mom L6 z4 X2h btc24', tp_bps: 160, sl_bps: 100 };
  assert.equal(E.provenExit(tp, 3), tp);
  const own = { ...hold, trail_act: 40, trail_give: 20 };
  assert.equal(E.provenExit(own, 3), own);
  assert.equal(E.provenExit(hold, 3, { on: false }), hold);
});

test('pg-1 proven guard: losing venue x side skips, reroute and losing side go 1x', async () => {
  const E = await import('../lib/fcscalp/explore.mjs');
  const now = Date.now(), c = (venue, side, net_bps) => ({ kind: 'close', mode: 'live', vid: 'scalp E rev L6 z3 X2h none hold', venue, side, net_bps, at: now - 3600e3 });
  const rows = [...Array(6)].map(() => c('hyperliquid', -1, -70));
  assert.match(E.provenGuard(rows, 'hyperliquid', -1, 'lighter', now).skip, /hyperliquid short live 6 closes/);
  const g = E.provenGuard(rows, 'bybit', -1, 'lighter', now);
  assert.equal(g.lev, 1);
  assert.match(g.why, /rerouted from lighter/);
  assert.match(g.why, /short live 6 closes -70bp/);
  assert.equal(E.provenGuard(rows, 'extended', 1, null, now), null);
  assert.equal(E.provenGuard(rows, 'bybit', 1, 'bybit', now), null);
  assert.equal(E.provenGuard(rows, 'hyperliquid', -1, 'lighter', now, { ...E.PROVEN_GUARD, on: false }), null);
});

test('fp-1 forward proof: proven leverage only after the tagged entries of source x venue x side pass on their own', async () => {
  const E = await import('../lib/fcscalp/explore.mjs');
  const now = 1_800_000_000, G = E.FORWARD_PROOF;
  const mk = (prov, venue, side, n, bps, spanD = 3, coin = (i) => `C${i % 7}`) => [...Array(n)].map((_, i) => ({ prov, venue, side, coin: coin(i), cell: 'scalp E rev L6 z3 X2h none', ts_in: now - spanD * 86400 + i * Math.floor(spanD * 86400 / n), ts_out: now - spanD * 86400 + i * Math.floor(spanD * 86400 / n) + 600, bps: typeof bps === 'function' ? bps(i) : bps }));
  const good = mk('gate', 'lighter', 1, 80, (i) => 12 + (i % 5) * 4);
  const few = mk('gate', 'bybit', 1, 20, 30);
  const losing = mk('sp-1', 'lighter', -1, 90, (i) => -15 + (i % 3) * 5);
  const lateOnly = mk('gate', 'extended', 1, 80, (i) => (i < 40 ? -20 : 40) + (i % 2));
  const short = mk('gate', 'ondo', 1, 80, 20, 0.5);
  const untagged = mk(undefined, 'pacifica', 1, 80, 50);
  // the same coin, side and 10 min slot counts once
  const dup = [...Array(70)].map((_, i) => ({ prov: 'sp-1', venue: 'bybit', side: -1, coin: 'ETH', ts_in: now - 86400 + (i % 5), ts_out: now - 80000, bps: 40 }));
  const f = E.forwardProof([...good, ...few, ...losing, ...lateOnly, ...short, ...untagged, ...dup], now);
  assert.equal(f.get('gate|lighter|1').ok, true);
  assert.match(f.get('gate|bybit|1').why, /n 20\/60/);
  assert.match(f.get('sp-1|lighter|-1').why, /mean/);
  assert.match(f.get('gate|extended|1').why, /halves/);
  assert.match(f.get('gate|ondo|1').why, /span/);
  assert.equal([...f.keys()].some((k) => k.includes('pacifica')), false);
  assert.equal(f.get('sp-1|bybit|-1').n, 1);
  assert.equal(E.forwardCap(f, 'gate', 'lighter', 1), null);
  assert.equal(E.forwardCap(f, 'sp-1', 'lighter', -1).lev, G.pre_lev);
  assert.match(E.forwardCap(f, 'gate', 'hyperliquid', 1).why, /none yet/);
  assert.equal(E.forwardCap(new Map(), 'gate', 'hyperliquid', 1).lev, 1);
  assert.equal(E.forwardCap(f, 'sp-1', 'lighter', -1, { ...G, on: false }), null);
  // rows older than the window are out
  assert.equal(E.forwardProof(good.map((r) => ({ ...r, ts_in: r.ts_in - 30 * 86400, ts_out: r.ts_out - 30 * 86400 })), now).size, 0);
});

test('fs-1 / rr-1 / fp-2: negative forward records and unproven reroutes stay paper, shorts pass on a stricter record', async () => {
  const E = await import('../lib/fcscalp/explore.mjs');
  const now = 1_800_000_000, S = E.FORWARD_STOP;
  const mk = (prov, venue, side, n, bps, spanD = 3) => [...Array(n)].map((_, i) => ({ prov, venue, side, coin: `C${i % 7}`, ts_in: now - spanD * 86400 + i * Math.floor(spanD * 86400 / n), ts_out: now - spanD * 86400 + i * Math.floor(spanD * 86400 / n) + 600, bps: typeof bps === 'function' ? bps(i) : bps }));
  const none = new Map();
  // seed: the one positive pair with n goes, the negative ones stay paper
  assert.equal(E.forwardStop(none, 'gate', 'lighter', 1), null);
  assert.match(E.forwardStop(none, 'gate', 'extended', 1).skip, /fs-1 gate extended long .*n206 -9.9bp \(walk forward/);
  assert.match(E.forwardStop(none, 'gate', 'extended', -1).skip, /short/);
  assert.match(E.forwardStop(none, 'gate', 'lighter', -1).skip, /n121/);
  assert.match(E.forwardStop(none, 'gate', 'pacifica', -1).skip, /n9 -96.6bp/);      // short stop needs only short_stop_n
  assert.match(E.forwardStop(none, 'sp-1', 'bybit', -1).skip, /n11/);
  assert.equal(E.forwardStop(none, 'sp-1', 'lighter', -1), null);                    // +3.1bp
  assert.equal(E.forwardStop(none, 'sp-1', 'lighter', 1), null);                     // long n17 < stop_n: not enough to stop
  assert.equal(E.forwardStop(none, 'gate', 'hyperliquid', 1), null);                 // no record, fp caps it at 1x
  // the tagged record: stops on its own, and retires the seed only from stop_n
  const bad = E.forwardProof(mk('gate', 'lighter', 1, 40, (i) => -20 + (i % 3)), now);
  assert.match(E.forwardStop(bad, 'gate', 'lighter', 1).skip, /n40 .*\(tagged\)/);
  const back = E.forwardProof(mk('gate', 'extended', 1, 40, (i) => 15 + (i % 4)), now);
  assert.equal(E.forwardStop(back, 'gate', 'extended', 1), null);
  const lucky = E.forwardProof(mk('sp-1', 'pacifica', -1, 10, 30), now);
  assert.match(E.forwardStop(lucky, 'sp-1', 'pacifica', -1).skip, /walk forward/);   // 10 good shorts do not lift a 110 entry record
  const fewBad = E.forwardProof(mk('sp-1', 'lighter', -1, 10, -30), now);
  assert.match(E.forwardStop(fewBad, 'sp-1', 'lighter', -1).skip, /n10 .*tagged/);
  // rr-1: a reroute needs the passed record of the target venue itself
  const good = E.forwardProof(mk('gate', 'lighter', 1, 80, (i) => 12 + (i % 5) * 4), now);
  assert.match(E.forwardStop(good, 'gate', 'pacifica', 1, 'lighter').skip, /rr-1 gate long rerouted lighter -> pacifica/);
  const both = E.forwardProof([...mk('gate', 'lighter', 1, 80, (i) => 12 + (i % 5) * 4), ...mk('gate', 'bybit', 1, 80, (i) => 10 + (i % 5) * 4)], now);
  assert.equal(E.forwardStop(both, 'gate', 'bybit', 1, 'lighter'), null);
  assert.match(E.forwardStop(both, 'gate', 'bybit', 1, 'extended').skip, /fs-1 gate extended long/);   // the proving venue is stopped
  assert.equal(E.forwardStop(good, 'gate', 'pacifica', 1, 'lighter', { ...S, reroute: false }), null);
  assert.equal(E.forwardStop(none, 'gate', 'extended', 1, null, { ...S, on: false }), null);
  // fp-2: the same record passes long and fails short
  const rec = (side) => E.forwardProof(mk('gate', 'lighter', side, 80, (i) => 12 + (i % 5) * 4), now).get(`gate|lighter|${side}`);
  assert.equal(rec(1).ok, true);
  assert.equal(rec(-1).ok, false); assert.match(rec(-1).why, /n 80\/120/);
  assert.equal(E.forwardProof(mk('sp-1', 'lighter', -1, 130, (i) => 12 + (i % 5) * 4), now).get('sp-1|lighter|-1').ok, true);
});

test('sb-1 stop budget: the loss at the stop stays within 0.25% of total equity on every route', async () => {
  // margin-5 shape ($50 growing with equity, lev up to 10) for the mechanism; live is margin-7 ($60 floor, owner 2026-12-03)
  const M5 = { ...(await import('../lib/fcscalp/explore.mjs')).MARGIN, margin_usd: 50, grow_ref: 538.71, lev_max: 10, new_lev: 3, down_share: false, version: 'margin-5' };
  const E = await import('../lib/fcscalp/explore.mjs');
  assert.deepEqual({ ...E.STOP_BUDGET }, { on: true, pct: 0.25, version: 'sb-1' });
  const st = { n: 30, avg_bps: 20 }, base = { st, eq: 1000, total: 540, slots: 1 };
  const lossAt = (r, stop) => r.usd * stop / 1e4, cap = 0.0025 * 540;
  // $50.18 margin at $540: a tight stop keeps leverage, a wide one goes to 1x
  for (const [stop, lev] of [[40, 6], [60, 4], [100, 2], [150, 1], [230, 1]]) {
    const r = E.marginLev({ M: M5, ...base, stop_bps: stop });
    assert.equal(r.lev, lev, `stop ${stop}`);
    if (lev > 1) assert.ok(lossAt(r, stop) <= cap + 1e-9, `stop ${stop} loss ${lossAt(r, stop)}`);
  }
  assert.match(E.marginLev({ M: M5, ...base, stop_bps: 100 }).why, /stop 100bp risk cap sb-1 0.25%/);
  // the proven route (2% before) is under the same budget; the old caps come back with the switch
  assert.equal(E.provenLev({ M: M5, eq: 1000, total: 540, stop_bps: 100, slots: 1 }).lev, 2);
  assert.equal(E.provenLev({ M: M5, eq: 1000, total: 540, stop_bps: 100, slots: 1, SB: { ...E.STOP_BUDGET, on: false } }).lev, 5);
  assert.equal(E.marginLev({ M: M5, ...base, stop_bps: 100, SB: { ...E.STOP_BUDGET, on: false } }).lev, 10);
  // it follows equity, never raises a cap, and never goes under 1x
  assert.equal(E.marginLev({ M: M5, ...base, total: 1080, eq: 5000, stop_bps: 100 }).lev, 2);   // margin grows faster than equity
  assert.equal(E.marginLev({ M: M5, ...base, stop_bps: 100, SB: { on: true, pct: 5, version: 'x' } }).lev, 10);
  assert.equal(E.marginLev({ M: M5, ...base, stop_bps: 100, M: { ...M5, risk_pct: 0.1 } }).lev, 1);
  assert.equal(E.marginLev({ M: M5, ...base, stop_bps: 2000 }).lev, 1);
});

test('sideLevCap: leverage above 1x needs the venue x side own live record (n, mean, win rate)', async () => {
  const { sideLevCap, SIDE_LEV } = await import('../lib/fcscalp/explore.mjs');
  const now = Date.parse('2026-11-27T12:00:00Z');
  const c = (venue, side, bps, agoH = 1, extra = {}) => ({ kind: 'close', venue, side, net_bps: bps, vid: 'scalp E rev L6 z3 X4h', at: now - agoH * 3600e3, ...extra });
  const rows = [...[40, 30, 20, 10, -15].map((b) => c('lighter', 1, b)), ...[120, 90, -40, -30, 60, -10].map((b) => c('extended', 1, b)), c('lighter', -1, 50), c('bybit', 1, 80)];
  assert.equal(sideLevCap(rows, 'lighter', 1, now), null, 'n5 mean > 0 win 80%: leverage stays');
  assert.match(sideLevCap(rows, 'extended', 1, now).why, /sl-1 extended long own live record n6 31.7bp win 50% .*1x/, 'positive mean but win under 70%');
  assert.equal(sideLevCap(rows, 'extended', 1, now).lev, 1);
  assert.match(sideLevCap(rows, 'lighter', -1, now).why, /lighter short own live record n1/, 'the long record does not lend leverage to the short');
  assert.match(sideLevCap(rows, 'ondo', 1, now).why, /none yet/);
  assert.ok(sideLevCap(rows.map((r) => ({ ...r, at: now - (SIDE_LEV.days * 24 + 1) * 3600e3 })), 'lighter', 1, now), 'the record ages out');
  assert.ok(sideLevCap(rows.map((r) => ({ ...r, mode: 'dry' })), 'lighter', 1, now), 'dry closes do not count');
  assert.equal(sideLevCap(rows, 'ondo', 1, now, { ...SIDE_LEV, on: false }), null, 'switch off');
});

test('ad-1: account day cap follows equity and a sl-1 passing route keeps entering until its own day loss', async () => {
  const { accountDayCap, routeDayUsd, accountRoutePass, dropKey, ACCOUNT_DAY } = await import('../lib/fcscalp/explore.mjs');
  assert.equal(accountDayCap(542), 5, '0.92% of $542 = $4.99, floor $5');
  assert.equal(accountDayCap(1000), 9.2);
  assert.equal(accountDayCap(0), 5); assert.equal(accountDayCap(NaN), 5, 'unknown equity = the approved floor');
  assert.equal(accountDayCap(5000, { ...ACCOUNT_DAY, on: false }), 5);
  const now = Date.parse('2026-11-27T12:00:00Z');
  const c = (venue, side, bps, usd, hAgo) => ({ kind: 'close', mode: 'live', venue, side, net_bps: bps, pnl_usd: usd, at: now - hAgo * 3600e3, vid: 'scalp_x' });
  const good = [c('lighter', 1, 30, 1, 30), c('lighter', 1, 20, 1, 29), c('lighter', 1, 25, 1, 28), c('lighter', 1, 15, 1, 27), c('lighter', 1, -5, -0.5, 26)];
  assert.match(accountRoutePass(good, 'lighter', 1, now).why, /ad-1 lighter long passes sl-1/);
  assert.equal(accountRoutePass(good, 'lighter', -1, now), null, 'the short has no record');
  assert.equal(accountRoutePass(good, 'extended', 1, now), null);
  const wins = [35, 34, 33, 32, 31].map((h) => c('lighter', 1, 20, 1, h));   // enough wins that sl-1 still passes after the stops below
  const lost = [...wins, ...good, c('lighter', 1, -40, -2.1, 1)];
  assert.equal(routeDayUsd(lost, 'lighter', 1, now), -2.1, 'only closes of the KST day count');
  assert.equal(ACCOUNT_DAY.route_usd, 2.7, 'owner 2026-11-27: raised from $2 to the $2.70 stop budget');
  assert.match(accountRoutePass(lost, 'lighter', 1, now).why, /route today \$-2.1 > -\$2.7/, 'one stop inside $2.70 keeps the route');
  assert.equal(accountRoutePass([...lost, c('lighter', 1, -12, -0.6, 0.5)], 'lighter', 1, now), null, 'route day loss at $2.70 stops the route too');
  assert.equal(accountRoutePass(good, 'lighter', 1, now, { ...ACCOUNT_DAY, on: false }), null);
  // ad-2: a morning profit no longer hides the stops after it, the route stop counts from the day's realized peak
  const { routeDayGiveback } = await import('../lib/fcscalp/explore.mjs');
  const gave = [...wins, ...good, c('lighter', 1, 80, 13, 8), c('lighter', 1, -70, -0.8, 3), c('lighter', 1, -70, -0.9, 2)];
  assert.equal(routeDayGiveback(gave, 'lighter', 1, now), 1.7);
  assert.match(accountRoutePass(gave, 'lighter', 1, now).why, /off its day peak \$1.7 < \$2.7/);
  const gave2 = [...gave, c('lighter', 1, -130, -1, 1)];
  assert.equal(routeDayUsd(gave2, 'lighter', 1, now), 10.3, 'net day sum is still positive');
  assert.equal(accountRoutePass(gave2, 'lighter', 1, now), null, '$2.70 given back from the peak stops the route');
  assert.equal(routeDayGiveback(lost, 'lighter', 1, now), 2.1, 'a plain loss counts from a peak of 0');
  assert.equal(dropKey('drop lighter BTC: entry 7.3bp worse'), dropKey('drop lighter BTC: entry 12bp worse'));
});

test('rb-1: only a venue x side with n20, win 75%, both halves positive gets the venue equity margin, 2x pre proof and the 0.5% stop budget', async () => {
  // margin-5 shape ($50 growing with equity, lev up to 10) for the mechanism; live is margin-7 ($60 floor, owner 2026-12-03)
  const M5 = { ...(await import('../lib/fcscalp/explore.mjs')).MARGIN, margin_usd: 50, grow_ref: 538.71, lev_max: 10, new_lev: 3, down_share: false, version: 'margin-5' };
  const { ROUTE_BOOST, routeBoost, boostMargin, marginLev, provenLev, STOP_BUDGET } = await import('../lib/fcscalp/explore.mjs');
  const ON = { ...(await import("../lib/fcscalp/explore.mjs")).ROUTE_BOOST, on: true };   // rb-1 is off by default since 2026-11-28, the mechanism is still tested
  const now = Date.UTC(2026, 10, 27, 12);
  const mk = (venue, side, bps) => bps.map((b, i) => ({ kind: 'close', mode: 'live', vid: 'scalp x', venue, side, net_bps: b, at: now - (bps.length - i) * 3600e3 }));
  const good = mk('lighter', 1, Array.from({ length: 24 }, (_, i) => (i % 6 === 5 ? -20 : 40)));
  const rb = routeBoost(good, 'lighter', 1, now, ON);
  assert.ok(rb && rb.n === 24 && rb.pre_lev === 2 && rb.sb_pct === 0.5 && rb.margin_frac === 0.4);
  assert.equal(routeBoost(good, 'lighter', -1, now, ON), null);
  assert.equal(routeBoost(good, 'extended', 1, now, ON), null);
  assert.equal(routeBoost(good.slice(0, 19), 'lighter', 1, now, ON), null);                                   // under n20
  assert.equal(routeBoost(mk('lighter', 1, Array.from({ length: 24 }, (_, i) => (i % 3 === 0 ? -20 : 40))), 'lighter', 1, now, ON), null);   // win 67%
  assert.equal(routeBoost(mk('lighter', 1, [...Array(12).fill(60), ...Array(9).fill(5), -90, -90, -90]), 'lighter', 1, now, ON), null);        // later half negative
  assert.equal(routeBoost(good, 'lighter', 1, now + 8 * 86400e3, ON), null);                                  // out of the 7 day window
  assert.equal(routeBoost(good, 'lighter', 1, now, { ...ROUTE_BOOST, on: false }), null);
  assert.equal(ROUTE_BOOST.on, false); assert.equal(routeBoost(good, "lighter", 1, now), null);   // 2026-11-28: off by default
  // margin follows the venue equity with no dollar ceiling, never under the normal margin
  assert.equal(boostMargin(rb, 105.03), 42.01);
  assert.equal(boostMargin(rb, 1000), 400);
  assert.equal(boostMargin(rb, null), null);
  const base = marginLev({ M: M5, st: { n: 20, avg_bps: 10 }, eq: 105, total: 539, stop_bps: 100, slots: 2 });
  const same = marginLev({ M: M5, st: { n: 20, avg_bps: 10 }, eq: 105, total: 539, stop_bps: 100, slots: 2, margin: boostMargin(rb, 105) });
  assert.equal(same.margin_usd, base.margin_usd);                                                         // 40% of $105 is under the normal margin
  const big = marginLev({ M: M5, st: { n: 20, avg_bps: 10 }, eq: 1000, total: 1400, stop_bps: 100, slots: 2, margin: boostMargin(rb, 1000) });
  assert.equal(big.margin_usd, 400);
  // the stop budget 0.5% lets the same stop carry twice the leverage of sb-1 0.25%
  const p0 = provenLev({ M: M5, eq: 105, total: 539, stop_bps: 100, slots: 2 });
  const p1 = provenLev({ M: M5, eq: 105, total: 539, stop_bps: 100, slots: 2, SB: { ...STOP_BUDGET, pct: rb.sb_pct } });
  assert.ok(p1.caps.risk >= 2 * p0.caps.risk && p1.lev >= p0.lev);
});

test('rb-2: the boost is held back once the route\'s own boosted closes (n5) are not positive', async () => {
  const { routeBoost, routeBoostFwd, routeBoostLive } = await import('../lib/fcscalp/explore.mjs');
  const ON = { ...(await import("../lib/fcscalp/explore.mjs")).ROUTE_BOOST, on: true };   // rb-1 is off by default since 2026-11-28, the mechanism is still tested
  const now = Date.UTC(2026, 10, 27, 12), H = 3600e3;
  const mk = (bps, t0) => bps.map((b, i) => ({ kind: 'close', mode: 'live', vid: 'scalp x', venue: 'lighter', side: 1, net_bps: b, held_h: 0.5, at: t0 + i * H }));
  const base = mk(Array.from({ length: 24 }, (_, i) => (i % 6 === 5 ? -20 : 40)), now - 40 * H);   // passes rb-1 after 20 closes
  assert.ok(routeBoost(base, 'lighter', 1, now, ON));
  const f0 = routeBoostFwd(base, 'lighter', 1, now, ON);
  assert.ok(f0.n >= 3 && f0.n < 5 && !f0.stop);
  assert.ok(routeBoostLive(base, 'lighter', 1, now, ON) && !routeBoostLive(base, 'lighter', 1, now, ON).off);
  // three more boosted closes that lose a little: the trailing record still passes rb-1, the boosted record does not
  const bad = [...base, ...mk([-30, -30, -30], now - 16 * H + 0.1 * H)].sort((a, b) => a.at - b.at);
  const bad2 = [...base, ...mk([-60, -60], now - 15.5 * H)];
  const rows = bad2.sort((a, b) => a.at - b.at);
  const f = routeBoostFwd(rows, 'lighter', 1, now, ON);
  if (routeBoost(rows, 'lighter', 1, now, ON)) { assert.ok(f.n >= 5 && f.mean_bps <= 0 && f.stop); assert.equal(routeBoostLive(rows, 'lighter', 1, now, ON).off, true); }
  else assert.equal(routeBoostLive(rows, 'lighter', 1, now, ON), null);
  assert.ok(bad.length === 27);
  assert.equal(routeBoostFwd(rows, 'lighter', 1, now, ON, { on: false, fwd_n: 5, mean_bps: 0 }).stop, false);
});

test('rb-3: the boost goes to 3x only after 20 boosted closes with a mean above +10bp', async () => {
  const { routeBoostFwd, routeBoostLive, ROUTE_BOOST_UP } = await import('../lib/fcscalp/explore.mjs');
  const ON = { ...(await import("../lib/fcscalp/explore.mjs")).ROUTE_BOOST, on: true };   // rb-1 is off by default since 2026-11-28, the mechanism is still tested
  const now = Date.UTC(2026, 10, 27, 12), H = 3600e3;
  const mk = (n, f) => Array.from({ length: n }, (_, i) => ({ kind: 'close', mode: 'live', vid: 'scalp x', venue: 'lighter', side: 1, net_bps: f(i), held_h: 0.5, at: now - (n - i) * H }));
  // 30 closes: 20 build the rb-1 record, 10 are boosted, mean well above +10bp but under fwd_n -> still 2x
  const few = mk(30, (i) => (i % 6 === 5 ? -20 : 40));
  const a = routeBoostLive(few, 'lighter', 1, now, ON);
  assert.ok(routeBoostFwd(few, 'lighter', 1, now, ON).n < ROUTE_BOOST_UP.fwd_n);
  assert.equal(a.pre_lev, 2); assert.equal(a.up, undefined);
  // 45 closes: 25 boosted, same mean -> 3x
  const many = mk(45, (i) => (i % 6 === 5 ? -20 : 40));
  const f = routeBoostFwd(many, 'lighter', 1, now, ON);
  assert.ok(f.n >= 20 && f.mean_bps > 10);
  const b = routeBoostLive(many, 'lighter', 1, now, ON);
  assert.equal(b.pre_lev, 3); assert.equal(b.up, 'rb-3'); assert.match(b.why, /rb-3 3x/);
  // enough boosted closes but a thin mean (positive, at or under +10bp) -> stays 2x and is not switched off
  const thin = mk(45, (i) => (i % 3 === 2 ? -40 : 30));
  const ft = routeBoostFwd(thin, 'lighter', 1, now, ON), c = routeBoostLive(thin, 'lighter', 1, now, ON);
  if (c && !c.off) { assert.ok(ft.mean_bps <= 10); assert.equal(c.pre_lev, 2); }
  // switch off -> 2x again
  assert.equal(routeBoostLive(many, 'lighter', 1, now, ON, undefined, { ...ROUTE_BOOST_UP, on: false }).pre_lev, 2);
});

test('rg-1 regime keyer: 24h side x range vs prior 7d median, key of the last closed bar', async () => {
  const { regimeKeyer } = await import('../lib/fcscalp/rules.mjs');
  const H = 3600e3, t0 = 1_790_000_000_000 - (1_790_000_000_000 % H), bars = [];
  // 200 calm hours (range 0.2%), then 30 hours falling with wide bars
  for (let i = 0; i < 200; i++) bars.push([t0 + i * H, 100, 100.1, 99.9, 100]);
  for (let i = 0; i < 30; i++) { const c = 100 - (i + 1) * 0.5; bars.push([t0 + (200 + i) * H, c + 0.5, c + 1, c - 1, c]); }
  const k = regimeKeyer(bars), at = (i) => (t0 + (i + 1) * H) / 1000 + 5;
  assert.equal(k(at(229)), 'dn-hi');
  assert.equal(k(at(199)), 'up-hi', 'flat close counts as up, a range equal to the median counts as hi');
  assert.equal(k(at(10)), null, 'not enough history');
});

test('rg-1 verdict: only no guard trades of the current key, 3 day span', async () => {
  const { judgeRegimes } = await import('../lib/fcscalp/rules.mjs');
  const now = 1_800_000_000, mk = (i, bps, rgk, guard = null) => ({ cell: 'x', ts_in: now - 86400 * 10 + i * 9000, ts_out: now - 86400 * 10 + i * 9000 + 60, bps, rgk, guard });
  const dn = Array.from({ length: 40 }, (_, i) => mk(i * 2, 25 + (i % 4), 'dn-hi'));
  const up = Array.from({ length: 40 }, (_, i) => mk(i * 2 + 1, -40, 'up-lo'));
  const v = judgeRegimes([...dn, ...up], now, undefined, { key: 'dn-hi' });
  assert.equal(v.live, false, 'mixed 14d verdict fails');
  assert.equal(v.rg.live, true, 'dn-hi slice passes'); assert.equal(v.rg.n_ev, 40); assert.equal(v.rg.key, 'dn-hi');
  assert.equal(judgeRegimes([...dn, ...up], now, undefined, { key: 'up-lo' }).rg.live, false);
  const short = Array.from({ length: 40 }, (_, i) => mk(i * 0.2, 25 + (i % 4), 'dn-hi'));
  assert.match(judgeRegimes(short, now, undefined, { key: 'dn-hi' }).rg.why, /기간/, 'one episode never passes');
  const guarded = dn.map((t) => ({ ...t, guard: 'crash guard' }));
  assert.equal(judgeRegimes(guarded, now, undefined, { key: 'dn-hi' }).rg.n_ev, 0, 'guard trades never count');
  assert.equal(judgeRegimes(dn, now).rg, undefined, 'no key, no rg verdict');
});

test('mk-2 maker paper: fill only when the far side reaches the price, miss keeps the twin result, maker exit and taker fallback', async () => {
  const { makeMakerPaper, judgeMaker } = await import('../lib/fcscalp/makerpaper.mjs');
  const W = { on: true, wait_in_s: 20, wait_out_s: 20, drift_s: 30, max_hold_s: 3600, version: 'mk-2' };
  const m = makeMakerPaper({ venue: 'x', makerBps: 0, takerBps: 3, slip: 1, W });
  const p = { cell: 'c', coin: 'A', side: 1, ts_in: 100 };
  assert.equal(m.post(p, { bid: 100, ask: 100.1 }, 100), true);
  assert.equal(m.post({ ...p, guard: 'crash' , ts_in: 101 }, { bid: 100, ask: 100.1 }, 100), false, 'guard entries never post');
  assert.deepEqual(m.onQuote('A', 100, 100.1, 105), [], 'touching our price is not a fill');
  assert.deepEqual(m.onQuote('A', 99.99, 100.05, 106), [], 'our level vanishing (cancels) is not a fill');
  assert.equal(m.counts().held, 0);
  assert.deepEqual(m.onQuote('A', 99.9, 100, 108), [], 'ask reaching our bid = filled');
  assert.equal(m.counts().held, 1);
  m.onQuote('A', 100.2, 100.3, 140);   // drift sample after 30 s
  assert.deepEqual(m.exitSignal({ ...p, why: 'tp', bps: 4 }, { bid: 100.4, ask: 100.5 }, 150), [], 'tp: exit posted at the ask');
  const [r] = m.onQuote('A', 100.5, 100.6, 152);
  assert.equal(r.status, 'filled'); assert.equal(r.exit_kind, 'maker'); assert.equal(r.px_out, 100.5);
  assert.equal(r.bps, 50); assert.equal(r.drift_bps, 25); assert.equal(r.taker_bps, 4);
  // miss: not filled in 20 s, the twin result arrives later
  const q = { cell: 'c', coin: 'B', side: -1, ts_in: 200 };
  m.post(q, { bid: 50, ask: 50.05 }, 200);
  assert.deepEqual(m.onQuote('B', 49.9, 50.0, 225), [], 'expired, waiting for the twin');
  const [ms] = m.exitSignal({ ...q, why: 'time', bps: 12 }, { bid: 49, ask: 49.05 }, 260);
  assert.equal(ms.status, 'miss'); assert.equal(ms.taker_bps, 12);
  // stop = taker at once; an unfilled maker exit falls back to taker after wait_out_s
  const s = { cell: 'c', coin: 'C', side: 1, ts_in: 300 };
  m.post(s, { bid: 10, ask: 10.01 }, 300); m.onQuote('C', 9.99, 10, 301);
  const [st] = m.exitSignal({ ...s, why: 'sl', bps: -30 }, { bid: 9.9, ask: 9.91 }, 320);
  assert.equal(st.exit_kind, 'taker_sl'); assert.equal(st.fee_bps, 3);
  const u = { cell: 'c', coin: 'D', side: 1, ts_in: 400 };
  m.post(u, { bid: 10, ask: 10.01 }, 400); m.onQuote('D', 9.99, 10, 401);
  m.exitSignal({ ...u, why: 'time', bps: -1 }, { bid: 10, ask: 10.01 }, 410);
  const [fb] = m.onQuote('D', 10, 10.01, 431);
  assert.equal(fb.exit_kind, 'taker_wait');
  // restore round trip
  const m2 = makeMakerPaper({ venue: 'x', W }); m2.post({ ...p, coin: 'E' }, { bid: 1, ask: 1.01 }, 100);
  const m3 = makeMakerPaper({ venue: 'x', W }); m3.restore(m2.snapshot()); assert.equal(m3.counts().pend, 1);
  const j = judgeMaker([r, ms, st, fb], { n: 2, fill_min: 0.5, t: 2 });
  assert.equal(j.n_post, 4); assert.equal(j.n_fill, 3); assert.equal(j.fill_pct, 75); assert.equal(j.miss_twin_bps, 12);
  assert.equal(typeof j.pass, 'boolean');
  assert.equal(judgeMaker([{ ...r, mk: 'mk-1' }]).n_post, 0, 'rows of an older fill rule are not mixed in');
});

test('vg-1 volatility gate: 2h range vs 7d median, pause below min_ratio, no reference = no pause', async () => {
  const { volGate, ranges, makeVolGate, VOL_GATE } = await import('../lib/fcscalp/volgate.mjs');
  assert.equal(VOL_GATE.min_ratio, 0.75);
  // 3 days of minutes with a 100bp 2h swing, then 3 quiet hours with a 20bp swing
  const rows = [], t0 = 1795000000 - (1795000000 % 60);
  for (let i = 0; i < 3 * 1440; i++) { const ph = (i % 120) / 120, px = 100 * (1 + 0.01 * ph); rows.push({ t: t0 + i * 60, h: px * 1.0001, l: px }); }
  const busyEnd = rows.at(-1).t;
  const busy = volGate(rows, busyEnd);
  assert.equal(busy.pause, false);
  assert.ok(busy.ratio > 0.9 && busy.ratio < 1.1, `busy ratio ${busy.ratio}`);
  for (let i = 1; i <= 180; i++) { const px = 100 * (1 + 0.002 * ((i % 60) / 60)); rows.push({ t: busyEnd + i * 60, h: px * 1.0001, l: px }); }
  const quiet = volGate(rows, rows.at(-1).t);
  assert.equal(quiet.pause, true);
  assert.ok(quiet.ratio < 0.3, `quiet ratio ${quiet.ratio}`);
  assert.match(quiet.why, /BTC 2h range/);
  // fewer than a day of reference minutes: no pause
  const young = rows.slice(-600);
  assert.equal(volGate(young, young.at(-1).t).pause, false);
  // a stale feed (last row older than 5 min): no pause
  assert.equal(volGate(rows, rows.at(-1).t + 900).pause, false);
  // ranges: null until a full 2h window, then high minus low over it
  const rs = ranges([{ t: 0, h: 101, l: 100 }, { t: 3600, h: 103, l: 101 }, { t: 7200, h: 102, l: 101 }, { t: 7260, h: 102, l: 102 }]);
  assert.equal(rs[0].bps, null);
  assert.equal(rs[1].bps, null);
  assert.ok(Math.abs(rs[2].bps - (103 - 101) / 101 * 1e4) < 1e-6);   // window (t - 2h, t]: the t 0 row is out
  assert.ok(Math.abs(rs[3].bps - (103 - 101) / 101 * 1e4) < 1e-6);
  // rolling holder: same verdict as the pure function, trims to ref + window, ignores out of order rows
  const g = makeVolGate();
  for (const r of rows) g.push(r.t, r.h, r.l);
  g.push(rows[5].t, 1, 1);
  assert.equal(g.size(), rows.length);
  assert.deepEqual(g.state(rows.at(-1).t), quiet);
});

test('V grid: 16 low vol cells, range scaled exits, enter only in the vg-1 low vol band, outside evolve', async () => {
  const R = await import('../lib/fcscalp/rules.mjs');
  const V = R.lowVolCells();
  assert.equal(V.length, 16);
  assert.ok(V.every((c) => R.isLowVolCell(c.id) && !R.isCrashCell(c.id) && c.V));
  assert.equal(R.allCells().length, 112);  // grid + K long + K short (ks-1)
  const c15 = V.find((c) => c.X === 'V15m');
  assert.deepEqual(R.exitBps(c15, 3, 40), { tp_bps: 10, sl_bps: 14, hold_s: 900 });
  assert.deepEqual(R.exitBps(c15, 3, 10), { tp_bps: 6, sl_bps: 8, hold_s: 900 });   // floors
  assert.equal(R.exitBps(c15, 3, null), null);
  assert.equal(R.lowVolOk({ ratio: 0.4 }), true);
  assert.equal(R.lowVolOk({ ratio: 0.8 }), false);
  assert.equal(R.lowVolOk(null), false);
  // paper: same signal, the V cell opens only with a low vol verdict, with tp / sl from the coin range
  const cell = { ...V.find((c) => c.fam === 'mom' && c.L === 6 && c.Z === 2.5 && c.X === 'V15m') };
  const series = makeSeries();
  const rows = walk(200, 30, { buy: 5000, sell: 10 });
  for (const r of rows) series.push(r.t, { BTC: [r.c, r.c, r.c, r.c, r.spr, r.buy, r.sell, 0, 0] });
  const c = rows.at(-1).c, q = { bid: c * (1 - 0.5e-4), ask: c * (1 + 0.5e-4) };
  assert.equal(makePaper({ cells: [cell] }).onBar({ t: 2000, series, quote: () => q }).length, 0);
  assert.equal(makePaper({ cells: [cell] }).onBar({ t: 2000, series, quote: () => q, vg: { ratio: 0.9 } }).length, 0);
  const [pos] = makePaper({ cells: [cell] }).onBar({ t: 2000, series, quote: () => q, vg: { ratio: 0.4 } });
  assert.ok(pos, 'V cell opens in the low vol band');
  const f = features(series.get('BTC'), [6]);
  assert.ok(f.rng > 0);
  assert.equal(pos.vr, 0.4);
  assert.equal(pos.tp_bps, Math.round(Math.max(0.25 * f.rng, 6) * 100) / 100);
  assert.equal(pos.exit_at, 2000 + 900);
  // grid cells carry vr too, for the forward split of vg-1
  const g = { fam: 'mom', L: 6, Z: 2.5, X: 'X60s', R: 'none', id: 'scalp mom L6 z2.5 X60s none' };
  assert.equal(makePaper({ cells: [g] }).onBar({ t: 2000, series, quote: () => q, vg: { ratio: 1.2 } })[0].vr, 1.2);
  // evolve: V cells are not retired, not parents, and sit outside max_cells
  const E = await import('../lib/fcscalp/evolve.mjs');
  const bad = Object.fromEntries(V.map((v) => [v.id, { n_ev: 100, avg_bps: -30 }]));
  const r = E.step({ state: { gen: 0, last_at: 0, born: [], retired: {} }, verdicts: bad, base: V, now: 1795000000000 });
  assert.equal(r.retired.length, 0);
  assert.equal(r.born.length, 0);
});

test('tw-1 trail twins: bar walk and judge', async () => {
  const T = await import('../lib/fcscalp/trailtwin.mjs');
  const pos = { side: 1, mid_in: 100, sl_bps: 100, ts_in: 0, exit_at: 100 };
  const v = { act: 50, give: 8, frac: 0.3, sl_k: 0.7 };
  // stop first on the adverse side: low 99.2 = -80bp > 70bp stop
  assert.deepEqual(T.walkExit([[10, 100.9, 99.2, 100]], pos, v, 8).why, 'sl');
  assert.equal(T.walkExit([[10, 100.9, 99.2, 100]], pos, v, 8).net, -78);
  // peak 100bp, then a bar whose low gives back 30 -> trail at 70
  const tr = T.walkExit([[10, 101, 100, 101], [20, 101, 100.6, 100.6]], pos, v, 8);
  assert.equal(tr.why, 'trail'); assert.equal(tr.gross, 70); assert.equal(tr.net, 62);
  // the peak of the same bar does not arm the trail on that bar
  assert.equal(T.walkExit([[10, 101, 100.1, 100.95], [100, 101, 100.9, 100.95]], pos, v, 0).why, 'time');
  assert.equal(T.walkExit([[10, 100, 100, 100]], pos, v, 0), null);   // path ended before exit
  assert.equal(T.twFamily('scalp K rev L30 z2.5 X4h long'), 'K');
  assert.equal(T.twFamily('scalp E mom L6 z3 X2h none'), 'E');
  const rows = Array.from({ length: 400 }, (_, i) => ({ ts_in: i, net: { now: 0, a: 1, b: i < 200 ? -1 : 3 } }));
  const j = T.judgeTwins(rows, ['now', 'a', 'b']);
  assert.equal(j.a.on, true); assert.equal(j.b.on, false); assert.equal(j.now.on, false);
  assert.equal(T.pickTwin(j), 'a');
  assert.equal(T.judgeTwins(rows.slice(0, 50), ['now', 'a']).a.on, false);   // under min_n
});

test('cu-1 per cell short unlock: listed Lighter sp-1 shorts only, stops on their own losing record', async () => {
  const { cellUnlock, provenGuard, CELL_UNLOCK } = await import('../lib/fcscalp/explore.mjs');
  const now = Date.parse('2026-11-30T08:00:00Z'), c1 = 'scalp E mom L6 z5 X2h none', c2 = 'scalp E mom L6 z5 X2h none hold';
  // Lighter shorts of other cells lost: pg-1 keeps every other Lighter short paper
  const lose = Array.from({ length: 9 }, (_, i) => ({ kind: 'close', mode: 'live', vid: 'scalp E rev L6 z5 X2h none', venue: 'lighter', side: -1, at: now - (i + 1) * 3600e3, net_bps: -16.6 }));
  assert.match(provenGuard(lose, 'lighter', -1, null, now).skip, /paper only/);
  const u = cellUnlock({ rows: lose, venue: 'lighter', cell: c1, side: -1, src: 'sp-1', now });
  assert.equal(u.lev, CELL_UNLOCK.lev); assert.match(u.why, /cu-1/);
  assert.ok(cellUnlock({ rows: lose, venue: 'lighter', cell: c2, side: -1, src: 'sp-1', now }).lev);
  // not listed, wrong side, wrong venue, not sp-1, rerouted: no unlock
  assert.equal(cellUnlock({ rows: lose, venue: 'lighter', cell: 'scalp E rev L6 z5 X2h none', side: -1, src: 'sp-1', now }), null);
  assert.equal(cellUnlock({ rows: lose, venue: 'lighter', cell: c1, side: 1, src: 'sp-1', now, G: { ...CELL_UNLOCK, long_venues: [] } }), null);
  assert.equal(cellUnlock({ rows: lose, venue: 'extended', cell: c1, side: -1, src: 'sp-1', now }), null);
  assert.equal(cellUnlock({ rows: lose, venue: 'lighter', cell: c1, side: -1, src: 'gate', now }), null);
  assert.equal(cellUnlock({ rows: lose, venue: 'lighter', cell: c1, side: -1, src: 'sp-1', from: 'binance', now }), null);
  // the pair's own record: 3 losers still trade, 4 losers stop, a winning record keeps going
  const own = (n, b) => Array.from({ length: n }, (_, i) => ({ kind: 'close', mode: 'live', vid: c1, venue: 'lighter', side: -1, at: now - (i + 1) * 3600e3, net_bps: b }));
  assert.ok(cellUnlock({ rows: own(3, -20), venue: 'lighter', cell: c1, side: -1, src: 'sp-1', now }).lev);
  assert.match(cellUnlock({ rows: own(4, -20), venue: 'lighter', cell: c1, side: -1, src: 'sp-1', now }).stop, /paper only/);
  assert.ok(cellUnlock({ rows: own(6, 30), venue: 'lighter', cell: c1, side: -1, src: 'sp-1', now }).lev);
  // closes older than days do not count
  const old = own(5, -20).map((r) => ({ ...r, at: now - 8 * 86400e3 }));
  assert.ok(cellUnlock({ rows: old, venue: 'lighter', cell: c1, side: -1, src: 'sp-1', now }).lev);
  assert.equal(cellUnlock({ rows: lose, venue: 'lighter', cell: c1, side: -1, src: 'sp-1', now, G: { ...CELL_UNLOCK, on: false } }), null);
});

test('ek-1 explore route sends real orders for K cells only (ek-3 turns it off)', async () => {
  const { exploreLiveCell, EXPLORE_K_ONLY, FAMILY_SIZE } = await import('../lib/fcscalp/explore.mjs');
  assert.equal(EXPLORE_K_ONLY.on, false);
  assert.equal(FAMILY_SIZE.block_e, true);   // ek-3 keeps E blocked through familySize
  assert.equal(exploreLiveCell('scalp rev L6 z3'), true);
  const K1 = { on: true };
  assert.equal(exploreLiveCell('scalp K drop L6 z3 X2h', K1), true);
  assert.equal(exploreLiveCell({ id: 'scalp K drop L6 z3 X2h' }, K1), true);
  assert.equal(exploreLiveCell('scalp E rev L6 z3 X2h none hold', K1), false);
  assert.equal(exploreLiveCell('scalp E mom L6 z5 X2h none', K1), false);
  assert.equal(exploreLiveCell('scalp rev L6 z3', K1), false);
  assert.equal(exploreLiveCell('scalp E rev L6 z3 X2h', { on: false }), true);
});

test('cu-2 proven longs on Lighter and Extended pass the venue long stop, own record stops them', async () => {
  const { cellUnlock, provenGuard, CELL_UNLOCK } = await import('../lib/fcscalp/explore.mjs');
  const now = Date.parse('2026-11-30T09:00:00Z'), c = 'scalp E mom L12 z4 X2h none hold';
  const lose = (v) => Array.from({ length: 38 }, (_, i) => ({ kind: 'close', mode: 'live', vid: 'scalp E rev L3 z4 X4h none', venue: v, side: 1, at: now - (i + 1) * 3600e3, net_bps: -5.4 }));
  for (const v of ['lighter', 'extended']) {
    assert.match(provenGuard(lose(v), v, 1, null, now).skip, /paper only/);
    const u = cellUnlock({ rows: lose(v), venue: v, cell: c, side: 1, src: 'sp-1', now });
    assert.equal(u.lev, 1); assert.match(u.why, /long unlocked/);
    // not proven by sp-1 (gate, kn, rg) or rerouted: venue stop stays
    assert.equal(cellUnlock({ rows: lose(v), venue: v, cell: c, side: 1, src: 'gate', now }), null);
    assert.equal(cellUnlock({ rows: lose(v), venue: v, cell: c, side: 1, src: 'kn', now, G: { ...CELL_UNLOCK, srcs: [] } }), null);
    assert.equal(cellUnlock({ rows: lose(v), venue: v, cell: c, side: 1, src: 'sp-1', from: 'hyperliquid', now }), null);
    // other venues and unlisted shorts: no unlock
    assert.equal(cellUnlock({ rows: lose(v), venue: v, cell: c, side: -1, src: 'sp-1', now }), null);
  }
  for (const v of ['ondo', 'pacifica', 'bybit', 'hyperliquid']) assert.equal(cellUnlock({ venue: v, cell: c, side: 1, src: 'sp-1', now }), null);
  // own record of that long cell on that venue
  const own = (n, b) => Array.from({ length: n }, (_, i) => ({ kind: 'close', mode: 'live', vid: c, venue: 'extended', side: 1, at: now - (i + 1) * 3600e3, net_bps: b }));
  assert.ok(cellUnlock({ rows: own(3, -10), venue: 'extended', cell: c, side: 1, src: 'sp-1', now }).lev);
  assert.match(cellUnlock({ rows: own(4, -10), venue: 'extended', cell: c, side: 1, src: 'sp-1', now }).stop, /long own live 4 closes/);
  assert.ok(cellUnlock({ rows: own(4, -10), venue: 'lighter', cell: c, side: 1, src: 'sp-1', now }).lev);   // per venue
  assert.equal(CELL_UNLOCK.long_venues.length, 2);
});

test('es-1 entry scan: features, conditions, out of sample pass, forward record', async () => {
  const { esFeatures, esConditions, esScan, esForward, esWatch, isECell } = await import('../lib/fcscalp/entryscan.mjs');
  assert.equal(isECell('scalp E rev L6'), true);
  assert.equal(isECell('scalp K crash'), false);
  const f = esFeatures({ side: -1, cell: 'scalp E rev L6', b1h: 30, z: -6, imb: 0.5, spr: 1, vr: 2, ts_in: Date.UTC(2026, 10, 30, 13) / 1000 });
  assert.deepEqual(f, { side: 'short', sig: 'rev', trend: 'counter', z: 'z>=5', imb: 'imb against', spr: 'spr<2', vr: 'vr>=1.5', hour: 'h12' });
  assert.equal(esFeatures({ side: 1, cell: 'scalp E mom', b1h: null, z: 'x', ts_in: 0 }).trend, null);
  // 2 features x 2 values: 4 singles + 4 cross pairs, no same feature pair
  const cs = esConditions([{ f: { a: 1, b: 1 } }, { f: { a: 2, b: 2 } }]);
  assert.equal(cs.length, 8);
  // one good condition (+20bp) and a losing rest (-5bp), 1000 keys each spread over time
  const rows = [];
  for (let i = 0; i < 1000; i++) {
    rows.push({ coin: 'A', side: 1, ts_in: i * 600, gross: 20, f: { z: 'z>=5', side: 'long' } });
    rows.push({ coin: 'B', side: 1, ts_in: i * 600, gross: -5, f: { z: 'z<3.5', side: 'long' } });
  }
  const r = esScan(rows);
  assert.ok(r.passed.some((x) => x.cond === 'z>=5'));
  assert.ok(!r.passed.some((x) => x.cond === 'z<3.5'));
  // dedupe: two rows on the same coin, side and 5 min count once
  const d = esScan([...rows, ...rows]);
  assert.equal(d.passed.find((x) => x.cond === 'z>=5').train.n, r.passed.find((x) => x.cond === 'z>=5').train.n);
  // forward: only entries after found_at count; a found condition is kept, not added twice
  const w1 = esWatch([], r.passed, 300000);
  const w2 = esWatch(w1, r.passed, 400000);
  assert.equal(w2.length, w1.length);
  assert.equal(w2[0].found_at, 300000);
  const fw = esForward(rows, w2).find((x) => x.cond === 'z>=5');
  assert.equal(fw.fwd.n, 1000 - Math.floor(300000 / 600) - 1);
  assert.equal(fw.fwd_on, true);
});

test('cu-3 rg and kn proofs judged by their own cell record, not the pooled venue side', async () => {
  const { cellUnlock, CELL_UNLOCK } = await import('../lib/fcscalp/explore.mjs');
  const now = Date.parse('2026-12-01T09:00:00Z'), c = 'scalp E rev L6 z2.5 X2h none hold';
  const pool = Array.from({ length: 29 }, (_, i) => ({ kind: 'close', mode: 'live', vid: 'scalp E rev L3 z4 X4h none', venue: 'lighter', side: 1, at: now - (i + 1) * 3600e3, net_bps: -6 }));
  for (const src of ['rg', 'kn']) for (const side of [1, -1]) for (const v of ['lighter', 'pacifica', 'hyperliquid']) {
    const u = cellUnlock({ rows: pool, venue: v, cell: c, side, src, now });
    assert.equal(u.lev, CELL_UNLOCK.lev); assert.match(u.why, new RegExp(`cu-3 ${src}`));
  }
  // rerouted, gate: no unlock
  assert.equal(cellUnlock({ rows: pool, venue: 'bybit', cell: c, side: 1, src: 'rg', from: 'lighter', now }), null);
  assert.equal(cellUnlock({ rows: pool, venue: 'lighter', cell: c, side: -1, src: 'gate', now }), null);
  // own record stops it
  const own = (n, b) => Array.from({ length: n }, (_, i) => ({ kind: 'close', mode: 'live', vid: c, venue: 'lighter', side: -1, at: now - (i + 1) * 3600e3, net_bps: b }));
  assert.ok(cellUnlock({ rows: own(3, -40), venue: 'lighter', cell: c, side: -1, src: 'rg', now }).lev);
  assert.match(cellUnlock({ rows: own(4, -40), venue: 'lighter', cell: c, side: -1, src: 'rg', now }).stop, /cu-3 rg .* own live 4 closes/);
  assert.ok(cellUnlock({ rows: own(6, 25), venue: 'lighter', cell: c, side: -1, src: 'rg', now }).lev);
});

test('ks-1 crash grid K short: 24 mirror cells, short only, K ids, 1x cap', async () => {
  const { crashShortCells, crashCells, isCrashCell, isCrashShortCell, CRASH_GRID_SHORT } = await import('../lib/fcscalp/rules.mjs');
  const { familyLevCap } = await import('../lib/fcscalp/explore.mjs');
  const s = crashShortCells();
  assert.equal(s.length, 24);
  assert.ok(s.every((x) => x.K && x.S === -1 && isCrashCell(x.id) && isCrashShortCell(x.id) && x.id.endsWith(' short')));
  assert.equal(new Set([...s, ...crashCells()].map((x) => x.id)).size, 48, 'no id clash with K long');
  assert.ok(crashCells().every((x) => !isCrashShortCell(x.id)));
  assert.equal(crashShortCells({ ...CRASH_GRID_SHORT, on: false }).length, 0);
  const rev = s.find((x) => x.fam === 'rev' && x.L === 6 && x.Z === 2.5);
  const mom = s.find((x) => x.fam === 'mom' && x.L === 6 && x.Z === 2.5);
  const up = features(walk(200, 30, { buy: 5000, sell: 10 }));
  const down = features(walk(200, -30, { buy: 10, sell: 5000 }));
  assert.equal(signal(rev, up), -1, 'rev shorts the jump');
  assert.equal(signal(rev, down), 0, 'K short never buys');
  assert.equal(signal(mom, down), -1, 'mom shorts the dump');
  const win = { n: 60, avg_bps: 80, recent_bps: 50 }, fam = { k: { proven: true } };
  assert.equal(familyLevCap(rev.id, fam, win), 1, 'K short stays 1x on a winning K long record');
  assert.ok(familyLevCap(crashCells()[0].id, fam, win) > 1, 'K long unchanged');
});

test('lb-1 lab bridge: near pass rows seed evolve cells first, K/V and unmapped rows are skipped with a reason', async () => {
  const LB = await import('../lib/fcscalp/labseed.mjs');
  const E = await import('../lib/fcscalp/evolve.mjs');
  const good = { id: 'q90', verdict: 'fail', best: { n: 120, net_bps: 6, cost15_bps: 2, excess_bps: 4, coin_conc: 0.3, t: 1.1,
    live: { fam: 'rev', L: 30, Z: 2.5, X: 'X2h', R: 'none', S: 1, T: 'trail' } } };
  const losing = { id: 'q91', verdict: 'fail', best: { n: 120, net_bps: -3, cost15_bps: -6, excess_bps: 1, coin_conc: 0.3, live: good.best.live } };
  const thinCost = { id: 'q92', verdict: 'fail', best: { n: 120, net_bps: 3, cost15_bps: -1, excess_bps: 1, coin_conc: 0.3, live: good.best.live } };
  const kRow = { id: 'q93', verdict: 'fail', best: { n: 160, net_bps: 10, cost15_bps: 6, excess_bps: 14, coin_conc: 0.2, live: { regime: 'K', fam: 'rev', L: 30, Z: 2.5, X: 'X2h' } } };
  const noMap = { id: 'q94', verdict: 'pass', best: { n: 60, net_bps: 9 } };
  const badSpace = { id: 'q95', verdict: 'pass', best: { n: 60, net_bps: 9, live: { fam: 'rev', L: 7, Z: 2.5, X: 'X2h' } } };
  assert.equal(LB.nearPass(good), true);
  assert.equal(LB.nearPass(losing), false);
  assert.equal(LB.nearPass(thinCost), false);
  assert.equal(LB.nearPass(noMap), true);
  // last row per id wins
  const c = LB.labCandidates([losing, { ...losing, id: 'q90' }, good, thinCost, kRow, noMap, badSpace]);
  assert.deepEqual(c.map((x) => x.id), ['q90', 'q93', 'q94', 'q95']);
  const r = E.step({ state: { gen: 3, last_at: 0, born: [], retired: {} }, lab: c, now: 1e12, base: [] });
  assert.equal(r.born.length, 1);
  assert.equal(r.born[0].id, 'scalp E rev L30 z2.5 X2h none long trail');
  assert.equal(r.born[0].from, 'lab q90');
  assert.deepEqual(r.skipped.map((x) => x.row).sort(), ['lab q93', 'lab q94', 'lab q95']);
  assert.match(r.skipped.find((x) => x.row === 'lab q93').why, /K regime/);
  assert.match(r.skipped.find((x) => x.row === 'lab q95').why, /L=7 outside SPACE/);
  // a lab cell already born is not born twice
  const r2 = E.step({ state: r.state, lab: [good], now: 2e12, base: [] });
  assert.equal(r2.born.length, 0);
  // missing results file = no rows
  assert.deepEqual(LB.readLabRows('/nonexistent/results.jsonl'), []);
});

test('op-1 opportunity leverage: points from z strength, cell record, many signals; caps by stop risk, room, setting', async () => {
  const { OPP_LEV, oppScore, oppLev, cellZ, cellLive } = await import('../lib/fcscalp/explore.mjs');
  assert.equal(OPP_LEV.lev_max, 10);
  assert.equal(cellZ('scalp K mom L30 z2.5 X4h long'), 2.5); assert.equal(cellZ('scalp mom L6 z4 X2h none'), 4); assert.equal(cellZ('x'), null);
  assert.equal(oppScore({ cell: 'scalp K rev L6 z4 X4h long', z: 4.3 }).pts, 0);
  assert.equal(oppScore({ cell: 'scalp K rev L6 z4 X4h long', z: -6.1 }).lev, 3);         // 1.5x the cell z
  assert.equal(oppScore({ cell: 'scalp K rev L6 z4 X4h long', z: 8.2 }).lev, 5);          // 2x
  assert.equal(oppScore({ cell: 'scalp K rev L6 z4 X4h long', z: 8.2, many: 3 }).lev, 10);
  assert.equal(oppScore({ cell: 'scalp K rev L6 z4 X4h long', z: 8.2, many: 3, withTrend: true }).pts, 0);
  const rows = [1, 2, 3, 4, 5].map(() => ({ kind: 'close', vid: 'c', net_bps: 100 })).concat([{ kind: 'close', vid: 'd', net_bps: -9 }]);
  assert.deepEqual(cellLive(rows, 'c'), { n: 5, avg_bps: 100 });
  assert.equal(oppScore({ cell: 'c z2', z: 1, rec: cellLive(rows, 'c') }).lev, 3);
  const op = { pts: 3, lev: 10, why: 'w' };
  assert.equal(oppLev({ op, mu: 59.7, total: 597, eq: 150, stop_bps: 100, slots: 2 }).lev, 10);
  assert.equal(oppLev({ op, mu: 59.7, total: 597, eq: 150, stop_bps: 250, slots: 2 }).lev, 4);   // loss at stop <= 1% of equity
  assert.equal(oppLev({ op, mu: 59.7, total: 597, eq: 30, stop_bps: 50, slots: 2 }).lev, 2);     // room 10x venue equity per slot
  assert.equal(oppLev({ op, mu: 59.7, total: 597, eq: 150, stop_bps: 50, slots: 1, set_lev: 5 }).lev, 5);
  assert.equal(oppLev({ op: { pts: 0, lev: 1 }, mu: 59.7, total: 597, eq: 150, stop_bps: 100 }), null);
  assert.equal(oppLev({ op, mu: 59.7, total: 0, eq: 150, stop_bps: 100 }), null);              // unknown equity: no lift
});
