// /venues/ multi-venue compare: fetch, normalize, gap math (owner 2026-09-29).
// Design and the measured API notes: docs/venues-2026-09-29/.
//
// Normalization on write, source value kept next to it:
//   funding_1h   hourly decimal
//     Hyperliquid  assetCtxs.funding                  as is (docs)
//     Extended     marketStats.fundingRate            as is (docs)
//     Lighter      funding-rates rate (lighter rows)  ÷8, an 8h figure (D2, cross-checked against HL rows)
//     Variational  listings.funding_rate              yearly decimal ÷ 8,760 (D1, confirmed 2026-10-08, see VARIATIONAL_FUNDING_DIVISOR)
//     Pacifica     info/prices funding                as is (past hourly epoch; earlier next_funding rows are estimates)
//     dYdX         perpetualMarkets nextFundingRate   as is (docs: funding is paid every hour; historicalFunding settles hourly)
//   oi_usd       one side, USD (D3)
//     Hyperliquid  openInterest (coins) × mark
//     Lighter      open_interest (coins) × mark
//     Extended     marketStats.openInterest ÷ 2 (D4: long + short summed, see EXTENDED_OI_SIDES)
//     Variational  long + short per listing (the top-level open_interest is exactly twice that sum)
//     Pacifica     open_interest (coins, docs say USD) × mark ÷ PACIFICA_OI_SIDES (see there)
//     dYdX         openInterest (coins, longs only: v4-chain x/subaccounts/lib/oimf.go) × oraclePrice
//
// No orders anywhere. Gaps are recorded for reading only; SWAN is not connected (D8).

import { variationalSpread, FEES_DOCS_CHECKED_ON } from './fees.mjs';
import fs from 'node:fs';
import { hlInfo } from './hl-info.mjs';
import { SIGN_FILE } from './lighter-sign.mjs';
import { venueReferral, REFERRAL_BENEFIT } from './referrals.mjs';
import { COMMERCIAL_MAIN } from './site-mode.mjs';
import { VENUE_COLOR } from './tokens.mjs'; // brand = the one venue colour set (lib/design-tokens.json venue.*)

// Shown venues come from venues.config.json (lib/venue-config.mjs, owner 2026-10-01). VENUE_INFO and the
// fetchers below keep every known venue (dYdX included) so a venue can come back by config alone.
import { ENABLED_VENUES, COLLECTED_VENUES } from './venue-config.mjs';
export const VENUES = ENABLED_VENUES; // shown (commercial_hold removed while the main commercial scope is on)
export { COLLECTED_VENUES }; // collected (collect-venues, freshness, deploy data check)

