// Read-only data access for the paper engine. Every query runs in a read-only transaction against the
// stored hourly tables; nothing is written to Postgres and no exchange API is called.
//
// Sources (reused, not copied):
//   funding_gap_hourly    candidate pairs per hour (written by collect-venues via lib/venues.mjs computeGaps)
//   venue_market_hourly   per-venue hourly reading: funding_1h, bid/ask, mark, OI, volume, interval
//   orderbook_depth       hourly depth walk (1k/10k/100k, from mid) where it exists: BTC ETH SOL HYPE
//   funding_history       settled funding rows: the only source for the settled_verified class
//   asset_map             canonical asset identity (status verified)
//   lib/venues.mjs        VENUE_INFO (order API, interval), takerBps (fee table incl. Extended RWA)
//
// The view handed to the engine is as-of T: asking for any hour after T throws LookAheadError.

import { VENUE_INFO, VENUES, takerBps } from '../venues.mjs';
import { HOUR } from './config.mjs';

export class LookAheadError extends Error {}
export const SITE_VENUES = VENUES;
const BAD_FLAGS = ['px_mismatch', 'low_oi', 'estimated_funding', 'spread_unknown'];
export const PRESCREEN_H = 24; // candidates whose gap cannot repay the site's own cost even in 24 h are counted, not validated

const ms = (d) => (d instanceof Date ? d.getTime() : new Date(d).getTime());
const n = (v) => (v == null ? null : Number(v));
export const floorHour = (t) => Math.floor(t / HOUR) * HOUR;

export async function readOnly(sql, fn) {
  return sql.begin('read only', fn);
}

export function intervalOf(venue, intervalS) {
  if (intervalS != null && Number(intervalS) > 0) return Number(intervalS) / 3600;
  if (intervalS != null && Number(intervalS) === 0 && venue === 'variational') return null; // 0 = unknown there
  return VENUE_INFO[venue]?.fundingIntervalH ?? null;
}

export function toQuote(r) {
  const venue = r.venue;
  return {
    venue, venue_symbol: r.venue_symbol, canonical: r.canonical, ts: ms(r.ts),
    bid: n(r.bid_px), ask: n(r.ask_px), mark: n(r.mark_px), funding_1h: n(r.funding_1h),
    interval_h: intervalOf(venue, r.funding_interval_s), oi_usd: n(r.oi_usd), vol24_usd: n(r.vol24_usd),
    spread_bps: n(r.spread_bps), spread_source: r.spread_source ?? null, category: r.category ?? null,
    taker_bps: VENUE_INFO[venue] ? takerBps({ venue, category: r.category }) : null,
    maker_bps: VENUE_INFO[venue]?.makerBps ?? null,
  };
}

// Loads everything a run needs for hours [from, to] in a few bulk reads.
export async function loadWindow(sql, { from, to, extraLegs = [] }) {
  const fromD = new Date(from), toD = new Date(to), histD = new Date(from - 26 * HOUR);
  return readOnly(sql, async (tx) => {
    const gaps = await tx`
      select ts, canonical, long_venue, short_venue, f_long_1h, f_short_1h, gap_1h, px_gap_bps, oi_min_usd,
             fee_bps, spread_bps, cost_bps, breakeven_h, executable, flags, run_h, avg7_gap_1h, net7_bps
      from funding_gap_hourly
      where ts >= ${fromD} and ts <= ${toD} and cost_bps is not null
        and not (flags && ${BAD_FLAGS}::text[]) and gap_1h * 1e4 * ${PRESCREEN_H} > cost_bps
        and long_venue = any(${SITE_VENUES}) and short_venue = any(${SITE_VENUES})`;
    const funnel = await tx`
      select ts, count(*)::int as all_pairs,
        count(*) filter (where not (long_venue = any(${SITE_VENUES}) and short_venue = any(${SITE_VENUES})))::int as off_site_venue,
        count(*) filter (where 'px_mismatch' = any(flags))::int as px_mismatch,
        count(*) filter (where 'low_oi' = any(flags))::int as low_oi,
        count(*) filter (where 'estimated_funding' = any(flags))::int as estimated_funding,
        count(*) filter (where cost_bps is null)::int as spread_unknown,
        count(*) filter (where cost_bps is not null and not (flags && ${BAD_FLAGS}::text[]))::int as clean,
        count(*) filter (where cost_bps is not null and not (flags && ${BAD_FLAGS}::text[]) and gap_1h * 1e4 * 8 > cost_bps)::int as clean_8h_gt_cost,
        count(*) filter (where cost_bps is not null and not (flags && ${BAD_FLAGS}::text[]) and gap_1h * 1e4 * ${PRESCREEN_H} > cost_bps)::int as prescreen
      from funding_gap_hourly where ts >= ${fromD} and ts <= ${toD} group by ts`;
    const keys = new Map();
    for (const g of gaps) { keys.set(`${g.long_venue}|${g.canonical}`, [g.long_venue, g.canonical]); keys.set(`${g.short_venue}|${g.canonical}`, [g.short_venue, g.canonical]); }
    for (const [v, c] of extraLegs) keys.set(`${v}|${c}`, [v, c]);
    const kv = [...keys.values()];
    const venuesArr = kv.map((k) => k[0]), canonArr = kv.map((k) => k[1]);
    const rows = kv.length ? await tx`
      select m.venue, m.venue_symbol, m.ts, m.canonical, m.mark_px, m.funding_1h, m.funding_interval_s, m.oi_usd, m.vol24_usd,
             m.bid_px, m.ask_px, m.spread_bps, m.spread_source, m.category
      from venue_market_hourly m
      join unnest(${venuesArr}::text[], ${canonArr}::text[]) as k(venue, canonical) on k.venue = m.venue and k.canonical = m.canonical
      where m.ts >= ${histD} and m.ts <= ${toD}` : [];
    const canons = [...new Set(canonArr)];
    const depth = canons.length ? await tx`
      select venue, canonical, ts, mid, spread_bps, buy_1k_bps, sell_1k_bps, buy_10k_bps, sell_10k_bps, buy_100k_bps, sell_100k_bps
      from orderbook_depth where canonical = any(${canons}) and venue = any(${SITE_VENUES}) and ts >= ${histD} and ts < ${new Date(to + HOUR)}` : [];
    const symbols = [...new Set(rows.map((r) => `${r.venue}|${r.venue_symbol}`))];
    const ver = symbols.length ? await tx`
      select venue, venue_symbol, ts, rate_1h, source from funding_history
      where venue = any(${SITE_VENUES}) and ts >= ${histD} and ts <= ${new Date(to + HOUR)}
        and venue || '|' || venue_symbol = any(${symbols})` : [];
    const assets = await tx`select canonical from asset_map where status = 'verified'`;
    const hours = await tx`select distinct ts from venue_market_hourly where ts >= ${fromD} and ts <= ${toD} order by ts`;
    return buildData({ gaps, funnel, rows, depth, ver, assets, hours });
  });
}

