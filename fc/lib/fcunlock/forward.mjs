// Forward paper ledger for the unlock basket hedge (owner 2026-11-19 "바스켓 헤지는 전진 페이퍼로 걸고").
// Designed AFTER the past test was seen (the alt basket control showed the edge), so past data does not count as a pass:
// only trades registered before their entry day, filled from daily snapshots taken after that, are judged.
// Rule ub-1, fixed 2026-11-19 before any forward data:
//   event   cliff to insiders or private sale >= 1% of the supply (UNLOCK in unlock.mjs), Binance USDT perp matched
//   entry   short the token and long the equal weighted alt basket at the close of (event day - 7), $1,000 per leg
//   exit    both legs at the close of (event day + 1)
//   cost    taker 5bp + slippage 5bp (estimate) per side per leg = 40bp per trade
//   funding estimate from each daily snapshot's last funding rate x 3 (8 hour venues), token short receives,
//           basket long pays the basket mean; flagged as an estimate
//   predicted net 144bp per trade (past basket excess 184bp at E7 X1 minus 40bp cost)
// Paper only. No order path, no keys.
import { DAY, UNLOCK, extractEvents, matchPerp } from './unlock.mjs';

export const UB = Object.freeze({ version: 'ub-1', entry_before_days: 7, exit_after_days: 1, notional_usd: 1000, cost_bp: 40,
  clip: 0.5, min_names: 10, late_entry_max_ms: DAY, predicted_bp: 144, min_trades: 30, horizon_days: 45 });

// close of day d is at d + DAY (same clock as the past test)
export const entryTs = (evDay, cfg = UB) => evDay - cfg.entry_before_days * DAY + DAY;
export const exitTs = (evDay, cfg = UB) => evDay + cfg.exit_after_days * DAY + DAY;

// Binance premiumIndex (all symbols) -> snapshot { t, px: {sym: mark}, fr: {sym: lastFundingRate} }, USDT perps only
export function snapFromPremium(rows, t) {
  const px = {}, fr = {};
  for (const r of rows || []) {
    if (!/USDT$/.test(r.symbol)) continue;
    const m = +r.markPrice; if (!(m > 0)) continue;
    px[r.symbol] = m; fr[r.symbol] = +r.lastFundingRate || 0;
  }
  return { t, px, fr };
}

// Equal weighted alt basket return between two snapshots (BTC excluded, clipped). null if too few common names.
export function basketRet(a, b, cfg = UB) {
  let s = 0, n = 0;
  for (const [sym, p0] of Object.entries(a.px)) {
    if (sym === 'BTCUSDT') continue;
    const p1 = b.px[sym]; if (!(p0 > 0 && p1 > 0)) continue;
    s += Math.max(-cfg.clip, Math.min(cfg.clip, p1 / p0 - 1)); n++;
  }
  return n >= cfg.min_names ? s / n : null;
}
// Chain the basket through every snapshot between from and to (daily rebalanced like the past index).
export function basketChain(snaps, fromT, toT, cfg = UB) {
  const xs = snaps.filter((s) => s.t >= fromT && s.t <= toT).sort((x, y) => x.t - y.t);
  if (xs.length < 2 || xs[0].t !== fromT || xs.at(-1).t !== toT) return null;
  let lvl = 1;
  for (let i = 1; i < xs.length; i++) { const r = basketRet(xs[i - 1], xs[i], cfg); if (r == null) return null; lvl *= 1 + r; }
  return lvl - 1;
}
export const basketFunding = (snap) => { const v = Object.entries(snap.fr).filter(([s]) => s !== 'BTCUSDT').map(([, r]) => r); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0; };

// Upcoming events from emission docs, matched to perps in the latest snapshot. Only events whose entry is still ahead.
export function upcoming(docs, symbols, snap, now, cfg = UB) {
  const uni = Object.fromEntries(Object.entries(snap.px).map(([s, m]) => [s, { k: [[snap.t, 0, 0, 0, m]] }]));
  const out = [];
  for (const d of docs) {
    const s = symbols[d?.metadata?.token];
    if (!s?.symbol) continue;
    const m = matchPerp(s.symbol, s.price, uni, now);
    if (!m || m.rejected) continue;
    for (const ev of extractEvents(d, UNLOCK)) {
      const tIn = entryTs(ev.day, cfg);
      if (tIn <= now || ev.day > now + cfg.horizon_days * DAY) continue;
      out.push({ id: `${m.sym}:${new Date(ev.day).toISOString().slice(0, 10)}`, name: d.name, symbol: s.symbol, sym: m.sym, ev_day: ev.day, frac: ev.frac, entry_ts: tIn, exit_ts: exitTs(ev.day, cfg) });
    }
  }
  return out;
}

