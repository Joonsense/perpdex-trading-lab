// dir2 minute signals (owner 2026-11-21 "진입신호가 오면 즉시 진입 ... 청산 신호가 보여지면 즉시"): pure pieces for dirwatch.mjs.
// The hourly runner judges cells on CLOSED 1h bars. Between closes, dirwatch builds the forming bar of the current hour from
// the live HL mid (open = last close, high/low = the mids seen this hour, close = mid now) and asks each PROMOTED cell the same
// signalAt question on it. A cell that is flat on a coin and fires now gets a signal with ts_in = the forming bar's close
// time, which is exactly the ts_in the hourly replay gives that trade once the bar closes with the signal still on, so a
// confirmed trade keeps its position and an unconfirmed one (signal gone at the close) is closed by the hourly lab exit.
// Exits that do not wait for the hour ride on the position itself (direxec planDir): the cell's ATR stop, the cell's hold
// time, the hard stop and the trail.
import { prep, signalAt, STOP_ATR, holdOk } from './strategy.mjs';
import { buildFam } from './engine.mjs';

export const HOUR = 3600_000;

// in memory high/low of the forming bar per coin, reset when the hour changes
export function makeTracker() {
  const m = new Map();
  return {
    see(coin, px, now) {
      const t = Math.floor(now / HOUR) * HOUR;
      const x = m.get(coin);
      if (!x || x.t !== t) m.set(coin, { t, h: px, l: px });
      else { x.h = Math.max(x.h, px); x.l = Math.min(x.l, px); }
      return m.get(coin);
    },
    get: (coin) => m.get(coin),
  };
}

// closed bars + the forming bar; null when the closed bars are stale (the last closed hour is not yet in the file)
export function withForming(bars, now, mid, seen = null) {
  if (!bars?.length || !(mid > 0)) return null;
  const t = Math.floor(now / HOUR) * HOUR;
  const last = bars.at(-1);
  if (last[0] !== t - HOUR) return null;
  const o = last[4];
  const h = Math.max(o, mid, seen?.t === t ? seen.h : mid);
  const l = Math.min(o, mid, seen?.t === t ? seen.l : mid);
  return [...bars, [t, o, h, l, mid, 0]];
}

// BTC return over win_h hours using the forming bar's close
export function crashState(btcBars, { ret = -0.10, win_h = 168 } = {}) {
  if (!btcBars || btcBars.length <= win_h) return { on: false, r: null };
  const c0 = btcBars.at(-1 - win_h)[4], c1 = btcBars.at(-1)[4];
  const r = c1 / c0 - 1;
  return { on: r <= ret, r: Math.round(r * 1e4) / 1e4 };
}

// minute ring of BTC mids (dirwatch memory): the fastest window, drop from the highest mid of the last win_m minutes
export function makeRing(keep_m = 30) {
  const a = [];
  return {
    push(px, now) { if (px > 0) a.push([now, px]); while (a.length && a[0][0] < now - keep_m * 60_000) a.shift(); },
    drop(win_m, now) {
      const xs = a.filter(([t]) => t >= now - win_m * 60_000);
      if (xs.length < 2) return null;
      const hi = Math.max(...xs.map((x) => x[1]));
      return xs.at(-1)[1] / hi - 1;
    },
  };
}

const retOver = (bars, h) => (bars && bars.length > h ? bars.at(-1)[4] / bars.at(-1 - h)[4] - 1 : null);
const pct = (r) => `${(r * 100).toFixed(1)}%`;