export function buildData({ gaps, funnel, rows, depth, ver, assets, hours }) {
  const D = { gapsByT: new Map(), funnelByT: new Map(), quotes: new Map(), depth: new Map(), verified: new Map(), assets: new Set(), hours: [] };
  for (const g of gaps) {
    const T = ms(g.ts);
    const row = { ...g, ts: T, gap_1h: n(g.gap_1h), cost_bps: n(g.cost_bps), run_h: n(g.run_h), flags: g.flags || [] };
    if (!D.gapsByT.has(T)) D.gapsByT.set(T, []);
    D.gapsByT.get(T).push(row);
  }
  for (const f of funnel) D.funnelByT.set(ms(f.ts), { ...f, ts: undefined });
  for (const r of rows) {
    const k = `${r.venue}|${r.canonical}`;
    if (!D.quotes.has(k)) D.quotes.set(k, new Map());
    D.quotes.get(k).set(ms(r.ts), toQuote(r));
  }
  for (const d of depth) {
    const T = floorHour(ms(d.ts));
    D.depth.set(`${d.venue}|${d.canonical}|${T}`, {
      ts: ms(d.ts), mid: n(d.mid), spread_bps: n(d.spread_bps),
      buy: { 1000: n(d.buy_1k_bps), 10000: n(d.buy_10k_bps), 100000: n(d.buy_100k_bps) },
      sell: { 1000: n(d.sell_1k_bps), 10000: n(d.sell_10k_bps), 100000: n(d.sell_100k_bps) },
    });
  }
  for (const v of ver) if (v.rate_1h != null) D.verified.set(`${v.venue}|${v.venue_symbol}|${ms(v.ts)}`, Number(v.rate_1h));
  for (const a of assets) D.assets.add(a.canonical);
  D.hours = hours.map((h) => ms(h.ts));
  return D;
}

// As-of view of the data at hour T. opts: { wallNow } for forward (lag / stale), { strict } default on.
export function viewAt(D, T, cfg, opts = {}) {
  const guard = (t, what) => { if (t > T) throw new LookAheadError(`${what} at ${new Date(t).toISOString()} > T ${new Date(T).toISOString()}`); };
  const lagMin = opts.wallNow != null ? (opts.wallNow - T) / 60000 : null;
  const stale = lagMin != null && lagMin > cfg.stale_tick_min;
  const view = {
    T, lagMin, stale, catchUp: stale,
    candidates: D.gapsByT.get(T) || [],
    funnel: D.funnelByT.get(T) || null,
    quote(venue, canonical, t) {
      guard(t, 'quote');
      const q = D.quotes.get(`${venue}|${canonical}`)?.get(t);
      if (!q) return null;
      const d = D.depth.get(`${venue}|${canonical}|${t}`);
      return d && T - d.ts <= cfg.depth_max_age_h * HOUR ? { ...q, depth: d } : { ...q };
    },
    history(venue, canonical, fromExcl, toIncl) {
      guard(toIncl, 'history');
      const m = D.quotes.get(`${venue}|${canonical}`);
      const out = [];
      if (!m) return out;
      for (let t = fromExcl + HOUR; t <= toIncl; t += HOUR) { const q = m.get(t); if (q) out.push(q); }
      return out;
    },
    verified(venue, symbol, S) { guard(S, 'verified'); return D.verified.get(`${venue}|${symbol}|${S}`) ?? null; },
    assetVerified: (c) => D.assets.has(c),
    tradable: (v) => VENUE_INFO[v]?.orderApi === true,
  };
  if (opts.trace) for (const k of ['quote', 'history', 'verified']) { const f = view[k]; view[k] = (...a) => { opts.trace(k, a); return f(...a); }; }
  return view;
}
