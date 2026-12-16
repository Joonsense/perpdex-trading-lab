// Data access for the opportunity engine. Postgres is read only (default_transaction_read_only); external calls go
// through lib/fcresearch/http.mjs, which refuses anything but public market data URLs. Every loader is as-of T:
// it never returns a reading stamped after T (no look ahead).
import postgres from 'postgres';
import { HOUR, DAY, RULES } from './config.mjs';
import { readSeries } from '../fcresearch/store.mjs';

export function db() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL missing (run with --env-file=.env)');
  return postgres(url, { max: 3, idle_timeout: 20, connection: { default_transaction_read_only: 'on', application_name: 'fcopp-readonly', statement_timeout: 120000 } });
}

const n = (v) => (v == null ? null : Number(v));
const ms = (d) => (d instanceof Date ? d.getTime() : new Date(d).getTime());

export async function latestHour(sql) {
  const [r] = await sql`select max(ts) as t from venue_market_hourly`;
  return ms(r.t);
}

function quote(r, src) {
  return {
    src, venue: r.venue, sym: r.venue_symbol, c: r.canonical, ts: ms(r.ts), mark: n(r.mark_px), index: n(r.index_px),
    bid: n(r.bid_px), ask: n(r.ask_px), f1h: n(r.funding_1h), oi: n(r.oi_usd), vol: n(r.vol24_usd),
    spread: n(r.spread_bps), spread_src: r.spread_source ?? null, cat: r.category ?? null,
  };
}

// One hour of market state across every collected venue, plus the hour before (for shocks).
export async function snapshot(sql, T, { prev = true } = {}) {
  const t = new Date(T), tp = new Date(T - HOUR);
  const [vm, ext, gaps, vmPrev, extPrev] = await Promise.all([
    sql`select venue, venue_symbol, ts, canonical, mark_px, index_px, bid_px, ask_px, funding_1h, oi_usd, vol24_usd, spread_bps, spread_source, category
        from venue_market_hourly where ts = ${t} and canonical is not null`,
    sql`select venue, venue_symbol, ts, canonical, mark_px, index_px, funding_1h, oi_usd, vol24_usd
        from ext_market_hourly where ts = ${t} and canonical is not null`,
    sql`select ts, canonical, long_venue, short_venue, f_long_1h, f_short_1h, gap_1h, px_gap_bps, oi_min_usd, fee_bps, spread_bps,
               cost_bps, breakeven_h, executable, flags, avg7_gap_1h, net7_bps, run_h
        from funding_gap_hourly where ts = ${t} and cost_bps is not null and gap_1h * 1e4 * ${RULES.fc_hold_h} > cost_bps
        order by gap_1h * 1e4 * ${RULES.fc_hold_h} - cost_bps desc limit 300`,
    prev ? sql`select venue, venue_symbol, canonical, mark_px, oi_usd from venue_market_hourly where ts = ${tp} and canonical is not null` : [],
    prev ? sql`select venue, venue_symbol, canonical, mark_px, oi_usd from ext_market_hourly where ts = ${tp} and canonical is not null` : [],
  ]);
  const [yrow] = await sql`select max(ts) as t from yield_pools where ts <= ${t}`;
  const yields = yrow?.t ? await sql`select pool_id, ts, project, chain, symbol, apy_pct, apy_base_pct, apy_reward_pct, apy_mean_30d_pct, tvl_usd, exposure, outlier, withdraw_delay_h
        from yield_pools where ts = ${yrow.t}` : [];
  const prevMap = new Map();
  for (const r of [...vmPrev, ...extPrev]) prevMap.set(`${r.venue}|${r.venue_symbol}`, { mark: n(r.mark_px), oi: n(r.oi_usd) });
  return {
    T,
    quotes: [...vm.map((r) => quote(r, 'venue_market_hourly')), ...ext.map((r) => quote(r, 'ext_market_hourly'))],
    prev: prevMap,
    gaps: gaps.map((g) => ({ ...g, ts: ms(g.ts), gap_1h: n(g.gap_1h), px_gap_bps: n(g.px_gap_bps), cost_bps: n(g.cost_bps), oi_min_usd: n(g.oi_min_usd), fee_bps: n(g.fee_bps), spread_bps: n(g.spread_bps), f_long_1h: n(g.f_long_1h), f_short_1h: n(g.f_short_1h), avg7_gap_1h: n(g.avg7_gap_1h), net7_bps: n(g.net7_bps), breakeven_h: n(g.breakeven_h) })),
    yields: yields.map((y) => ({ ...y, ts: ms(y.ts), apy: n(y.apy_pct), apy_base: n(y.apy_base_pct), apy_reward: n(y.apy_reward_pct), apy_mean30: n(y.apy_mean_30d_pct), tvl: n(y.tvl_usd) })),
    stables: [], dvol: null,
  };
}