export function newBook(now) { return { version: UB.version, started_at: now, pending: {}, open: {}, closed: [], skipped: {} }; }

// One daily step. snaps = every stored snapshot (sorted or not), cur = the snapshot just taken.
// registerOnly: an off schedule run (snapshot not near the 00:00 UTC close) only registers new events.
export function step(book, cur, snaps, events, now, cfg = UB, { registerOnly = false } = {}) {
  const log = [];
  const skip = (k) => { book.skipped[k] = (book.skipped[k] || 0) + 1; };
  // 1. register: an event is only eligible if first seen before its entry time (pre registration)
  for (const e of events) if (e.entry_ts > now && !book.pending[e.id] && !book.open[e.id] && !book.closed.some((c) => c.id === e.id)) { book.pending[e.id] = { ...e, registered_at: now }; log.push(`등록 ${e.id}`); }
  if (registerOnly) { book.last_at = now; return log; }
  // 2. entries due: first snapshot at or after the entry close, at most one day late
  for (const [id, e] of Object.entries(book.pending)) {
    if (cur.t < e.entry_ts) continue;
    delete book.pending[id];
    if (cur.t - e.entry_ts > cfg.late_entry_max_ms) { skip('missed_entry'); log.push(`진입 놓침 ${id}`); continue; }
    const p = cur.px[e.sym];
    if (!(p > 0)) { skip('no_price_at_entry'); continue; }
    book.open[id] = { ...e, entry_at: cur.t, entry_px: p, entry_delay_ms: cur.t - e.entry_ts, funding_bp: 0, marks: [] };
    log.push(`진입 ${id} @ ${p}`);
  }
  // 3. marks, funding estimate, exits
  for (const [id, o] of Object.entries(book.open)) {
    if (cur.t <= o.entry_at) continue;
    const p = cur.px[o.sym];
    if (cur.t > (o.last_fund_t ?? o.entry_at)) {
      o.funding_bp += ((cur.fr[o.sym] || 0) * 3 - basketFunding(cur) * 3) * 1e4;
      o.last_fund_t = cur.t;
    }
    const bk = basketChain(snaps, o.entry_at, cur.t, cfg);
    if (p > 0) o.last = { t: cur.t, px: p, token_ret: p / o.entry_px - 1, basket_ret: bk };
    if (cur.t >= o.exit_ts) {
      delete book.open[id];
      if (!(p > 0) || bk == null) { skip(!(p > 0) ? 'no_price_at_exit' : 'basket_gap'); log.push(`청산 불가 ${id} (${!(p > 0) ? '가격 없음' : '바스켓 공백'})`); continue; }
      const priceBp = (bk - (p / o.entry_px - 1)) * 1e4;
      const net = priceBp + o.funding_bp - cfg.cost_bp;
      book.closed.push({ id, sym: o.sym, name: o.name, ev_day: o.ev_day, frac: o.frac, entry_ts: o.entry_at, exit_ts: cur.t, exit_delay_ms: cur.t - o.exit_ts,
        token_ret: p / o.entry_px - 1, basket_ret: bk, price_bp: priceBp, funding_bp_est: o.funding_bp, cost_bp: cfg.cost_bp, net_bp: net, net_usd: net / 1e4 * cfg.notional_usd });
      log.push(`청산 ${id} ${net.toFixed(1)}bp`);
    }
  }
  book.last_at = now;
  return log;
}

export function summary(book, cfg = UB) {
  const xs = book.closed.map((c) => c.net_bp), n = xs.length;
  const mean = n ? xs.reduce((a, b) => a + b, 0) / n : null;
  const sd = n > 2 ? Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : null;
  const t = sd ? mean / (sd / Math.sqrt(n)) : null;
  const verdict = n < cfg.min_trades ? `표본 부족 ${n}/${cfg.min_trades}` : t >= 2 && mean >= 0.7 * cfg.predicted_bp ? '전진 통과 (운영자 승인 전 진입 없음)' : '전진 미달';
  return { n, mean_bp: mean, t, predicted_bp: cfg.predicted_bp, open: Object.keys(book.open).length, pending: Object.keys(book.pending).length, verdict };
}
