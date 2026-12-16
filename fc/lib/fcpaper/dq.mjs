// Data quality snapshot for the Data Quality tab: what each venue lets the paper engine simulate.
// Read-only, a handful of aggregate queries.

import { VENUE_INFO } from '../venues.mjs';
import { readOnly, SITE_VENUES } from './data.mjs';
import { DEFAULTS } from './config.mjs';

export async function dataQuality(sql) {
  return readOnly(sql, async (tx) => {
    const latest = await tx`select venue, max(ts) as latest, count(*) filter (where ts > now() - interval '24 hours')::int as rows_24h,
        count(distinct canonical) filter (where ts > now() - interval '24 hours')::int as assets_24h,
        avg(case when bid_px is not null and ask_px is not null then 1.0 else 0 end) filter (where ts > now() - interval '7 days') as quote_share_7d,
        avg(case when funding_1h is not null then 1.0 else 0 end) filter (where ts > now() - interval '7 days') as funding_share_7d,
        min(ts) as first_ts
      from venue_market_hourly where venue = any(${SITE_VENUES}) group by venue`;
    const depth = await tx`select venue, max(ts) as latest, array_agg(distinct canonical) as assets, count(*)::int as rows
      from orderbook_depth where venue = any(${SITE_VENUES}) and ts > now() - interval '7 days' group by venue`;
    const settled = await tx`select venue, max(ts) as latest, count(*)::int as rows from funding_history where venue = any(${SITE_VENUES}) group by venue`;
    const agree = await tx`
      select f.venue, count(*)::int as n,
        avg(case when abs(f.rate_1h - v.funding_1h) < 1e-9 then 1.0 else 0 end) as exact_share,
        avg(abs(f.rate_1h - v.funding_1h)) * 1e4 as mae_bp_h
      from funding_history f join venue_market_hourly v
        on v.venue = f.venue and v.venue_symbol = f.venue_symbol and v.ts = f.ts - interval '1 hour'
      where f.venue = any(${SITE_VENUES}) and f.ts >= '2026-10-25' and f.rate_1h is not null and v.funding_1h is not null
      group by f.venue`;
    const gap = await tx`select max(ts) as latest from funding_gap_hourly`;
    const by = (rows) => new Map(rows.map((r) => [r.venue, r]));
    const L = by(latest), Dp = by(depth), S = by(settled), A = by(agree);
    const venues = SITE_VENUES.map((v) => {
      const info = VENUE_INFO[v] || {};
      const why = [];
      if (DEFAULTS.excluded_venues.includes(v)) why.push('excluded: RFQ venue, interval 0 = unknown, no order API');
      if (!info.orderApi) why.push('no order API');
      const l = L.get(v), d = Dp.get(v), s = S.get(v), a = A.get(v);
      return {
        venue: v, simulable: why.length === 0, why, taker_bps: info.takerBps ?? null, interval_h: info.fundingIntervalH ?? null,
        latest_reading: l?.latest ?? null, first_reading: l?.first_ts ?? null, rows_24h: l?.rows_24h ?? 0, assets_24h: l?.assets_24h ?? 0,
        quote_share_7d: l?.quote_share_7d != null ? Number(l.quote_share_7d) : null, funding_share_7d: l?.funding_share_7d != null ? Number(l.funding_share_7d) : null,
        depth_latest: d?.latest ?? null, depth_assets: d?.assets ?? [], depth_rows_7d: d?.rows ?? 0,
        settled_latest: s?.latest ?? null, settled_rows: s?.rows ?? 0,
        reading_vs_settled: a ? { n: a.n, exact_share: Number(a.exact_share), mae_bp_h: Number(a.mae_bp_h) } : null,
      };
    });
    return { built_at: new Date().toISOString(), gap_latest: gap[0]?.latest ?? null, venues,
      notes: [
        'funding_1h is an hourly reading. It is booked as observed_estimate at a real settlement time, settled_verified only where funding_history has the row.',
        'venue_market_hourly before 2026-10-24 for HL/Lighter/Pacifica was backfilled from settled history (reading at T = settled at T+1): replays start 2026-10-25.',
        'orderbook_depth exists for BTC, ETH, SOL, HYPE only. Other assets fill at the hourly touch with size unverified.',
      ] };
  });
}