// kind: 'dex' | 'cex' (2026-10-08, docs/cex-readiness-2026-10-08/DESIGN.md): pages group venues by kind once both exist;
// fundingIntervalH: the venue's own settlement interval in hours (null = varies by market); stored funding is always per hour.
export const VENUE_INFO = {
  hyperliquid: {
    kind: 'dex', fundingIntervalH: 1,
    name: 'Hyperliquid', url: 'https://app.hyperliquid.xyz/trade',
    chain: 'Hyperliquid L1', chainSource: 'https://hyperliquid.gitbook.io/hyperliquid-docs',
    brand: VENUE_COLOR.hyperliquid, brandSource: 'https://hyperliquid.gitbook.io/hyperliquid-docs/brand-kit',
    takerBps: 4.5, makerBps: 1.5, feeNote: 'Base tier (under $5M 14-day volume). Lower with volume and HYPE staking.',
    feeSource: 'https://hyperliquid.gitbook.io/hyperliquid-docs/trading/fees',
    fundingNote: 'Hourly', orderApi: true, tvlSource: 'defillama:hyperliquid-bridge',
    referral: 'A referral code takes 4% off fees on your first $25M of volume.',
    // funding rail as the official docs state it (round 3 P11-10): the withdrawal line of the exchange-endpoint page ("$1 per
    // USDC withdrawal to Arbitrum", lib/fees.mjs TRANSFER). Read on FEES_DOCS_CHECKED_ON; the deposit page itself is not read here.
    deposit: { chains: ['Arbitrum'], assets: ['USDC'], source: 'https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/exchange-endpoint', checked_on: '2026-10-02', basis: 'withdrawal line of the API docs' },
  },
  lighter: {
    kind: 'dex', fundingIntervalH: 1,
    name: 'Lighter', url: 'https://app.lighter.xyz/',
    chain: 'Ethereum L2 (zk)', chainSource: 'https://docs.lighter.xyz/about-lighter/technical-architecture-lighter-core',
    brand: VENUE_COLOR.lighter, brandSource: 'https://lighter.xyz/brand-kit',
    takerBps: 0, makerBps: 0, feeNote: 'Standard account (300 ms taker delay). Premium: maker 0.004%, taker 0.028%. Plus: 0.005% both.',
    feeSource: 'https://docs.lighter.xyz/trading/trading-fees',
    fundingNote: 'Hourly', orderApi: true, tvlSource: 'defillama:lighter-bridge',
    referral: 'Referred users get their first week of Premium fees back, on up to $10M. Referrers earn 10 to 30%.',
  },
  extended: {
    kind: 'dex', fundingIntervalH: 1,
    name: 'Extended', url: 'https://app.extended.exchange/',
    chain: 'Starknet', chainSource: 'https://docs.extended.exchange/',
    brand: VENUE_COLOR.extended, brandSource: 'https://docs.extended.exchange/extended-resources/more/brand-kit',
    takerBps: 2.5, makerBps: 0, rwaTakerBps: 1.0, feeNote: 'Taker 0.025%, maker 0. RWA taker 0.010%.',
    feeSource: 'https://docs.extended.exchange/extended-resources/trading/trading-fees-and-rebates',
    fundingNote: 'Hourly', orderApi: true, tvlSource: 'defillama:extended-perps',
    referral: 'Referred users get 10% off fees on their first $50M.',
  },
  variational: {
    kind: 'dex', fundingIntervalH: null,
    name: 'Variational', url: 'https://omni.variational.io/',
    chain: 'Arbitrum', chainSource: 'https://docs.variational.io/omni/getting-started-with-omni',
    brand: VENUE_COLOR.variational, brandSource: 'https://docs.variational.io/more/media-kit',
    takerBps: 0, makerBps: 0, feeNote: 'No trading fee. The venue earns the spread. $0.10 per deposit or withdrawal.',
    feeSource: 'https://docs.variational.io/omni/trading/fees',
    fundingNote: 'Every 1h to 8h by market', orderApi: false, tvlSource: 'api',
    referral: 'Referrers earn 5% of referred spread in USDC.',
    // chain from the getting-started page (chainSource); the deposit asset is not stated in any page this repo cites (assets: null)
    deposit: { chains: ['Arbitrum'], assets: null, source: 'https://docs.variational.io/omni/getting-started-with-omni', checked_on: '2026-10-02', basis: 'getting-started page' },
  },
  pacifica: {
    kind: 'dex', fundingIntervalH: 1,
    name: 'Pacifica', url: 'https://app.pacifica.fi/',
    chain: 'Solana', chainSource: 'https://docs.pacifica.fi/trading-on-pacifica/deposits-and-withdrawals',
    brand: VENUE_COLOR.pacifica, brandSource: 'https://docs.pacifica.fi/other/brand-assets',
    takerBps: 4.0, makerBps: 1.5, feeNote: 'Tier 1 (under $5M 30-day volume). Lower with volume, down to 2.8 bp taker and 0 maker.',
    feeSource: 'https://docs.pacifica.fi/trading-on-pacifica/trading-fees',
    fundingNote: 'Hourly', orderApi: true, tvlSource: 'defillama:pacifica',
    referral: 'Referred users get a 5% points bonus; referrers get 10% of their points. No fee discount.',
    // the deposits-and-withdrawals page (chainSource): Solana, USDC ("$1 per USDC withdrawal (gas). Deposits: network gas only.", lib/fees.mjs TRANSFER)
    deposit: { chains: ['Solana'], assets: ['USDC'], source: 'https://docs.pacifica.fi/trading-on-pacifica/deposits-and-withdrawals', checked_on: '2026-10-02', basis: 'deposits and withdrawals page' },
  },
  dydx: {
    kind: 'dex', fundingIntervalH: 1,
    name: 'dYdX', url: 'https://dydx.trade/',
    chain: 'dYdX Chain', chainSource: 'https://docs.dydx.xyz/',
    brand: VENUE_COLOR.dydx, brandSource: 'https://dydx.exchange/brand',
    takerBps: 5.0, makerBps: 1.0, feeNote: 'Tier 1 (under $1M 30-day volume). Lower with volume and staked DYDX; maker rebates from $100M.',
    feeSource: 'https://docs.dydx.xyz/concepts/trading/rewards',
    fundingNote: 'Hourly', orderApi: true, tvlSource: 'defillama:dydx-v4',
    referral: 'Affiliate program: referrers earn a share of referred users\' fees.',
  },
};
export const FEES_CHECKED_ON = FEES_DOCS_CHECKED_ON;
// First centralised venue (COMPETITORS.md proposal 7, owner 2026-10-09; procedure docs/cex-readiness-2026-10-08/DESIGN.md).
// Public REST v5, no key. Terms: market data for personal, non-commercial use → venues.config.json commercial_hold.
VENUE_INFO.bybit = {
  kind: 'cex', fundingIntervalH: 8,
  name: 'Bybit', url: 'https://www.bybit.com/trade/usdt/BTCUSDT',
  chain: 'Centralised', chainSource: 'https://www.bybit.com/en/help-center/article/Introduction-to-USDT-Perpetual-Contract',
  brand: VENUE_COLOR.bybit, brandSource: 'https://www.bybit.com/en/brand-guidelines',
  takerBps: 5.5, makerBps: 2.0, feeNote: 'Non-VIP derivatives rate (taker 0.055%, maker 0.02%). VIP tiers by 30-day volume and assets lower it.',
  feeSource: 'https://www.bybit.com/en/help-center/article/Trading-Fee-Structure',
  fundingNote: 'Every 8h (1h to 4h on some markets)', orderApi: true, tvlSource: null,
  referral: null,
}; // one date for the fee constants here and in lib/fees.mjs
// Backpack (owner 2026-11-17, after the US CFTC designation of its exchange and clearing house, reported 2026-11-16).
// Public REST v1, no key. USDC-margined perps, hourly funding. Terms page not read (404 on 2026-11-17) →
// venues.config.json commercial_hold, same as Bybit.
VENUE_INFO.backpack = {
  kind: 'cex', fundingIntervalH: 1,
  name: 'Backpack', url: 'https://backpack.exchange/trade/BTC_USDC_PERP',
  chain: 'Centralised', chainSource: 'https://docs.backpack.exchange/',
  brand: VENUE_COLOR.backpack, brandSource: 'self-made letter mark (assets/icons/SOURCES.md)',
  takerBps: 5.0, makerBps: 2.0, feeNote: 'Tier 1 futures rate (taker 0.05%, maker 0.02%). Lower with 30-day volume, staked BP or assets held (VIP).',
  feeSource: 'https://support.backpack.exchange/exchange/trading-fees',
  fundingNote: 'Hourly', orderApi: true, tvlSource: null,
  referral: null,
};

// Referral links live in lib/referrals.mjs `venues` (owner 2026-10-02). venueLink() is what every page
// gets: the referral URL when one is set and the main commercial scope is on, else the official URL.
// Referral earnings never feed any number, rank or sort order (methodology #money).
export function tradeLink(venue) {
  return venueReferral(venue) || null;
}
// One market's page on the venue, by the venue's own symbol (owner 2026-10-08 [4/6], funding gap pair
// panel). Paths checked in a browser on 2026-10-08: Hyperliquid /trade/<coin> (HIP-3 "dex:COIN" too),
// Lighter /trade/<symbol>, Extended /trade/<BASE-USD> (/perp/ redirects there), Pacifica
// /trade/<symbol>, Variational /perpetual/<ticker>.
// Referral: Lighter reads ?referral= on any page (stored as its referralCode), so the referral query
// rides on the market URL. Hyperliquid takes a code only on /join/<code> (a route with no market in
// it), so its market link stays plain and the join link comes back separately as `join_url`.
const MARKET_PATH = {
  hyperliquid: (s) => `https://app.hyperliquid.xyz/trade/${encodeURIComponent(s).replace(/%3A/gi, ':')}`,
  lighter: (s) => `https://app.lighter.xyz/trade/${encodeURIComponent(s)}`,
  extended: (s) => `https://app.extended.exchange/trade/${encodeURIComponent(s)}`,
  pacifica: (s) => `https://app.pacifica.fi/trade/${encodeURIComponent(s)}`,
  variational: (s) => `https://omni.variational.io/perpetual/${encodeURIComponent(s)}`,
  // Bybit linear perps: the venue symbol already ends in USDT; a bare canonical gets USDT (p12 2026-10-15: every
  // Bybit link opened BTCUSDT before this entry existed)
  bybit: (s) => `https://www.bybit.com/trade/usdt/${encodeURIComponent(/USDT$/i.test(s) ? s.toUpperCase() : s.toUpperCase() + 'USDT')}`,
  // Backpack: the venue symbol is BTC_USDC_PERP; a bare canonical gets _USDC_PERP
  backpack: (s) => `https://backpack.exchange/trade/${encodeURIComponent(/_PERP$/i.test(s) ? s.toUpperCase() : s.toUpperCase() + '_USDC_PERP')}`,
};
const REFERRAL_IN_MARKET_URL = ['lighter'];
export function marketLink(venue, symbol) {
  const i = VENUE_INFO[venue], path = MARKET_PATH[venue];
  if (!i) return null;
  const base = venueLink(venue);
  if (!path || !symbol) return { ...base, market: false };
  const url = new URL(path(String(symbol)));
  const ref = venueReferral(venue);
  if (ref && REFERRAL_IN_MARKET_URL.includes(venue)) {
    for (const [k, v] of new URL(ref).searchParams) url.searchParams.set(k, v);
    return { ...base, url: url.toString(), market: true };
  }
  return { ...base, url: url.toString(), referral: false, market: true, join_url: ref || null, join_benefit: ref ? base.benefit : null };
}

