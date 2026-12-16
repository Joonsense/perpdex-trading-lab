// fcgrid replay: strategy x venue x coin bots on stored hourly series (lib/fcresearch store, read only).
// The signal always comes from HL funding; each bot trades its own venue's bars with its own fees, funding
// settlements and (assumed) spread. Closed bars only: the signal at funding event T uses events up to T, the
// entry is the open of bar T + entry_lag_h, the exit is the open of bar entry + hold_h (reason TIME).

import { readSeries } from '../fcresearch/store.mjs';
import { venueCost, takerFill, touchFromOpen, barExit, triggerTaker } from './fill.mjs';
import { newBot, open, close, accrueFunding, markExcursion, unrealized, decompose } from './ledger.mjs';
import { botStats } from './stats.mjs';
import { STRATEGIES, fundingSignal } from './strategies.mjs';

const H = 3_600_000;

function series(venue, coin, kind, res) {
  const s = readSeries(venue, coin, kind, res);
  if (!s) return null;
  const rows = [];
  for (let i = 0; i < s.n; i++) rows.push(s.meta.cols.map((c) => s.col[c][i]));
  return { meta: s.meta, rows };
}

export function loadHlFunding(coin) {
  const s = series('hyperliquid', coin, 'hlfunding', 'event');
  return s ? s.rows.map((r) => [r[0], r[1]]).filter((r) => Number.isFinite(r[1])) : [];
}

function loadBars(venue, coin) {
  const s = series(venue, coin, 'kline', '1h');
  if (!s) return null;
  const bars = s.rows.map(([ts, o, h, l, c]) => ({ ts, o, h, l, c })).filter((b) => b.o > 0);
  return { bars, idx: new Map(bars.map((b, i) => [b.ts, i])) };
}

function loadVenueFunding(venue, coin) {
  if (venue === 'hyperliquid') return loadHlFunding(coin);
  const s = series(venue, coin, 'funding', 'event');
  return s ? s.rows.map((r) => [r[0], r[1]]).filter((r) => Number.isFinite(r[1])) : [];
}

export function signalsFor(coin, strategy) {
  const ev = loadHlFunding(coin);
  const out = [];
  for (let i = 0; i < ev.length; i++) { const s = fundingSignal(ev, i, strategy.params); if (s) out.push(s); }
  return { signals: out, first_ts: ev[0]?.[0] ?? null, last_ts: ev.at(-1)?.[0] ?? null };
}

// One bot over the stored history. Pure apart from the series read.
export function runBot({ strategyId, venue, coin, capital = 10_000, leverage = 1, params = {}, signals = null, data = null }) {
  const st = STRATEGIES[strategyId];
  const p = { ...st.params, ...params };
  const cost = venueCost(venue);
  const B = data?.bars ? data : loadBars(venue, coin);
  if (!B || !B.bars.length) return { id: `${strategyId}|${venue}|${coin}`, venue, coin, skipped: 'no stored hourly bars' };
  const fund = data?.funding ?? loadVenueFunding(venue, coin);
  const sig = signals ?? signalsFor(coin, { ...st, params: p });
  const warm = (sig.first_ts ?? B.bars[0].ts) + p.window_h * H;
  const startTs = Math.max(B.bars[0].ts, warm), endTs = B.bars.at(-1).ts;
  const bot = newBot({ id: `${strategyId}|${venue}|${coin}`, strategy: strategyId, venue, coin, capital, leverage, startedAt: startTs, mode: 'replay' });
  const hs = cost.half_spread_bp[coin] ?? 1, top = cost.top_usd[coin] ?? 50_000;
  const fillAt = (side, px) => { const t = touchFromOpen(px, hs); return takerFill({ side, bid: t.bid, ask: t.ask, notional: bot.cash * leverage, topUsd: top, latencyBp: cost.latency_bp, feeBp: cost.taker_bp }); };
  let fi = 0, missed = 0, skippedBusy = 0;
  let busyUntil = -Infinity;
  const plan = [];
  for (const s of sig.signals) {
    const entryTs = s.ts + p.entry_lag_h * H;
    if (entryTs < startTs || entryTs + p.hold_h * H > endTs) continue;
    if (entryTs < busyUntil) { skippedBusy++; continue; }
    if (!B.idx.has(entryTs) || !B.idx.has(entryTs + p.hold_h * H)) { missed++; continue; }
    plan.push({ s, entryTs });
    busyUntil = entryTs + p.hold_h * H;
  }
  // walk bars once: equity every hour, entries and exits at bar opens
  let k = 0;
  while (fi < fund.length && fund[fi][0] <= startTs) fi++;
  for (let i = B.idx.get(startTs) ?? 0; i < B.bars.length; i++) {
    const b = B.bars[i];
    if (bot.pos && b.ts >= bot.pos.exit_due) {
      const f = fillAt(-bot.pos.dir, b.o);
      close(bot, { ts: b.ts, fill: f, reason: 'TIME' });
    }
    if (bot.pos && (p.sl_bp != null || p.tp_bp != null)) {
      const d = bot.pos.dir, m = bot.pos.mid;
      const hit = barExit({ dir: d, bar: b, sl: p.sl_bp == null ? null : m * (1 - d * p.sl_bp / 1e4), tp: p.tp_bp == null ? null : m * (1 + d * p.tp_bp / 1e4) });
      if (hit) close(bot, { ts: b.ts, fill: triggerTaker({ dir: d, triggerPx: hit.px, halfSpreadBp: hs, notional: bot.pos.notional, topUsd: top, latencyBp: cost.latency_bp, feeBp: cost.taker_bp }), reason: hit.reason });
    }
    if (!bot.pos && k < plan.length && plan[k].entryTs === b.ts) {
      const { s } = plan[k++];
      const f = fillAt(s.dir, b.o);
      open(bot, { dir: s.dir, ts: b.ts, fill: f, signal: { ts: s.ts, rate: s.rate, hi: s.hi, lo: s.lo } });
      bot.pos.exit_due = b.ts + p.hold_h * H;
    } else if (k < plan.length && plan[k].entryTs < b.ts) k++;
    // funding settlements up to the end of this bar's hour belong to positions held over them
    while (fi < fund.length && fund[fi][0] <= b.ts + H) {
      if (bot.pos && fund[fi][0] > bot.pos.ts && fund[fi][0] <= bot.pos.exit_due) accrueFunding(bot, { rate: fund[fi][1], markPx: b.c, basis: 'settled' });
      fi++;
    }
    if (bot.pos && b.ts < bot.pos.exit_due) markExcursion(bot, b);
    bot.equity.push([b.ts, bot.cash + unrealized(bot, b.c)]);
  }
  const first = B.bars[B.idx.get(startTs) ?? 0], last = B.bars.at(-1);
  bot.hold = { from_ts: first.ts, to_ts: last.ts, ret: last.c / first.o - 1, usd: capital * leverage * (last.c / first.o - 1) };
  const dec = decompose(bot, last.c);
  return {
    id: bot.id, strategy: strategyId, venue, coin, mode: 'replay', ledger_started_at: startTs, ledger_ended_at: endTs,
    cost: { taker_bp: cost.taker_bp, maker_bp: cost.maker_bp, funding_h: cost.funding_h, half_spread_bp: hs, top_usd: top, latency_bp: cost.latency_bp, spread_basis: 'assumed (no stored book)' },
    signals: plan.length, skipped_busy: skippedBusy, missed_bars: missed,
    decomposition: dec, hold: bot.hold, stats: botStats(bot.trades, { fromTs: startTs, toTs: endTs }),
    final_equity: bot.cash, trades: bot.trades,
  };
}
