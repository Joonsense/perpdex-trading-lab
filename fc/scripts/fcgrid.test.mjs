// fcgrid: fill model, ledger decomposition, guards, verdict stats, signal, no order path.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { takerFill, makerFill, barExit, touchFromOpen, triggerTaker, venueCost } from '../lib/fcgrid/fill.mjs';
import { newBot, open, close, accrueFunding, markExcursion, decompose, maxDrawdown, MAX_LEVERAGE } from '../lib/fcgrid/ledger.mjs';
import { dailyPnl, tStat, topDays, multiTest, passCheck, rankBots, botStats } from '../lib/fcgrid/stats.mjs';
import { fundingSignal, independence } from '../lib/fcgrid/strategies.mjs';
import { header } from '../lib/fcgrid/report.mjs';

const close6 = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);
const H = 3_600_000, DAY = 86_400_000;

test('taker fill = opposite touch + latency + impact, slip vs mid', () => {
  // bid 99.99 ask 100.01: half spread 1 bp. notional = top -> impact = 1 x 1 + 1 = 2 bp. latency 0.5 bp.
  const f = takerFill({ side: +1, bid: 99.99, ask: 100.01, notional: 50_000, topUsd: 50_000, latencyBp: 0.5, feeBp: 4.5 });
  close6(f.half_spread_bp, 1);
  close6(f.impact_bp, 2);
  close6(f.px, 100.01 * (1 + 2.5 / 1e4));
  assert.ok(f.slip_bp > 3.4 && f.slip_bp < 3.6);           // 1 bp half spread + 2.5 bp
  close6(f.fee_usd, 50_000 * 4.5 / 1e4);
  assert.equal(f.liquidity, 'taker');
  const s = takerFill({ side: -1, bid: 99.99, ask: 100.01, notional: 50_000, topUsd: 50_000, latencyBp: 0.5, feeBp: 4.5 });
  assert.ok(s.px < 99.99 && s.slip_bp > 0);                // sells below the bid
  assert.throws(() => takerFill({ side: 1, bid: 101, ask: 100, notional: 1, topUsd: 1, feeBp: 0 }));
});

test('maker fills only on trade through, from the next bar, inside the TTL', () => {
  const t0 = 1_000_000;
  const bars = [
    { ts: t0, o: 100, h: 100, l: 98, c: 99 },              // placement bar: ignored even though it trades through
    { ts: t0 + 10_000, o: 100, h: 100.5, l: 99, c: 100 },  // touches 99, not through
    { ts: t0 + 20_000, o: 100, h: 100, l: 98.9, c: 99 },   // through
  ];
  const f = makerFill({ side: +1, limit: 99, placedTs: t0, bars, ttlMs: 60_000, notional: 10_000, feeBp: 1.5 });
  assert.equal(f.ts, t0 + 20_000);
  assert.equal(f.px, 99);
  assert.equal(f.liquidity, 'maker');
  close6(f.fee_usd, 1.5);
  // touch only -> no fill
  assert.equal(makerFill({ side: +1, limit: 99, placedTs: t0, bars: bars.slice(0, 2), notional: 1, feeBp: 0 }), null);
  // through but after the TTL -> no fill
  assert.equal(makerFill({ side: +1, limit: 99, placedTs: t0, bars, ttlMs: 15_000, notional: 1, feeBp: 0 }), null);
  // sell side
  assert.equal(makerFill({ side: -1, limit: 100.4, placedTs: t0, bars, notional: 1, feeBp: 0 }).ts, t0 + 10_000);
});

test('SL wins over TP in the same bar, gaps fill at the open', () => {
  const both = { o: 100, h: 103, l: 97, c: 100 };
  assert.deepEqual(barExit({ dir: +1, bar: both, sl: 98, tp: 102 }), { reason: 'SL', px: 98 });
  assert.deepEqual(barExit({ dir: -1, bar: both, sl: 102, tp: 98 }), { reason: 'SL', px: 102 });
  assert.deepEqual(barExit({ dir: +1, bar: { o: 95, h: 96, l: 94, c: 95 }, sl: 98, tp: 102 }), { reason: 'SL', px: 95, gap: true });
  assert.deepEqual(barExit({ dir: -1, bar: { o: 105, h: 106, l: 104, c: 105 }, sl: 102, tp: 98 }), { reason: 'SL', px: 105, gap: true });
  assert.equal(barExit({ dir: +1, bar: { o: 100, h: 101, l: 99, c: 100 }, sl: 98, tp: 102 }), null);
  // trigger exit is a taker pushed through the trigger
  const x = triggerTaker({ dir: +1, triggerPx: 98, halfSpreadBp: 1, notional: 10_000, topUsd: 50_000, latencyBp: 0.5, feeBp: 4.5 });
  assert.ok(x.px < 98 && x.liquidity === 'taker');
});