// DefiLlama-sourced TVL stays out of the commercial main scope (owner 2026-10-02): DefiLlama's free API
// is fine for the non-commercial site, but its terms are not cleared for commercial reuse
// (docs/commercial-2026-10-02/TERMS.md). Venue-API TVL (Variational) passes. More pages are unaffected.
export function publicTvl(usd, source) {
  if (COMMERCIAL_MAIN && String(source || '').startsWith('defillama:')) return { tvl_usd: null, tvl_source: 'held' };
  return { tvl_usd: usd ?? null, tvl_source: source ?? null };
}
export function venueLink(venue) {
  const i = VENUE_INFO[venue];
  if (!i) return null;
  const ref = venueReferral(venue);
  const b = ref ? REFERRAL_BENEFIT[venue] : null;
  return { name: i.name, url: ref || i.url, referral: !!ref, benefit: b ? b.text : null, benefit_source: b ? b.source : null };
}
// chain, brand color and logo (assets/venues/<id>.svg) per venue: sources and contrast in
// docs/venues-2026-09-29/BRAND.md. The brand color is an accent only (stripe, logo chip, chart
// line, tab underline); every one passes WCAG AA (4.5:1) on the site background.

// D1 (confirmed 2026-10-08 19:16 UTC): listings.funding_rate is a yearly decimal. The Omni app's BTC page showed
// "8hr Funding 0.005%" while the API gave 0.054802 at the same minute: 0.054802 ÷ 8,760 × 8 = 0.0050%. Across 7 days
// of hourly rows the median of raw ÷ the other venues' hourly median is 8,760 on most symbols (both sit on the
// 0.00125%/h base rate). Hourly figure = raw ÷ 8,760. Markets on a 4h or 8h interval pay at the end of the interval,
// so for them the hourly figure is the average (the gap rows carry the lumpy_settlement flag).
// null would store the raw value only and keep Variational out of the funding math.
export const VARIATIONAL_FUNDING_DIVISOR = 8760;
// D4: Extended marketStats.openInterest counts long and short together. The API docs say only
// "Open interest in collateral asset"; DefiLlama's Extended adapter halves it with the comment
// "sums long and short", and the raw sum is 1.98x DefiLlama's figure (measured 2026-09-29).
export const EXTENDED_OI_SIDES = 2;
// Pacifica info/prices open_interest: the docs call it "in USD", but it is a coin amount (BTC 523.8
// at an $83.9K mark; read as USD it would be $524 against $366M of 24h volume). Sides: see
// docs/venues-expansion-2026-10-01/PACIFICA.md (measured trades vs open interest, 2026-10-01).
export const PACIFICA_OI_SIDES = 2;
// Pacifica volume_24h counts both legs of every fill (taker + maker), like its klines: halved so it
// reads like the others (one side). Same measurement file.
export const PACIFICA_VOL_SIDES = 2;
export function bybitOneSide(t) {
  const singleValue = num(t.singleOpenInterestValue), singleSize = num(t.singleOpenInterest);
  const rawValue = num(t.openInterestValue), rawSize = num(t.openInterest);
  return {
    oi_usd: singleValue ?? (rawValue == null ? null : rawValue / 2),
    oi_base: singleSize ?? (rawSize == null ? null : rawSize / 2),
    oi_raw: rawValue,
    oi_field: singleValue != null ? 'singleOpenInterestValue/usd' : 'openInterestValue/usd÷2',
  };
}
// Lighter `fundings` history gives an unsigned rate plus direction 'long' | 'short' whose sign
// meaning is not documented. No Lighter history backfill until scripts/check-lighter-funding-sign.mjs
// --write matches it against 24 hours of the live funding-rates snapshots (already cross-checked
// against Hyperliquid) and records the confirmed rule in SIGN_FILE (lib/lighter-sign.mjs):
//   { rule: 'long_is_positive' | 'long_is_negative', shift_h: 0 | 1, ... }
// shift_h 1 = a history stamp T matches the live snapshot of hour T - 1h, so it is stored there.
export function lighterHistorySign() {
  try {
    const r = JSON.parse(fs.readFileSync(SIGN_FILE, 'utf8'));
    return (r.rule === 'long_is_positive' || r.rule === 'long_is_negative') && (r.shift_h === 0 || r.shift_h === 1) ? r : null;
  } catch { return null; }
}

const LIGHTER = 'https://mainnet.zklighter.elliot.ai/api/v1';
const EXTENDED = 'https://api.starknet.extended.exchange/api/v1';
const VARIATIONAL = 'https://omni-client-api.prod.ap-northeast-1.variational.io';
const PACIFICA = 'https://api.pacifica.fi/api/v1';
const DYDX = 'https://indexer.dydx.trade/v4';
const BACKPACK = 'https://api.backpack.exchange/api/v1';
const LLAMA = 'https://api.llama.fi';

const num = (v) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);

async function getJSON(url, { timeoutMs = 20_000 } = {}) {
  const res = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'swan-venues/1' }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`${url} ${res.status}`);
  return res.json();
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- symbols ----------

