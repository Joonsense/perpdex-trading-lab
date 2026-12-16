// Why every trade won or lost (owner 2026-11-20 "왜 진입/왜 청산/왜 수익·손실을 기록하고, 그 기록으로 점진 고도화").
// Rule based, no LLM: market context at entry and exit, best and worst open pnl (MFE/MAE), a pnl split
//   realized bp = signal + fee + slippage + funding + timing (residual)
// and cause tags. The rules are frozen in WHY_RULES (change = new version, never tuned on outcomes). Paper only.
//
// Market data = local Postgres venue_market_hourly (7 venues, spread) + ext_market_hourly (10 CEX/DEX, no spread), hourly.
// Depth is not collected hourly, so "최상단 호가 깊이" is null and spread stands in for it (depth_proxy 'spread').
import { takerOf, SPOT_TAKER_BPS } from '../fcopp/config.mjs';

export const WHY_RULES = Object.freeze({
  // why-2 (2026-11-28): FEE_ATE_EDGE also needs signal + fee + slippage <= 0. why-1 tagged a shock stop loss with
  // signal +221, fee -4 and a -362 realized (the loss was timing) as "fees ate the edge".
  version: 'why-2',
  near_ms: 2 * 3600e3,         // a reading counts for T when it is at most 2h older than T
  fee_vs_slip: true,           // FEE_ATE_EDGE when |fee| >= |slippage| and the costs alone take the signal to <= 0
  slip_bp: 5, thin_spread_bp: 10,
  funding_drag_bp: -5,
  tp_early_x: 2, tp_early_add_bp: 10,
  sl_reversal_frac: 0.5, sl_lookahead_min_h: 4, sl_lookahead_max_h: 24,
  btc_move_bp: 50, btc_share: 0.5,
  shock_bp: 200, shock_sigma: 3,
  flat_bp: 10,
  liq_oi_drop_pct: -5, liq_move_bp: 100,
  unlock_window_d: 7,
  defer_h: 24,                 // with no market data yet, wait this long before writing a row without context
});
export const TAGS = ['SIGNAL_RIGHT', 'SIGNAL_WRONG', 'FEE_ATE_EDGE', 'SLIPPAGE_THIN_BOOK', 'FUNDING_DRAG', 'TP_EARLY', 'SL_THEN_REVERSED',
  'BTC_DOMINATED', 'EVENT_SHOCK', 'TIME_EXIT_FLAT', 'NO_CONTEXT', 'PARTS_ESTIMATED'];

const H = 3600e3;
const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
const ms = (s) => (s == null ? null : typeof s === 'number' ? s : Date.parse(s));
const J = (s) => { if (s == null) return null; if (typeof s !== 'string') return s; try { return JSON.parse(s); } catch { return null; } };

// ── which legs a trade holds, from the journal row (venue string + side)
//   'a>b' = long a, short b (price_gap, funding_carry, desk) · 'v:long_perp|short_perp' = perp against its index (spot_perp)
//   one venue + long/short = directional. shock rows were written as 'pair' with no side: side is inferred later.
export function legsOf(t) {
  const v = String(t.venue ?? '');
  if (!v || t.coin == null || t.ledger === 'fcvault') return null;
  const sp = v.match(/^([^:>]+):(long|short)_perp$/);
  if (sp) return { kind: 'spot_perp', venue: sp[1], coin: t.coin, side: sp[2] === 'long' ? 1 : -1 };
  if (v.includes('>')) { const [a, b] = v.split('>'); return { kind: 'pair', a, b, venue: a, coin: t.coin, side: 1 }; }
  const side = t.side === 'long' ? 1 : t.side === 'short' ? -1 : null;
  return { kind: 'dir', venue: v, coin: t.coin, side, side_inferred: side == null };
}

