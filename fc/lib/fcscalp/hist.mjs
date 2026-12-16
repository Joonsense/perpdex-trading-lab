// Scalp history replay (owner 2026-11-21 "과거데이터가 있으니 ... 다양하게 데이터를 활용하고 진행할수있다는것도 경우의 수로").
// REFERENCE ONLY: the owner's lock "과거 데이터는 참고만" stands. A replay result never promotes a cell; promotion stays the forward
// paper gate (rules.mjs). The replay tells which cells held up in which regime so new cells can be pre registered and the
// forward C sample read with a prior.
//
// Source: Binance USDT-M daily aggTrades (data.binance.vision, public, free). HL keeps no quote history, so:
//   mid    = the last Binance trade price of each second (a proxy of the HL mid; Binance leads HL on most coins)
//   spread = a fixed per coin spread, the HL live median from our own 10 s bars (the venue we trade on)
//   flow   = taker buy and sell notional from is_buyer_maker (buyer maker = the taker sold)
// The cells, features, exits, cost and paper engine are the live ones (rules.mjs, paper.mjs, bars.mjs) run on that tape,
// one call per coin second. The crash guard is the live one: BTC Binance 1h bars + the forming hour from the tape, the
// 15 minute ring from the tape, the 2 h cooldown, the coin 1h drop.
import { makeBarMaker, makeSeries, BAR_S } from './bars.mjs';
import { makePaper } from './paper.mjs';
import { guardKindOf, regimeOf } from './rules.mjs';
import { crashGuard, makeRing, withForming } from '../fcdir2/live.mjs';
import { DIR_EXEC } from '../fcopp/direxec.mjs';

export const HIST_BIG_USD = 100_000;
const HOUR_MS = 3600_000;

// aggTrades csv lines -> per second records [sec, last, buy_usd, sell_usd, n, big] in time order (header line skipped).
// Incremental so a 300 MB day streams through: agg.line(l) per line, agg.done() -> records
export function makeSecAgg({ bigUsd = HIST_BIG_USD } = {}) {
  const out = [];
  let cur = null;
  const flush = () => { if (cur) out.push([cur[0], cur[1], Math.round(cur[2]), Math.round(cur[3]), cur[4], cur[5]]); };
  return {
    line(line) {
      if (!line || line.charCodeAt(0) > 57) return;   // header or blank
      const f = line.split(',');
      const px = +f[1], qty = +f[2], ms = +f[5];
      if (!(px > 0) || !(qty > 0) || !(ms > 0)) return;
      const sec = Math.floor(ms / 1000), usd = px * qty, sell = f[6].trim().toLowerCase() === 'true';
      if (!cur || cur[0] !== sec) { flush(); cur = [sec, px, 0, 0, 0, 0]; }
      cur[1] = px;
      if (sell) cur[3] += usd; else cur[2] += usd;
      cur[4]++; if (usd >= bigUsd) cur[5]++;
    },
    done() { flush(); cur = null; return out; },
  };
}
export function secondsOf(csv, opt) {
  const a = makeSecAgg(opt);
  for (const l of csv.split('\n')) a.line(l);
  return a.done();
}

