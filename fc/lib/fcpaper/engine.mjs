// Funding carry paper engine: one deterministic step per data hour T.
//
//   CANDIDATE → VALIDATING → PENDING_ENTRY → OPEN → EXIT_PENDING → CLOSED
//   side states: REJECTED (signal), FILL_FAILED, HEDGE_FAILED, partial (flag), data missing (mark flag),
//   ABNORMAL (exit unconfirmed too long)
//
// The step reads only `view` (as-of T; data.mjs refuses anything later) and the folded state, and
// returns events. It never calls a network, an exchange, a signer or the SWAN bridge.
//
// Hour semantics (collect-venues runs at :05): the reading stored at ts T is seen at about T:05.
// Entry fills at T's quotes, so the position holds through settlements T+1 … T+h and exits at T+h's
// quotes (after the T+h settlement). A settlement at S is booked at the tick S, from the reading at S−1.

import { HOUR, STRATEGY_VERSION } from './config.mjs';
import { fill, takerFill, midOf } from './fill.mjs';
import { settlementsBetween, legFundingUsd, expectedFunding } from './funding.mjs';
import { apply, isLive } from './state.mjs';

const iso = (ms) => new Date(ms).toISOString();
const r6 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 1e6) / 1e6);
export const signalId = (T, g) => `${iso(T)}|${g.canonical}|${g.long_venue}|${g.short_venue}`;
export const tradeId = (sid) => `t:${sid}`;

// ---------- entry validation ----------

export function directionStats(view, g, T) {
  const L = view.history(g.long_venue, g.canonical, T - 24 * HOUR, T);
  const S = view.history(g.short_venue, g.canonical, T - 24 * HOUR, T);
  const sBy = new Map(S.map((r) => [r.ts, r]));
  const gaps = [], ois = { long: [], short: [] };
  for (const l of L) { const s = sBy.get(l.ts); if (s && l.funding_1h != null && s.funding_1h != null) gaps.push(s.funding_1h - l.funding_1h); }
  for (const r of L) if (r.oi_usd != null) ois.long.push(r.oi_usd);
  for (const r of S) if (r.oi_usd != null) ois.short.push(r.oi_usd);
  const cov = (rows) => rows.filter((r) => r.bid != null && r.ask != null).length / 24;
  const avg = gaps.length ? gaps.reduce((a, b) => a + b, 0) / gaps.length : null;
  return { n: gaps.length, avg24: avg, oi_med: { long: median(ois.long), short: median(ois.short) }, quote_cov: { long: cov(L), short: cov(S) } };
}

function median(a) { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; }

// Expected round trip for hold h, USD, from the quotes and depth seen at T. Four taker fills: long and
// short in, long and short out (exit assumed at today's book, stated in `basis`).
export function expectedRoundTrip(lq, sq, cfg) {
  const n = cfg.leg_notional_usd;
  const inL = takerFill(lq, 'buy', { usd: n }, cfg);
  const inS = inL.ok ? takerFill(sq, 'sell', { qty: inL.qty }, cfg) : null;
  if (!inL.ok) return { ok: false, reason: `long_${inL.reason}` };
  if (!inS.ok) return { ok: false, reason: `short_${inS.reason}` };
  const outL = takerFill(lq, 'sell', { qty: inL.qty }, cfg);
  const outS = takerFill(sq, 'buy', { qty: inL.qty }, cfg);
  if (!outL.ok || !outS.ok) return { ok: false, reason: 'exit_book' };
  const fills = [inL, inS, outL, outS];
  const fees = fills.reduce((a, f) => a + f.fee_usd, 0);
  const slip = fills.reduce((a, f) => a + f.slip_usd, 0);
  return { ok: true, fees_usd: fees, slip_usd: slip, cost_usd: fees + slip, cost_bps: ((fees + slip) / n) * 1e4, tier: tierOf([inL, inS]), size_verified: inL.size_verified && inS.size_verified, entry: { long: inL, short: inS } };
}
const tierOf = (fs) => (fs.every((f) => f.tier === 'depth' || f.tier === 'levels') ? 'depth' : 'touch');

