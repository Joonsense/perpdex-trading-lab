// pulse-1 (owner 2026-11-20 "신호가 오거나 감지되면 계속해서 보고 ... 포지션에 진입하면 1분 혹은 30초마다 ... 급변하거나 이슈가
//클것같으면 무리가없는선에서 1초 ~ 3초 또는 5초마다"): the between-scans watcher for the exec venues.
//   quotes  Lighter and Extended from the gap recorder's websocket books (FCOPP_DIR/gaprec/tob.json, written every second,
//           no REST), Hyperliquid l2Book through the shared hl-info budget only for legs that need it.
//   cadence idle 10s (local file only), armed HL pair 60s, open real position 5s (HL leg 30s), hot 2s (HL 3s), extreme
//           1s (HL 2s). Hot / extreme come from the position's own numbers (pnl move per minute, distance to stop,
//           target or max hold) and cool down after cool_ms of calm. HL errors and budget waits back off to 30s.
//   paper   every non retired strategy variant (lib/fcopp/strategy.mjs) trades the same signals with its own target,
//           stop, hold and entry bar, at the touch with taker fees: the record that decides which variant leads.
//   real    runExec is called only when there is a decision (an exit due on fresh quotes, or an entry whose pair gate
//           is on), at most every exec_every_ms, under the exec lock shared with the hourly scan.
// All numbers are agent proposed values (2026-11-20).
import fs from 'node:fs';
import path from 'node:path';
import { takerOf } from './config.mjs';
import { fp, readJ, writeJ, appendL, FORWARD_BOOKS } from './store.mjs';
import { detectPriceGap } from './detect.mjs';
import { canonicalize } from '../venues.mjs';

export const PULSE = Object.freeze({
  version: 'pulse-1',
  // owner 2026-11-20 "포지션에 진입했다면 1초~3초마다 트랙킹 ... 진입도 너무 늦게 나오면 안됨": the local books are read
  // every 3 s even when idle (a file read, no venue call), 2 s with a signal or position, 1 s when it moves fast.
  // HL legs are REST calls on the shared weight budget: 3 s for an open position, 2 s hot, 1 s extreme.
  tick_ms: { idle: 3_000, open: 2_000, hot: 1_000, extreme: 1_000 },
  hl_ms: { armed: 60_000, signal: 3_000, open: 3_000, hot: 2_000, extreme: 1_000 },
  arm_band_bps: 15,                  // HL pairs within this of the entry bar are watched (scan writes the list)
  arm_max: 8,
  hot: { move_bps_min: 15, sl_frac: 0.5, tp_near_bps: 3, hold_left_min: 10 },
  extreme: { move_bps_min: 40, sl_frac: 0.8 },
  cool_ms: 120_000,
  signal_ms: 120_000,                // a pair that reached the bar is watched fast this long
  tob_stale_ms: 5_000,
  unit_tol: 0.2,                     // a fresh mid more than 20% off the reference price is a unit mismatch, ignored
  exec_every_ms: 5_000,
  // venue reads (positions + balances, one sidecar state call per venue): fast while a real position is open, slow
  // otherwise; a mismatch must show on 2 reads in a row with no exec in between before it counts (agent proposed values)
  venue_ms: { idle: 15 * 60_000, open: 60_000, hot: 30_000, extreme: 30_000 },
  venue_quiet_ms: 20_000,
  backoff_max_ms: 30_000,
  reentry_ms: 10 * 60_000,           // a paper variant does not re-enter the same pair this soon after an exit
  keep_trades: 5000,
  liq_penalty_bps: 100,               // paper liquidation: fee and slippage of the forced close (agent proposed value)
  liq_frac: 0.9,                     // a leg is liquidated after moving liq_frac / lev against itself
  keep_log_days: 14,                 // pulse/*.jsonl older than this is deleted (size bound)
});

