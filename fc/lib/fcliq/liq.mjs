// Liquidation reversion test (step 2, paper research only, no orders).
// Hypothesis: a burst of forced liquidations on one side overshoots the price, so trading against the push
// (fade) after the burst earns more than costs over the next minutes to hours. The opposite (follow) is tested
// with the same rule as the control. swan-farm d_liq covers this on 3 days of 4 coins (all noise, n <= 34);
// this test uses the free Tardis first day of month Binance futures liquidation files (2023-03 onward, every
// USDT perp) and Binance 1 minute klines from data.binance.vision.
// Caveat: Binance's public liquidation stream sends at most one liquidation per symbol per second (the largest),
// so notional totals are understated; thresholds are relative to the prior day's volume and fixed beforehand.
// Pure functions only. Fetching and caching live in scripts/fcliq/run.mjs.

export const MIN = 60_000;
export const DAY = 86_400_000;

// Fixed before looking at results (2026-11-19).
export const LQ = Object.freeze({
  window_min: 5,                    // trailing liquidation window
  thr: [0.0002, 0.001, 0.004],      // one side liquidation notional in the window / prior day quote volume
  dominance: 0.75,                  // that side's share of both sides in the window
  hold_min: [15, 60, 240],          // exit at the close of minute (event + H)
  modes: ['fade', 'follow'],
  min_prev_volume_usd: 20e6,        // prior day quote volume floor (liquidity filter)
  cost_bp: 20,                      // taker 5 + slippage 5 per side, round trip (estimate; small names cost more)
  notional_usd: 1000,
});

// Tardis liquidation CSV rows -> Map(symbol -> Map(minute -> {buy, sell})) notional in USD.
// side 'sell' = a long was liquidated (forced sell, pushes price down); 'buy' = a short was liquidated.
export function bucketLiq(rows) {
  const out = new Map();
  for (const r of rows) {
    const usd = r.price * r.amount;
    if (!(usd > 0) || (r.side !== 'buy' && r.side !== 'sell')) continue;
    const m = Math.floor(r.ts / MIN) * MIN;
    let s = out.get(r.symbol); if (!s) out.set(r.symbol, (s = new Map()));
    const b = s.get(m) || { buy: 0, sell: 0 }; b[r.side] += usd; s.set(m, b);
  }
  return out;
}
export function parseTardis(text) {
  const rows = [];
  const lines = text.split('\n');
  const h = lines[0].split(',');
  const iS = h.indexOf('symbol'), iT = h.indexOf('timestamp'), iSide = h.indexOf('side'), iP = h.indexOf('price'), iA = h.indexOf('amount');
  for (let i = 1; i < lines.length; i++) {
    const a = lines[i].split(','); if (a.length < h.length) continue;
    rows.push({ symbol: a[iS], ts: Number(a[iT]) / 1000, side: a[iSide], price: +a[iP], amount: +a[iA] });
  }
  return rows;
}

// Binance 1m kline CSV (with or without header) -> Map(open minute -> {o, c}).
export function parseKlines(text) {
  const m = new Map();
  for (const line of text.split('\n')) {
    const a = line.split(','); const t = Number(a[0]);
    if (!Number.isFinite(t) || a.length < 5) continue;
    m.set(t, { o: +a[1], c: +a[4] });
  }
  return m;
}

// Events for one symbol on one day: minute m where the trailing window's one side notional first crosses
// thr x prevVol with dominance. push = +1 when shorts were liquidated (price pushed up), -1 when longs were.
// After an event the symbol is quiet for `cooldown` minutes (non overlapping trades per config).
export function events(minutes, prevVol, thr, cooldown, cfg = LQ) {
  if (!(prevVol >= cfg.min_prev_volume_usd)) return [];
  const ms = [...minutes.keys()].sort((a, b) => a - b);
  const out = [];
  let next = -Infinity;
  for (const m of ms) {
    if (m < next) continue;
    let buy = 0, sell = 0;
    for (let k = 0; k < cfg.window_min; k++) { const b = minutes.get(m - k * MIN); if (b) { buy += b.buy; sell += b.sell; } }
    const side = buy >= sell ? 'buy' : 'sell', v = Math.max(buy, sell);
    if (v >= thr * prevVol && v / (buy + sell) >= cfg.dominance) {
      out.push({ m, push: side === 'buy' ? 1 : -1, usd: v, ratio: v / prevVol });
      next = m + cooldown * MIN;
    }
  }
  return out;
}

// Trade: enter at the open of minute m+1, exit at the close of minute m+H. dir = -push for fade, +push for follow.
// Requires both klines inside the loaded day(s); returns null otherwise.
export function trade(ev, k, H, mode, cfg = LQ) {
  const inK = k.get(ev.m + MIN), outK = k.get(ev.m + H * MIN);
  if (!(inK?.o > 0 && outK?.c > 0)) return null;
  const dir = mode === 'fade' ? -ev.push : ev.push;
  const gross = dir * (outK.c / inK.o - 1) * 1e4;
  const net = gross - cfg.cost_bp;
  return { entry_ts: ev.m + MIN, exit_ts: ev.m + (H + 1) * MIN, dir, gross_bp: gross, net_bp: net, net_usd: net / 1e4 * cfg.notional_usd, legs: 1 };
}

export function gridConfigs(cfg = LQ) {
  const out = [];
  for (const thr of cfg.thr) for (const H of cfg.hold_min) for (const mode of cfg.modes) out.push({ id: `${mode}_t${thr}_H${H}`, thr, H, mode });
  return out;
}
