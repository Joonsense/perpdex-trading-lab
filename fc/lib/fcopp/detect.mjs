// Pure detectors. Input: one as-of-T market state (snapshot() + loadExternal() + realized vol). Output: candidate
// opportunities with the fields every opportunity carries (id, type, instruments, gap, expected cost, quality).
// No detector reads the clock, the DB or the network, so the same input always gives the same output.
import { HOUR, RULES, takerOf, orderApi, feeKnown, SPOT_TAKER_BPS } from './config.mjs';

const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
const ageH = (T, ts) => (ts == null ? null : (T - ts) / HOUR);

function quality(T, ts, flags = []) {
  const age = ageH(T, ts);
  const fresh = age != null && age <= RULES.stale_h;
  const f = [...new Set(flags.filter(Boolean))];
  if (!fresh) f.push('stale');
  const heavy = f.filter((x) => ['stale', 'suspect_gap', 'low_oi', 'quote_vs_usdt', 'index_missing', 'thin_history'].includes(x)).length;
  const grade = !fresh ? 'C' : heavy ? 'C' : f.length > 1 ? 'B' : 'A';
  return { fresh, age_h: r2(age), flags: f, grade };
}

function opp(T, type, key, o) {
  return {
    id: `${type}:${key}`, type, key, seen_at: T, ...o,
    gap_bps: r2(o.gap_bps), cost_bps: r2(o.cost_bps), net_bps: r2(o.net_bps),
  };
}

function top(list, stats) {
  stats.candidates = list.length;
  if (stats.suspect_excluded) { stats.suspect_count = stats.suspect_excluded.length; stats.suspect_excluded = stats.suspect_excluded.slice(0, 10); }
  const kept = list.sort((a, b) => (b.net_bps ?? -1e9) - (a.net_bps ?? -1e9)).slice(0, RULES.max_per_detector);
  stats.recorded = kept.length;
  return kept;
}

// 1. funding carry: long the low funding venue, short the high one, hedged. Source: funding_gap_hourly.
export function detectFundingCarry(s) {
  const stats = { source: 'funding_gap_hourly', rule: `gap_1h x 1e4 x ${RULES.fc_hold_h}h > cost_bps` };
  const list = s.gaps.map((g) => {
    const gap = g.gap_1h * 1e4 * RULES.fc_hold_h;
    const flags = [...(g.flags || [])];
    if (!g.executable) flags.push('not_executable');
    if (!orderApi(g.long_venue) || !orderApi(g.short_venue)) flags.push('no_order_api');
    return opp(s.T, 'funding_carry', `${g.canonical}:${g.long_venue}>${g.short_venue}`, {
      src: 'funding_gap_hourly', c: g.canonical,
      instruments: [{ venue: g.long_venue, side: 'long', kind: 'perp' }, { venue: g.short_venue, side: 'short', kind: 'perp' }],
      gap_bps: gap, cost_bps: g.cost_bps, net_bps: gap - g.cost_bps,
      metrics: { gap_1h_bps: r2(g.gap_1h * 1e4), px_gap_bps: r2(g.px_gap_bps), oi_min_usd: r2(g.oi_min_usd), breakeven_h: r2(g.breakeven_h), run_h: g.run_h, avg7_gap_1h_bps: r2((g.avg7_gap_1h ?? NaN) * 1e4), executable: !!g.executable },
      quality: quality(s.T, g.ts, flags),
    });
  });
  return { stats, opps: top(list, stats) };
}