export const TOB_FILE = () => fp('gaprec', 'tob.json');
export const BOOK_FILE = () => fp('pulse_book.json');
export const WATCH_FILE = () => fp('pulse_watch.json');
export const STATE_FILE = () => fp('pulse_state.json');
const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
const day = (t) => new Date(t).toISOString().slice(0, 10);
export const logPulse = (ev, now = Date.now()) => appendL(fp('pulse', `${day(now)}.jsonl`), { at: new Date(now).toISOString(), ...ev });

// gaprec tob.json { at, q: { C: { cat, extended: {sym, bid, ask, ts}, lighter: {sym, bid, ask, ts} } } } -> detector quotes
export function tobQuotes(tob, now = Date.now(), lim = PULSE) {
  const out = [];
  if (!tob?.q || !(now - (tob.at ?? 0) <= lim.tob_stale_ms)) return out;
  for (const [c, x] of Object.entries(tob.q)) for (const v of ['extended', 'lighter']) {
    const b = x[v];
    if (!(b?.bid > 0 && b.ask > 0 && b.ask >= b.bid) || !(now - (b.ts ?? 0) <= lim.tob_stale_ms)) continue;
    out.push({ src: 'live_bbo', venue: v, sym: b.sym, c, ts: b.ts, bid: b.bid, ask: b.ask, mark: (b.bid + b.ask) / 2, f1h: null, oi: x.oi?.[v] ?? null,
      spread: ((b.ask - b.bid) / ((b.ask + b.bid) / 2)) * 1e4, spread_src: 'book', cat: x.cat ?? null });
  }
  return out;
}

// HL pairs worth a closer look (scan side): net within arm_band_bps of the bar, best first. quotes = this hour's live quotes.
export function armList(quotes, { venues = ['lighter', 'extended', 'hyperliquid'], bar = 10, lim = PULSE } = {}) {
  const by = new Map();
  for (const q of quotes || []) if (venues.includes(q.venue) && q.bid > 0 && q.ask >= q.bid) (by.get(q.c) || by.set(q.c, []).get(q.c)).push(q);
  const out = [];
  for (const [c, qs] of by) for (const a of qs) for (const b of qs) {
    if (a === b || a.venue === b.venue || (a.venue !== 'hyperliquid' && b.venue !== 'hyperliquid')) continue;
    const mid = (a.bid + a.ask + b.bid + b.ask) / 4;
    const gap = ((b.bid - a.ask) / mid) * 1e4;
    const cost = 2 * (takerOf(a.venue, a.cat).bps + takerOf(b.venue, b.cat).bps) + (((a.ask - a.bid) / mid) + ((b.ask - b.bid) / mid)) * 1e4 / 2;
    const net = gap - cost;
    if (net < bar - lim.arm_band_bps) continue;
    out.push({ key: `${c}:${a.venue}>${b.venue}`, c, net_bps: r2(net), legs: [a, b].map((q) => ({ venue: q.venue, sym: q.sym, px: (q.bid + q.ask) / 2, cat: q.cat ?? null, oi: q.oi ?? null })) });
  }
  return out.sort((x, y) => y.net_bps - x.net_bps).slice(0, lim.arm_max);
}

// net bp of a pair closed now at the touch (long sells at bid, short buys at ask), round trip taker fees included
export function pairPnlBps(longPx, shortPx, a, s) {
  if (!(a?.bid > 0 && s?.ask > 0 && longPx > 0 && shortPx > 0)) return null;
  const fees = 2 * (takerOf(a.venue, a.cat).bps + takerOf(s.venue, s.cat).bps);
  return ((a.bid - longPx) / longPx + (shortPx - s.ask) / shortPx) * 1e4 - fees;
}

// exit rule shared by the paper variants and real positions: gap closed (no target), target, stop, max hold
export function exitOf({ pnl, a, s, held_h, params }) {
  const { tp_bps = null, sl_bps = null, max_hold_h = 24 } = params || {};
  if (pnl != null) {
    if (tp_bps == null) { const mid = (a.bid + a.ask + s.bid + s.ask) / 4; if ((s.ask - a.bid) / mid <= 0) return 'gap_closed'; }
    else if (pnl >= tp_bps) return 'take_profit';
    if (sl_bps != null && pnl <= -sl_bps) return 'stop_loss';
  }
  if (held_h >= max_hold_h) return pnl == null ? 'max_hold_no_quote' : 'max_hold';
  return null;
}

