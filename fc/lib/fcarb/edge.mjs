// Edge arithmetic for one ordered leg pair: long venue L, short venue S. The spread s = ln(S / L) in bp; we enter
// when s is rich against the pair's fair offset and earn as it shrinks. Every number here is executable (VWAP for the
// full notional on the live book, Hummingbot XEMM rule: never mid or top of book), net of fees, funding and a
// latency buffer. Pure functions; engine.mjs owns state.
import { P, FEES, LATENCY } from './config.mjs';

const BP = 1e4;
export const lnBp = (a, b) => Math.log(a / b) * BP;          // ln(a/b) in bp

export const fee = (v, kind) => FEES[v]?.[kind] ?? (kind === 'maker' ? 2 : 5);
export const lat = (v, kind) => LATENCY[v]?.[kind] ?? 500;

// crossing cost in bp to exit later, estimated from the book now: buy S back at its VWAP, sell L at its VWAP,
// both against mid (half spread + impact).
export function exitCross(vL, vS) {
  if (vL?.vsell == null || vS?.vbuy == null) return null;
  return lnBp(vL.mid, vL.vsell) + lnBp(vS.vbuy, vS.mid);
}

// funding over holdH hours in bp of notional for long L / short S. rates bp per hour, positive = long pays short.
export const fundBp = (fL, fS, holdH) => ((fS ?? 0) - (fL ?? 0)) * holdH;

// move of the spread during the slowest hedge latency, k sigma (sigma per sqrt second) plus a flat slip cushion
export function latBuffer(sig1s, latMs, p = P) {
  const s = Number.isFinite(sig1s) ? sig1s : 0;
  return p.vol_latency_k * s * Math.sqrt(Math.max(latMs, 0) / 1000) + p.hedge_slip_buffer_bps;
}

// everything an entry must clear beyond the entry spread itself, in bp: expected spread at exit (partial reversion),
// exit crossing, all four leg fees, minus funding earned, plus latency buffer and the minimum edge.
// fees = { inL, inS, outL, outS } in bp.
export function hurdle({ expMid, cross, fees, fund, buf, minEdge = P.min_edge_bps }) {
  return expMid + cross + fees.inL + fees.inS + fees.outL + fees.outS - fund + buf + minEdge;
}

// taker taker: enter now at VWAP both legs. Returns net expected bp after costs (minEdge not included).
export function evTT({ vL, vS, expMid, fL, fS, holdH, sig1s, L, S, p = P }) {
  if (vL?.vbuy == null || vS?.vsell == null) return null;
  const cross = exitCross(vL, vS);
  if (cross == null) return null;
  const sE = lnBp(vS.vsell, vL.vbuy);
  const fees = { inL: fee(L, 'taker'), inS: fee(S, 'taker'), outL: fee(L, 'taker'), outS: fee(S, 'taker') };
  const buf = latBuffer(sig1s, Math.max(lat(L, 'taker'), lat(S, 'taker')), p);
  return { sE, ev: sE - hurdle({ expMid, cross, fees, fund: fundBp(fL, fS, holdH), buf, minEdge: 0 }), cross, fees, buf };
}

export const floorTick = (x, t) => Math.floor(x / t + 1e-9) * t;
export const ceilTick = (x, t) => Math.ceil(x / t - 1e-9) * t;

// maker taker: the maker leg rests, the other is the hedge (taker, IOC). Required price so the trade clears every
// cost with the hedge at its VWAP now (Hummingbot XEMM: maker bid = hedge VWAP / (1 + min_prof + fees)). The quote
// never crosses (post only): a buy rests at most one tick under the ask, a sell one tick over the bid.
// Returns { side, venue, px, req, inside } or null; inside = the quote is at or better than the venue's touch.
export function makerQuote({ maker, vL, vS, expMid, fL, fS, holdH, sig1s, L, S, p = P }) {
  const cross = exitCross(vL, vS);
  if (cross == null) return null;
  const hedge = maker === L ? S : L;
  const fees = {
    inL: maker === L ? fee(L, 'maker') : fee(L, 'taker'),
    inS: maker === S ? fee(S, 'maker') : fee(S, 'taker'),
    outL: fee(L, 'taker'), outS: fee(S, 'taker'),
  };
  const buf = latBuffer(sig1s, lat(hedge, 'taker') + lat(maker, 'cancel'), p);
  const need = hurdle({ expMid, cross, fees, fund: fundBp(fL, fS, holdH), buf, minEdge: p.min_edge_bps });
  if (maker === L) {                       // rest a bid on L; hedge = sell S at its VWAP
    if (vS?.vsell == null) return null;
    const req = vS.vsell * Math.exp(-need / BP);
    const px = floorTick(Math.min(req, vL.ask - vL.tick), vL.tick);
    return px > 0 ? { side: 'buy', venue: L, hedge, px, req, inside: px >= vL.bid, need, fees, buf } : null;
  }
  if (vL?.vbuy == null) return null;      // rest an ask on S; hedge = buy L at its VWAP
  const req = vL.vbuy * Math.exp(need / BP);
  const px = ceilTick(Math.max(req, vS.bid + vS.tick), vS.tick);
  return { side: 'sell', venue: S, hedge, px, req, inside: px <= vS.ask, need, fees, buf };
}

// which venue rests: never Hyperliquid when the other can (address action budget), else the lower maker fee,
// tie → the lower order latency.
export function pickMaker(L, S) {
  if (L === 'hyperliquid') return S;
  if (S === 'hyperliquid') return L;
  const d = fee(L, 'maker') - fee(S, 'maker');
  if (Math.abs(d) > 1e-9) return d < 0 ? L : S;
  return lat(L, 'order') <= lat(S, 'order') ? L : S;
}

// realised P&L in USD of a two leg position (qty in coin units, prices actual fills), fees in bp per leg notional
export function pnlUsd(pos) {
  const { L, S } = pos.legs;
  const gross = L.qty * (L.out - L.in) + S.qty * (S.in - S.out);
  const feeUsd = (L.qty * L.in * L.feeIn + S.qty * S.in * S.feeIn + L.qty * L.out * L.feeOut + S.qty * S.out * S.feeOut) / BP;
  return { gross, feeUsd, net: gross - feeUsd + (pos.fundUsd || 0) };
}