export function validate(g, view, T, cfg) {
  const reasons = [];
  const lq = view.quote(g.long_venue, g.canonical, T);
  const sq = view.quote(g.short_venue, g.canonical, T);
  const d = { gap_1h: g.gap_1h, run_h: g.run_h ?? null, flags: g.flags || [] };
  if (!view.assetVerified(g.canonical)) reasons.push('asset_unverified');
  for (const v of [g.long_venue, g.short_venue]) if (cfg.excluded_venues.includes(v) || !view.tradable(v)) reasons.push(`venue_not_simulable:${v}`);
  if (!lq || !sq) { reasons.push('leg_missing_at_T'); return { ok: false, reasons, detail: d }; }
  d.long = legInfo(lq); d.short = legInfo(sq);
  if (!lq.interval_h || !sq.interval_h) reasons.push('settlement_interval_unknown');
  if (midOf(lq) == null || midOf(sq) == null) reasons.push('no_quotes');
  if ((lq.spread_bps ?? Infinity) > cfg.max_leg_spread_bps || (sq.spread_bps ?? Infinity) > cfg.max_leg_spread_bps) reasons.push('spread_too_wide');
  const mL = midOf(lq), mS = midOf(sq);
  if (mL && mS) { d.px_gap_bps = ((mS - mL) / ((mS + mL) / 2)) * 1e4; if (Math.abs(d.px_gap_bps) > cfg.max_px_gap_bps) reasons.push('price_basis_mismatch'); }
  if ((lq.vol24_usd ?? 0) < cfg.min_leg_vol24_usd || (sq.vol24_usd ?? 0) < cfg.min_leg_vol24_usd) reasons.push('low_leg_volume');
  if ((lq.oi_usd ?? 0) < cfg.min_oi_usd || (sq.oi_usd ?? 0) < cfg.min_oi_usd) reasons.push('low_oi');
  const gapNow = (sq.funding_1h ?? NaN) - (lq.funding_1h ?? NaN);
  d.gap_now = gapNow;
  if (!(gapNow > 0)) reasons.push('funding_direction');
  const ds = directionStats(view, g, T);
  d.avg24 = ds.avg24; d.hist_n = ds.n;
  if (ds.n < cfg.min_hist_h) reasons.push('history_short');
  else if (!(ds.avg24 > 0)) reasons.push('direction_unstable_24h');
  if ((g.run_h ?? 0) < cfg.min_run_h) reasons.push('direction_run_short');
  d.quote_cov = ds.quote_cov;
  if (ds.quote_cov.long < cfg.min_quote_coverage_24h || ds.quote_cov.short < cfg.min_quote_coverage_24h) reasons.push('book_history_sparse');
  for (const [side, q] of [['long', lq], ['short', sq]]) {
    const med = ds.oi_med[side];
    if (med && q.oi_usd != null && q.oi_usd < cfg.oi_drop_abnormal * med) reasons.push(`oi_abnormal:${side}`);
  }
  const rt = expectedRoundTrip(lq, sq, cfg);
  if (!rt.ok) { reasons.push(`book:${rt.reason}`); return { ok: false, reasons: uniq(reasons), detail: d }; }
  d.cost = { fees_usd: rt.fees_usd, slip_usd: rt.slip_usd, cost_usd: rt.cost_usd, cost_bps: rt.cost_bps, tier: rt.tier, size_verified: rt.size_verified };
  // expected value per hold: conservative factor k = min(1, avg24 / gap_now)
  const k = gapNow > 0 && ds.avg24 > 0 ? Math.min(1, ds.avg24 / gapNow) : 0;
  d.k = k;
  d.holds = {};
  for (const h of cfg.scan_holds_h) {
    const ef = expectedFunding(lq, sq, T, h, cfg.leg_notional_usd, k);
    d.holds[h] = { funding_usd: ef.usd, settlements: ef.settlements_long + ef.settlements_short, settlements_long: ef.settlements_long, settlements_short: ef.settlements_short, net_usd: ef.usd - rt.cost_usd, allowed: cfg.holds_h.includes(h) };
  }
  let best = null;
  for (const h of cfg.holds_h) { const x = d.holds[h]; if (x && (best == null || x.net_usd > d.holds[best].net_usd)) best = h; }
  d.best_hold_h = best;
  if (best == null) reasons.push('no_allowed_hold');
  else {
    const b = d.holds[best];
    if (b.settlements === 0) reasons.push('no_settlement_in_hold');
    else if (!(b.net_usd > cfg.min_edge_usd)) reasons.push('cost_not_recovered_in_hold');
  }
  return { ok: reasons.length === 0, reasons: uniq(reasons), detail: d, lq, sq, best };
}
const uniq = (a) => [...new Set(a)];
function legInfo(q) {
  return { venue: q.venue, symbol: q.venue_symbol, bid: q.bid, ask: q.ask, mark: q.mark, funding_1h: q.funding_1h, interval_h: q.interval_h, spread_bps: q.spread_bps, spread_source: q.spread_source, oi_usd: q.oi_usd, vol24_usd: q.vol24_usd, taker_bps: q.taker_bps, depth_ts: q.depth?.ts ?? null, ts: q.ts };
}

