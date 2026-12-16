// Live price gap book for Paradex and Variational (owner 2026-11-19 "Paradex 호가 수집 승격", "variational 도 감안해서 진행").
// Paradex reaches the database only as hourly mark and funding (ext_market_hourly, no bid/ask), and the site venue rows
// (venue_market_hourly, written at :05) are about 15 minutes old when the scan runs at :20. A Paradex touch price taken
// now against a 15 minute old book on another venue is a time gap, not a price gap. So this book fetches Paradex,
// Extended and Bybit touch prices in the same few seconds and judges only pairs that include Paradex, all legs from
// that one moment. Detection at hour T fills at the next hour's live quotes (same 1 h delay as the forward book).
// Variational (live-2): the hourly book showed variational>lighter at +7.8bp with zero fees, but its Variational and Lighter
// rows were read minutes apart. Here Variational's own $1k quote (with its updated_at) meets Lighter's top of book read
// in the same seconds. Lighter books cost one call per market, so only coins whose Variational mid sits at least
// lighter_min_bps off the Lighter mark (plus coins the live book already holds or waits on) get a book, at most lighter_cap.
// A second quota (lighter_ext_cap) adds Lighter books whose Extended mid sits lighter_min_bps off the mark: the pair the real exec trades.
// Variational has no order API (docs: "not yet available to any users", checked 2026-11-19): its signals are manual.
// Pure parsers here; the network calls live in scan.mjs. Paper only: no order path.
import { canonicalize, VARIATIONAL_FUNDING_DIVISOR } from '../venues.mjs';

export const LIVE = Object.freeze({ version: 'live-2', venues: ['paradex', 'variational', 'extended', 'bybit', 'lighter'], anchors: ['paradex', 'variational'],
  max_skew_ms: 30_000, variational_max_age_ms: 90_000, lighter_min_bps: 5, lighter_cap: 40, lighter_ext_cap: 40, manual_min_net_bps: 10,
  manual_alert_min_n: 20, manual_repeat_ms: 24 * 3_600_000, max_gap_bps: 100 });

const num = (v) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
const spreadBps = (bid, ask) => (bid > 0 && ask > 0 && ask >= bid ? ((ask - bid) / ((ask + bid) / 2)) * 1e4 : null);

// quote shape matches load.mjs quote(): prices per canonical unit (1000PEPE and kBONK divided back to one coin)
function q(venue, sym, at, f) {
  const c = canonicalize(venue, sym);
  if (!c || c.session) return null;
  const m = c.multiplier || 1, per = (v) => (v == null ? null : v / m);
  const bid = per(f.bid), ask = per(f.ask);
  return { src: 'live_bbo', venue, sym, c: c.canonical, ts: at, mark: per(f.mark), index: per(f.index ?? null), bid, ask, f1h: f.f1h ?? null,
    oi: f.oi ?? null, vol: f.vol ?? null, spread: spreadBps(bid, ask), spread_src: 'book', cat: f.cat ?? null };
}

// GET /v1/markets/summary?market=ALL (perps only). funding_rate is per funding interval (funding_interval_minutes);
// open_interest is in base units, priced at mark.
export function paradexQuotes(json, at) {
  const out = [];
  for (const m of json?.results || []) {
    if (!/-USD-PERP$/.test(m.symbol || '')) continue;
    const bid = num(m.bid), ask = num(m.ask), mark = num(m.mark_price), fr = num(m.funding_rate), iv = num(m.funding_interval_minutes) || 480;
    const oiBase = num(m.open_interest);
    const r = q('paradex', m.symbol, at, { bid, ask, mark, index: num(m.underlying_price), f1h: fr == null ? null : fr / (iv / 60),
      oi: oiBase != null && mark ? oiBase * mark : null, vol: num(m.volume_24h) });
    if (r) out.push(r);
  }
  return out;
}

// GET metadata/stats: the $1k quote (size_1k) is what a small manual order gets; a quote older than
// variational_max_age_ms is left out. funding_rate is yearly (VARIATIONAL_FUNDING_DIVISOR in venues.mjs).
export function variationalQuotes(json, at) {
  const out = [];
  for (const l of json?.listings || []) {
    const qt = l.quotes || {}, k = qt.size_1k || qt.base || {};
    const ts = Date.parse(qt.updated_at || '');
    if (!Number.isFinite(ts) || at - ts > LIVE.variational_max_age_ms) continue;
    const lo = num(l.open_interest?.long_open_interest), so = num(l.open_interest?.short_open_interest), fr = num(l.funding_rate);
    const r = q('variational', l.ticker, ts, { bid: num(k.bid), ask: num(k.ask), mark: num(l.mark_price), f1h: fr == null ? null : fr / VARIATIONAL_FUNDING_DIVISOR,
      oi: lo != null && so != null ? lo + so : null, vol: num(l.volume_24h) });
    if (r) out.push({ ...r, age_s: Math.round((at - ts) / 1000) });
  }
  return out;
}