// how fast one real position is watched. hist = [{t, pnl}] of this position (newest last)
export function heatOf({ pnl, hist = [], params = {}, held_h = 0, now = Date.now(), lim = PULSE }) {
  if (pnl == null) return 'open';
  const ago = hist.filter((h) => now - h.t <= 60_000 && h.pnl != null);
  const move = ago.length ? Math.max(...ago.map((h) => Math.abs(pnl - h.pnl))) : 0;
  const sl = params.sl_bps, tp = params.tp_bps, left_min = ((params.max_hold_h ?? 24) - held_h) * 60;
  if (move >= lim.extreme.move_bps_min || (sl != null && pnl <= -sl * lim.extreme.sl_frac)) return 'extreme';
  if (move >= lim.hot.move_bps_min || (sl != null && pnl <= -sl * lim.hot.sl_frac) || (tp != null && pnl >= tp - lim.hot.tp_near_bps) || left_min <= lim.hot.hold_left_min) return 'hot';
  return 'open';
}
const RANK = { idle: 0, open: 1, hot: 2, extreme: 3 };
export const hotter = (a, b) => (RANK[a] >= RANK[b] ? a : b);
// level held for cool_ms after the last time it was reached, then drops back
export function settle(prev, want, now, lim = PULSE) {
  if (!prev || RANK[want] >= RANK[prev.level]) return { level: want, since: now };
  return now - prev.since >= lim.cool_ms ? { level: want, since: now } : prev;
}

export const newPulseBook = () => ({ version: PULSE.version, open: {}, trades: [], last_exit: {} });

// one paper step for every variant. variants = [{id, ver, params, state}], opps from detectPriceGap on fresh quotes,
// Q = Map 'venue:sym' -> quote. Returns closed trades (also pushed to book.trades).
export function paperStep(book, variants, opps, Q, now = Date.now(), lim = PULSE, regime = null) {
  const closed = [];
  for (const v of variants) {
    if (v.state === 'retired') continue;
    const open = (book.open[v.id] ||= {});
    for (const [key, p] of Object.entries(open)) {
      const a = Q.get(`${p.long.venue}:${p.long.sym}`), s = Q.get(`${p.short.venue}:${p.short.sym}`);
      const pnl = pairPnlBps(p.long.px, p.short.px, a, s);
      const liq = liqOf(p, a, s);
      const reason = liq ? 'liquidated' : exitOf({ pnl, a, s, held_h: (now - p.entry_T) / 3_600_000, params: p.params });
      if (!reason || reason === 'max_hold_no_quote' && now - p.entry_T < (p.params.max_hold_h + 1) * 3_600_000) continue;
      const t = { type: 'price_gap', src: 'pulse', sync: true, key, c: p.c, variant: v.id, ver: p.ver, entry_T: p.entry_T, exit_T: now, reason,
        pnl_bps: r2((pnl ?? p.last_pnl ?? 0) - (liq ? lim.liq_penalty_bps : 0)), entry_net_bps: p.entry_net_bps, regime: p.regime ?? null, cat: p.cat ?? null, session: p.session ?? null,
        ...(p.params.lev ? { lev: p.params.lev, roe_bps: r2(((pnl ?? p.last_pnl ?? 0) - (liq ? lim.liq_penalty_bps : 0)) * p.params.lev) } : {}), held_min: Math.round((now - p.entry_T) / 60_000) };
      delete open[key]; book.last_exit[`${v.id}|${key}`] = now;
      book.trades.push(t); closed.push(t);
    }
    for (const p of Object.values(open)) { const a = Q.get(`${p.long.venue}:${p.long.sym}`), s = Q.get(`${p.short.venue}:${p.short.sym}`); const x = pairPnlBps(p.long.px, p.short.px, a, s); if (x != null) p.last_pnl = r2(x); }
    const coins = new Set(Object.values(open).map((p) => p.c));
    for (const o of opps) {
      if (!(o.net_bps >= (v.params.min_net_bps ?? 10)) || coins.has(o.c) || open[o.key]) continue;
      const rwa = o.instruments.some((i) => /RWA/i.test(i.cat || '')) || (o.quality?.flags || []).includes('rwa_market_hours');
      if (!!v.params.rwa !== rwa) continue; // rwa variants take only RWA pairs, the others only crypto (as the real path)
      if ((o.quality?.flags || []).some((f) => ['suspect_gap', 'mixed_quote_source', ...(v.params.rwa ? [] : ['rwa_market_hours'])].includes(f))) continue;
      if (now - (book.last_exit[`${v.id}|${o.key}`] ?? 0) < lim.reentry_ms) continue;
      const [iL, iS] = o.instruments;
      open[o.key] = { c: o.c, entry_T: now, ver: v.ver, params: { ...v.params }, entry_net_bps: r2(o.net_bps), regime, cat: rwa ? 'RWA' : 'Crypto', ...(rwa ? { session: sessionOf(now) } : {}), long: { venue: iL.venue, sym: iL.sym, px: iL.px }, short: { venue: iS.venue, sym: iS.sym, px: iS.px } };
      coins.add(o.c);
    }
  }
  if (book.trades.length > lim.keep_trades) book.trades = book.trades.slice(-lim.keep_trades);
  return closed;
}

