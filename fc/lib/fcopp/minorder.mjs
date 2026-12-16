// Minimum order per venue market, from public market specs (no keys). The desk uses it to refuse a leg that the venue
// would reject: a small trade size (the $100 pilot trades $14) can fall under a venue's minimum base size or minimum
// quote value. Unit agnostic: the minimum is priced with the venue's own price for its own symbol (1000PEPE, kNOT),
// then keyed by the canonical coin. A venue without a spec here is "unchecked", never a skip.
import { canonicalize } from '../venues.mjs';

export const MINORDER = Object.freeze({ version: 'minorder-1', max_age_h: 26 });

const num = (v) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);

async function getJSON(url, fetchImpl, ms = 20_000) {
  const r = await fetchImpl(url, { headers: { accept: 'application/json', 'user-agent': 'perpdex-lab/1' }, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`${url} ${r.status}`);
  return r.json();
}

// one spec row: min_base in venue units, step in venue units, min_quote in USD, px = venue price of the venue symbol
export function extendedRows(json) {
  const out = [];
  for (const m of json?.data || []) {
    if (m.status !== 'ACTIVE' || !m.active) continue;
    const c = canonicalize('extended', m.name);
    if (!c || c.session) continue; // 24/5 session copies share the coin; the plain market is the one traded
    const t = m.tradingConfig || {};
    out.push({ venue: 'extended', venue_symbol: m.name, canonical: c.canonical, min_base: num(t.minOrderSize), step: num(t.minOrderSizeChange), min_quote: 0, tick: num(t.minPriceChange),
      px: num(m.marketStats?.markPrice) ?? num(m.marketStats?.lastPrice) });
  }
  return out;
}

export function lighterRows(json) {
  const out = [];
  for (const m of json?.order_book_details || []) {
    if (m.status && m.status !== 'active') continue;
    const c = canonicalize('lighter', m.symbol);
    if (!c) continue;
    out.push({ venue: 'lighter', venue_symbol: m.symbol, canonical: c.canonical, min_base: num(m.min_base_amount),
      step: m.supported_size_decimals != null ? 10 ** -Number(m.supported_size_decimals) : null, min_quote: num(m.min_quote_amount) ?? 0,
      tick: m.supported_price_decimals != null ? 10 ** -Number(m.supported_price_decimals) : null, px: num(m.last_trade_price) });
  }
  return out;
}

// Paradex /v1/markets: min_notional is the USD minimum (no base minimum), so the price is not needed
export function paradexRows(json) {
  const out = [];
  for (const m of json?.results || []) {
    if (m.asset_kind !== 'PERP') continue;
    const c = canonicalize('paradex', m.symbol);
    if (!c) continue;
    out.push({ venue: 'paradex', venue_symbol: m.symbol, canonical: c.canonical, min_base: 0, step: num(m.order_size_increment), min_quote: num(m.min_notional) ?? 0, tick: num(m.price_tick_size), px: 1, step_unpriced: true });
  }
  return out;
}

export const SOURCES = {
  extended: { url: 'https://api.starknet.extended.exchange/api/v1/info/markets', rows: extendedRows },
  lighter: { url: 'https://mainnet.zklighter.elliot.ai/api/v1/orderBookDetails', rows: lighterRows },
  paradex: { url: 'https://api.prod.paradex.trade/v1/markets', rows: paradexRows, timeout_ms: 60_000 },
};

// smallest USD order the venue accepts for this market (base minimum priced, or the quote minimum, whichever is larger)
export const minUsd = (r) => (r.px == null || r.min_base == null ? null : Math.max(r.min_base * r.px, r.min_quote || 0));

// { at, venues: { venue: { canonical: { sym, min_usd, step_usd, minQty, minNotional, stepSize, tickSize, px } } }, errors }
// minQty / stepSize in venue base units, minNotional in USD, tickSize in venue price units (null = the venue does not say)
export async function fetchSpecs({ fetchImpl = fetch, now = Date.now(), sources = SOURCES } = {}) {
  const venues = {}, errors = [];
  for (const [v, s] of Object.entries(sources)) {
    try {
      const rows = s.rows(await getJSON(s.url, fetchImpl, s.timeout_ms));
      const m = {};
      for (const r of rows) {
        const mu = minUsd(r);
        if (mu == null || m[r.canonical]) continue;
        m[r.canonical] = { sym: r.venue_symbol, min_usd: Math.round(mu * 100) / 100, step_usd: r.step && r.px && !r.step_unpriced ? Math.round(r.step * r.px * 1e4) / 1e4 : null,
          minQty: r.min_base || null, minNotional: r.min_quote || null, stepSize: r.step ?? null, tickSize: r.tick ?? null, px: r.step_unpriced ? null : r.px };
      }
      if (!Object.keys(m).length) throw new Error('no markets');
      venues[v] = m;
    } catch (e) { errors.push(`${v}: ${e.message}`); }
  }
  return { version: MINORDER.version, at: now, venues, errors };
}

// leg check: 'ok', 'below' (venue would reject), or 'unchecked' (no spec for that venue or coin, or specs too old)
export function legCheck(specs, venue, coin, usd, now = Date.now()) {
  if (!specs?.venues || now - (specs.at ?? 0) > MINORDER.max_age_h * 3_600_000) return { state: 'unchecked' };
  const s = specs.venues[venue]?.[coin];
  if (!s) return { state: 'unchecked' };
  return usd + 1e-9 >= s.min_usd ? { state: 'ok', min_usd: s.min_usd } : { state: 'below', min_usd: s.min_usd };
}

// the spec row for a leg, or null when unchecked (no venue, no coin, specs too old)
export function specOf(specs, venue, coin, now = Date.now()) {
  if (!specs?.venues || now - (specs.at ?? 0) > MINORDER.max_age_h * 3_600_000) return null;
  return specs.venues[venue]?.[coin] ?? null;
}

// Size guard (owner 2026-11-20, minsize-2, exec and paper share it): an order is never sent near the venue minimum.
//   floor   = max(venue minimum x 1.5, $15)      (venue minimum = max(minQty x price, minNotional))
//   size    = max(target, floor), rounded DOWN to the size step
//   recheck = after rounding, size must still be >= venue minimum x 1.2
//   refused = REJECT_SIZE when the recheck fails, or when the floor passes a cap the caller gives (rule.risk_cap_usd).
// minsize-4 (owner 2026-11-20 "진입 비용 상한을 두지 않는다 ... 이익이 조금씩 창출되면 그 금액을 밸런싱하여 진입"): no fixed
// dollar cap any more (minsize-3 was $30, minsize-2 $20). Size follows equity (exec SIZE rule, desk equity ratio); the only
// ceiling is what the account balance can carry, which exec passes as risk_cap_usd with cap_label '잔고 한도'.
// Unchecked venues (no spec, or specs older than MINORDER.max_age_h) assume default_min_usd $10 (ASSUMPTION).
// Numbers are the owner's (2026-11-20); change = new version.
export const MIN_SIZE = Object.freeze({ version: 'minsize-4', buffer: 1.5, floor_usd: 15, recheck_x: 1.2, risk_cap_usd: null, cap_label: '1회 한도', default_min_usd: 10 });
export const REJECT_SIZE = 'REJECT_SIZE';

const d2 = (x) => Math.floor(x * 100 + 1e-6) / 100;
const r2 = (x) => Math.round(x * 100) / 100;
export const floorUsd = (minUsd, rule = MIN_SIZE) => Math.max(minUsd * rule.buffer, rule.floor_usd);

// dollar level (desk): mins = per leg { min_usd, step_usd } or null (unchecked). Every leg gets the same size.
export function generousUsd(targetUsd, mins, rule = MIN_SIZE) {
  const need = Math.max(...mins.map((m) => (m?.min_usd ?? rule.default_min_usd)));
  const step = Math.max(0, ...mins.map((m) => m?.step_usd || 0));
  const floor = r2(floorUsd(need, rule));
  let usd = Math.max(targetUsd, floor);
  if (step) usd = Math.floor(usd / step + 1e-9) * step;
  usd = d2(usd);
  const out = { usd, target_usd: targetUsd, need_usd: need, floor_usd: floor, bumped: usd > targetUsd, unchecked: mins.some((m) => !m), rule: rule.version };
  if (rule.risk_cap_usd != null && floor > rule.risk_cap_usd) return { ...out, why: REJECT_SIZE, reject: 'floor_over_cap', detail: `하한 $${floor} (최소 $${need} x${rule.buffer}, 최소 $${rule.floor_usd}) > ${rule.cap_label} $${rule.risk_cap_usd}` };
  if (usd + 1e-9 < need * rule.recheck_x) return { ...out, why: REJECT_SIZE, reject: 'below_recheck', detail: `스텝 내림 뒤 $${usd} < 최소 $${need} x${rule.recheck_x}` };
  return { ...out, why: null };
}

// base unit level (live sidecar specs): markets = [{ size_step, min_size, min_notional }]; both legs share one size
export function generousBase(px, targetUsd, markets, rule = MIN_SIZE) {
  const step = Math.max(...markets.map((m) => Number(m.size_step)));
  const dec = Math.max(0, -Math.floor(Math.log10(step) + 1e-9));
  const fix = (x) => Number(x.toFixed(dec));
  const minBase = Math.max(...markets.map((m) => Math.max(Number(m.min_size) || 0, m.min_notional ? Number(m.min_notional) / px : 0)));
  const minUsd = r2(minBase * px), floor = r2(floorUsd(minUsd, rule));
  const size = fix(Math.floor(Math.max(targetUsd, floor) / px / step + 1e-9) * step);
  const usd = r2(size * px);
  const out = { size, dec, usd, target_usd: targetUsd, min_usd: minUsd, floor_usd: floor, bumped: usd > targetUsd + 1e-9, rule: rule.version };
  if (rule.risk_cap_usd != null && floor > rule.risk_cap_usd) return { ...out, why: `${REJECT_SIZE}: 하한 $${floor} (최소 $${minUsd} x${rule.buffer}) > ${rule.cap_label} $${r2(rule.risk_cap_usd)}` };
  if (usd + 1e-9 < minUsd * rule.recheck_x) return { ...out, why: `${REJECT_SIZE}: 스텝 내림 뒤 $${usd} < 최소 $${minUsd} x${rule.recheck_x}` };
  for (const m of markets) {
    if (!(size >= Number(m.min_size))) return { ...out, why: `${REJECT_SIZE}: size ${size} < min ${m.min_size}` };
    if (m.min_notional && size * px < Number(m.min_notional)) return { ...out, why: `${REJECT_SIZE}: notional $${usd} < min $${m.min_notional}` };
  }
  return { ...out, why: null };
}