// ── series: Map 'venue|coin' -> [{ t, mark, index, f, spread, oi }] sorted by t
export function seriesFrom(rows) {
  const S = new Map();
  for (const r of rows) {
    const k = `${r.venue}|${r.canonical}`;
    if (!S.has(k)) S.set(k, []);
    S.get(k).push({ t: ms(r.ts instanceof Date ? r.ts.getTime() : r.ts), mark: num(r.mark_px), index: num(r.index_px), f: num(r.funding_1h), spread: num(r.spread_bps), oi: num(r.oi_usd) });
  }
  for (const a of S.values()) a.sort((x, y) => x.t - y.t);
  return S;
}
const num = (x) => (x == null || !Number.isFinite(Number(x)) ? null : Number(x));

function idxAt(a, T) { // last index with t <= T
  let lo = 0, hi = a.length - 1, r = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (a[m].t <= T) { r = m; lo = m + 1; } else hi = m - 1; }
  return r;
}
export function at(a, T) {
  if (!a?.length || T == null) return null;
  const i = idxAt(a, T);
  return i >= 0 && T - a[i].t <= WHY_RULES.near_ms ? a[i] : null;
}
const retBp = (p0, p1) => (p0 > 0 && p1 > 0 ? (p1 / p0 - 1) * 1e4 : null);
export function ret(a, T0, T1, field = 'mark') {
  const x = at(a, T0), y = at(a, T1);
  return x && y ? retBp(x[field], y[field]) : null;
}
const btcSeries = (S, venue) => S.get(`${venue}|BTC`) ?? S.get('hyperliquid|BTC') ?? S.get('bybit|BTC') ?? null;

// ── market context at T for the trade's first leg (pair: worst spread of the two legs)
export function ctxAt(S, legs, T, ev = {}) {
  if (!legs || T == null) return null;
  const a = S.get(`${legs.venue}|${legs.coin}`);
  const p = at(a, T);
  if (!p) return null;
  const i = idxAt(a, T);
  const hr = [];
  for (let k = Math.max(1, i - 23); k <= i; k++) if (a[k].t - a[k - 1].t <= 2 * H) { const x = retBp(a[k - 1].mark, a[k].mark); if (x != null) hr.push(x); }
  const oiAgo = (h) => { const q = at(a, T - h * H); return q?.oi > 0 && p.oi > 0 ? r2((p.oi / q.oi - 1) * 100) : null; };
  const b = legs.kind === 'pair' ? at(S.get(`${legs.b}|${legs.coin}`), T) : null;
  const btc = btcSeries(S, legs.venue);
  const r1 = ret(a, T - H, T), r24 = ret(a, T - 24 * H, T);
  const oi1 = oiAgo(1);
  const flags = [];
  if ((ev.unlocks || []).some((u) => u.coin === legs.coin && Math.abs(u.t - T) <= WHY_RULES.unlock_window_d * 24 * H)) flags.push('unlock');
  if (oi1 != null && oi1 <= WHY_RULES.liq_oi_drop_pct && Math.abs(r1 ?? 0) >= WHY_RULES.liq_move_bp) flags.push('liq_spike_proxy');
  if (a[0].t - (ev.data_start ?? a[0].t) > 24 * H && T - a[0].t <= 7 * 24 * H) flags.push('listing');
  return {
    at: new Date(T).toISOString(), venue: legs.venue, coin: legs.coin,
    vol_1h_bp: r2(Math.abs(r1 ?? NaN)), vol_24h_bp: hr.length >= 6 ? r2(Math.sqrt(hr.reduce((s, x) => s + x * x, 0))) : null,
    funding_1h_bp: r2(p.f != null ? p.f * 1e4 : NaN), funding_b_1h_bp: b ? r2(b.f != null ? b.f * 1e4 : NaN) : undefined,
    oi_usd: r2(p.oi), oi_chg_1h_pct: oi1, oi_chg_24h_pct: oiAgo(24),
    spread_bps: r2(Math.max(p.spread ?? -Infinity, b?.spread ?? -Infinity)), depth_usd: null, depth_proxy: 'spread',
    coin_1h_bp: r2(r1), coin_24h_bp: r2(r24),
    btc_1h_bp: legs.coin === 'BTC' ? r2(r1) : r2(ret(btc, T - H, T)), btc_24h_bp: legs.coin === 'BTC' ? r2(r24) : r2(ret(btc, T - 24 * H, T)),
    flags, news: null,
  };
}