// ---------- the step ----------

export function step(st, view, cfg, ctx = {}) {
  const T = view.T;
  const out = [];
  const emit = (e) => { if (ctx.has?.(e.id)) return; const ev = { ...e, run: ctx.run ?? null, sv: STRATEGY_VERSION, at: ctx.at ?? null }; out.push(ev); apply(st, ev); };
  if (st.lastTick != null && T <= st.lastTick) return out; // hour already processed (idempotent)

  // 1. live trades: settlements, late verification, mark, exit checks, exit fills
  for (const t of [...st.trades.values()].filter(isLive)) manageTrade(t, st, view, cfg, emit);

  // 2. entries
  const funnel = { ...(view.funnel || {}) };
  const rej = {}; let accepted = 0, opened = 0;
  const live = [...st.trades.values()].filter(isLive);
  if (view.stale) {
    funnel.stale_no_entry = (view.candidates || []).length;
  } else {
    const val = [];
    for (const g of view.candidates || []) {
      const sid = signalId(T, g);
      if (st.signals.has(sid)) continue;
      const v = validate(g, view, T, cfg);
      val.push({ g, sid, v });
    }
    const ok = val.filter((x) => x.v.ok).sort((a, b) => b.v.detail.holds[b.v.best].net_usd - a.v.detail.holds[a.v.best].net_usd);
    let slots = cfg.max_pairs - live.length;
    const assetsOpen = new Set(live.map((t) => t.canonical));
    for (const x of val.filter((x) => !x.v.ok)) {
      for (const r of x.v.reasons) rej[r.split(':')[0]] = (rej[r.split(':')[0]] || 0) + 1;
      emit({ id: `rej:${x.sid}`, type: 'signal_rejected', T, signal_id: x.sid, canonical: x.g.canonical, long_venue: x.g.long_venue, short_venue: x.g.short_venue, reasons: x.v.reasons, detail: x.v.detail });
    }
    for (const x of ok) {
      const capReason = assetsOpen.has(x.g.canonical) ? 'asset_already_open' : slots <= 0 ? 'capacity_full' : (live.length + opened + 1) * 2 * cfg.leg_notional_usd > cfg.capital_usd * cfg.leverage ? 'capital_full' : null;
      if (capReason) {
        rej[capReason] = (rej[capReason] || 0) + 1;
        emit({ id: `rej:${x.sid}`, type: 'signal_rejected', T, signal_id: x.sid, canonical: x.g.canonical, long_venue: x.g.long_venue, short_venue: x.g.short_venue, reasons: [capReason], detail: x.v.detail, passed_validation: true });
        continue;
      }
      accepted++;
      emit({ id: `acc:${x.sid}`, type: 'signal_accepted', T, signal_id: x.sid, canonical: x.g.canonical, long_venue: x.g.long_venue, short_venue: x.g.short_venue, hold_h: x.v.best, detail: x.v.detail });
      const res = enter(x, view, cfg, emit, T);
      if (res === 'OPEN') { opened++; slots--; assetsOpen.add(x.g.canonical); }
    }
  }

  // 3. tick summary (equity = realized + unrealized of live trades; unrealized kept apart)
  const liveNow = [...st.trades.values()].filter(isLive);
  const unreal = liveNow.reduce((a, t) => a + (t.last_mark?.T === T && t.last_mark.unrealized_usd != null ? t.last_mark.unrealized_usd : 0), 0);
  const unrealKnown = liveNow.every((t) => t.last_mark?.T === T && t.last_mark.unrealized_usd != null);
  emit({ id: `tick:${iso(T)}`, type: 'tick', T, ts: iso(T), lag_min: view.lagMin ?? null, stale: !!view.stale, catch_up: !!view.catchUp,
    funnel, candidates: (view.candidates || []).length, accepted, opened, rejected_by: rej,
    open: liveNow.filter((t) => t.status === 'OPEN').length, exit_pending: liveNow.filter((t) => t.status === 'EXIT_PENDING').length,
    realized_usd: r6(st.realizedUsd), unrealized_usd: r6(unreal), unrealized_complete: unrealKnown });
  return out;
}

