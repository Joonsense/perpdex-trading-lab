// Executable spot vs perp on Bybit (owner 2026-11-18: real orders only when the probability weighted EV beats the
// opportunity cost). The main spot_perp book marks the spot leg at the perp index and assumes the coin can be
// borrowed, so it is flagged and can never pass the real order gate. This book trades the same signals the way a
// real order would: perp and spot at Bybit's live bid and ask, the short spot leg only when Bybit margin says the
// coin is borrowable, hourly borrow interest at the rate published that hour, and funding from Bybit's settled
// history over the exact holding window. Public endpoints only, no keys, no orders.
//
// Pure core (stepReal) plus a thin fetch layer (fetchBybit, bybitSettled) so tests never touch the network.
import { HOUR, RULES, takerOf, SPOT_TAKER_BPS, ENGINE_VERSION } from './config.mjs';

export const REAL_TYPE = 'spot_perp_real';
export const REAL_RULES = Object.freeze({ venue: 'bybit', hold_h: RULES.sp_hold_h, grace_h: 6, min_net_bps: 0 });
const BYBIT = 'https://api.bybit.com';
const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100 + 0); // + 0 turns -0 into 0

export function newRealBook() { return { engine: ENGINE_VERSION, mode: 'forward_real', open: [], trades: [], skipped: {} }; }

async function getJ(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  const j = await r.json();
  if (j.retCode !== 0) throw new Error(`bybit ${j.retCode} ${j.retMsg}`);
  return j.result;
}

// One live market view: spot and linear tickers plus the margin borrow table. Three public calls.
export async function fetchBybit() {
  const [spot, lin, mar] = await Promise.all([
    getJ(`${BYBIT}/v5/market/tickers?category=spot`),
    getJ(`${BYBIT}/v5/market/tickers?category=linear`),
    getJ(`${BYBIT}/v5/spot-margin-trade/data?vipLevel=No%20VIP`),
  ]);
  const px = (list) => Object.fromEntries(list.filter((t) => +t.bid1Price > 0 && +t.ask1Price > 0).map((t) => [t.symbol, { bid: +t.bid1Price, ask: +t.ask1Price, ...(+t.openInterestValue > 0 ? { oi: +t.openInterestValue } : {}) }]));
  const borrow = {};
  for (const g of mar.vipCoinList || []) for (const x of g.list || []) borrow[x.currency] = { ok: !!x.borrowable && +x.hourlyBorrowRate > 0, hourly: +x.hourlyBorrowRate || null };
  return { at: Date.now(), spot: px(spot.list || []), perp: px(lin.list || []), borrow };
}

// funding the perp leg received over (from, to]: a long receives minus the rate, a short receives the rate
export async function bybitSettled(sym, from, to) {
  const res = await getJ(`${BYBIT}/v5/market/funding/history?category=linear&symbol=${sym}&startTime=${from}&endTime=${to}&limit=200`);
  return (res.list || []).map((x) => [+x.fundingRateTimestamp, +x.fundingRate]).filter(([t]) => t > from && t <= to);
}

// which signals can be traded for real right now, and why the others cannot
export function realCandidates(opps, mkt) {
  const out = [], why = {};
  const no = (k) => { why[k] = (why[k] || 0) + 1; };
  for (const o of opps) {
    if (o.type !== 'spot_perp') continue;
    const perp = o.instruments?.find((i) => i.kind === 'perp');
    if (perp?.venue !== REAL_RULES.venue) { no('not_bybit'); continue; }
    if (!((o.net_bps ?? -1) >= REAL_RULES.min_net_bps)) { no('edge_below_min'); continue; }
    const sym = `${o.c}USDT`;
    if (perp.sym && perp.sym !== sym) { no('perp_symbol_scaled'); continue; } // 1000PEPE style contracts
    const longPerp = perp.side === 'long';
    if (!mkt.perp[sym]) { no('no_perp_quote'); continue; }
    if (!mkt.spot[sym]) { no('no_bybit_spot'); continue; }
    if (longPerp && !mkt.borrow[o.c]?.ok) { no('not_borrowable'); continue; }
    out.push({ o, sym, side: longPerp ? 1 : -1 }); // side: +1 long perp and short spot, -1 short perp and long spot
  }
  return { cands: out, why };
}

const fees = () => 2 * (takerOf(REAL_RULES.venue, null).bps + SPOT_TAKER_BPS);

// leg returns in bps of notional at the given prices (entry fills taken at the touch, exit at the touch)
function legBps(p, perpExit, spotExit) {
  const perp = p.side * (perpExit / p.e.perp - 1), spot = -p.side * (spotExit / p.e.spot - 1);
  return { perp: perp * 1e4, spot: spot * 1e4 };
}