// ── open pnl before costs at time t (bp), for MFE/MAE and the post exit move
function legPnl(S, legs, T0, t, side) {
  const a = S.get(`${legs.venue}|${legs.coin}`);
  if (legs.kind === 'pair') { const x = ret(a, T0, t), y = ret(S.get(`${legs.b}|${legs.coin}`), T0, t); return x != null && y != null ? x - y : null; }
  if (legs.kind === 'spot_perp') { const x = ret(a, T0, t), y = ret(a, T0, t, 'index'); return x != null && y != null ? legs.side * (x - y) : null; }
  const x = ret(a, T0, t);
  return x != null && side ? side * x : null;
}
export function excursion(S, legs, T0, T1, side) {
  const a = S.get(`${legs.venue}|${legs.coin}`);
  if (!a?.length || T0 == null || T1 == null) return { mfe_bp: null, mae_bp: null, points: 0 };
  let mfe = 0, mae = 0, n = 0;
  const ts = a.filter((p) => p.t > T0 && p.t <= T1).map((p) => p.t);
  if (!ts.includes(T1)) ts.push(T1);
  for (const t of ts) { const v = legPnl(S, legs, T0, t, side); if (v == null) continue; n++; mfe = Math.max(mfe, v); mae = Math.min(mae, v); }
  return n ? { mfe_bp: r2(mfe), mae_bp: r2(mae), points: n } : { mfe_bp: null, mae_bp: null, points: 0 };
}

// ── round trip taker fee estimate (bp of notional) for the legs
export function feeEstimate(legs) {
  if (!legs) return null;
  if (legs.kind === 'pair') return 2 * (takerOf(legs.a).bps + takerOf(legs.b).bps);
  if (legs.kind === 'spot_perp') return 2 * (takerOf(legs.venue).bps + SPOT_TAKER_BPS);
  return 2 * takerOf(legs.venue).bps;
}

// ── pnl split by book. t = journal trade row (+ parts from the close payload). Sum of parts = realized exactly.
export function split(t, legs, S) {
  const R = Number(t.realized_bp), parts = t.parts || {};
  const out = { realized_bp: r2(R), signal_bp: null, fee_bp: 0, slip_bp: 0, funding_bp: 0, timing_bp: 0, estimated: false };
  const feeEst = feeEstimate(legs) ?? 0;
  const costSplit = (cost) => { const c = Math.max(0, Number(cost) || 0), f = Math.min(c, feeEst); out.fee_bp = -f; out.slip_bp = -(c - f); };
  if (parts.mark_bps != null || parts.perp_bps != null) { // fcopp books: realized = mark + funding - cost (- borrow for real)
    costSplit(parts.cost_bps);
    out.funding_bp = (Number(parts.funding_bps) || 0) - (Number(parts.borrow_bps) || 0);
    out.signal_bp = parts.mark_bps != null ? Number(parts.mark_bps) : (Number(parts.perp_bps) || 0) + (Number(parts.spot_bps) || 0);
  } else if (parts.fee_usd != null && t.notional_usd > 0) { // fcgrid: usd parts
    const bp = (u) => (Number(u) || 0) / t.notional_usd * 1e4;
    out.fee_bp = -bp(parts.fee_usd); out.slip_bp = -bp(parts.slippage_usd); out.funding_bp = bp(parts.funding_usd);
    out.signal_bp = R - out.fee_bp - out.slip_bp - out.funding_bp;
  } else if (parts.gross_bp != null) { // obs_prem
    costSplit(parts.cost_bp); out.signal_bp = Number(parts.gross_bp);
  } else if (parts.price_bp != null) { // fcunlock
    costSplit(parts.cost_bp); out.funding_bp = Number(parts.funding_bp_est) || 0; out.signal_bp = Number(parts.price_bp);
  } else { // desk and anything without parts: fees from the venue table, the rest is signal, flagged
    costSplit(t.exp_cost_bp ?? feeEst); out.signal_bp = R - out.fee_bp - out.slip_bp; out.estimated = true;
  }
  // directional trades with a signal time: the move between signal and fill is timing, not signal
  const sT = ms(t.signal_at), eT = ms(t.entry_at);
  if (legs?.kind === 'dir' && legs.side && sT != null && eT != null && eT > sT) {
    const d = ret(S.get(`${legs.venue}|${legs.coin}`), sT, eT);
    if (d != null) { out.signal_bp += legs.side * d; out.timing_bp -= legs.side * d; }
  }
  out.timing_bp += R - (out.signal_bp + out.fee_bp + out.slip_bp + out.funding_bp + out.timing_bp);
  for (const k of ['signal_bp', 'fee_bp', 'slip_bp', 'funding_bp', 'timing_bp']) out[k] = r2(out[k]) ?? 0;
  return out;
}