function enter(x, view, cfg, emit, T) {
  const { g, sid, v } = x;
  const tid = tradeId(sid);
  const baseE = { trade_id: tid, signal_id: sid, canonical: g.canonical, long_venue: g.long_venue, short_venue: g.short_venue, signal_T: T };
  const lq = v.lq, sq = v.sq;
  // PENDING_ENTRY: long leg first, then match its base quantity on the short leg
  const fl = fill(lq, 'buy', { usd: cfg.leg_notional_usd }, cfg);
  if (!fl.ok) { emit({ id: `ffail:${tid}`, type: 'trade_fill_failed', T, ...baseE, leg: 'long', reason: fl.reason }); return 'FILL_FAILED'; }
  const fs = fill(sq, 'sell', { qty: fl.qty }, cfg);
  if (!fs.ok || fs.frac < 1e-9) {
    // hedge failure rule: the filled leg is unwound at once at its opposite side of the same book
    const un = takerFill(lq, 'sell', { qty: fl.qty }, cfg);
    const realized = un.ok ? hedgeFailPnl(fl, un) : null;
    emit({ id: `hfail:${tid}`, type: 'trade_hedge_failed', T, ...baseE, filled_leg: 'long', failed_leg: 'short', reason: fs.reason || 'zero_fill', fill: fl, unwind: un.ok ? un : null,
      unwind_status: un.ok ? 'unwound' : 'unwind_unconfirmed', residual_qty: un.ok ? 0 : fl.qty,
      realized: realized || { net_usd: 0, unconfirmed: true } });
    return 'HEDGE_FAILED';
  }
  let partial = null, longFill = fl, shortFill = fs;
  if (fs.frac < 1 || fl.frac < 1) {
    // short filled less: trim the long to the same base quantity at the long's own bid (a real sell)
    const excess = fl.qty - fs.qty;
    if (excess > 1e-12) {
      const trim = takerFill(lq, 'sell', { qty: excess }, cfg);
      partial = { long_qty: fl.qty, short_qty: fs.qty, trimmed_qty: excess, trim: trim.ok ? trim : null, residual_qty: trim.ok ? 0 : excess };
      longFill = { ...fl, qty: fs.qty, fee_usd: fl.fee_usd * (fs.qty / fl.qty), slip_usd: fl.slip_usd * (fs.qty / fl.qty), notional_usd: fs.qty * fl.px };
      if (trim.ok) partial.trim_pnl_usd = excess * (trim.px - fl.px) - fl.fee_usd * (excess / fl.qty) - trim.fee_usd;
    }
    if (!partial) partial = { long_frac: fl.frac, short_frac: fs.frac, residual_qty: 0 };
  }
  const h = v.best;
  const schedule = { long: settlementsBetween(T, T + h * HOUR, lq.interval_h).map(iso), short: settlementsBetween(T, T + h * HOUR, sq.interval_h).map(iso) };
  emit({ id: `open:${tid}`, type: 'trade_open', T, ...baseE, hold_h: h, planned_exit_T: T + h * HOUR,
    legs: { long: legOf(lq, longFill), short: legOf(sq, shortFill) },
    entry_px_gap_bps: v.detail.px_gap_bps, expected: { ...v.detail.holds[h], k: v.detail.k, cost: v.detail.cost, basis: 'readings at entry × conservative k; exit book assumed equal to entry book' },
    schedule, partial, quality: { tier: tierOf([longFill, shortFill]), size_verified: longFill.size_verified && shortFill.size_verified },
    capital_used_usd: (longFill.notional_usd + shortFill.notional_usd) / cfg.leverage });
  return 'OPEN';
}