// one day of tape -> closed paper trades tagged with the guard, as live would have tagged them
//   tape     {coin: [[sec, last, buy, sell, n, big], ...]}  (BTC required for the guard and btc24)
//   bars1h   {coin: Binance 1h bars [t_ms, o, h, l, c, v]} (BTC required; history before the day is enough)
//   spread   {coin: bp} fixed quoted spread
//   from, to seconds; entries stop at to - no_entry_tail_s so time exits fall inside the tape
export function replayDay({ tape, bars1h, spread, from, to, cells, lim = DIR_EXEC, noEntryTailS = 7200, coolUntil = 0 }) {
  const coins = Object.keys(tape).filter((c) => tape[c]?.length && spread[c] > 0);
  const maker = makeBarMaker();
  const series = makeSeries();
  const paper = makePaper(cells ? { cells } : {});
  const ring = makeRing();
  const quotes = new Map();
  const idx = Object.fromEntries(coins.map((c) => [c, 0]));
  const closedBars = Object.fromEntries(Object.entries(bars1h).map(([c, b]) => [c, b]));
  const trades = [];
  let guard = { why: null, coins: {}, hits: [] }, btcSide = 0, cool = coolUntil;
  const hourly = {};  // coin -> {t, h, l} of the forming hour from the tape
  const quote = (c) => quotes.get(c) || null;
  const regimeLog = [];
  const upto = new Map();
  for (let s = from; s < to; s++) {
    for (const c of coins) {
      const a = tape[c];
      while (idx[c] < a.length && a[idx[c]][0] < s) idx[c]++;
      const r = a[idx[c]];
      if (!r || r[0] !== s) continue;
      const mid = r[1], h = spread[c] / 2e4, bid = mid * (1 - h), ask = mid * (1 + h);
      maker.bbo(c, bid, ask);
      if (r[2]) maker.trade({ coin: c, buy: true, usd: r[2] });
      if (r[3]) maker.trade({ coin: c, buy: false, usd: r[3] });
      quotes.set(c, { bid, ask, t: s });
      for (const tr of paper.onQuote(c, bid, ask, s)) trades.push(tr);
      const ht = Math.floor(s * 1000 / HOUR_MS) * HOUR_MS, f = hourly[c];
      hourly[c] = f && f.t === ht ? { t: ht, h: Math.max(f.h, mid), l: Math.min(f.l, mid), c: mid } : { t: ht, h: mid, l: mid, c: mid };
      if (c === 'BTC') ring.push(mid, s * 1000);
    }
    if (s % 60 === 0) {
      const now = s * 1000;
      const formed = (c) => {
        const b = closedBars[c]; const f = hourly[c];
        if (!b || !f) return null;
        let k = upto.get(c);
        if (!k || k.t !== f.t) {   // closed hours before the forming one, last 200 (cached per hour)
          let lo = 0, hi = b.length;
          while (lo < hi) { const m = (lo + hi) >> 1; if (b[m][0] + HOUR_MS <= f.t) lo = m + 1; else hi = m; }
          k = { t: f.t, bars: b.slice(Math.max(0, lo - 200), lo) };
          upto.set(c, k);
        }
        return withForming(k.bars, now, f.c, f);
      };
      const btc = formed('BTC');
      const coinBars = {};
      for (const c of coins) { const b = formed(c); if (b) coinBars[c] = b; }
      if (btc) {
        guard = crashGuard({ btcBars: btc, ring, now, lim, coolUntil: cool, coinBars });
        cool = guard.cool_until || cool;
        btcSide = btc.length > 24 ? Math.sign(btc.at(-1)[4] / btc.at(-25)[4] - 1) : 0;
        const rg = regimeOf(guard);
        if (!regimeLog.length || regimeLog.at(-1).regime !== rg) regimeLog.push({ s, regime: rg, why: guard.why });
      }
    }
    if ((s + 1) % BAR_S === 0) {
      const t = s + 1 - BAR_S;
      const bars = maker.close(coins);
      series.push(t, bars);
      for (const tr of paper.sweep(s + 1, quote)) trades.push(tr);
      if (s + 1 < to - noEntryTailS) {
        const opened = paper.onBar({ t: t + BAR_S, series, quote, btcSide, blocked: (c) => (s + 1 - (quotes.get(c)?.t || 0) > 30 ? 'stale quote' : null) });
        for (const p of opened) {
          const g = guard.coins[p.coin] || guard.why;
          if (g) { p.guard = g; p.guard_kind = guard.coins[p.coin] ? 'coin' : guardKindOf(guard.why); }
        }
      }
    }
  }
  for (const tr of paper.sweep(to + 86400, quote)) trades.push(tr);   // anything left closes at the last quote
  return { trades, regimeLog, cool };
}

// day labels from BTC 1h bars with the live guard (15 m ring left out): {date: {none, slow, blocked}} hours
export function dayRegimes(btcBars, { lim = DIR_EXEC, fromDate = '2023-01-01' } = {}) {
  const days = {};
  let cool = 0;
  for (let i = lim.crash_win_h + 2; i < btcBars.length; i++) {
    const now = btcBars[i][0] + HOUR_MS;
    const g = crashGuard({ btcBars: btcBars.slice(i - lim.crash_win_h - 1, i + 1), now, lim, coolUntil: cool });
    cool = g.cool_until || cool;
    const d = new Date(btcBars[i][0]).toISOString().slice(0, 10);
    if (d < fromDate) continue;
    const x = days[d] || (days[d] = { none: 0, slow: 0, blocked: 0 });
    x[regimeOf(g)]++;
  }
  return days;
}

// PRE REGISTERED day sample (2026-11-21, before any replay ran): every day since 2023 with >= 12 slow only hours (the C
// regime is rare, all of it is taken), the most recent 12 days with >= 6 blocked hours at least 3 days apart, and 12
// days with 24 none hours spread evenly over the period (A control). The days are fixed by this rule, not picked by result.
export function pickDays(days, { slowH = 12, blockedH = 6, nBlocked = 12, nNone = 12, gapD = 3, last = null } = {}) {
  const ds = Object.keys(days).sort().filter((d) => !last || d <= last);
  const slow = ds.filter((d) => days[d].slow >= slowH);
  const blocked = [];
  for (const d of [...ds].reverse()) {
    if (blocked.length >= nBlocked) break;
    if (days[d].blocked < blockedH || slow.includes(d)) continue;
    if (blocked.some((x) => Math.abs(Date.parse(x) - Date.parse(d)) < gapD * 86400_000)) continue;
    blocked.push(d);
  }
  const noneAll = ds.filter((d) => days[d].none >= 24);
  const none = [];
  for (let k = 0; k < nNone && noneAll.length; k++) none.push(noneAll[Math.floor((k + 0.5) * noneAll.length / nNone)]);
  return { slow, blocked: blocked.reverse(), none };
}
