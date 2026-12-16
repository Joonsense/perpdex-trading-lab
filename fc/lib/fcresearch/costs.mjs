// Cost model. Fees from the public base tier schedules; slippage from order book evidence where we have
// it (Tardis free day samples, Binance bookDepth), otherwise an explicit assumption table.
// Every fill reports which basis its slippage came from, and that basis caps the result's data grade.

import { VENUE_INFO } from '../venues.mjs';
import { p, readJson } from './store.mjs';

export const FEES = {
  binance: { taker: 5.0, maker: 2.0, source: 'Binance USDⓈ-M regular tier: taker 0.050%, maker 0.020% (public fee page; assumption: no BNB discount, no VIP)' },
  bybit: { taker: VENUE_INFO.bybit.takerBps, maker: VENUE_INFO.bybit.makerBps, source: VENUE_INFO.bybit.feeNote },
  hyperliquid: { taker: VENUE_INFO.hyperliquid.takerBps, maker: VENUE_INFO.hyperliquid.makerBps, source: VENUE_INFO.hyperliquid.feeNote },
  binance_spot: { taker: 10.0, maker: 10.0, source: 'Binance spot regular tier: 0.100% taker and maker (public fee page; assumption: no BNB discount, no VIP, no zero fee promotions)' },
};

// Fallback slippage (bps vs mid for a $1k taker fill), used only when no sample exists. ASSUMPTION.
const TIER = { BTC: 0.5, ETH: 0.6, SOL: 1.0, XRP: 1.2, DOGE: 1.5, BNB: 1.5, LINK: 2.5, AVAX: 2.5, SUI: 2.5, HYPE: 2.0 };
// Stablecoin spot pairs vs USDT (half spread + impact for $1k). ASSUMPTION, no book sample.
const TIER_STABLE = { USDC: 0.5, FDUSD: 0.5, USDE: 1.0, TUSD: 2.0, USDP: 3.0 };
const ASSUMED_SIZE_EXP = 0.5; // impact grows with sqrt(size) above the sampled size (assumption)

let samples = null;
function sampleTable() {
  if (samples) return samples;
  samples = {};
  for (const r of readJson(p('samples', 'tardis_book.json'), [])) {
    const k = `${r.venue}|${r.symbol}`;
    (samples[k] ||= []).push(r);
  }
  return samples;
}
export function resetSamples() { samples = null; }

const med = (a) => { const s = a.filter(Number.isFinite).sort((x, y) => x - y); return s.length ? s[s.length >> 1] : null; };

// Taker slippage in bps vs mid for one fill of `usd` notional. Returns { bps, basis }.
export function slipBps(venue, sym, usd) {
  const rows = sampleTable()[`${venue}|${sym}`];
  if (rows?.length) {
    const sizes = [1_000, 10_000, 100_000];
    const at = (s) => med(rows.map((r) => r.taker_cost_bps_vs_mid?.[s]?.p50));
    const pts = sizes.map((s) => [s, at(s)]).filter(([, v]) => v != null);
    if (pts.length) {
      if (usd <= pts[0][0]) return { bps: pts[0][1], basis: 'tardis_sample' };
      for (let i = 1; i < pts.length; i++) if (usd <= pts[i][0]) {
        const [s0, v0] = pts[i - 1], [s1, v1] = pts[i], w = Math.log(usd / s0) / Math.log(s1 / s0);
        return { bps: v0 + w * (v1 - v0), basis: 'tardis_sample' };
      }
      const [sl, vl] = pts.at(-1);
      return { bps: vl * (usd / sl) ** ASSUMED_SIZE_EXP, basis: 'tardis_sample_extrapolated' };
    }
  }
  if (venue === 'binance_spot' && TIER_STABLE[sym] != null) return { bps: TIER_STABLE[sym] * Math.max(1, usd / 1_000) ** ASSUMED_SIZE_EXP, basis: 'assumed' };
  const base = (TIER[sym] ?? 3) * (venue === 'hyperliquid' && !['BTC', 'ETH'].includes(sym) ? 1.5 : 1);
  return { bps: base * Math.max(1, usd / 1_000) ** ASSUMED_SIZE_EXP, basis: 'assumed' };
}

export function feeBps(venue, mode = 'taker') { return FEES[venue]?.[mode] ?? 6; }

// Round trip cost in bps of notional for the given legs, all taker, at size usd.
export function roundTripBps(legs, usd, mult = 1) {
  let s = 0;
  for (const { venue, sym } of legs) s += 2 * (feeBps(venue) + slipBps(venue, sym, usd).bps * mult);
  return s;
}

export function costTable(universe, sizes = [1_000, 10_000, 100_000]) {
  const out = [];
  for (const venue of Object.keys(FEES)) for (const sym of universe) for (const usd of sizes) {
    const s = slipBps(venue, sym, usd);
    out.push({ venue, sym, usd, fee_taker_bps: feeBps(venue), fee_maker_bps: feeBps(venue, 'maker'), slip_bps: +s.bps.toFixed(3), basis: s.basis });
  }
  return out;
}