// Venue symbol → { canonical, multiplier, session }. null = leave out of the compare
// (spot-style listings, names that are not a plain asset).
export function canonicalize(venue, symbol) {
  let s = String(symbol || '').trim();
  let session = null;
  if (venue === 'extended') {
    s = s.replace(/-USD$/, '');
    if (/SPOT/.test(s)) return null;
    const m = s.match(/^(.*)_(24_5)$/);
    if (m) { s = m[1]; session = m[2]; }
  }
  if (venue === 'dydx') s = s.replace(/-USD$/, '');
  if (venue === 'paradex') { if (!/-USD-PERP$/.test(s)) return null; s = s.replace(/-USD-PERP$/, ''); } // perps only (options and spot left out)
  if (venue === 'bybit') { if (!/USDT$/.test(s)) return null; s = s.replace(/USDT$/, ''); } // USDT linear perps only (USDC PERP and dated futures left out)
  if (venue === 'backpack') { if (!/_USDC_PERP$/.test(s)) return null; s = s.replace(/_USDC_PERP$/, ''); } // CRCL.US style stock perps fail the name check below
  if (venue === 'hyperliquid' && s.includes(':')) return null; // HIP-3 (after the first release, D9)
  if (s.includes('/') || s.includes('_')) return null;       // spot pairs, RE_ETH style listings
  let multiplier = 1;
  const k = s.match(/^k([A-Z0-9]{2,})$/);
  const z = s.match(/^(1000+)([A-Z][A-Z0-9]*)$/);
  if (k) { s = k[1]; multiplier = 1000; }
  else if (z) { s = z[2]; multiplier = Number(z[1]); }
  if (!/^[A-Z0-9]{1,15}$/.test(s)) return null;
  return { canonical: s, multiplier, session };
}

// ---------- fetchers (one row per venue market) ----------

function row(venue, symbol, fields) {
  const c = canonicalize(venue, symbol);
  const mult = c?.multiplier ?? 1;
  const per = (v) => (v == null ? null : v / mult);
  return {
    venue, venue_symbol: symbol, canonical: c?.canonical ?? null, multiplier: mult,
    ...fields,
    mark_px: per(fields.mark_px), index_px: per(fields.index_px),
    bid_px: per(fields.bid_px), ask_px: per(fields.ask_px),
    oi_base: fields.oi_base == null ? null : fields.oi_base * mult,
  };
}

const spreadBps = (bid, ask) => (bid > 0 && ask > 0 && ask >= bid ? ((ask - bid) / ((ask + bid) / 2)) * 1e4 : null);

// maxWaitMs: the hourly collector passes a longer wait than web's 4 s (2026-10-30: at :05 the shared budget was often
// full for more than 4 s, the call gave up after 0-4 ms and the hour had no Hyperliquid rows at all)
export async function fetchHyperliquid({ cls = 'collector', maxWaitMs } = {}) {
  const [meta, ctxs] = await hlInfo({ type: 'metaAndAssetCtxs' }, { cls, maxWaitMs });
  const markets = [];
  meta.universe.forEach((u, i) => {
    if (u.isDelisted) return;
    const c = ctxs[i] || {};
    const mark = num(c.markPx), oi = num(c.openInterest), f = num(c.funding);
    markets.push(row('hyperliquid', u.name, {
      max_leverage: num(u.maxLeverage), category: null,
      mark_px: mark, index_px: num(c.oraclePx), funding_1h: f, funding_raw: f, funding_field: 'funding/1h',
      funding_interval_s: 3600, oi_base: oi, oi_usd: oi != null && mark != null ? oi * mark : null,
      oi_raw: oi, oi_field: 'openInterest/coins', vol24_usd: num(c.dayNtlVlm),
      bid_px: null, ask_px: null, spread_bps: null, spread_source: null,
    }));
  });
  return {
    markets,
    platform: {
      vol24_usd: sum(markets, 'vol24_usd'), oi_usd: sum(markets, 'oi_usd'), oi_raw: null,
      oi_field: 'sum openInterest×mark', markets_n: markets.length,
    },
  };
}

export async function fetchLighter() {
  const [det, fr, stats] = await Promise.all([
    getJSON(`${LIGHTER}/orderBookDetails`),
    getJSON(`${LIGHTER}/funding-rates`),
    getJSON(`${LIGHTER}/exchangeStats`),
  ]);
  const rate = new Map();
  for (const r of fr.funding_rates || []) if (r.exchange === 'lighter') rate.set(r.market_id, num(r.rate));
  const markets = [];
  for (const m of det.order_book_details || []) {
    if (m.market_type && m.market_type !== 'perp') continue;
    if (m.status && m.status !== 'active') continue;
    const mark = num(m.mark_price), oi = num(m.open_interest), raw = rate.get(m.market_id) ?? null;
    const imf = num(m.min_initial_margin_fraction); // 1/10000 of notional: 200 = 2% = 50x
    markets.push(row('lighter', m.symbol, {
      market_id: m.market_id, max_leverage: imf > 0 ? Math.round(10000 / imf * 10) / 10 : null, category: null,
      mark_px: mark, index_px: num(m.index_price),
      funding_1h: raw == null ? null : raw / 8, funding_raw: raw, funding_field: 'funding-rates/8h',
      funding_interval_s: 3600, oi_base: oi, oi_usd: oi != null && mark != null ? oi * mark : null,
      oi_raw: oi, oi_field: 'open_interest/coins', vol24_usd: num(m.daily_quote_token_volume),
      bid_px: null, ask_px: null, spread_bps: null, spread_source: null,
    }));
  }
  return {
    markets,
    platform: {
      vol24_usd: num(stats.daily_usd_volume) ?? sum(markets, 'vol24_usd'), oi_usd: sum(markets, 'oi_usd'),
      oi_raw: null, oi_field: 'sum open_interest×mark', markets_n: markets.length,
    },
  };
}

export async function fetchExtended() {
  const d = await getJSON(`${EXTENDED}/info/markets`);
  const markets = [];
  for (const m of d.data || []) {
    if (!m.active || m.status !== 'ACTIVE' || m.type !== 'PERPETUAL') continue;
    const s = m.marketStats || {};
    const oiRaw = num(s.openInterest), oiBaseRaw = num(s.openInterestBase);
    const bid = num(s.bidPrice), ask = num(s.askPrice), f = num(s.fundingRate);
    const r = row('extended', m.name, {
      category: [m.category, m.subCategory].filter(Boolean).join('/') || null,
      max_leverage: num(m.tradingConfig?.maxLeverage),
      mark_px: num(s.markPrice), index_px: num(s.indexPrice),
      funding_1h: f, funding_raw: f, funding_field: 'fundingRate/1h', funding_interval_s: 3600,
      oi_base: oiBaseRaw == null ? null : oiBaseRaw / EXTENDED_OI_SIDES,
      oi_usd: oiRaw == null ? null : oiRaw / EXTENDED_OI_SIDES,
      oi_raw: oiRaw, oi_field: `openInterest/usd÷${EXTENDED_OI_SIDES}`, vol24_usd: num(s.dailyVolume),
      bid_px: bid, ask_px: ask, spread_bps: spreadBps(bid, ask), spread_source: 'book',
    });
    r.oi_base = oiBaseRaw == null ? null : (oiBaseRaw / EXTENDED_OI_SIDES) * r.multiplier;
    markets.push(r);
  }
  return {
    markets,
    platform: {
      vol24_usd: sum(markets, 'vol24_usd'), oi_usd: sum(markets, 'oi_usd'), oi_raw: sum(markets, 'oi_raw'),
      oi_field: `sum openInterest÷${EXTENDED_OI_SIDES}`, markets_n: markets.length,
    },
  };
}

