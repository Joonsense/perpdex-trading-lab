// Virtual fills. A fill is priced only from an observed book: the hour's best bid / ask
// (venue_market_hourly bid_px / ask_px) plus, where orderbook_depth has a walk for that hour, the extra
// slippage past the touch for the order size. A mid price is never a fill price. No quotes = no fill.
//
// No double count: orderbook_depth slippage is measured from mid, so it already holds the half spread.
// The engine starts from the touch (which is mid ± half spread) and adds only max(depth − half spread, 0).
//
// Tiers, recorded on every fill:
//   levels  a full level list was given (synthetic tests): walked exactly, partial fills possible
//   depth   touch + depth walk of the same hour: size checked at the nearest walked size at or above it
//   touch   touch only: price is observed, size is not (size_verified: false)

export const DEPTH_SIZES = [1e3, 1e4, 1e5];

const finite = (x) => typeof x === 'number' && Number.isFinite(x);

export function midOf(q) { return finite(q?.bid) && finite(q?.ask) && q.bid > 0 && q.ask > 0 ? (q.bid + q.ask) / 2 : null; }

// Walk a level list. levels: [{ px, sz }] best first. want: { qty } or { usd }.
export function walkLevels(levels, want) {
  let qty = 0, cost = 0;
  for (const l of levels) {
    if (!(l.px > 0 && l.sz > 0)) continue;
    const room = want.qty != null ? want.qty - qty : (want.usd - cost) / l.px;
    if (room <= 1e-12) break;
    const take = Math.min(room, l.sz);
    qty += take; cost += take * l.px;
  }
  return qty > 0 ? { qty, avg: cost / qty } : null;
}

// side 'buy' | 'sell'. want { usd } or { qty }. Returns { ok, ... } or { ok: false, reason }.
export function takerFill(q, side, want, cfg) {
  if (!q) return { ok: false, reason: 'no_row' };
  const mid = midOf(q);
  if (mid == null) return { ok: false, reason: 'no_quotes' };
  if (q.bid >= q.ask) return { ok: false, reason: 'crossed_book' };
  const touch = side === 'buy' ? q.ask : q.bid;
  let px, qty, tier, sizeVerified, frac = 1, extraBps = 0;
  if (Array.isArray(q.levels?.[side])) {
    const target = want.qty != null ? want : { usd: want.usd };
    const w = walkLevels(q.levels[side], target);
    if (!w) return { ok: false, reason: 'empty_book' };
    const need = want.qty != null ? want.qty : want.usd / w.avg;
    frac = Math.min(1, w.qty / need);
    px = w.avg; qty = w.qty; tier = 'levels'; sizeVerified = true;
    extraBps = Math.abs(px / touch - 1) * 1e4;
  } else {
    const usdNeed = want.usd != null ? want.usd : want.qty * touch;
    const d = q.depth;
    if (d && finite(d.spread_bps)) {
      const size = DEPTH_SIZES.find((s) => s >= usdNeed);
      if (size == null) return { ok: false, reason: 'size_beyond_depth' };
      const slip = d[side]?.[size];
      if (!finite(slip)) return { ok: false, reason: 'depth_missing_size' };
      extraBps = Math.max(slip - d.spread_bps / 2, 0);
      tier = 'depth'; sizeVerified = true;
    } else {
      tier = 'touch'; sizeVerified = false;
    }
    px = side === 'buy' ? touch * (1 + extraBps / 1e4) : touch * (1 - extraBps / 1e4);
    qty = want.qty != null ? want.qty : want.usd / px;
  }
  if (extraBps > cfg.max_fill_slip_bps) return { ok: false, reason: 'slip_too_high', extra_bps: extraBps };
  const notional = qty * px;
  return {
    ok: true, side, px, qty, frac, tier, size_verified: sizeVerified, touch, mid,
    bid: q.bid, ask: q.ask, quote_ts: q.ts, depth_ts: q.depth?.ts ?? null,
    extra_bps: extraBps, slip_usd: qty * Math.abs(px - mid), fee_usd: notional * (q.taker_bps / 1e4),
    fee_bps: q.taker_bps, maker_bps: q.maker_bps ?? null, notional_usd: notional,
  };
}

// Maker: interface only. Without queue position and trade-through data a resting order cannot be
// shown to fill, so this never reports a fill (spec 3: never assume a maker fill).
export function makerFill(_q, _side, _want, _cfg, queueModel = null) {
  if (!queueModel) return { ok: false, reason: 'maker_unverifiable_no_queue_data' };
  return queueModel(_q, _side, _want, _cfg);
}

export function fill(q, side, want, cfg) {
  return cfg.fill_mode === 'maker' ? makerFill(q, side, want, cfg) : takerFill(q, side, want, cfg);
}