// 2. executable price gap between two perp venues: buy A at ask, sell B at bid. Only venues with real bid/ask.
export function detectPriceGap(s) {
  const stats = { source: 'venue_market_hourly bid/ask', rule: 'B.bid > A.ask by more than round trip fees + exit half spreads' };
  const by = new Map();
  for (const q of s.quotes) if (q.bid > 0 && q.ask > 0 && q.ask >= q.bid) (by.get(q.c) || by.set(q.c, []).get(q.c)).push(q);
  const list = [];
  for (const [c, qs] of by) {
    if (qs.length < 2) continue;
    for (const a of qs) for (const b of qs) {
      if (a === b || a.venue === b.venue) continue;
      const mid = (a.bid + a.ask + b.bid + b.ask) / 4;
      const gap = ((b.bid - a.ask) / mid) * 1e4;
      if (!(gap > 0)) continue;
      const sa = ((a.ask - a.bid) / ((a.ask + a.bid) / 2)) * 1e4, sb = ((b.ask - b.bid) / ((b.ask + b.bid) / 2)) * 1e4;
      const ta = takerOf(a.venue, a.cat), tb = takerOf(b.venue, b.cat);
      const cost = 2 * (ta.bps + tb.bps) + (sa + sb) / 2;
      if (gap <= cost) continue;
      // a gap this large is almost always two different assets under one ticker (or a 1000x unit): data, not edge
      if (gap > RULES.pg_suspect_bps) { (stats.suspect_excluded ||= []).push(`${c}:${a.venue}>${b.venue}`); continue; }
      const flags = [];
      if (!feeKnown(ta) || !feeKnown(tb)) flags.push('fee_assumed');
      if (/RWA/i.test(a.cat || '') || /RWA/i.test(b.cat || '')) flags.push('rwa_market_hours');
      if (Math.min(a.oi ?? 0, b.oi ?? 0) < RULES.sp_min_oi_usd) flags.push('low_oi');
      if (a.spread_src !== b.spread_src) flags.push('mixed_quote_source');
      list.push(opp(s.T, 'price_gap', `${c}:${a.venue}>${b.venue}`, {
        src: a.src === 'live_bbo' && b.src === 'live_bbo' ? 'live_bbo' : 'venue_market_hourly', c,
        instruments: [{ venue: a.venue, sym: a.sym, side: 'long', kind: 'perp', px: a.ask }, { venue: b.venue, sym: b.sym, side: 'short', kind: 'perp', px: b.bid }],
        gap_bps: gap, cost_bps: cost, net_bps: gap - cost,
        metrics: { spread_a_bps: r2(sa), spread_b_bps: r2(sb), oi_min_usd: r2(Math.min(a.oi ?? 0, b.oi ?? 0)), f_diff_1h_bps: r2(((b.f1h ?? 0) - (a.f1h ?? 0)) * 1e4) },
        quality: quality(s.T, Math.min(a.ts, b.ts), flags),
      }));
    }
  }
  return { stats, opps: top(list, stats) };
}

// 3. spot vs perp: premium (mark/index) plus funding over the hold, against perp + spot round trip.
// The venue index stands in for spot: flagged index_as_spot, the spot leg is not quoted here.
export function detectSpotPerp(s) {
  const stats = { source: 'venue_market_hourly mark/index/funding', rule: `side x (premium + funding x ${RULES.sp_hold_h}h) > 2 x (perp taker + spot ${SPOT_TAKER_BPS}bp) + spread` };
  const list = [];
  for (const q of s.quotes) {
    if (!(q.mark > 0 && q.index > 0) || q.f1h == null || (q.oi ?? 0) < RULES.sp_min_oi_usd) continue;
    const prem = (q.mark / q.index - 1) * 1e4, fund = q.f1h * 1e4 * RULES.sp_hold_h;
    const side = prem + fund >= 0 ? 1 : -1; // +1: short perp / long spot, -1: long perp / short spot
    const edge = side * (prem + fund);
    const t = takerOf(q.venue, q.cat);
    const cost = 2 * (t.bps + SPOT_TAKER_BPS) + (q.spread ?? 0);
    if (edge <= cost) continue;
    if (Math.abs(prem) > RULES.pg_suspect_bps) { (stats.suspect_excluded ||= []).push(`${q.c}:${q.venue}`); continue; }
    const flags = ['index_as_spot'];
    if (side < 0) flags.push('spot_short_needs_borrow');
    if (!feeKnown(t)) flags.push('fee_assumed');
    if (q.spread == null) flags.push('spread_unknown');
    list.push(opp(s.T, 'spot_perp', `${q.c}:${q.venue}:${side > 0 ? 'short_perp' : 'long_perp'}`, {
      src: q.src, c: q.c,
      instruments: [{ venue: q.venue, sym: q.sym, side: side > 0 ? 'short' : 'long', kind: 'perp', px: q.mark }, { venue: 'spot', sym: q.c, side: side > 0 ? 'long' : 'short', kind: 'spot', px: q.index }],
      gap_bps: edge, cost_bps: cost, net_bps: edge - cost,
      metrics: { premium_bps: r2(prem), funding_hold_bps: r2(fund), f1h_bps: r2(q.f1h * 1e4), oi_usd: r2(q.oi), side },
      quality: quality(s.T, q.ts, flags),
    }));
  }
  return { stats, opps: top(list, stats) };
}