function legOf(q, f) {
  return { venue: q.venue, symbol: q.venue_symbol, interval_h: q.interval_h, taker_bps: q.taker_bps, qty: f.qty, entry: f };
}

function hedgeFailPnl(fl, un) {
  const price = fl.qty * (un.px - fl.px);
  const fees = fl.fee_usd + un.fee_usd;
  return { price_usd: price, fees_usd: fees, slip_usd: fl.slip_usd + un.slip_usd, funding_usd: 0, net_usd: price - fees };
}

function manageTrade(t, st, view, cfg, emit) {
  const T = view.T;
  // a) settlements due up to T, per open leg
  for (const side of ['long', 'short']) {
    const leg = t.legs[side];
    if (!leg.open) continue;
    for (const S of settlementsBetween(leg.last_settle_T, T, leg.interval_h)) {
      const rd = view.quote(leg.venue, t.canonical, S - HOUR);
      const ver = view.verified(leg.venue, leg.symbol, S);
      const notional = leg.qty * (rd?.mark ?? leg.entry.px);
      let cls, rate, amount;
      if (ver != null) { cls = 'settled_verified'; rate = ver * leg.interval_h; }
      else if (rd?.funding_1h != null) { cls = 'observed_estimate'; rate = rd.funding_1h * leg.interval_h; }
      else { cls = 'unverifiable'; rate = null; }
      amount = rate == null ? null : legFundingUsd(side, rate, notional);
      emit({ id: `fund:${t.trade_id}|${iso(S)}|${side}`, type: 'funding', T, S, trade_id: t.trade_id, leg: side, venue: leg.venue, class: cls, rate: rate == null ? null : r6(rate), rate_1h: rate == null ? null : rate / leg.interval_h, notional_usd: notional, amount_usd: amount });
    }
  }
  // b) late verification of earlier estimates (forward: funding_history can arrive after the tick)
  for (const f of t.funding) {
    if (f.class !== 'observed_estimate' || T - f.S > 48 * HOUR) continue;
    const leg = t.legs[f.leg];
    const ver = view.verified(leg.venue, leg.symbol, f.S);
    if (ver != null) emit({ id: `fver:${t.trade_id}|${iso(f.S)}|${f.leg}`, type: 'funding_verify', T, trade_id: t.trade_id, S: f.S, leg: f.leg, rate: ver * leg.interval_h, amount_usd: legFundingUsd(f.leg, ver * leg.interval_h, f.notional_usd), estimate_usd: f.amount_usd });
  }
  // c) mark at T (what an exit at T's touch would give)
  const lq = view.quote(t.long_venue, t.canonical, T);
  const sq = view.quote(t.short_venue, t.canonical, T);
  const m = markTrade(t, lq, sq, cfg);
  emit({ id: `mark:${t.trade_id}|${iso(T)}`, type: 'mark', T, trade_id: t.trade_id, ...m });
  // d) exit decision (OPEN only; the decision is separate from the fill)
  if (t.status === 'OPEN') {
    const why = exitReason(t, st, view, cfg, lq, sq, m);
    if (why) emit({ id: `exitdec:${t.trade_id}`, type: 'exit_decision', T, trade_id: t.trade_id, reason: why.reason, detail: why.detail });
  }
  // e) exit fills; a leg without a book stays open and its exposure is recorded, never priced
  if (t.status === 'EXIT_PENDING') {
    const missing = [], ready = [];
    for (const [side, q, s] of [['long', lq, 'sell'], ['short', sq, 'buy']]) {
      const leg = t.legs[side];
      if (!leg.open) continue;
      const f = fill(q, s, { qty: leg.qty }, cfg);
      if (f.ok && f.frac >= 1 - 1e-9) ready.push([side, f]);
      else missing.push({ leg: side, reason: f.reason || 'partial', qty: leg.qty });
    }
    // together: one leg is never closed alone because the other book is missing (that would leave a naked leg)
    if (!(cfg.exit_legs_together && missing.length)) for (const [side, f] of ready) emit({ id: `exitleg:${t.trade_id}|${side}`, type: 'exit_leg_fill', T, trade_id: t.trade_id, leg: side, fill: f });
    if (!t.legs.long.open && !t.legs.short.open) {
      emit({ id: `close:${t.trade_id}`, type: 'trade_closed', T, trade_id: t.trade_id, reason: t.exit_reason, realized: realize(t, cfg) });
    } else {
      emit({ id: `exitwait:${t.trade_id}|${iso(T)}`, type: 'exit_unfilled', T, trade_id: t.trade_id, missing, residual: missing.map((x) => ({ leg: x.leg, qty: x.qty, venue: t.legs[x.leg].venue })) });
      if (T - t.exit_decided_T >= cfg.exit_pending_max_h * HOUR && !t.abnormal) emit({ id: `abn:${t.trade_id}`, type: 'trade_abnormal', T, trade_id: t.trade_id, reason: 'exit_unconfirmed_too_long' });
    }
  }
}