// every window at once (owner 2026-11-21 "7일만 ... 몇분 몇시간 ... 즉각적으로"):
//   btcBars  closed bars + forming bar (dirwatch) or closed bars (hourly)
//   ring     makeRing() or null (the hourly runner has no minute ring)
//   coolUntil ms from the last fast hit (persisted by the caller), coinBars {coin: bars with forming}
// -> { on, why, hits: [{win, r}], r168, cool_until, coins: {coin: why} }
export function crashGuard({ btcBars, ring = null, now = Date.now(), lim, coolUntil = 0, coinBars = {} }) {
  const hits = [];
  const r168 = retOver(btcBars, lim.crash_win_h);
  if (r168 != null && r168 <= lim.crash_btc_ret) hits.push({ win: `${lim.crash_win_h}h`, r: r168, slow: true });
  for (const w of lim.crash_fast || []) {
    const r = w.win_m ? ring?.drop(w.win_m, now) ?? null : retOver(btcBars, w.win_h);
    if (r != null && r <= w.ret) hits.push({ win: w.win_m ? `${w.win_m}m` : `${w.win_h}h`, r });
  }
  let cool = coolUntil || 0;
  if (hits.some((h) => !h.slow)) cool = Math.max(cool, now + (lim.crash_cool_h || 0) * HOUR);
  const cooling = !hits.length && cool > now;
  const why = hits.length ? `crash guard: BTC ${hits.map((h) => `${h.win} ${pct(h.r)}`).join(', ')}`
    : cooling ? `crash guard: cooling down until ${new Date(cool).toISOString().slice(11, 16)}Z after a fast drop` : null;
  const coins = {};
  if (lim.crash_coin_1h) for (const [coin, b] of Object.entries(coinBars)) {
    const r = retOver(b, 1);
    if (r != null && r <= lim.crash_coin_1h) coins[coin] = `coin drop: ${coin} 1h ${pct(r)}`;
  }
  const rd = (x) => (x == null ? null : Math.round(x * 1e4) / 1e4);
  return { on: !!why, why, hits: hits.map((h) => ({ win: h.win, r: rd(h.r) })), r168: rd(r168), cool_until: cool > now ? cool : 0, coins };
}

// promoted cells x prepped series with the forming bar -> cells with verdict.open = minute entries only
//   cells: [{id, side, cfg, is, live, open: [{coin}] (the hourly replay's open trades)}]
export function minuteCells({ cells, P, btcKey = 'BTC' }) {
  const btc = P[btcKey] || null;
  const btcIdx = btc ? new Map(Array.from(btc.t, (t, i) => [t, i])) : null;
  const out = [];
  for (const c of cells) {
    if (!c.live || !c.cfg) continue;
    const busy = new Set((c.open || []).map((x) => x.coin));
    const open = [];
    for (const [coin, p] of Object.entries(P)) {
      if (busy.has(coin)) continue;   // one position per coin per cell: the replay already holds it
      const i = p.n - 1;
      const s = signalAt(p, i, c.cfg, btc, btcIdx);
      if (s !== c.side) continue;
      const entry = p.c[i];
      open.push({ coin, side: s, ts_in: (p.t[i] + HOUR) / 1000, entry, stop: entry - s * (c.cfg.S || STOP_ATR) * p.atr[i], src: 'signal' });
    }
    out.push({ id: c.id, side: c.side, cfg: c.cfg, is: c.is, verdict: { live: true, open } });
  }
  return out;
}

// the fam dirwatch hands to planDir / stepDir: held coins keep their own signal (no lab exit from the minute loop),
// new coins come from minuteCells through buildFam (conflict = none, cap counts held, best IS t first)
export function minuteFam({ cells, P, universe, book, maxOpen }) {
  const fam = buildFam({ cells: minuteCells({ cells, P }), universe, bookOpen: book.open, maxOpen });
  for (const [coin, pos] of Object.entries(book.open)) fam.signals[coin] = { vid: pos.vid, side: pos.side, ts_in: pos.lab_ts };
  return fam;
}

// promoted cells from state.json with their cfg from candidates.json
export function liveCells(st, cand) {
  const cfgOf = new Map((cand?.cells || []).map((c) => [c.id, c.cfg]));
  return (st?.cells || []).filter((c) => c.live && cfgOf.get(c.id) && holdOk(cfgOf.get(c.id))).map((c) => ({ ...c, cfg: cfgOf.get(c.id) }));
}

// read helpers kept here so dirwatch stays thin
//   fundOf  coin -> Binance funding rows (only when a promoted cell is the funding family), else null
export function prepAll(barsOf, coins, now, mids, tracker, fundOf = null) {
  const P = {};
  for (const c of coins) {
    const mid = mids[c];
    if (!(mid > 0)) continue;
    const seen = tracker ? tracker.see(c, mid, now) : null;
    const b = withForming(barsOf(c), now, mid, seen);
    if (b && b.length > 400) P[c] = prep(b, fundOf ? fundOf(c) : null);
  }
  return P;
}