// trades the real gate reads besides the hourly books: the champion's pulse trades on its current version
// Open positions count too, marked to market at their last read (last_pnl) as of now: leaving them out showed only the
// winners that closed at take profit and hid the losers still held (2026-11-21: 27 closed +13.0bp, 18 open -4.4bp).
export function openMarks(v, book, now = Date.now()) {
  return Object.entries(book?.open?.[v.id] || {}).filter(([, p]) => p.ver === v.ver && Number.isFinite(p.last_pnl))
    .map(([key, p]) => ({ type: 'price_gap', src: 'pulse', sync: true, mark: true, key, c: p.c, variant: v.id, ver: p.ver, entry_T: p.entry_T, exit_T: now,
      reason: 'open_mark', pnl_bps: p.last_pnl, entry_net_bps: p.entry_net_bps, regime: p.regime ?? null, cat: p.cat ?? null, held_min: Math.round((now - p.entry_T) / 60_000) }));
}
export function championPulseTrades(reg, book = readJ(BOOK_FILE()), { marks = true, now = Date.now() } = {}) {
  const v = reg?.variants?.[reg?.champion];
  if (!v || !book?.trades) return [];
  return [...book.trades.filter((t) => t.variant === v.id && t.ver === v.ver).map((t) => ({ ...t, sync: true })), ...(marks ? openMarks(v, book, now) : [])];
}
// the hourly forward books in the form the gate reads (paper_live trades are one moment reads: sync)
export function forwardGateTrades() {
  return FORWARD_BOOKS.flatMap((f) => (readJ(fp(f))?.trades || []).map((t) => (f === 'paper_live.json' ? { ...t, sync: true } : t)));
}

// a fresh quote kept only when its mid is near the reference (same unit, same asset)
export function sameUnit(q, refPx, lim = PULSE) {
  if (!(refPx > 0) || !(q?.bid > 0)) return !!q;
  return Math.abs((q.bid + q.ask) / 2 / refPx - 1) <= lim.unit_tol;
}
export const unitOk = (venue, sym) => (canonicalize(venue, sym)?.multiplier || 1) === 1;

// fresh opportunities from a quote set, through the same detector the scan uses
export function oppsOf(quotes, now = Date.now()) {
  if (quotes.length < 2) return [];
  return detectPriceGap({ T: now, quotes, prev: new Map() }).opps.filter((o) => o.instruments.every((i) => unitOk(i.venue, i.sym)));
}

export function writeState(st) { writeJ(STATE_FILE(), st); }
export function readWatch() { return readJ(WATCH_FILE()) || { items: [] }; }