export async function fetchVariational() {
  const d = await getJSON(`${VARIATIONAL}/metadata/stats`);
  const markets = [];
  for (const l of d.listings || []) {
    const lo = num(l.open_interest?.long_open_interest), so = num(l.open_interest?.short_open_interest);
    const mark = num(l.mark_price), raw = num(l.funding_rate);
    const q = l.quotes?.size_1k || l.quotes?.base || {};
    const bid = num(q.bid), ask = num(q.ask);
    const oiUsd = lo != null && so != null ? lo + so : null;
    markets.push(row('variational', l.ticker, {
      max_leverage: null, category: null, // not in the public stats API or the docs
      venue_name: l.name || null,         // full listing name, for the asset table's second pass (not stored per hour)
      mark_px: mark, index_px: null,
      funding_1h: raw == null || VARIATIONAL_FUNDING_DIVISOR == null ? null : raw / VARIATIONAL_FUNDING_DIVISOR,
      funding_raw: raw, funding_field: 'funding_rate', funding_interval_s: num(l.funding_interval_s),
      oi_base: oiUsd != null && mark ? oiUsd / mark : null, oi_usd: oiUsd,
      oi_raw: oiUsd, oi_field: 'long+short/usd', vol24_usd: num(l.volume_24h),
      bid_px: bid, ask_px: ask, spread_bps: spreadBps(bid, ask), spread_source: 'quote_1k',
    }));
  }
  const top = num(d.open_interest);
  return {
    markets,
    spread_estimate: variationalSpread(d), // /venues/fees/ (lib/fees.mjs), not stored per hour
    platform: {
      vol24_usd: num(d.total_volume_24h) ?? sum(markets, 'vol24_usd'), oi_usd: sum(markets, 'oi_usd'),
      oi_raw: top, oi_field: 'sum listing long+short (top-level open_interest is 2x)',
      markets_n: num(d.num_markets) ?? markets.length,
      tvl_usd: num(d.tvl), tvl_source: 'api',
    },
  };
}

// Pacifica: one call for every market (info/prices), max leverage from info (same call budget:
// 100 credits a minute for an unidentified IP, these two cost a few). No bid/ask in prices: book
// tops come from pacificaSpread() for the busiest markets (collect-venues).
export async function fetchPacifica() {
  const [prices, info] = await Promise.all([getJSON(`${PACIFICA}/info/prices`), getJSON(`${PACIFICA}/info`)]);
  const meta = new Map((info.data || []).map((m) => [m.symbol, m]));
  const markets = [];
  for (const p of prices.data || []) {
    const m = meta.get(p.symbol) || {};
    if (m.instrument_type && m.instrument_type !== 'perpetual') continue;
    const mark = num(p.mark), oiRaw = num(p.open_interest), f = num(p.funding), vol = num(p.volume_24h);
    const oi = oiRaw == null ? null : oiRaw / PACIFICA_OI_SIDES;
    markets.push(row('pacifica', p.symbol, {
      max_leverage: num(m.max_leverage), category: null,
      mark_px: mark, index_px: num(p.oracle),
      funding_1h: f, funding_raw: f, funding_field: 'funding/1h', funding_interval_s: 3600,
      oi_base: oi, oi_usd: oi != null && mark != null ? oi * mark : null,
      oi_raw: oiRaw, oi_field: `open_interest/coins÷${PACIFICA_OI_SIDES}`,
      vol24_usd: vol == null ? null : vol / PACIFICA_VOL_SIDES,
      bid_px: null, ask_px: null, spread_bps: null, spread_source: null,
    }));
  }
  return {
    markets,
    platform: {
      vol24_usd: sum(markets, 'vol24_usd'), oi_usd: sum(markets, 'oi_usd'), oi_raw: null,
      oi_field: `sum open_interest×mark÷${PACIFICA_OI_SIDES} (volume_24h÷${PACIFICA_VOL_SIDES})`, markets_n: markets.length,
    },
  };
}

// Bybit v5 public REST (no key): every USDT linear perpetual in two calls. fundingRate is per the market's own interval
// (instruments-info fundingInterval, minutes: 480 for most, 60 to 240 on some) → ÷ hours for the stored hourly rate.
// singleOpenInterestValue is one side; legacy openInterestValue counts both sides. turnover24h counts each trade once. bid1/ask1 give the
// top-of-book spread without a book call. Dated futures (BTCUSDT-09OCT26) and USDC PERP markets are skipped.
const BYBIT = 'https://api.bybit.com/v5/market';
export async function fetchBybit() {
  const [tk, ins] = await Promise.all([
    getJSON(`${BYBIT}/tickers?category=linear`),
    getJSON(`${BYBIT}/instruments-info?category=linear&limit=1000`),
  ]);
  if (tk.retCode !== 0 || ins.retCode !== 0) throw new Error(`bybit retCode ${tk.retCode}/${ins.retCode}`);
  const meta = new Map((ins.result?.list || []).map((m) => [m.symbol, m]));
  const markets = [];
  for (const t of tk.result?.list || []) {
    const m = meta.get(t.symbol);
    if (!m || m.contractType !== 'LinearPerpetual' || m.status !== 'Trading' || m.quoteCoin !== 'USDT') continue;
    const mark = num(t.markPrice), raw = num(t.fundingRate), intervalMin = num(m.fundingInterval) || 480;
    const bid = num(t.bid1Price), ask = num(t.ask1Price);
    markets.push(row('bybit', t.symbol, {
      max_leverage: num(m.leverageFilter?.maxLeverage), category: null,
      mark_px: mark, index_px: num(t.indexPrice),
      funding_1h: raw == null ? null : raw / (intervalMin / 60), funding_raw: raw, funding_field: `fundingRate/${intervalMin / 60}h`,
      funding_interval_s: intervalMin * 60, ...bybitOneSide(t), vol24_usd: num(t.turnover24h),
      bid_px: bid, ask_px: ask, spread_bps: spreadBps(bid, ask), spread_source: spreadBps(bid, ask) == null ? null : 'book',   // bid1/ask1 = the book top
    }));
  }
  return {
    markets,
    platform: {
      vol24_usd: sum(markets, 'vol24_usd'), oi_usd: sum(markets, 'oi_usd'), oi_raw: null,
      oi_field: 'sum single-side OI', markets_n: markets.length,
    },
  };
}