test('ledger: net = price - slippage - fees + funding, long and short split', () => {
  const bot = newBot({ id: 'b', strategy: 's', venue: 'hyperliquid', coin: 'BTC', startedAt: 0, mode: 'replay' });
  const cost = venueCost('hyperliquid');
  const fill = (side, px, ts) => { const t = touchFromOpen(px, 1); return takerFill({ side, bid: t.bid, ask: t.ask, notional: bot.cash, topUsd: 1e6, latencyBp: 0.5, feeBp: cost.taker_bp }); };
  open(bot, { dir: +1, ts: 0, fill: fill(+1, 100, 0) });
  accrueFunding(bot, { rate: 0.0001, markPx: 100 });     // long pays
  markExcursion(bot, { h: 103, l: 98 });
  const t1 = close(bot, { ts: DAY, fill: fill(-1, 102, DAY), reason: 'TIME' });
  const qty = 10_000 / t1.entry_px;                        // qty is bought at the fill, P&L measured mid to mid
  close6(t1.price_mid_usd, qty * 2);
  close6(t1.funding_usd, -0.0001 * qty * 100);
  close6(t1.net_usd, t1.price_mid_usd - t1.slippage_usd - t1.fee_usd + t1.funding_usd);
  close6(t1.mae_bp, -200); close6(t1.mfe_bp, 300);
  open(bot, { dir: -1, ts: 2 * DAY, fill: fill(-1, 100, 2 * DAY) });
  accrueFunding(bot, { rate: 0.0002, markPx: 100 });     // short receives
  const t2 = close(bot, { ts: 3 * DAY, fill: fill(+1, 101, 3 * DAY), reason: 'TIME' });
  assert.ok(t2.funding_usd > 0 && t2.price_mid_usd < 0);
  const d = decompose(bot);
  close6(d.realized_price_usd + d.slippage_usd + d.fee_usd + d.funding_usd, d.realized_net_usd);
  close6(d.long.net_usd + d.short.net_usd, d.realized_net_usd);
  assert.equal(d.long.n, 1); assert.equal(d.short.n, 1);
  assert.equal(d.exits.TIME, 2);
  close6(bot.cash, 10_000 + d.realized_net_usd);
  close6(maxDrawdown([[0, 100], [1, 120], [2, 90], [3, 130]]), -0.25);
});

test('guards: leverage cap, no adding, unknown reason', () => {
  assert.equal(MAX_LEVERAGE, 3);
  assert.throws(() => newBot({ id: 'x', leverage: 3.01 }));
  assert.throws(() => newBot({ id: 'x', leverage: 0 }));
  const bot = newBot({ id: 'x', leverage: 3 });
  const f = { px: 100, mid: 100, liquidity: 'taker', slip_bp: 0, slip_usd: 0, fee_usd: 0 };
  open(bot, { dir: 1, ts: 0, fill: f });
  assert.equal(bot.pos.notional, 30_000);
  assert.throws(() => open(bot, { dir: 1, ts: 1, fill: f }), /no adding/);
  assert.throws(() => close(bot, { ts: 2, fill: f, reason: 'WHATEVER' }));
  assert.throws(() => venueCost('pacifica'), /not wired/);
});

