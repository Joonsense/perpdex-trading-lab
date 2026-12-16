// dir2 1 s watch (stream.mjs pieces), per family top 1 candidates, the funding refresh rule and the TUI live rows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.FCOPP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fcdir2-stream-test-'));
const { parseMsg, subMsg, tradeSubs, makeFlow, makeMids, makeLast, makePeaks, posView, nearestExit } = await import('../lib/fcdir2/stream.mjs');
const { pickCandidates, famOf } = await import('./fcdir2/backtest.mjs');
const { fundDue } = await import('./fcdir2/run.mjs');
const { prepAll } = await import('../lib/fcdir2/live.mjs');
const { planDir, favBps, newDirBook } = await import('../lib/fcopp/direxec.mjs');
const { liveOf, flowText, streamLine } = await import('../lib/fctui/render.mjs');

const strip = (s) => String(s).replace(/\x1b\[[0-9;]*m/g, '');
const LIM = { stop_bps: 300, trail_act_bps: 400, trail_bps: 200 };

test('parseMsg: allMids, trades, pong, junk', () => {
  assert.deepEqual(parseMsg('{"channel":"allMids","data":{"mids":{"BTC":"90000.5","X":"0"}}}'), { kind: 'mids', mids: { BTC: 90000.5 } });
  const t = parseMsg({ channel: 'trades', data: [{ coin: 'ETH', side: 'B', px: '3000', sz: '2', time: 5 }, { coin: 'ETH', side: 'A', px: '0', sz: '1' }] });
  assert.equal(t.kind, 'trades');
  assert.deepEqual(t.trades, [{ coin: 'ETH', buy: true, px: 3000, sz: 2, usd: 6000, t: 5 }]);
  assert.deepEqual(parseMsg('{"channel":"pong"}'), { kind: 'pong' });
  assert.equal(parseMsg('not json'), null);
  assert.equal(parseMsg('{"channel":"other"}'), null);
  assert.deepEqual(JSON.parse(subMsg({ type: 'trades', coin: 'SOL' }, false)), { method: 'unsubscribe', subscription: { type: 'trades', coin: 'SOL' } });
});

test('parseMsg bbo + makeLast: bbo mid preferred over a trade for 2 s, overlay only fresh coins', () => {
  const b = parseMsg({ channel: 'bbo', data: { coin: 'BTC', time: 9, bbo: [{ px: '100', sz: '1', n: 1 }, { px: '102', sz: '1', n: 1 }] } });
  assert.deepEqual(b, { kind: 'bbo', coin: 'BTC', bid: 100, ask: 102, mid: 101, t: 9 });
  assert.equal(parseMsg({ channel: 'bbo', data: { coin: 'BTC', bbo: [null, { px: '1' }] } }), null);
  const l = makeLast({ pref_ms: 2000 });
  l.set('BTC', 101, 1000, 'bbo');
  l.set('BTC', 105, 2000, 'trade');
  assert.equal(l.get('BTC'), 101);
  l.set('BTC', 106, 3500, 'trade');
  assert.equal(l.get('BTC'), 106);
  assert.equal(l.age('BTC', 4000), 500); assert.equal(l.age('ETH', 4000), Infinity);
  l.set('ETH', 50, 0, 'trade');
  assert.deepEqual(l.over({ BTC: 90, ETH: 40, SOL: 10 }, 4000, 1000), { BTC: 106, ETH: 40, SOL: 10 });
  l.drop(['ETH']);
  assert.equal(l.get('BTC'), null);
});

test('tradeSubs: BTC always, add held, drop the rest', () => {
  const r = tradeSubs(new Set(['BTC', 'DOGE']), ['SOL']);
  assert.deepEqual([...r.want].sort(), ['BTC', 'SOL']);
  assert.deepEqual(r.add, ['SOL']);
  assert.deepEqual(r.drop, ['DOGE']);
});

test('makeFlow: 60 s and 5 m windows, net, buy share, large prints, prune', () => {
  const f = makeFlow({ keep_ms: 300_000, big_usd: 100_000 });
  const now = 1_000_000;
  f.push([{ coin: 'BTC', buy: true, usd: 150_000, t: now - 10_000 }, { coin: 'BTC', buy: false, usd: 50_000, t: now - 20_000 }, { coin: 'BTC', buy: false, usd: 200_000, t: now - 200_000 }]);
  const s = f.stats('BTC', now);
  assert.equal(s.s60.n, 2); assert.equal(s.s60.net_usd, 100_000); assert.equal(s.s60.buy_share, 0.75);
  assert.equal(s.s60.big, 1); assert.equal(s.s60.big_buy, 1);
  assert.equal(s.s300.n, 3); assert.equal(s.s300.net_usd, -100_000); assert.equal(s.s300.big, 2);
  f.prune(now + 250_000);
  assert.equal(f.stats('BTC', now + 250_000).s300.n, 2);
  f.prune(now + 400_000);
  assert.deepEqual(f.coins(), []);
  assert.equal(f.stats('ETH', now).s60.buy_share, null);
});

test('makeFlow: one bucket per second whatever the trade rate, late trade lands in its second, self trims', () => {
  const f = makeFlow({ keep_ms: 300_000, big_usd: 100_000 });
  const now = 2_000_000;
  const burst = Array.from({ length: 500 }, (_, i) => ({ coin: 'BTC', buy: i % 2 === 0, usd: 1000, t: now - 5_000 + (i % 1000) }));
  f.push(burst);
  assert.equal(f.size(), 1);
  f.push([{ coin: 'BTC', buy: true, usd: 200_000, t: now - 3_000 }, { coin: 'BTC', buy: false, usd: 10, t: now - 4_000 }]);
  assert.equal(f.size(), 3);
  const s = f.stats('BTC', now);
  assert.equal(s.s60.n, 502); assert.equal(s.s60.big_buy, 1); assert.equal(s.s60.net_usd, 200_000 - 10);
  for (let i = 0; i < 1000; i++) f.push([{ coin: 'BTC', buy: true, usd: 1, t: now + i * 1000 }]);
  assert.ok(f.size() <= 302);
});

test('makeMids: only the coins asked for get a history', () => {
  const m = makeMids(60_000);
  m.push({ BTC: 100, ETH: 5, DOGE: 0.1 }, 1_000_000, new Set(['BTC', 'ETH']));
  assert.equal(m.size(), 2);
});

test('makeMids: one point per second, change needs half the window, drop from the high', () => {
  const m = makeMids(60_000);
  const t = 1_000_000;
  m.push({ BTC: 100 }, t); m.push({ BTC: 101 }, t + 500);   // same second -> replaced
  assert.equal(m.chg('BTC', 60, t + 500), null);
  m.push({ BTC: 110 }, t + 20_000); m.push({ BTC: 99 }, t + 40_000);
  assert.ok(Math.abs(m.chg('BTC', 60, t + 40_000) - (99 / 101 - 1)) < 1e-12);
  assert.equal(m.chg('BTC', 600, t + 40_000), null);   // 40 s of a 600 s window
  assert.ok(Math.abs(m.drop('BTC', 60, t + 40_000) - (99 / 110 - 1)) < 1e-12);
  m.keepOnly(['ETH']);
  assert.equal(m.chg('BTC', 60, t + 40_000), null);
});

test('posView + nearestExit: long, stop room, cell stop, trail off then on, time left', () => {
  const now = Date.UTC(2026, 10, 21, 12);
  const pos = { coin: 'BTC', side: 1, px: 100, size: 2, at: now - 2 * 3600e3, stop: 98, exit_at: now + 70 * 3600e3, peak_bps: 0 };
  const v = posView(pos, 101, now, LIM);
  assert.equal(v.pnl_bps, 100); assert.equal(v.pnl_usd, 2); assert.equal(v.usd, 202);
  assert.equal(v.stop.room_bps, 400);
  assert.ok(Math.abs(v.cell_stop.room_bps - (3 / 101) * 1e4) < 0.01);
  assert.deepEqual(v.trail, { on: false, arm_bps: 400, to_arm_bps: 300 });
  assert.equal(v.time.left_h, 70); assert.equal(v.held_h, 2);
  assert.equal(nearestExit(v).what, '셀 스톱');
  const w = posView({ ...pos, peak_bps: 600 }, 105, now, LIM);
  assert.equal(w.trail.on, true); assert.equal(w.trail.exit_bps, 400); assert.equal(w.trail.room_bps, 100);
  assert.deepEqual(nearestExit(w), { what: '트레일', room_bps: 100 });
  const s = posView({ ...pos, side: -1, stop: 0, exit_at: null }, 101, now, LIM);
  assert.equal(s.pnl_bps, -100); assert.equal(s.cell_stop, null); assert.equal(s.time, null);
  assert.deepEqual(nearestExit(s), { what: '손절', room_bps: 200 });
});

const rk = (id, t, fam) => ({ id, cfg: fam ? { fam } : { L: 336 }, isS: { t }, is: [{ bps: 10 }, { bps: 20 }], oos: [{ ts_in: 1, ts_out: 2, bps: 5 }] });

test('pickCandidates: top 1 per family and side, t >= 2, fund is forward only', () => {
  const pools = [{ 1: { ranked: [rk('a', 6, null), rk('b', 3, null), rk('f1', 3.1, 'fund'), rk('f2', 2.5, 'fund')] }, '-1': { ranked: [rk('s', 1.9, null)] } }];
  const cells = pickCandidates({ pools, frozen: 100 });
  assert.deepEqual(cells.map((c) => c.id), ['a L', 'f1 L']);
  const fund = cells.find((c) => c.family === 'fund');
  assert.equal(fund.forward_only, true); assert.deepEqual(fund.oos_trades, []); assert.equal(fund.oos_seen.n, 1);
  assert.deepEqual(cells[0].oos_trades, [[1, 2, 5]]); assert.equal(cells[0].frozen_at, 100);
  assert.equal(famOf({ fam: 'fund' }), 'fund'); assert.equal(famOf({}), 'tsmom'); assert.equal(famOf(null), 'tsmom');
});

test('pickCandidates: an existing id keeps its frozen cell, validated ids outside the top 1 stay with a reason', () => {
  const prev = [{ id: 'a L', cfg: { L: 336 }, side: 1, frozen_at: 7, oos_trades: [[9, 9, 9]] }, { id: 'old L', cfg: { L: 336 }, side: 1, frozen_at: 7, oos_trades: [] }, { id: 'gone L', cfg: {}, side: 1 }];
  const cells = pickCandidates({ pools: [{ 1: { ranked: [rk('a', 6, null)] } }], frozen: 100, prevCells: prev, validatedIds: ['old L', 'missing L'] });
  assert.deepEqual(cells.map((c) => c.id), ['a L', 'old L']);
  assert.equal(cells[0].frozen_at, 7); assert.deepEqual(cells[0].oos_trades, [[9, 9, 9]]); assert.equal(cells[0].family, 'tsmom');
  assert.match(cells[1].kept, /validated/);
});

test('hold cap 24h (owner 2026-11-21 단타만): H72/H168 never candidates, never live, kept validated H168 dropped', async () => {
  const { holdOk, MAX_HOLD_H } = await import('../lib/fcdir2/strategy.mjs');
  const { judgeCell } = await import('../lib/fcdir2/engine.mjs');
  const { liveCells } = await import('../lib/fcdir2/live.mjs');
  assert.equal(MAX_HOLD_H, 24);
  assert.equal(holdOk({ H: 24 }), true); assert.equal(holdOk({ H: 6 }), true); assert.equal(holdOk({}), true);
  assert.equal(holdOk({ H: 72 }), false); assert.equal(holdOk({ H: 168 }), false);
  const rH = (id, t, H, fam) => ({ ...rk(id, t, fam), cfg: { ...(fam ? { fam } : { L: 24 }), H } });
  const pools = [{ 1: { ranked: [rH('long168', 9, 168), rH('short6', 3, 6), rH('f72', 8, 72, 'fund'), rH('f24', 2.2, 24, 'fund')] } }];
  const prev = [{ id: 'old168 L', cfg: { L: 336, H: 168 }, side: 1, frozen_at: 7, oos_trades: [] }];
  const cells = pickCandidates({ pools, frozen: 100, prevCells: prev, validatedIds: ['old168 L'] });
  assert.deepEqual(cells.map((c) => c.id), ['short6 L', 'f24 L']);
  // a validated H168 cell left in an old candidates.json: verdict says why, never live
  const now = 2e12, oos = Array.from({ length: 40 }, (_, i) => [i, i + 1, i % 3 ? 300 : -100]);
  const tr = [{ ts_in: now / 1000 - 3600, ts_out: now / 1000 - 60, bps: 500 }];
  const v = judgeCell({ cfg: { H: 168 }, frozen_at: 0, oos_trades: oos }, tr, now);
  assert.equal(v.live, false); assert.match(v.why, /24시간/);
  assert.equal(judgeCell({ cfg: { H: 24 }, frozen_at: 0, oos_trades: oos }, tr, now).live, true);
  const st = { cells: [{ id: 'x', live: true }, { id: 'y', live: true }] };
  assert.deepEqual(liveCells(st, { cells: [{ id: 'x', cfg: { H: 168 } }, { id: 'y', cfg: { H: 24 } }] }).map((c) => c.id), ['y']);
});

test('fundDue: empty, not yet, past interval + 5 min', () => {
  const t = Date.UTC(2026, 10, 21);
  assert.equal(fundDue([], t), true); assert.equal(fundDue(null, t), true);
  assert.equal(fundDue([[t - 8 * 3600e3, 0.0001, 8]], t), false);
  assert.equal(fundDue([[t - 8 * 3600e3 - 300e3, 0.0001, 8]], t), true);
  assert.equal(fundDue([[t - 3600e3 - 300e3, 0.0001, 1]], t), true);
});

test('prepAll: fundOf is passed through only when given', () => {
  const H = 3600e3, now = Date.UTC(2026, 10, 21);
  const bars = Array.from({ length: 500 }, (_, i) => [now - (500 - i) * H, 100, 101, 99, 100, 1]);
  const asked = [];
  const P = prepAll(() => bars, ['BTC', 'ETH'], now, { BTC: 100 }, null, (c) => { asked.push(c); return []; });
  assert.deepEqual(Object.keys(P), ['BTC']);
  assert.deepEqual(asked, ['BTC']);
  assert.ok(prepAll(() => bars, ['BTC'], now, { BTC: 100 }, null).BTC);
});

test('TUI: liveOf freshness, flowText, streamLine up / stale / missing', () => {
  const now = 1_000_000;
  const pos = [{ coin: 'BTC' }];
  assert.equal(liveOf({ live: { at: now - 5000, positions: pos } }, now).at, now - 5000);
  assert.equal(liveOf({ live: { at: now - 20_000, positions: pos } }, now), null);
  assert.equal(liveOf({ live: { at: now, positions: [] } }, now), null);
  assert.equal(liveOf({}, now), null);
  const f = { s60: { n: 3, net_usd: 2_500_000, buy_share: 0.6, big: 1, big_buy: 1 }, s300: { n: 0 } };
  assert.equal(flowText(f), '1분 순매수 $2.5M (매수 60%, 3건, 큰 체결 1건 중 매수 1) · 5분 체결 없음');
  assert.equal(flowText(null), '체결 흐름 없음');
  const up = strip(streamLine({ live: { at: now - 1000, stream: { up: true, mids_age_ms: 900 }, btc: { mid: 90000, chg_60s: 0.1, chg_5m: -0.25, drop_15m: -1.2, flow: f } } }, now));
  assert.match(up, /HL 스트림 연결/); assert.match(up, /90,000/); assert.match(up, /15분 고점 대비 -1.20%/);
  assert.match(strip(streamLine({ live: { at: now - 1000, stream: { up: false } } }, now)), /끊김/);
  assert.match(strip(streamLine({ live: { at: now - 60_000 } }, now)), /멈춤/);
  assert.match(strip(streamLine({}, now)), /live.json 없음/);
});

// replay of the 1 s loop: the book on disk keeps peak_bps 0 (written every 10 s at most), the memory peak sees every second
test('1s replay: a spike to +450bp that reverses inside 10 s still trails out at the right second; stop at -300bp', () => {
  const NOW = Date.parse('2026-11-21T10:00:00Z');
  const pos = { coin: 'BTC', venue: 'hyperliquid', side: 1, size: 0.001, px: 60000, peak_bps: 0 };
  const W = { fam: { coins: ['BTC'], signals: {}, on: false }, watchOnly: true };
  const run = (path, peaks) => {
    for (let i = 0; i < path.length; i++) {
      const mid = 60000 * (1 + path[i] / 1e4);
      const pk = peaks ? peaks.see(pos, mid) : pos.peak_bps;
      const plan = planDir({ ...W, now: NOW + i * 1000, book: { ...newDirBook(), open: { BTC: { ...pos, peak_bps: pk } } }, mids: { BTC: mid } });
      if (plan.some((a) => a.kind === 'close')) return { at: i, reason: plan[0].reason };
    }
    return null;
  };
  const spike = [50, 200, 420, 450, 380, 300, 260, 240, 230];   // bp from entry, one per second
  assert.deepEqual(run(spike, makePeaks(favBps)), { at: 7, reason: 'trail' });   // 450 - 200 = 250, first second at or below
  assert.equal(run(spike, null), null);                                            // book peak only: the trail never arms
  assert.deepEqual(run([-100, -250, -301], makePeaks(favBps)), { at: 2, reason: 'stop' });
  const p = makePeaks(favBps);
  p.see(pos, 60000 * 1.05);
  const open = { BTC: { ...pos } };
  assert.equal(p.apply(open).BTC.peak_bps, 500);
  p.keep({});
  assert.equal(p.size(), 0);
});
