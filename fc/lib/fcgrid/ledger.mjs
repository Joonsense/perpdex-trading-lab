// fcgrid bot ledger: one position at a time, P&L split into price (at mid), slippage, fees, funding.
//
//   net = price_pnl_mid - slippage - fees + funding      (funding: + received, - paid)
//
// Guards that no config can switch off:
//   leverage above MAX_LEVERAGE throws
//   adding to a position is not possible (open() throws when a position exists), so averaging down cannot happen

export const MAX_LEVERAGE = 3;
export const REASONS = ['TP', 'SL', 'TIME', 'MANUAL'];

export function newBot({ id, strategy, venue, coin, capital = 10_000, leverage = 1, startedAt, mode }) {
  if (!(leverage > 0) || leverage > MAX_LEVERAGE) throw new Error(`leverage ${leverage} outside (0, ${MAX_LEVERAGE}]`);
  return { id, strategy, venue, coin, capital, leverage, cash: capital, mode, ledger_started_at: startedAt, pos: null, trades: [], equity: [], hold: null };
}

// dir +1 long, -1 short. fill = takerFill/makerFill result. Notional = capital at entry x leverage.
export function open(bot, { dir, ts, fill, signal }) {
  if (bot.pos) throw new Error(`bot ${bot.id}: position already open (no adding, no averaging down)`);
  const notional = bot.cash * bot.leverage;
  bot.pos = {
    dir, ts, px: fill.px, mid: fill.mid ?? fill.px, qty: notional / fill.px, notional, signal,
    entry_fill: { liquidity: fill.liquidity, slip_bp: fill.slip_bp, slip_usd: fill.slip_usd, fee_usd: fill.fee_usd },
    funding_usd: 0, funding_events: 0, mae_bp: 0, mfe_bp: 0,
  };
  return bot.pos;
}

// Funding settlement while holding. rate = settled fraction of notional, positive = long pays.
export function accrueFunding(bot, { rate, markPx, basis = 'settled' }) {
  const p = bot.pos;
  if (!p || !Number.isFinite(rate)) return 0;
  const amt = -p.dir * rate * p.qty * (markPx ?? p.mid);
  p.funding_usd += amt; p.funding_events++;
  p.funding_basis = p.funding_basis && p.funding_basis !== basis ? 'mixed' : basis;
  return amt;
}

// Track adverse / favourable excursion vs the entry mid from a bar's high and low (or a single mark).
export function markExcursion(bot, { h, l }) {
  const p = bot.pos;
  if (!p) return;
  const up = (h / p.mid - 1) * 1e4, dn = (l / p.mid - 1) * 1e4;
  const fav = p.dir > 0 ? up : -dn, adv = p.dir > 0 ? dn : -up;
  p.mfe_bp = Math.max(p.mfe_bp, fav);
  p.mae_bp = Math.min(p.mae_bp, adv);
}

export function unrealized(bot, markMid) {
  const p = bot.pos;
  if (!p) return 0;
  return p.dir * p.qty * (markMid - p.mid) + p.funding_usd;
}

export function close(bot, { ts, fill, reason }) {
  const p = bot.pos;
  if (!p) throw new Error(`bot ${bot.id}: nothing to close`);
  if (!REASONS.includes(reason)) throw new Error(`unknown exit reason ${reason}`);
  const exitMid = fill.mid ?? fill.px;
  const price_mid = p.dir * p.qty * (exitMid - p.mid);
  const slippage = p.entry_fill.slip_usd + p.qty * exitMid * fill.slip_bp / 1e4;
  const fees = p.entry_fill.fee_usd + fill.fee_usd;
  const net = price_mid - slippage - fees + p.funding_usd;
  const t = {
    side: p.dir > 0 ? 'long' : 'short', entry_ts: p.ts, exit_ts: ts, entry_px: p.px, exit_px: fill.px, entry_mid: p.mid, exit_mid: exitMid,
    notional: p.notional, reason, entry_liq: p.entry_fill.liquidity, exit_liq: fill.liquidity,
    entry_slip_bp: p.entry_fill.slip_bp, exit_slip_bp: fill.slip_bp,
    price_mid_usd: price_mid, slippage_usd: slippage, fee_usd: fees, funding_usd: p.funding_usd, funding_events: p.funding_events,
    funding_basis: p.funding_basis || null, net_usd: net, net_bp: net / p.notional * 1e4, mae_bp: p.mae_bp, mfe_bp: p.mfe_bp, signal: p.signal,
  };
  bot.trades.push(t);
  bot.cash += net;
  bot.pos = null;
  return t;
}

const sum = (a, f) => a.reduce((s, x) => s + f(x), 0);
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);

function sideStats(ts) {
  const wins = ts.filter((t) => t.net_usd > 0), losses = ts.filter((t) => t.net_usd <= 0);
  return {
    n: ts.length, net_usd: sum(ts, (t) => t.net_usd), hit: ts.length ? wins.length / ts.length : null,
    avg_win_bp: mean(wins.map((t) => t.net_bp)), avg_loss_bp: mean(losses.map((t) => t.net_bp)),
  };
}

// Max drawdown over an equity series [[ts, equity], ...] as a fraction of the running peak.
export function maxDrawdown(eq) {
  let peak = -Infinity, mdd = 0;
  for (const [, v] of eq) { peak = Math.max(peak, v); if (peak > 0) mdd = Math.min(mdd, v / peak - 1); }
  return mdd;
}

export function decompose(bot, markMid = null) {
  const ts = bot.trades;
  return {
    trades: ts.length,
    realized_price_usd: sum(ts, (t) => t.price_mid_usd),
    slippage_usd: -sum(ts, (t) => t.slippage_usd),
    fee_usd: -sum(ts, (t) => t.fee_usd),
    funding_usd: sum(ts, (t) => t.funding_usd),
    realized_net_usd: sum(ts, (t) => t.net_usd),
    unrealized_usd: bot.pos && markMid != null ? unrealized(bot, markMid) : 0,
    long: sideStats(ts.filter((t) => t.side === 'long')),
    short: sideStats(ts.filter((t) => t.side === 'short')),
    all: sideStats(ts),
    mae_bp_avg: mean(ts.map((t) => t.mae_bp)), mfe_bp_avg: mean(ts.map((t) => t.mfe_bp)),
    mae_bp_worst: ts.length ? Math.min(...ts.map((t) => t.mae_bp)) : null,
    max_drawdown: bot.equity.length ? maxDrawdown(bot.equity) : null,
    exits: Object.fromEntries(REASONS.map((r) => [r, ts.filter((t) => t.reason === r).length])),
  };
}