// One step at wall clock time mkt.at. settled(sym, from, to) returns [[ts, rate]] for the funding leg.
export async function stepReal(book, mkt, opps, settled) {
  const now = mkt.at, ev = { opened: 0, closed: 0, accrued: 0, skipped: {} };
  const skip = (k) => { ev.skipped[k] = (ev.skipped[k] || 0) + 1; book.skipped[k] = (book.skipped[k] || 0) + 1; };
  // 1. accrue borrow interest at this hour's published rate, refresh last seen prices, close what is due
  const still = [];
  for (const p of book.open) {
    const hrs = Math.max(0, (now - p.last_at) / HOUR);
    if (p.side > 0) {
      const rate = mkt.borrow[p.c]?.hourly ?? p.last_rate;
      p.borrow_bps += (rate ?? 0) * hrs * 1e4; p.last_rate = rate ?? p.last_rate; ev.accrued++;
    }
    p.last_at = now;
    const pq = mkt.perp[p.sym], sq = mkt.spot[p.sym];
    if (pq && sq) p.last = { perp: p.side > 0 ? pq.bid : pq.ask, spot: p.side > 0 ? sq.ask : sq.bid };
    const due = now >= p.entry_at + REAL_RULES.hold_h * HOUR;
    const late = now >= p.entry_at + (REAL_RULES.hold_h + REAL_RULES.grace_h) * HOUR;
    if (!due || (!(pq && sq) && !late)) { still.push(p); continue; }
    let fund = null;
    try { fund = (await settled(p.sym, p.entry_at, now)).reduce((a, [, r]) => a + r, 0); } catch { fund = null; } // sum of settled rates
    const fundMissing = fund == null;
    if (fundMissing) { if (!late) { still.push(p); continue; } fund = 0; skip('funding_unavailable'); }
    const fundBps = -p.side * fund * 1e4; // long perp (+1) receives minus the rate, short perp receives the rate
    const l = legBps(p, p.last.perp, p.last.spot);
    const pnl = l.perp + l.spot + fundBps - p.fee - p.borrow_bps;
    book.trades.push({ id: p.id, key: p.key, type: REAL_TYPE, c: p.c, sym: p.sym, side: p.side > 0 ? 'long_perp' : 'short_perp',
      entry_T: p.entry_at, exit_T: now, held_h: r2((now - p.entry_at) / HOUR), perp_bps: r2(l.perp), spot_bps: r2(l.spot), funding_bps: r2(fundBps),
      borrow_bps: r2(p.borrow_bps), cost_bps: r2(p.fee), pnl_bps: r2(pnl), pnl_usd: r2((pnl / 1e4) * RULES.notional_usd),
      reason: pq && sq ? 'max_hold' : 'exit_quote_missing', edge_bps: p.edge_bps, tier: fundMissing ? 'flagged' : 'clean', flags: fundMissing ? ['funding_unavailable'] : [], funding_settled: !fundMissing });
    ev.closed++;
  }
  book.open = still;
  // 2. open new positions at the live touch: one per key
  const busy = new Set(book.open.map((p) => p.key));
  const { cands, why } = realCandidates(opps, mkt);
  for (const [k, n] of Object.entries(why)) ev.skipped[k] = (ev.skipped[k] || 0) + n;
  for (const { o, sym, side } of cands) {
    const key = `${o.c}:${REAL_RULES.venue}:${side > 0 ? 'long_perp' : 'short_perp'}`;
    if (busy.has(key)) continue;
    const pq = mkt.perp[sym], sq = mkt.spot[sym];
    const e = { perp: side > 0 ? pq.ask : pq.bid, spot: side > 0 ? sq.bid : sq.ask };
    book.open.push({ id: `${REAL_TYPE}:${key}:${now}`, key, c: o.c, sym, side, entry_at: now, last_at: now, e, last: { perp: side > 0 ? pq.bid : pq.ask, spot: side > 0 ? sq.ask : sq.bid },
      fee: fees(), borrow_bps: 0, last_rate: side > 0 ? mkt.borrow[o.c].hourly : null, edge_bps: o.net_bps ?? null });
    busy.add(key); ev.opened++;
  }
  book.last_at = now;
  return ev;
}

// borrow table snapshot kept for later study (no public history exists): only borrowable coins, compact
export const borrowSnapshot = (mkt) => ({ at: new Date(mkt.at).toISOString(), hourly: Object.fromEntries(Object.entries(mkt.borrow).filter(([, v]) => v.ok).map(([c, v]) => [c, v.hourly])) });