// 4. stablecoin peg: last closed 1h kline vs 1.0 (quoted in USDT, so USDT's own peg is not separated).
export function detectStablePeg(s) {
  const stats = { source: 'binance spot 1h klines (research store + live tail)', rule: `|px - 1| > ${RULES.st_threshold_bps}bp` };
  const list = [];
  for (const [sym, rows] of Object.entries(s.stables || {})) {
    const last = rows.at(-1);
    if (!last) continue;
    const px = last[1], dev = (px - 1) * 1e4;
    if (Math.abs(dev) <= RULES.st_threshold_bps) continue;
    const cost = 2 * SPOT_TAKER_BPS;
    const side = dev < 0 ? 'long' : 'short';
    const flags = ['quote_vs_usdt'];
    if (side === 'short') flags.push('needs_inventory');
    list.push(opp(s.T, 'stable_peg', `${sym}:${side}`, {
      src: 'binance_spot', c: sym,
      instruments: [{ venue: 'binance_spot', sym: `${sym}USDT`, side, kind: 'spot', px }],
      gap_bps: Math.abs(dev), cost_bps: cost, net_bps: Math.abs(dev) - cost,
      metrics: { px, dev_bps: r2(dev), kline_ts: last[0] },
      quality: quality(s.T, last[0] + HOUR, flags),
    }));
  }
  return { stats, opps: top(list, stats) };
}

// 5. liquidity / volume shocks: 1h OI or price jump on a venue (one row per coin, the largest move).
export function detectShock(s) {
  const stats = { source: 'venue_market_hourly + ext_market_hourly (T vs T-1h)', rule: `|dOI| >= ${RULES.shock_oi_pct}% or |dPx| >= ${RULES.shock_px_pct}%, OI >= $${RULES.shock_min_oi_usd / 1e6}M` };
  const best = new Map();
  for (const q of s.quotes) {
    const p = s.prev?.get(`${q.venue}|${q.sym}`);
    if (!p || !(q.mark > 0 && p.mark > 0) || !((q.oi ?? 0) >= RULES.shock_min_oi_usd && (p.oi ?? 0) > 0)) continue;
    const dPx = (q.mark / p.mark - 1) * 100, dOi = (q.oi / p.oi - 1) * 100;
    if (Math.abs(dPx) < RULES.shock_px_pct && Math.abs(dOi) < RULES.shock_oi_pct) continue;
    const score = Math.abs(dPx) / RULES.shock_px_pct + Math.abs(dOi) / RULES.shock_oi_pct;
    const cur = best.get(q.c);
    if (!cur || score > cur.score) best.set(q.c, { q, dPx, dOi, score });
  }
  const list = [...best.values()].map(({ q, dPx, dOi, score }) => {
    const t = takerOf(q.venue, q.cat);
    const flags = [];
    if (!feeKnown(t)) flags.push('fee_assumed');
    if (Math.abs(dPx) > 30) flags.push('suspect_gap');
    return opp(s.T, 'shock', `${q.c}:${q.venue}`, {
      src: q.src, c: q.c,
      instruments: [{ venue: q.venue, sym: q.sym, side: dPx >= 0 ? 'short' : 'long', kind: 'perp', px: q.mark, note: 'fade side (pre registered); follow is reported too' }],
      gap_bps: Math.abs(dPx) * 100, cost_bps: 2 * t.bps + (q.spread ?? 0), net_bps: null,
      metrics: { d_px_pct: r2(dPx), d_oi_pct: r2(dOi), oi_usd: r2(q.oi), score: r2(score) },
      quality: quality(s.T, q.ts, flags),
    });
  });
  stats.candidates = list.length;
  const kept = list.sort((a, b) => b.metrics.score - a.metrics.score).slice(0, RULES.max_per_detector);
  stats.recorded = kept.length;
  return { stats, opps: kept };
}