// Backpack v1 public REST (no key): markets + markPrices + openInterest + tickers, four calls for every market.
// fundingRate is per the market's own interval (fundingInterval ms, 1h on every perp on 2026-11-17).
// openInterest is a coin amount, read as one side (OI × mark): not checked against trades yet.
// quoteVolume is USD notional, counted once per trade. Max leverage = 1 / imfFunction.base (the floor of the
// initial margin; it rises with position size). No bid/ask in tickers: book tops from backpackSpread()
// for the busiest markets and the gap legs (collect-venues).
export async function fetchBackpack() {
  const [mk, mp, oi, tk] = await Promise.all(['markets', 'markPrices', 'openInterest', 'tickers'].map((x) => getJSON(`${BACKPACK}/${x}`)));
  const px = new Map((mp || []).map((r) => [r.symbol, r]));
  const ois = new Map((oi || []).map((r) => [r.symbol, r]));
  const tks = new Map((tk || []).map((r) => [r.symbol, r]));
  const markets = [];
  for (const m of mk || []) {
    if (m.marketType !== 'PERP' || m.orderBookState !== 'Open' || m.visible === false) continue;
    const p = px.get(m.symbol) || {}, t = tks.get(m.symbol) || {};
    const mark = num(p.markPrice), raw = num(p.fundingRate), intervalS = (num(m.fundingInterval) || 3_600_000) / 1000;
    const oiBase = num(ois.get(m.symbol)?.openInterest), imf = num(m.imfFunction?.base);
    markets.push(row('backpack', m.symbol, {
      max_leverage: imf ? Math.round(1 / imf) : null, category: null,
      mark_px: mark, index_px: num(p.indexPrice),
      funding_1h: raw == null ? null : raw / (intervalS / 3600), funding_raw: raw, funding_field: `fundingRate/${intervalS / 3600}h`,
      funding_interval_s: intervalS,
      oi_base: oiBase, oi_usd: oiBase != null && mark != null ? oiBase * mark : null,
      oi_raw: oiBase, oi_field: 'openInterest/coins',
      vol24_usd: num(t.quoteVolume),
      bid_px: null, ask_px: null, spread_bps: null, spread_source: null,
    }));
  }
  return {
    markets,
    platform: {
      vol24_usd: sum(markets, 'vol24_usd'), oi_usd: sum(markets, 'oi_usd'), oi_raw: null,
      oi_field: 'sum openInterest×mark (quoteVolume)', markets_n: markets.length,
    },
  };
}

// dYdX v4 indexer: every market in one call (100 requests / 10 s per IP). No mark price in the
// indexer: the oracle price is the mark. Max leverage = 1 / base initial margin fraction (it rises
// with open interest above each market's lower cap). Book tops: dydxSpread() for the busiest markets.
export async function fetchDydx() {
  const d = await getJSON(`${DYDX}/perpetualMarkets`);
  const markets = [];
  for (const m of Object.values(d.markets || {})) {
    if (m.status !== 'ACTIVE') continue;
    const px = num(m.oraclePrice), oi = num(m.openInterest), f = num(m.nextFundingRate), imf = num(m.initialMarginFraction);
    markets.push(row('dydx', m.ticker, {
      max_leverage: imf > 0 ? Math.round(10 / imf) / 10 : null, category: m.marketType === 'ISOLATED' ? 'isolated' : null,
      mark_px: px, index_px: px,
      funding_1h: f, funding_raw: f, funding_field: 'nextFundingRate/1h', funding_interval_s: 3600,
      oi_base: oi, oi_usd: oi != null && px != null ? oi * px : null,
      oi_raw: oi, oi_field: 'openInterest/coins (longs)', vol24_usd: num(m.volume24H),
      bid_px: null, ask_px: null, spread_bps: null, spread_source: null,
    }));
  }
  return {
    markets,
    platform: {
      vol24_usd: sum(markets, 'vol24_usd'), oi_usd: sum(markets, 'oi_usd'), oi_raw: null,
      oi_field: 'sum openInterest×oraclePrice', markets_n: markets.length,
    },
  };
}

export async function dydxSpread(ticker) {
  const b = await getJSON(`${DYDX}/orderbooks/perpetualMarket/${encodeURIComponent(ticker)}`);
  const bid = num(b.bids?.[0]?.price), ask = num(b.asks?.[0]?.price);
  return { bid, ask, bps: spreadBps(bid, ask) };
}

export async function fetchLlamaTvl(slug) {
  const v = await getJSON(`${LLAMA}/tvl/${slug}`, { timeoutMs: 15_000 });
  return num(v);
}

function sum(rows, k) {
  let s = 0, n = 0;
  for (const r of rows) if (r[k] != null) { s += r[k]; n++; }
  return n ? s : null;
}

// ---------- spreads for the gap candidates (book top) ----------

export async function hlSpread(coin, { cls = 'collector' } = {}) {
  const b = await hlInfo({ type: 'l2Book', coin }, { cls });
  const bid = num(b.levels?.[0]?.[0]?.px), ask = num(b.levels?.[1]?.[0]?.px);
  return { bid, ask, bps: spreadBps(bid, ask) };
}

export async function lighterSpread(marketId) {
  const b = await getJSON(`${LIGHTER}/orderBookOrders?market_id=${marketId}&limit=1`);
  const bid = num(b.bids?.[0]?.price), ask = num(b.asks?.[0]?.price);
  return { bid, ask, bps: spreadBps(bid, ask) };
}

// Backpack depth: bids ascending (best bid last), asks ascending (best ask first)
export async function backpackSpread(symbol) {
  const b = await getJSON(`${BACKPACK}/depth?symbol=${encodeURIComponent(symbol)}`);
  const bid = num(b.bids?.[b.bids.length - 1]?.[0]), ask = num(b.asks?.[0]?.[0]);
  return { bid, ask, bps: spreadBps(bid, ask) };
}

