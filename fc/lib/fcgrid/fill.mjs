// fcgrid fill model. No mid fills. Every fill is priced off the touch the trade would cross.
//
//   taker   opposite touch + latency (1 to 2 s, as bp) + impact, impact = notional / top notional x half spread + 1 bp
//   maker   a resting limit fills only when a later bar trades THROUGH it (strictly beyond), inside the TTL,
//           starting the bar after the order is placed. Touching the price is not a fill (queue position unknown).
//   exits   SL and TP hit in the same bar: SL wins. A bar that opens beyond the stop fills at the open (gap).
//
// Pure functions. No network, no orders.

import fs from 'node:fs';

const VENUES_FILE = new URL('./venues.json', import.meta.url);
export const VENUES = JSON.parse(fs.readFileSync(VENUES_FILE, 'utf8'));

export function venueCost(venue) {
  const v = VENUES[venue];
  if (!v || v.role === 'not_wired') throw new Error(`venue ${venue} is not wired into fcgrid`);
  return v;
}

// side: +1 buy, -1 sell. bid/ask: the touch at decision time. Returns the fill with every cost split out.
export function takerFill({ side, bid, ask, notional, topUsd, latencyBp = 0.5, feeBp }) {
  if (!(bid > 0 && ask >= bid)) throw new Error('takerFill needs a valid touch');
  const mid = (bid + ask) / 2;
  const touch = side > 0 ? ask : bid;
  const halfSpreadBp = ((ask - bid) / 2 / mid) * 1e4;
  const impactBp = (notional / Math.max(topUsd || 1, 1)) * halfSpreadBp + 1;
  const px = touch * (1 + side * (latencyBp + impactBp) / 1e4);
  const slipBp = side * (px - mid) / mid * 1e4;            // always >= 0: cost vs mid
  return {
    px, mid, liquidity: 'taker', slip_bp: slipBp, slip_usd: notional * slipBp / 1e4,
    fee_usd: notional * feeBp / 1e4, fee_bp: feeBp, impact_bp: impactBp, latency_bp: latencyBp, half_spread_bp: halfSpreadBp,
  };
}

// Backtest touch from a bar open and an assumed half spread (bp). Labelled as an assumption by the caller.
export function touchFromOpen(open, halfSpreadBp) {
  const h = open * halfSpreadBp / 1e4;
  return { bid: open - h, ask: open + h };
}

// Resting limit. bars = bars AFTER the one the order was placed in, each { ts, o, h, l, c }.
// Fills only if price goes strictly through the limit before placedTs + ttlMs. Fill price = limit (or the open
// if the bar opens through it, which only improves a maker fill and is capped at the limit).
export function makerFill({ side, limit, placedTs, bars, ttlMs = 60_000, notional, feeBp }) {
  for (const b of bars) {
    if (b.ts <= placedTs) continue;                       // next bar onward only
    if (b.ts >= placedTs + ttlMs) break;
    const through = side > 0 ? b.l < limit : b.h > limit;
    if (through) return { px: limit, ts: b.ts, liquidity: 'maker', slip_bp: 0, slip_usd: 0, fee_bp: feeBp, fee_usd: notional * feeBp / 1e4 };
  }
  return null;                                             // expired unfilled
}

// Exit check for one bar against a long (dir +1) or short (dir -1) position.
// Returns null or { reason: 'SL'|'TP', px }. SL first when both are inside the bar. Gaps fill at the open.
export function barExit({ dir, bar, sl, tp }) {
  const { o, h, l } = bar;
  if (dir > 0) {
    if (sl != null && o <= sl) return { reason: 'SL', px: o, gap: true };
    if (tp != null && o >= tp) return { reason: 'TP', px: o, gap: true };
    if (sl != null && l <= sl) return { reason: 'SL', px: sl };
    if (tp != null && h >= tp) return { reason: 'TP', px: tp };
  } else {
    if (sl != null && o >= sl) return { reason: 'SL', px: o, gap: true };
    if (tp != null && o <= tp) return { reason: 'TP', px: o, gap: true };
    if (sl != null && h >= sl) return { reason: 'SL', px: sl };
    if (tp != null && l <= tp) return { reason: 'TP', px: tp };
  }
  return null;
}

// A stop or target price is a trigger, not a fill: the exit is a taker at the trigger (or gap open) pushed
// through by slippage. Used when the exit comes from barExit.
export function triggerTaker({ dir, triggerPx, halfSpreadBp, notional, topUsd, latencyBp, feeBp }) {
  const t = touchFromOpen(triggerPx, halfSpreadBp);
  return takerFill({ side: -dir, bid: t.bid, ask: t.ask, notional, topUsd, latencyBp, feeBp });
}