// how soon the next venue read is due: positions open -> by heat, none -> balances only, slowly
export function venueEvery(level, open, lim = PULSE) {
  if (!open) return lim.venue_ms.idle;
  return lim.venue_ms[level] ?? lim.venue_ms.open;
}
// a venue difference counts only when the book did not move around the read and the last read saw the same difference
export function venueMismatch({ diff, prev, bookAtBefore, bookAtAfter, lastExec, now, lim = PULSE }) {
  if (!diff?.length) return { confirmed: false, pending: [] };
  if (bookAtBefore !== bookAtAfter || now - (lastExec || 0) < lim.venue_quiet_ms) return { confirmed: false, pending: [] };
  const same = diff.filter((d) => (prev || []).includes(d));
  return { confirmed: same.length > 0, pending: diff };
}

// market state from the 1 s books: each coin's 5 min price move on one venue, median over coins.
// calm < 8 bp, wild >= 30 bp (agent proposed values). Each paper trade carries the state it opened in, so every
// strategy's record splits by market state and the best one per state shows once enough trades exist.
export const REGIME = Object.freeze({ window_ms: 5 * 60_000, sample_ms: 10_000, calm_bps: 8, wild_bps: 30, min_coins: 5, venue: 'lighter' });
export function trackMoves(hist, quotes, now, lim = REGIME) {
  for (const q of quotes) {
    if (q.venue !== lim.venue || !(q.mark > 0)) continue;
    const h = (hist[q.c] ||= []);
    if (!h.length || now - h.at(-1).t >= lim.sample_ms) h.push({ t: now, px: q.mark });
    while (h.length && now - h[0].t > lim.window_ms) h.shift();
  }
  const moves = [];
  for (const [c, h] of Object.entries(hist)) {
    if (!h.length || now - h.at(-1).t > 2 * lim.sample_ms) { delete hist[c]; continue; }
    if (h.length >= 3 && h.at(-1).t - h[0].t >= lim.window_ms / 2) {
      const px = h.map((x) => x.px);
      moves.push(((Math.max(...px) - Math.min(...px)) / px[0]) * 1e4);
    }
  }
  return moves;
}
export function regimeOf(moves, lim = REGIME) {
  if (moves.length < lim.min_coins) return null;
  const m = [...moves].sort((a, b) => a - b), med = m[Math.floor(m.length / 2)];
  return { level: med < lim.calm_bps ? 'calm' : med >= lim.wild_bps ? 'wild' : 'normal', move_bps: r2(med), coins: m.length };
}

// paper liquidation: either leg moved liq_frac / lev against itself since entry (each leg carries its own margin)
export function liqOf(p, a, s, lim = PULSE) {
  const lev = p?.params?.lev;
  if (!(lev > 1) || !a || !s) return false;
  const lim1 = lim.liq_frac / lev;
  const longLoss = (p.long.px - a.bid) / p.long.px, shortLoss = (s.ask - p.short.px) / p.short.px;
  return longLoss >= lim1 || shortLoss >= lim1;
}
// RWA session by UTC clock: weekend (Fri 21:00 .. Sun 22:00), us_hours (Mon..Fri 13:30..20:00), else off_hours
export function sessionOf(now) {
  const d = new Date(now), wd = d.getUTCDay(), m = d.getUTCHours() * 60 + d.getUTCMinutes();
  if (wd === 6 || (wd === 5 && m >= 21 * 60) || (wd === 0 && m < 22 * 60)) return 'weekend';
  return wd >= 1 && wd <= 5 && m >= 13 * 60 + 30 && m < 20 * 60 ? 'us_hours' : 'off_hours';
}
// size bound: daily pulse logs older than keep_log_days are removed
export function pruneLogs(now = Date.now(), lim = PULSE) {
  const dir = fp('pulse'); let n = 0;
  try { for (const f of fs.readdirSync(dir)) { const d = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f)?.[1]; if (d && now - Date.parse(d) > lim.keep_log_days * 86_400_000) { fs.unlinkSync(path.join(dir, f)); n++; } } } catch {}
  return n;
}