export async function pacificaSpread(symbol) {
  const b = await getJSON(`${PACIFICA}/book?symbol=${encodeURIComponent(symbol)}`);
  const bid = num(b.data?.l?.[0]?.[0]?.p), ask = num(b.data?.l?.[1]?.[0]?.p);
  return { bid, ask, bps: spreadBps(bid, ask) };
}

// ---------- symbol check + gaps ----------

export const PX_TOLERANCE = 0.03; // a mark more than 3% from the others = probably a different asset
export const MIN_GAP_OI_USD = 1e6;

// Ranking and default filters for the gap list (owner 2026-09-29).
export const WINDOW_H = 168;          // 7 days of hourly funding
export const MIN_WINDOW_HOURS = 160;  // hours with both legs known before a 7-day figure is shown; fewer = "collecting"
export const MAX_SPREAD_BPS = 20;     // default filter: both legs' spread together

// Groups rows by canonical and marks rows whose mark disagrees with the rest.
// With only two venues that disagree, both are marked (no way to tell which is right).
export function groupByCanonical(markets) {
  const g = new Map();
  for (const r of markets) {
    if (!r.canonical || r.mark_px == null) continue;
    if (!g.has(r.canonical)) g.set(r.canonical, []);
    g.get(r.canonical).push(r);
  }
  for (const rows of g.values()) {
    const marks = rows.map((r) => r.mark_px).sort((a, b) => a - b);
    const mid = marks[Math.floor(marks.length / 2)];
    const med = marks.length % 2 ? mid : (marks[marks.length / 2 - 1] + marks[marks.length / 2]) / 2;
    for (const r of rows) {
      const off = Math.abs(r.mark_px / med - 1) > PX_TOLERANCE;
      r.px_mismatch = rows.length === 2 ? Math.abs(rows[0].mark_px / rows[1].mark_px - 1) > PX_TOLERANCE : off;
    }
  }
  return g;
}

export function takerBps(r) {
  const v = VENUE_INFO[r.venue];
  if (r.venue === 'extended' && r.category && /rwa|tradfi|forex|commodit|equit|index/i.test(r.category) && v.rwaTakerBps != null) return v.rwaTakerBps;
  return v.takerBps;
}

// Every pair of venues listing the same asset with a known hourly funding on both sides.
// Long the lower funding, short the higher. Cost = taker fee on both legs for open and close,
// plus one full spread per leg (half on the way in, half on the way out). Variational's
// spread is its public 1k RFQ quote (estimate, D6).
export function computeGaps(groups) {
  const out = [];
  for (const [canonical, rows] of groups) {
    const ok = rows.filter((r) => r.funding_1h != null);
    for (let i = 0; i < ok.length; i++) {
      for (let j = i + 1; j < ok.length; j++) {
        let [lo, hi] = ok[i].funding_1h <= ok[j].funding_1h ? [ok[i], ok[j]] : [ok[j], ok[i]];
        const gap = hi.funding_1h - lo.funding_1h;
        const flags = [];
        if ([lo, hi].some(r => r.venue === 'pacifica' && r.funding_field === 'next_funding/1h')) flags.push('estimated_funding');
        if (lo.px_mismatch || hi.px_mismatch) flags.push('px_mismatch');
        if ((lo.funding_interval_s || 3600) > 3600 || (hi.funding_interval_s || 3600) > 3600) flags.push('lumpy_settlement');
        const oiMin = Math.min(lo.oi_usd ?? 0, hi.oi_usd ?? 0);
        if (oiMin < MIN_GAP_OI_USD) flags.push('low_oi');
        if (lo.session || hi.session) flags.push('session_hours');
        const fee = 2 * (takerBps(lo) + takerBps(hi));
        const spread = lo.spread_bps != null && hi.spread_bps != null ? lo.spread_bps + hi.spread_bps : null;
        if (spread == null) flags.push('spread_unknown');
        if (lo.spread_source === 'quote_1k' || hi.spread_source === 'quote_1k') flags.push('spread_est');
        const cost = spread == null ? null : fee + spread;
        out.push({
          canonical, long_venue: lo.venue, short_venue: hi.venue,
          f_long_1h: lo.funding_1h, f_short_1h: hi.funding_1h, gap_1h: gap,
          px_gap_bps: ((hi.mark_px - lo.mark_px) / ((hi.mark_px + lo.mark_px) / 2)) * 1e4,
          oi_min_usd: oiMin, fee_bps: fee, spread_bps: spread, cost_bps: cost,
          breakeven_h: cost != null && gap > 0 ? cost / (gap * 1e4) : null,
          executable: VENUE_INFO[lo.venue].orderApi && VENUE_INFO[hi.venue].orderApi,
          flags,
        });
      }
    }
  }
  return out;
}

// Settled funding (2026-11-18 audit): the hourly snapshot stores each venue's live rate for the hour in progress, which on
// Bybit is a running estimate that moves until settlement. INIT on 2026-11-18 06:00: 168 stored Bybit hours summed -29.8%,
// the 168 settlements Bybit actually paid summed -23.0%, so the scanner showed +1,509 bp of 7-day net where the settled
// record gives +829 bp (gross 866 bp; Bybit and Hyperliquid official histories summed by hand: 856 bp, the hour boundary apart). The collector now overwrites past hours of the ranked pairs' Bybit and Hyperliquid legs with
// what the venue settled (funding_field 'settled:…'), under the convention the history backfill already uses: a payment
// settled at T sits in hour slot T and covers the interval that ends at T. A payment on a 4h or 8h interval is spread
// evenly over the hours of its interval, so the hourly figure stays the interval average (as funding_1h is defined).
// list = Bybit /v5/market/funding/history rows ({ fundingRateTimestamp, fundingRate }, any order). intervalMin = the
// market's current fundingInterval, used only when a settlement has no neighbour to measure its own interval from.
export const SETTLED_PREFIX = 'settled:';
export function bybitSettledRows(list, { symbol, canonical, intervalMin = 480, since = 0 }) {
  const pts = (list || []).map((x) => ({ t: Number(x.fundingRateTimestamp), r: Number(x.fundingRate) }))
    .filter((x) => Number.isFinite(x.t) && Number.isFinite(x.r)).sort((a, b) => a.t - b.t);
  const out = [];
  for (let i = 0; i < pts.length; i++) {
    const hourMs = 36e5, t = Math.floor(pts[i].t / hourMs) * hourMs;
    const prev = i > 0 ? Math.floor(pts[i - 1].t / hourMs) * hourMs : null;
    const ivH = prev != null && t > prev ? Math.round((t - prev) / hourMs) : Math.max(1, Math.round(intervalMin / 60));
    if (ivH < 1 || ivH > 8) continue;   // a gap in the venue's own record: skip rather than smear one payment over it
    for (let k = 0; k < ivH; k++) {
      const slot = t - k * hourMs;
      if (slot <= since) break;
      out.push({ venue: 'bybit', venue_symbol: symbol, canonical, ts: new Date(slot), funding_1h: pts[i].r / ivH,
        funding_raw: pts[i].r, funding_field: `${SETTLED_PREFIX}fundingRate/${ivH}h`, funding_interval_s: ivH * 3600 });
    }
  }
  return out;
}
export function hlSettledRows(hist, { symbol, canonical, since = 0 }) {
  return (hist || []).map((f) => ({ t: Math.floor(Number(f.time) / 36e5) * 36e5, r: Number(f.fundingRate) }))
    .filter((x) => Number.isFinite(x.t) && Number.isFinite(x.r) && x.t > since)
    .map((x) => ({ venue: 'hyperliquid', venue_symbol: symbol, canonical, ts: new Date(x.t), funding_1h: x.r, funding_raw: x.r,
      funding_field: `${SETTLED_PREFIX}funding/1h`, funding_interval_s: 3600 }));
}
// venues whose 7-day figure is rebuilt from settled records; the rest stay hourly snapshots of the live rate
export const SETTLED_VENUES = ['bybit', 'hyperliquid'];