test('stats: day clustering, top 3 days, multiple test', () => {
  const trades = [
    { exit_ts: 0 * DAY + 1, net_usd: 10 }, { exit_ts: 0 * DAY + 2, net_usd: 5 },   // same day = one observation
    { exit_ts: 1 * DAY, net_usd: -3 }, { exit_ts: 2 * DAY, net_usd: 100 }, { exit_ts: 3 * DAY, net_usd: 2 },
  ];
  const days = dailyPnl(trades);
  assert.equal(days.length, 4);
  assert.equal(days[0][1], 15);
  assert.equal(tStat([1, 2]).t, null);
  close6(tStat([1, 2, 3]).t, 2 / (1 / Math.sqrt(3)));
  const td = topDays(days);
  assert.equal(td.total, 114);
  assert.equal(td.ex_top, -3);
  close6(td.top_share, 117 / 114);
  const mt = multiTest([2.1, 0.5, -1, 0.2]);
  assert.equal(mt.t_ge_2, 1);
  assert.equal(mt.above_chance, false);                  // one hit in 4 bots is within chance
  assert.equal(multiTest([2.5, 3, 2.2, 0]).above_chance, true);
  const bs = botStats(trades, { fromTs: 0, toTs: 4 * DAY });
  assert.equal(bs.split_ts, 0.6 * 4 * DAY);
});

test('passCheck needs every rule, forward pending without realized', () => {
  const stats = { is: { t: 2.5 }, oos: { t: 2.1 }, top3: { ex_top: 10 } };
  const ok = passCheck({ stats, mdd: -0.1, realizedBp: 8, predictedBp: 10 });
  assert.equal(ok.pass, true);
  const pend = passCheck({ stats, mdd: -0.1 });
  assert.equal(pend.pass, false);
  assert.ok(pend.pending);
  assert.equal(passCheck({ stats, mdd: -0.25, realizedBp: 8, predictedBp: 10 }).pass, false);
  assert.equal(passCheck({ stats: { ...stats, top3: { ex_top: -1 } }, mdd: -0.1, realizedBp: 8, predictedBp: 10 }).pass, false);
  assert.equal(passCheck({ stats, mdd: -0.1, realizedBp: 6, predictedBp: 10 }).pass, false);
});

test('ranking is by day t, not by hit rate', () => {
  const rows = [
    { id: 'hit', stats: { all: { t: 0.3 } }, decomposition: { all: { hit: 0.9 } } },
    { id: 't', stats: { all: { t: 1.8 } }, decomposition: { all: { hit: 0.4 } } },
    { id: 'none', stats: { all: { t: null } }, decomposition: { all: { hit: 1 } } },
  ];
  assert.deepEqual(rankBots(rows).map((r) => r.id), ['t', 'hit', 'none']);
});

test('funding signal: past window only, strict ties do not fire', () => {
  const p = { window_h: 10, min_window: 5, hi_q: 0.99, lo_q: 0.01 };
  const ev = Array.from({ length: 10 }, (_, i) => [i * H, 0.0000125]);
  assert.equal(fundingSignal([...ev, [10 * H, 0.0000125]], 10, p), null);      // tie at baseline
  const hi = fundingSignal([...ev, [10 * H, 0.0001]], 10, p);
  assert.equal(hi.dir, -1);
  const lo = fundingSignal([...ev, [10 * H, -0.0001]], 10, p);
  assert.equal(lo.dir, +1);
  assert.equal(fundingSignal(ev.slice(0, 4).concat([[4 * H, 1]]), 4, p), null);  // window too short
  assert.deepEqual(independence(['funding_extreme_hl']), []);
});

test('report header states no real orders and the strategy disclosure', () => {
  const h = header(['funding_extreme_hl']);
  assert.match(h, /실제 주문은 내지 않습니다/);
  assert.match(h, /임계값 선택/);
  assert.match(h, /신호 독립성/);
});