// ---------- public series outside Postgres (stablecoin pairs, DVOL) ----------
// Stored research series (written by scripts/fcresearch/acquire_x.mjs) plus, in live mode, a fresh public tail.
const STABLES = ['USDC', 'FDUSD', 'TUSD', 'USDP', 'USDE'];
const tailCache = new Map();
function seriesRows(venue, sym, kind, res, cols) {
  const s = readSeries(venue, sym, kind, res);
  if (!s) return [];
  const out = [];
  for (let i = 0; i < s.n; i++) out.push(cols.map((c) => s.col[c][i]));
  return out;
}
export async function loadExternal({ live, T }) {
  const out = { stables: {}, dvol: {}, fetch_errors: [] };
  let x = null;
  if (live) x = await import('../fcresearch/adapters_x.mjs');
  // a pair the exchange no longer trades is retired, not a broken pipeline (USDPUSDT is BREAK since 2026-09-24)
  out.stable_status = {};
  if (live) {
    try {
      const key = `ss:${Math.floor(T / DAY)}`;
      if (!tailCache.has(key)) tailCache.set(key, await x.spotStatus(STABLES.map((s) => `${s}USDT`)));
      for (const s of STABLES) out.stable_status[s] = tailCache.get(key)[`${s}USDT`];
    } catch (e) { out.fetch_errors.push(`binance spot status: ${e.message}`); }
  }
  for (const s of STABLES) {
    let rows = seriesRows('binance_spot', s, 'kline', '1h', ['ts', 'c']);
    if (live) {
      try {
        const key = `st:${s}:${Math.floor(T / HOUR)}`;
        if (!tailCache.has(key)) tailCache.set(key, await x.spotKlines(`${s}USDT`, T - 3 * DAY, T + HOUR));
        const tail = tailCache.get(key).map((k) => [k[0], k[4]]);
        const last = rows.length ? rows.at(-1)[0] : 0;
        rows = rows.concat(tail.filter((r) => r[0] > last));
      } catch (e) { out.fetch_errors.push(`binance spot ${s}: ${e.message}`); }
    }
    // a 1h kline stamped ts closes at ts + 1h: usable at T only when ts + 1h <= T
    out.stables[s] = rows.filter((r) => r[0] + HOUR <= T && Number.isFinite(r[1]));
  }
  for (const c of ['BTC', 'ETH']) {
    let rows = seriesRows('deribit', c, 'dvol', '1h', ['ts', 'c']);
    if (live) {
      try {
        const key = `dv:${c}:${Math.floor(T / HOUR)}`;
        if (!tailCache.has(key)) tailCache.set(key, await x.dvol(c, T - 3 * DAY, T + HOUR));
        const last = rows.length ? rows.at(-1)[0] : 0;
        rows = rows.concat(tailCache.get(key).map((k) => [k[0], k[4]]).filter((r) => r[0] > last));
      } catch (e) { out.fetch_errors.push(`deribit dvol ${c}: ${e.message}`); }
    }
    out.dvol[c] = rows.filter((r) => r[0] <= T && Number.isFinite(r[1]));
  }
  return out;
}

// ---------- history for one opportunity key, as of T ----------
export async function pairGapHistory(sql, { c, long, short }, T) {
  const from = new Date(T - RULES.history_days * DAY);
  const rows = await sql`select ts, gap_1h, px_gap_bps, cost_bps from funding_gap_hourly
    where canonical = ${c} and long_venue = ${long} and short_venue = ${short} and ts >= ${from} and ts <= ${new Date(T)} order by ts`;
  return rows.map((r) => ({ ts: ms(r.ts), gap: n(r.gap_1h), px: n(r.px_gap_bps), cost: n(r.cost_bps) }));
}

export async function settledFunding(sql, c, venues, from, to) {
  const rows = await sql`select venue, ts, rate from funding_history
    where canonical = ${c} and venue = any(${venues}) and ts > ${new Date(from)} and ts <= ${new Date(to)} order by ts`;
  return rows.map((r) => ({ venue: r.venue, ts: ms(r.ts), rate: n(r.rate) }));
}

export async function quoteHistory(sql, c, venues, T, days = RULES.history_days) {
  const from = new Date(T - days * DAY), to = new Date(T);
  const [a, b] = await Promise.all([
    sql`select venue, ts, mark_px, index_px, bid_px, ask_px, funding_1h, oi_usd from venue_market_hourly
        where canonical = ${c} and venue = any(${venues}) and ts >= ${from} and ts <= ${to} order by ts`,
    sql`select venue, ts, mark_px, index_px, funding_1h, oi_usd from ext_market_hourly
        where canonical = ${c} and venue = any(${venues}) and ts >= ${from} and ts <= ${to} order by ts`,
  ]);
  const by = {};
  for (const r of [...a, ...b]) {
    (by[r.venue] ||= new Map()).set(ms(r.ts), { mark: n(r.mark_px), index: n(r.index_px), bid: n(r.bid_px), ask: n(r.ask_px), f1h: n(r.funding_1h), oi: n(r.oi_usd) });
  }
  return by;
}

export async function depthAt(sql, c, venue, T) {
  const [r] = await sql`select ts, mid, spread_bps, buy_1k_bps, sell_1k_bps, buy_10k_bps, sell_10k_bps, buy_100k_bps, sell_100k_bps
    from orderbook_depth where canonical = ${c} and venue = ${venue} and ts <= ${new Date(T + 15 * 60_000)} and ts > ${new Date(T - 3 * HOUR)}
    order by ts desc limit 1`;
  if (!r) return null;
  const o = { ts: ms(r.ts) };
  for (const k of ['mid', 'spread_bps', 'buy_1k_bps', 'sell_1k_bps', 'buy_10k_bps', 'sell_10k_bps', 'buy_100k_bps', 'sell_100k_bps']) o[k] = n(r[k]);
  return o;
}

export async function yieldHistory(sql, pool_id, T) {
  const rows = await sql`select ts, apy_pct, tvl_usd from yield_pools where pool_id = ${pool_id} and ts <= ${new Date(T)} order by ts`;
  return rows.map((r) => ({ ts: ms(r.ts), apy: n(r.apy_pct), tvl: n(r.tvl_usd) }));
}