// 6. options / volatility: DVOL (30d implied) minus 30d realized vol from hourly marks.
export function detectVolPremium(s) {
  const stats = { source: 'deribit DVOL + realized vol from hourly marks', rule: 'DVOL - RV30 > 5 vol points' };
  const list = [];
  for (const [c, rows] of Object.entries(s.dvol || {})) {
    const last = rows.at(-1), rv = s.rv?.[c];
    if (!last || rv == null) continue;
    const prem = last[1] - rv;
    if (prem <= 5) continue;
    list.push(opp(s.T, 'vol_premium', `${c}:dvol`, {
      src: 'deribit', c,
      instruments: [{ venue: 'deribit', sym: `${c} options`, side: 'short_vol', kind: 'option' }],
      gap_bps: prem * 100, cost_bps: null, net_bps: null,
      metrics: { dvol: last[1], rv30: r2(rv), premium_vol_pts: r2(prem), dvol_ts: last[0] },
      quality: quality(s.T, last[0], ['no_option_chain_quotes']),
    }));
  }
  stats.candidates = stats.recorded = list.length;
  return { stats, opps: list };
}

// 7. on chain yield spikes: APY far above its own 30d mean on a large pool.
export function detectYieldSpike(s) {
  const stats = { source: 'yield_pools', rule: `apy > mean30 + ${RULES.y_spike_pp}pp, TVL >= $${RULES.y_min_tvl_usd / 1e6}M, not outlier` };
  const list = [];
  for (const y of s.yields || []) {
    if (y.outlier || !(y.tvl >= RULES.y_min_tvl_usd) || y.apy == null || y.apy_mean30 == null) continue;
    const ex = y.apy - y.apy_mean30;
    if (ex <= RULES.y_spike_pp) continue;
    const flags = ['gas_bridge_cost_assumed'];
    if ((y.apy_reward ?? 0) > (y.apy_base ?? 0)) flags.push('reward_token_apy');
    if (y.withdraw_delay_h) flags.push('withdraw_delay');
    list.push(opp(s.T, 'yield_spike', `${y.pool_id}`, {
      src: 'yield_pools', c: y.symbol,
      instruments: [{ venue: `${y.project}@${y.chain}`, sym: y.symbol, side: 'deposit', kind: 'pool' }],
      // edge in bps over a 7 day stay at the excess APY, cost ASSUMED 10bp (gas, swap)
      gap_bps: (ex / 100) * (7 / 365) * 1e4, cost_bps: 10, net_bps: (ex / 100) * (7 / 365) * 1e4 - 10,
      metrics: { apy: y.apy, apy_mean30: y.apy_mean30, excess_pp: r2(ex), tvl_usd: r2(y.tvl), project: y.project, chain: y.chain, exposure: y.exposure },
      quality: quality(s.T, y.ts, flags),
    }));
  }
  return { stats, opps: top(list, stats) };
}

export const DETECTORS = {
  funding_carry: detectFundingCarry, price_gap: detectPriceGap, spot_perp: detectSpotPerp, stable_peg: detectStablePeg,
  shock: detectShock, vol_premium: detectVolPremium, yield_spike: detectYieldSpike,
};

// Kinds the spec lists that this data cannot detect yet. Reported as stats so the gap is visible, never silently dropped.
export const NOT_DETECTABLE = {
  liq_cascade: { ko: '청산 체결 데이터가 수집되지 않아 탐지할 수 없습니다', en: 'Liquidation prints are not collected, cannot detect' },
  stat_anomaly: { ko: '통계 이상치는 충격(1시간 가격·OI 급변) 탐지기로 대신합니다', en: 'Statistical anomalies are covered by the 1h price and OI shock detector' },
};

export function detectAll(s) {
  const out = { opps: [], stats: {} };
  for (const [k, fn] of Object.entries(DETECTORS)) {
    try {
      const r = fn(s);
      out.stats[k] = r.stats;
      out.opps.push(...r.opps);
    } catch (e) { out.stats[k] = { error: e.message }; }
  }
  for (const [k, v] of Object.entries(NOT_DETECTABLE)) out.stats[k] = { not_detectable: true, reason: v };
  return out;
}