// which Lighter markets get a book this hour: Variational mid (then Extended mid, own quota) vs Lighter mark at least lighter_min_bps apart, largest first,
// plus every coin in `must` (open or pending in the live book, so entries and exits find a quote)
export function lighterPicks(varQuotes, lighterMarkets, must = new Set(), extQuotes = []) {
  const mid = (qs) => new Map((qs || []).filter((x) => x.bid > 0 && x.ask > 0).map((x) => [x.c, (x.bid + x.ask) / 2]));
  const vm = mid(varQuotes), em = mid(extQuotes);
  const off = (m, mp) => { const v = mp.get(m.canonical); return v ? Math.abs(v / m.mark_px - 1) * 1e4 : 0; };
  const live = (lighterMarkets || []).filter((m) => m.canonical && m.mark_px > 0);
  const top = (mp) => live.map((m) => ({ m, d: off(m, mp) })).filter((x) => x.d >= LIVE.lighter_min_bps).sort((a, b) => b.d - a.d);
  const out = new Map();
  for (const m of live) if (must.has(m.canonical)) out.set(m.market_id ?? m.canonical, m);
  const mustN = out.size;
  for (const x of top(vm)) { if (out.size >= Math.max(LIVE.lighter_cap, mustN)) break; out.set(x.m.market_id ?? x.m.canonical, x.m); }
  // second quota: Lighter books that sit apart from Extended (the pair the real exec trades), up to lighter_ext_cap more
  const base = out.size;
  for (const x of top(em)) { if (out.size >= base + LIVE.lighter_ext_cap) break; out.set(x.m.market_id ?? x.m.canonical, x.m); }
  return [...out.values()];
}

// one Lighter top of book (venues.lighterSpread result) for a fetchLighter() market row
export function lighterQuote(m, book, at) {
  return q('lighter', m.venue_symbol, at, { bid: book?.bid ?? null, ask: book?.ask ?? null, mark: m.mark_px ?? null, f1h: m.funding_1h ?? null, oi: m.oi_usd ?? null, vol: m.vol24_usd ?? null });
}

// fetchExtended() rows from lib/venues.mjs (already per canonical unit)
export function extendedQuotes(markets, at) {
  return (markets || []).filter((r) => r.canonical && r.bid_px > 0 && r.ask_px > 0).map((r) => ({ src: 'live_bbo', venue: 'extended', sym: r.venue_symbol, c: r.canonical, ts: at,
    mark: r.mark_px, index: r.index_px, bid: r.bid_px, ask: r.ask_px, f1h: r.funding_1h, oi: r.oi_usd, vol: r.vol24_usd, spread: spreadBps(r.bid_px, r.ask_px), spread_src: 'book', cat: r.category ?? null }));
}

// spreal.fetchBybit().perp: { SYMBOL: { bid, ask, oi? } }
export function bybitQuotes(perp, at) {
  const out = [];
  for (const [sym, x] of Object.entries(perp || {})) {
    const r = q('bybit', sym, at, { bid: x.bid, ask: x.ask, mark: x.bid > 0 && x.ask > 0 ? (x.bid + x.ask) / 2 : null, oi: x.oi ?? null, f1h: null });
    if (r) out.push(r);
  }
  return out;
}

// one moment across venues. Coins not listed on an anchor venue (Paradex, Variational) are dropped (they belong to the
// forward book). The reference time is the first anchor that answered; a venue fetched more than max_skew_ms away is
// left out for this hour, and so is any single quote (a slow Lighter book) that far off. Variational's public quotes
// refresh every 20 to 80 s (median 39 s, measured 2026-11-19), so their age is bounded by variational_max_age_ms instead
// and kept on the quote (age_s) for later splits.
const EMPTY = (T, dropped) => ({ T, quotes: [], prev: new Map(), gaps: [], yields: [], stables: {}, dvol: {}, rv: {}, live: { venues: {}, dropped } });
export function liveSnap(T, parts) {
  const anchors = parts.filter((p) => LIVE.anchors.includes(p.venue) && p.quotes?.length);
  if (!anchors.length) return EMPTY(T, LIVE.anchors.map((v) => `${v}: no quotes`));
  const ref = anchors[0].at;
  const coins = new Set(anchors.flatMap((p) => p.quotes.map((x) => x.c)));
  const quotes = [], venues = {}, dropped = [];
  for (const p of parts) {
    if (!p.quotes?.length) { dropped.push(`${p.venue}: ${p.error || 'no quotes'}`); continue; }
    const skew = Math.abs(p.at - ref);
    if (skew > LIVE.max_skew_ms) { dropped.push(`${p.venue}: skew ${Math.round(skew / 1000)}s`); continue; }
    const kept = p.quotes.filter((x) => coins.has(x.c) && (x.venue === 'variational' || Math.abs((x.ts ?? p.at) - ref) <= LIVE.max_skew_ms));
    if (kept.length < p.quotes.filter((x) => coins.has(x.c)).length) dropped.push(`${p.venue}: ${p.quotes.filter((x) => coins.has(x.c)).length - kept.length} stale quotes`);
    venues[p.venue] = { at: p.at, n: kept.length, skew_ms: skew };
    quotes.push(...kept);
  }
  return { T, quotes, prev: new Map(), gaps: [], yields: [], stables: {}, dvol: {}, rv: {}, live: { venues, dropped } };
}