export function markTrade(t, lq, sq, cfg) {
  const fund = fundingSum(t);
  const fees = t.legs.long.entry.fee_usd + t.legs.short.entry.fee_usd;
  const missing = !(midOf(lq) && midOf(sq));
  const res = { missing, funding_usd: fund.total, funding_verified_usd: fund.verified, entry_fees_usd: fees };
  if (midOf(lq)) { const x = takerFill(lq, 'sell', { qty: t.legs.long.qty }, cfg); res.long = { bid: lq.bid, ask: lq.ask, mid: midOf(lq), exit_px: x.ok ? x.px : null, pnl_usd: x.ok ? t.legs.long.qty * (x.px - t.legs.long.entry.px) : null, exit_fee_usd: x.ok ? x.fee_usd : null, mark: lq.mark }; }
  if (midOf(sq)) { const x = takerFill(sq, 'buy', { qty: t.legs.short.qty }, cfg); res.short = { bid: sq.bid, ask: sq.ask, mid: midOf(sq), exit_px: x.ok ? x.px : null, pnl_usd: x.ok ? t.legs.short.qty * (t.legs.short.entry.px - x.px) : null, exit_fee_usd: x.ok ? x.fee_usd : null, mark: sq.mark }; }
  // legs already exited contribute their realized leg P&L
  for (const side of ['long', 'short']) {
    const leg = t.legs[side];
    if (!leg.open && leg.exit) res[side] = { exited: true, pnl_usd: side === 'long' ? leg.qty * (leg.exit.px - leg.entry.px) : leg.qty * (leg.entry.px - leg.exit.px), exit_fee_usd: leg.exit.fee_usd };
  }
  if (res.long?.pnl_usd != null && res.short?.pnl_usd != null) {
    res.exit_cost_usd = (res.long.exit_fee_usd || 0) + (res.short.exit_fee_usd || 0);
    res.unrealized_usd = res.long.pnl_usd + res.short.pnl_usd + fund.total - fees - res.exit_cost_usd;
    res.unrealized_bps = (res.unrealized_usd / cfg.leg_notional_usd) * 1e4;
  } else { res.unrealized_usd = null; }
  if (res.long?.mid && res.short?.mid) res.px_gap_bps = ((res.short.mid - res.long.mid) / ((res.short.mid + res.long.mid) / 2)) * 1e4;
  return res;
}

function fundingSum(t) {
  let total = 0, verified = 0, est = 0, unver = 0;
  for (const f of t.funding) {
    if (f.amount_usd == null) { unver++; continue; }
    total += f.amount_usd;
    if (f.class === 'settled_verified') verified += f.amount_usd; else est += f.amount_usd;
  }
  return { total, verified, estimate: est, unverifiable_n: unver, n: t.funding.length };
}