// ── cause tags (rules only)
export function tagsOf({ t, legs, sp, ex, ctxIn, ctxOut, S }) {
  const W = WHY_RULES, tags = [];
  const R = sp.realized_bp, sig = sp.signal_bp;
  if (sig > 0) tags.push('SIGNAL_RIGHT'); else if (sig < 0) tags.push('SIGNAL_WRONG');
  if (sig > 0 && R <= 0 && sig + sp.fee_bp + sp.slip_bp <= 0 && Math.abs(sp.fee_bp) >= Math.abs(sp.slip_bp)) tags.push('FEE_ATE_EDGE');
  const lowOi = (J(t.inputs)?.flags || []).includes('low_oi');
  if (-sp.slip_bp >= W.slip_bp && ((ctxIn?.spread_bps ?? 0) >= W.thin_spread_bp || lowOi)) tags.push('SLIPPAGE_THIN_BOOK');
  if (sp.funding_bp <= W.funding_drag_bp) tags.push('FUNDING_DRAG');
  if (t.exit_reason === 'TP' && ex.mfe_bp != null && ex.mfe_bp >= W.tp_early_x * Math.max(sig ?? 0, 0) + W.tp_early_add_bp) tags.push('TP_EARLY');
  const T0 = ms(t.entry_at), T1 = ms(t.exit_at), held = T0 != null && T1 != null ? (T1 - T0) / H : null;
  if (t.exit_reason === 'SL' && legs && held != null) {
    const look = Math.min(W.sl_lookahead_max_h, Math.max(W.sl_lookahead_min_h, held)) * H;
    const after = legPnl(S, legs, T1, T1 + look, legs.side);
    if (after != null && after >= W.sl_reversal_frac * Math.abs(R)) tags.push('SL_THEN_REVERSED');
  }
  if (legs?.kind === 'dir' && T0 != null && T1 != null) {
    const coin = ret(S.get(`${legs.venue}|${legs.coin}`), T0, T1), btc = legs.coin === 'BTC' ? null : ret(btcSeries(S, legs.venue), T0, T1);
    if (btc != null && coin != null && Math.abs(btc) >= W.btc_move_bp && Math.sign(legs.side * btc) === Math.sign(sig) && Math.abs(btc) >= W.btc_share * Math.abs(coin)) tags.push('BTC_DOMINATED');
  }
  const coinHold = legs && T0 != null && T1 != null ? ret(S.get(`${legs.venue}|${legs.coin}`), T0, T1) : null;
  const sigma = ctxIn?.vol_24h_bp != null && held != null ? W.shock_sigma * ctxIn.vol_24h_bp * Math.sqrt(Math.max(held, 1) / 24) : 0;
  if ((ctxIn?.flags?.length || ctxOut?.flags?.length) || (coinHold != null && Math.abs(coinHold) >= Math.max(W.shock_bp, sigma))) tags.push('EVENT_SHOCK');
  if (t.exit_reason === 'TIME' && Math.abs(R) <= W.flat_bp) tags.push('TIME_EXIT_FLAT');
  if (!ctxIn && !ctxOut) tags.push('NO_CONTEXT');
  if (sp.estimated) tags.push('PARTS_ESTIMATED');
  return tags;
}