const pairOf = (o) => String(o.key).split(':')[1]?.split('>') || [];
// only pairs with an anchor venue on one leg; everything else is already judged by the forward book
export const withAnchor = (opps) => opps.filter((o) => o.type === 'price_gap' && pairOf(o).some((v) => LIVE.anchors.includes(v)));
// A pair gap above max_gap_bps is treated as two different products, not a price gap: pre-IPO synthetics (OPENAI
// 1,300 on Variational and Extended, 1,320 on Bybit, 1,461 on Lighter, 2026-11-19) follow each venue's own definition
// and never converge. Such pairs are left out of the live book and named in live.dropped.
export function splitMismatch(opps) {
  const kept = [], mismatch = [];
  for (const o of opps) (Math.abs(o.gap_bps) > LIVE.max_gap_bps ? mismatch : kept).push(o);
  return { kept, mismatch };
}
export const withParadex = (opps) => opps.filter((o) => o.type === 'price_gap' && pairOf(o).includes('paradex'));

// manual signals: a pair with a venue that has no order API (Variational) can only be traded by hand.
// Kept when the net after fees and half spreads clears manual_min_net_bps and the smaller side has open interest.
export function manualSignals(opps, orderApi, at = Date.now()) {
  return opps.filter((o) => pairOf(o).some((v) => !orderApi(v)) && o.net_bps >= LIVE.manual_min_net_bps && !(o.quality?.flags || []).includes('low_oi'))
    .map((o) => ({ at, key: o.key, c: o.c ?? String(o.key).split(':')[0], long: o.instruments[0], short: o.instruments[1], gap_bps: Math.round(o.gap_bps * 10) / 10, net_bps: Math.round(o.net_bps * 10) / 10,
      manual: pairOf(o).filter((v) => !orderApi(v)) }));
}

// Alerts stay off until the live paper book itself backs the manual pairs: at least manual_alert_min_n closed trades
// with a venue that has no order API, and a positive mean after costs. Until then the signals are only recorded.
export function manualGate(trades, orderApi) {
  const t = (trades || []).filter((x) => x.type === 'price_gap' && pairOf(x).some((v) => !orderApi(v)));
  const mean = t.length ? t.reduce((a, x) => a + (x.pnl_bps ?? 0), 0) / t.length : null;
  return { n: t.length, mean_bps: mean == null ? null : Math.round(mean * 10) / 10, need_n: LIVE.manual_alert_min_n, on: t.length >= LIVE.manual_alert_min_n && mean > 0 };
}

// which signals to alert: not alerted in the last manual_repeat_ms. Returns the fresh list and the updated sent map.
export function manualChange(sent, sigs, now = Date.now()) {
  const keep = Object.fromEntries(Object.entries(sent || {}).filter(([, t]) => now - t < LIVE.manual_repeat_ms));
  const fresh = sigs.filter((x) => !(x.key in keep));
  for (const x of fresh) keep[x.key] = now;
  return { fresh, sent: keep };
}

// compact record of the moment, so the live book can be replayed later
export const bboRows = (snap) => snap.quotes.map((x) => [x.venue, x.c, x.bid, x.ask, x.mark, x.f1h, x.age_s ?? null]);

// Manual signals (Variational has no order API): only new pairs, at most 5 lines, nothing when the set did not grow.
export function manualText(lg) {
  const f = lg?.manual_fresh || [];
  if (!f.length) return null;
  const leg = (x) => `${x.venue} ${x.side === 'long' ? '롱' : '숏'} ${x.px}`;
  const lines = f.slice(0, 5).map((x) => `${x.c}: ${leg(x.long)} / ${leg(x.short)} · 차 ${x.gap_bps}bp · 비용 뺀 ${x.net_bps}bp (수동: ${x.manual.join(',')})`);
  return `수동 신호 ${f.length}건 (주문 API 없는 거래소, 손으로만)\n${lines.join('\n')}${f.length > 5 ? `\n외 ${f.length - 5}건` : ''}`;
}