// Venues whose market API has no bid/ask: their book tops are looked up one market at a time.
export const BOOK_LOOKUP = ['hyperliquid', 'lighter', 'pacifica', 'dydx', 'backpack'].filter((v) => VENUES.includes(v));
// Pacifica's and dYdX's busiest markets always get a book top too (compare board, /venues/fees/ common majors).
export const PACIFICA_BOOK_TOP_N = 25;
export const DYDX_BOOK_TOP_N = 25;
export const BACKPACK_BOOK_TOP_N = 25;

// Candidates worth a book lookup: clean pairs with enough OI, biggest gap first, plus the
// coins ranked highest by 7-day average gap in the previous hour (so the 7-day ranking has
// spreads too, not only today's biggest gaps).
// The compare-board assets (api/venues/summary.js BOARD_ASSETS) always get a book top on every lookup venue.
// 2026-10-10: once Bybit's 791 markets joined the gap list (2026-10-09), exotic gaps pushed BTC out of the 40,
// and BTC on Hyperliquid and Lighter had a spread in 1 of 16 hours: the home "Cheapest entry" and the glance
// table priced BTC without the two biggest venues. About 3 extra l2Book reads an hour (BTC, ETH, HYPE).
export const BOOK_ALWAYS = ['BTC', 'ETH', 'SOL', 'HYPE'];
export function spreadTargets(gaps, groups, n = 40, extraCoins = [], always = BOOK_ALWAYS) {
  const pick = gaps
    .filter((g) => !g.flags.includes('px_mismatch') && !g.flags.includes('low_oi'))
    .sort((a, b) => b.gap_1h - a.gap_1h);
  const coins = [];
  for (const g of pick) if (!coins.includes(g.canonical)) { coins.push(g.canonical); if (coins.length >= n) break; }
  for (const c of [...always, ...extraCoins]) if (!coins.includes(c) && groups.has(c)) coins.push(c);
  const legs = [];
  for (const c of coins) for (const r of groups.get(c) || []) if (r.spread_bps == null && BOOK_LOOKUP.includes(r.venue)) legs.push(r);
  return legs;
}

// ---------- 7-day view of one pair ----------

// points: [{ ts: Date|string, gap }] for one pair in its current direction (short funding minus
// long funding, hourly decimal), any order, hours inside the window ending at `ts`.
// Returns
//   hours7   hours with both legs known
//   avg7     mean gap over those hours (null when none)
//   run_h    hours the current direction has held without a break, counting back from `ts`
//   run_open true when the run reaches the first hour we have (it may be longer: shown as "≥")
// A missing hour ends the run as open (we do not know what happened in it).
export function summarizeWindow(points, ts, windowH = WINDOW_H) {
  const end = new Date(ts).getTime();
  const byHour = new Map();
  for (const p of points) {
    const t = new Date(p.ts).getTime();
    if (t > end || t <= end - windowH * 36e5 || p.gap == null || !Number.isFinite(p.gap)) continue;
    byHour.set(t, p.gap);
  }
  let sum = 0;
  for (const v of byHour.values()) sum += v;
  const hours7 = byHour.size;
  let run = 0, open = true;
  for (let k = 0; k < windowH; k++) {
    const v = byHour.get(end - k * 36e5);
    if (v == null) break;
    if (!(v > 0)) { open = false; break; }
    run++;
  }
  return { hours7, avg7: hours7 ? sum / hours7 : null, run_h: run, run_open: open };
}

// 7-day net in bp of position size: average gap held for the full window, minus today's cost.
export function net7Bps(avg7, hours7, costBps, windowH = WINDOW_H) {
  if (avg7 == null || costBps == null || hours7 < MIN_WINDOW_HOURS) return null;
  return avg7 * 1e4 * windowH - costBps;
}

// Lighter `fundings` row → signed hourly decimal, only once the sign rule is confirmed.
// `rate` is a percent per hour (0.0012 = 0.0012%).
export function lighterHistoryFunding(f, rule = lighterHistorySign()?.rule) {
  if (!rule) throw new Error('Lighter history sign is not confirmed (no sign file)');
  const mag = Number(f.rate) / 100;
  const longSign = rule === 'long_is_positive' ? 1 : -1;
  return f.direction === 'long' ? longSign * mag : -longSign * mag;
}

// ---------- maker/maker scenario (owner 2026-09-29) ----------

export function makerBps(venue) { return VENUE_INFO[venue].makerBps; }

// Same pair with both legs posted as limit orders, in and out: maker fee on both legs twice,
// no spread crossed. Assumes every order fills at its price; ignores missed fills and the
// time one leg is open without the other. Variational quotes only (no resting orders): null.
export function makerCosts(g) {
  if (g.long_venue === 'variational' || g.short_venue === 'variational') return { cost_maker_bps: null, net7_maker_bps: null, breakeven_maker_h: null };
  const cost = 2 * (makerBps(g.long_venue) + makerBps(g.short_venue));
  return {
    cost_maker_bps: cost,
    net7_maker_bps: net7Bps(g.avg7_gap_1h, g.hours7 ?? 0, cost),
    breakeven_maker_h: g.gap_1h > 0 ? cost / (g.gap_1h * 1e4) : null,
  };
}

export { sleep };