function exitReason(t, st, view, cfg, lq, sq, m) {
  const T = view.T;
  if (st.manual.has(t.trade_id)) return { reason: 'manual_close' };
  if (t.missing_run >= cfg.missing_hours_risk) return { reason: 'risk_event', detail: { why: 'leg_data_missing', hours: t.missing_run } };
  if (lq?.oi_usd != null && sq?.oi_usd != null && (lq.oi_usd < cfg.min_oi_usd / 2 || sq.oi_usd < cfg.min_oi_usd / 2)) return { reason: 'risk_event', detail: { why: 'oi_collapse' } };
  for (const side of ['long', 'short']) {
    const p = m[side]?.pnl_usd;
    if (p != null && -p >= cfg.margin_loss_frac * (t.legs[side].entry.notional_usd / cfg.leverage)) return { reason: 'margin_risk', detail: { leg: side, pnl_usd: p } };
  }
  if (m.unrealized_bps != null && m.unrealized_bps <= -cfg.stop_loss_bps) return { reason: 'stop_loss', detail: { unrealized_bps: m.unrealized_bps } };
  if (m.px_gap_bps != null && t.entry_px_gap_bps != null && Math.abs(m.px_gap_bps - t.entry_px_gap_bps) >= cfg.divergence_bps) return { reason: 'price_divergence', detail: { px_gap_bps: m.px_gap_bps, entry: t.entry_px_gap_bps } };
  if (lq?.mark && sq?.mark) {
    const nl = t.legs.long.qty * lq.mark, ns = t.legs.short.qty * sq.mark;
    if (Math.abs(nl - ns) / cfg.leg_notional_usd >= cfg.imbalance_frac) return { reason: 'leg_imbalance', detail: { long_usd: nl, short_usd: ns } };
  }
  if (lq?.funding_1h != null && sq?.funding_1h != null) {
    const gap = sq.funding_1h - lq.funding_1h;
    if (gap < 0) return { reason: 'funding_reversal', detail: { gap_1h: gap } };
    const remain = Math.max(0, Math.round((t.planned_exit_T - T) / HOUR));
    if (remain > 0) {
      const ef = expectedFunding(lq, sq, T, remain, cfg.leg_notional_usd, 1);
      if (ef.settlements_long + ef.settlements_short > 0 && ef.usd <= 0) return { reason: 'next_settlement_ev_worse', detail: { expected_usd: ef.usd, remain_h: remain } };
    }
  }
  if (m.unrealized_bps != null && m.unrealized_bps >= cfg.take_profit_bps) return { reason: 'take_profit', detail: { unrealized_bps: m.unrealized_bps } };
  if (T >= t.planned_exit_T || T - t.entry_T >= cfg.max_hold_h * HOUR) return { reason: 'max_hold', detail: { held_h: (T - t.entry_T) / HOUR } };
  return null;
}

export function realize(t, cfg) {
  const L = t.legs.long, S = t.legs.short;
  const fills = [L.entry, S.entry, L.exit, S.exit];
  const midMove = L.qty * (L.exit.mid - L.entry.mid) + S.qty * (S.entry.mid - S.exit.mid);
  const slip = fills.reduce((a, f) => a + f.slip_usd, 0);
  const fees = fills.reduce((a, f) => a + f.fee_usd, 0);
  const price = L.qty * (L.exit.px - L.entry.px) + S.qty * (S.entry.px - S.exit.px);
  const fund = fundingSum(t);
  const trim = t.partial?.trim_pnl_usd ?? 0;
  const net = price + fund.total - fees + trim;
  const exitT = Math.max(L.exit_T, S.exit_T);
  const held = (exitT - t.entry_T) / HOUR;
  const gross = L.entry.notional_usd + S.entry.notional_usd;
  const allVerifiedFunding = fund.n > 0 && fund.verified !== 0 && t.funding.every((f) => f.class === 'settled_verified');
  const allDepth = fills.every((f) => f.size_verified);
  return {
    net_usd: net, price_usd: price, mid_move_usd: midMove, slip_usd: slip, fees_usd: fees,
    funding_usd: fund.total, funding_verified_usd: fund.verified, funding_estimate_usd: fund.estimate,
    funding_events: fund.n, funding_unverifiable: fund.unverifiable_n, trim_usd: trim,
    held_h: held, leg_exit_gap_h: Math.abs(L.exit_T - S.exit_T) / HOUR,
    expected_net_usd: t.expected?.net_usd ?? null, error_usd: t.expected?.net_usd != null ? net - t.expected.net_usd : null,
    ret_on_capital_bps: (net / cfg.capital_usd) * 1e4, ret_on_collateral_bps: (net / (gross / cfg.leverage)) * 1e4, ret_on_notional_bps: (net / gross) * 1e4,
    funding_basis: fund.n === 0 ? 'no_settlement' : allVerifiedFunding ? 'settled_verified' : 'includes_estimates',
    fill_basis: allDepth ? 'size_verified' : 'touch_only',
    verified: allVerifiedFunding && allDepth,
  };
}