test('fcgrid code has no order, signing, key or exec path', () => {
  const files = [];
  for (const d of ['lib/fcgrid', 'scripts/fcgrid']) for (const f of fs.readdirSync(d)) if (/\.m?js$/.test(f)) files.push(path.join(d, f));
  const banned = [/privateKey/i, /api_?secret/i, /api_?key/i, /placeOrder/i, /\/exchange\b/, /lighter-sign/, /exec-bridge/, /exec-intents/, /\bsign[A-Z]\w*\(/, /child_process/, /process\.env\.\w*(KEY|SECRET)/];
  for (const f of files) {
    const code = fs.readFileSync(f, 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l)).join('\n');
    for (const b of banned) assert.ok(!b.test(code), `${f} matches ${b}`);
    // the only direct network calls allowed: Bybit public funding history, Binance public premium klines
    // (observation line F). HL goes through lib/hl-info.mjs.
    for (const m of code.matchAll(/https?:\/\/[^`'"\s]+/g)) assert.match(m[0], /^https:\/\/(api\.bybit\.com\/v5\/market\/funding\/history|fapi\.binance\.com\/fapi\/v1\/premiumIndexKlines)\?/, `${f} names ${m[0]}`);
    for (const m of code.matchAll(/fetch\s*\(\s*`([^`]+)`/g)) assert.match(m[1], /^https:\/\/api\.bybit\.com\/v5\/market\/funding\/history\?/, `${f} fetches ${m[1]}`);
    assert.equal((code.match(/\bfetch\s*\(/g) || []).length, (code.match(/fetch\s*\(\s*`https:\/\/api\.bybit\.com\/v5\/market\/funding\/history/g) || []).length, `${f} has another fetch`);
    for (const m of code.matchAll(/from\s+'([^']+)'/g)) {
      const ok = m[1].startsWith('node:') || /^\.\/\w+\.mjs$/.test(m[1]) || /^\.\.\/(hl-info|fcresearch\/store)\.mjs$/.test(m[1]) || /^\.\.\/\.\.\/lib\/fcgrid\/\w+\.mjs$/.test(m[1]);
      assert.ok(ok, `${f} imports ${m[1]}`);
    }
    for (const m of code.matchAll(/hlInfo\(\{\s*type:\s*'(\w+)'/g)) assert.ok(['l2Book', 'fundingHistory'].includes(m[1]), `${f} hlInfo ${m[1]}`);
  }
});

// ---- F observation line (obs_prem): frozen rule, paper only ----
import { OBS_PREM, premSignal, obsStep, obsSummary, obsMarkdown, touchFromSnap, binancePremium, obsRun } from '../lib/fcgrid/obs_prem.mjs';
import os from 'node:os';

function series(n, T, val) { const hl = new Map(), bn = new Map(); for (let i = 0; i < n; i++) { const t = T - (n - 1 - i) * H; const [a, b] = val(i, n); hl.set(t, a); bn.set(t, b); } return { hl, bn }; }
const wiggle = (i) => (i % 2 ? 1 : -1) * 1e-5;

test('obs_prem: parameters are frozen', () => {
  assert.ok(Object.isFrozen(OBS_PREM));
  assert.equal(OBS_PREM.z, 2); assert.equal(OBS_PREM.hold_h, 4); assert.equal(OBS_PREM.window_h, 168); assert.equal(OBS_PREM.status, 'observe');
});

test('obs_prem: signal z on last common hour, needs 120 values, follows sign', () => {
  const T = 1_700_000_000_000 - (1_700_000_000_000 % H);
  const few = series(100, T, (i) => [wiggle(i), 0]);
  assert.equal(premSignal(few.hl, few.bn).z, null);
  const up = series(168, T, (i, n) => [i === n - 1 ? 5e-4 : wiggle(i), 0]);
  const s = premSignal(up.hl, up.bn);
  assert.equal(s.ts, T); assert.equal(s.n, 168); assert.ok(s.z > 2); close6(s.x, 5);
  up.hl.set(T + H, 0);              // HL only: not a common hour, ignored
  assert.equal(premSignal(up.hl, up.bn).ts, T);
});

test('obs_prem: binance bars keyed by close hour, open bar dropped', async () => {
  const t0 = 10 * H, now = 12 * H + 5;
  const fake = async () => ({ ok: true, json: async () => [[t0, 0, 0, 0, '0.0001', 0, t0 + H - 1], [t0 + H, 0, 0, 0, '0.0002', 0, t0 + 2 * H - 1], [t0 + 2 * H, 0, 0, 0, '0.0003', 0, t0 + 3 * H - 1]] });
  const m = await binancePremium('BTC', now, fake);
  assert.deepEqual([...m.entries()], [[t0 + H, 0.0001], [t0 + 2 * H, 0.0002]]);
});

test('obs_prem: entry, hold 4h, exit with gross mid to mid and net after fills; one per coin; once per hour', async () => {
  const T = 1_800_000_000_000 - (1_800_000_000_000 % H);
  const p = { ...OBS_PREM, coins: ['BTC'] };
  const { hl, bn } = series(168, T, (i, n) => [i === n - 1 ? 5e-4 : wiggle(i), 0]);
  const deps = { getHl: async () => hl, getBn: async () => bn, p };
  const now = T + 25 * 60_000;
  let r = await obsStep(null, { ...deps, now, touch: { 'lighter|BTC': { bid: 100, ask: 100.01 } } });
  assert.equal(r.events[0].kind, 'entry'); assert.equal(r.events[0].dir, 1); assert.equal(r.events[0].venue, 'lighter');
  r = await obsStep(r.S, { ...deps, now: now + H, touch: { 'lighter|BTC': { bid: 100, ask: 100.01 } } });
  assert.equal(r.events.length, 0, 'same settled hour is not judged twice, position still held');
  r = await obsStep(r.S, { ...deps, now: now + 4 * H, touch: {} });
  assert.equal(r.events[0].kind, 'exit_pending');
  r = await obsStep(r.S, { ...deps, now: now + 5 * H, touch: { 'lighter|BTC': { bid: 101, ask: 101.01 } } });
  const ex = r.events.find((e) => e.kind === 'exit');
  close6(ex.gross_bp, (101.005 / 100.005 - 1) * 1e4, 1e-3);
  assert.ok(ex.net_bp < ex.gross_bp && ex.cost_bp > 0);
  const sum = obsSummary(r.S, p);
  assert.equal(sum.trades, 1); assert.equal(sum.open.length, 0);
  assert.match(obsMarkdown(sum), /관찰 전용/);
});

test('obs_prem: stale signal and missing touch do not open', async () => {
  const T = 1_800_000_000_000 - (1_800_000_000_000 % H);
  const p = { ...OBS_PREM, coins: ['ETH'] };
  const { hl, bn } = series(168, T, (i, n) => [i === n - 1 ? -5e-4 : wiggle(i), 0]);
  let r = await obsStep(null, { getHl: async () => hl, getBn: async () => bn, p, now: T + 3 * H, touch: { 'extended|ETH': { bid: 1, ask: 1.001 } } });
  assert.equal(r.events[0].kind, 'skip_stale');
  r = await obsStep(null, { getHl: async () => hl, getBn: async () => bn, p, now: T + 60_000, touch: {} });
  assert.equal(r.events[0].kind, 'entry_blocked');
  r = await obsStep(null, { getHl: async () => hl, getBn: async () => bn, p, now: T + 60_000, touch: { 'extended|ETH': { bid: 1, ask: 1.001 } } });
  assert.equal(r.events[0].venue, 'extended'); assert.equal(r.events[0].dir, -1); assert.equal(r.events[0].entry_fee_bp, 2.5);
});

test('obs_prem: touch only from live fill venues and observed coins', () => {
  const now = 1e12;
  const snap = { venues: { lighter: { at: now - 60_000 }, extended: { at: now - 3 * H } , bybit: { at: now } },
    rows: [['lighter', 'BTC', 1, 2], ['extended', 'ETH', 1, 2], ['bybit', 'BTC', 1, 2], ['lighter', 'PEPE', 1, 2]] };
  assert.deepEqual(Object.keys(touchFromSnap(snap, now)), ['lighter|BTC']);
});

test('obs_prem: run writes only its own files, errors per coin are recorded', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsprem-'));
  const hlInfo = async () => { throw new Error('hl down'); };
  const r = await obsRun({ dir, now: 1e12, snap: null, hlInfo, fetchFn: async () => ({ ok: true, json: async () => [] }) });
  assert.equal(r.events.filter((e) => e.kind === 'error').length, OBS_PREM.coins.length);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['obs_prem.json', 'obs_prem.jsonl']);
  const src = fs.readFileSync(new URL('../lib/fcgrid/obs_prem.mjs', import.meta.url), 'utf8').split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  assert.doesNotMatch(src, /order|exchange|sign(Typed|L1)|private_?key/i, 'no order path in the observation line');
});