// shock rows carry no side: the side whose pnl sign matches the mark part over the hold
export function inferSide(legs, t, S) {
  if (!legs || legs.kind !== 'dir' || legs.side) return legs;
  const mark = Number(t.parts?.mark_bps), coin = ret(S.get(`${legs.venue}|${legs.coin}`), ms(t.entry_at), ms(t.exit_at));
  if (!Number.isFinite(mark) || coin == null || coin === 0 || mark === 0) return legs;
  return { ...legs, side: Math.sign(mark) === Math.sign(coin) ? 1 : -1, side_inferred: true };
}

// ── one trade -> rows for entries / exits / attribution. now decides whether to wait for market data.
export function analyse(t, S, ev = {}, now = Date.now()) {
  let legs = legsOf(t);
  const T0 = ms(t.entry_at), T1 = ms(t.exit_at);
  const ctxIn = ctxAt(S, legs, T0, ev);
  const inputs = J(t.inputs) || {};
  const intended = inputs.bumped_from ?? t.notional_usd ?? null;
  const entry = (ctxIn || now - T0 > WHY_RULES.defer_h * H) ? {
    trade_id: t.trade_id, strategy: t.strategy, version: t.version,
    signal: { ...inputs, signal_at: t.signal_at, side: legs?.side ?? t.side, legs: legs?.kind ?? null },
    ctx: ctxIn, pred_edge_bp: t.pred_edge_bp ?? null, exp_cost_bp: t.exp_cost_bp ?? null, intended_usd: intended, actual_usd: t.notional_usd ?? null,
  } : null;
  if (t.status !== 'closed' || T1 == null || t.realized_bp == null) return { entry, exit: null, attribution: null };
  legs = inferSide(legs, t, S);
  const ctxOut = ctxAt(S, legs, T1, ev);
  if (!ctxOut && !ctxIn && now - T1 <= WHY_RULES.defer_h * H) return { entry, exit: null, attribution: null };
  const ex = legs ? excursion(S, legs, T0, T1, legs.side) : { mfe_bp: null, mae_bp: null };
  if (t.parts?.mfe_bp != null) { ex.mfe_bp = r2(Number(t.parts.mfe_bp)); ex.mae_bp = r2(-Math.abs(Number(t.parts.mae_bp))); } // fcgrid measured it itself
  const sp = split(t, legs, S);
  // hourly marks miss the actual fill prices; the exit itself is a point on the path, so MFE >= signal >= MAE
  if (ex.mfe_bp != null && sp.signal_bp != null) { ex.mfe_bp = r2(Math.max(ex.mfe_bp, sp.signal_bp)); ex.mae_bp = r2(Math.min(ex.mae_bp, sp.signal_bp, 0)); }
  const tags = tagsOf({ t, legs, sp, ex, ctxIn, ctxOut, S });
  return {
    entry,
    exit: { trade_id: t.trade_id, reason: t.exit_reason ?? 'TIME', reject_code: null, mfe_bp: ex.mfe_bp, mae_bp: ex.mae_bp, ctx: ctxOut ? { ...ctxOut, side_inferred: legs?.side_inferred || undefined } : null },
    attribution: { trade_id: t.trade_id, rules_version: WHY_RULES.version, realized_bp: sp.realized_bp, signal_bp: sp.signal_bp, fee_bp: sp.fee_bp, slip_bp: sp.slip_bp,
      funding_bp: sp.funding_bp, timing_bp: sp.timing_bp, tags },
  };
}

// ── REJECT rows: desk size guard skips and exec size guard / order rejections, entry with actual 0 and a REJECT exit
export function rejectsFromDesk(events) {
  const out = [];
  for (const e of events || []) {
    if (e.kind !== 'skip' || !/REJECT_SIZE|below_min_order|min_over_cap/.test(String(e.why))) continue;
    const id = `fcopp_desk:reject:${e.id ?? e.key}@${e.at}`;
    out.push({ trade_id: id, strategy: e.type ?? null, version: e.src ?? null, signal: { key: e.key, src: e.src, venues: e.venues, coin: e.c }, ctx: null,
      pred_edge_bp: e.edge_bps ?? null, exp_cost_bp: null, intended_usd: e.notional ?? null, actual_usd: 0,
      exit: { trade_id: id, reason: 'REJECT', reject_code: e.why === 'REJECT_SIZE' ? `REJECT_SIZE:${e.reject ?? ''}` : String(e.why), mfe_bp: null, mae_bp: null,
        ctx: { at: e.at, detail: e.detail ?? null, need_usd: e.need_usd ?? null, floor_usd: e.floor_usd ?? null } } });
  }
  return out;
}
export function rejectsFromExec(lines) {
  const out = [];
  for (const l of lines || []) {
    if (l.kind !== 'step') continue;
    for (const s of l.rejected || (l.skipped || []).filter((x) => /^REJECT_SIZE|^no fill/.test(String(x.why)))) {
      const at = l.at != null ? new Date(l.at).toISOString() : null;
      const id = `fcopp_exec:reject:${s.key}@${at}`;
      const code = String(s.why).startsWith('REJECT_SIZE') ? 'REJECT_SIZE' : `ORDER_REJECT:${String(s.why).replace(/^no fill /, '')}`;
      out.push({ trade_id: id, strategy: String(s.key ?? '').split(':')[0] || null, version: l.mode ?? null, signal: { key: s.key }, ctx: null,
        pred_edge_bp: null, exp_cost_bp: null, intended_usd: null, actual_usd: 0,
        exit: { trade_id: id, reason: 'REJECT', reject_code: code, mfe_bp: null, mae_bp: null, ctx: { at, why: s.why } } });
    }
  }
  return out;
}

// ── DB side: market rows for the coins and venues the trades touch, from (first entry - 26h) to (last exit + 24h)
export async function loadSeries(sql, trades) {
  const pairs = new Set(), coins = new Set(['BTC']);
  let lo = Infinity, hi = -Infinity;
  for (const t of trades) {
    const L = legsOf(t);
    if (!L) continue;
    coins.add(L.coin);
    for (const v of [L.venue, L.b].filter(Boolean)) pairs.add(v);
    const a = ms(t.signal_at) ?? ms(t.entry_at), b = ms(t.exit_at) ?? ms(t.entry_at);
    if (a != null) lo = Math.min(lo, a); if (b != null) hi = Math.max(hi, b);
  }
  if (!Number.isFinite(lo)) return { S: new Map(), data_start: null, latest: null };
  const from = new Date(lo - 26 * H), to = new Date(hi + 24 * H), cs = [...coins], vs = [...pairs, 'hyperliquid', 'bybit'];
  const rows = await sql`
    select venue, canonical, ts, mark_px, index_px, funding_1h, spread_bps, oi_usd from venue_market_hourly
      where canonical = any(${cs}) and venue = any(${vs}) and ts between ${from} and ${to}
    union all
    select venue, canonical, ts, mark_px, index_px, funding_1h, null::float8 as spread_bps, oi_usd from ext_market_hourly
      where canonical = any(${cs}) and venue = any(${vs}) and ts between ${from} and ${to}`;
  const [m] = await sql`select max(ts) t from venue_market_hourly`;
  return { S: seriesFrom(rows), data_start: from.getTime(), latest: m?.t ? new Date(m.t).toISOString() : null };
}
