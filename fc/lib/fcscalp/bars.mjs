// Scalp data (owner 2026-11-21 "단타데이터도 계속해서 수집"): 10 second bars per coin from the HL bbo and trades streams.
// Pure pieces, no I/O. One bar = [o, h, l, c, spr_bps, buy_usd, sell_usd, n, big] where o..c are bbo mids, spr_bps the
// mean quoted spread over the bar, buy/sell the taker notional, n the prints and big the prints of at least big_usd.
// A coin with no update in a bar repeats its last mid (o = h = l = c) with zero flow, so every bar slot exists.
export const BAR_S = 10;
export const BIG_USD = 100_000;
export const KEEP_BARS = 720;   // 2 hours of 10 s bars in memory per coin (the 1 h vol window + the longest lookback)

const sig6 = (x) => Number(x.toPrecision(6));
const r2 = (x) => Math.round(x * 100) / 100;

export function makeBarMaker({ barS = BAR_S, bigUsd = BIG_USD } = {}) {
  const cur = new Map();    // coin -> forming bar
  const last = new Map();   // coin -> last mid
  const slot = (tMs) => Math.floor(tMs / 1000 / barS) * barS;
  const get = (coin) => {
    let b = cur.get(coin);
    if (!b) { const m = last.get(coin); b = { o: m ?? null, h: m ?? -Infinity, l: m ?? Infinity, c: m ?? null, sprSum: 0, sprN: 0, buy: 0, sell: 0, n: 0, big: 0 }; cur.set(coin, b); }
    return b;
  };
  return {
    slot,
    bbo(coin, bid, ask) {
      if (!(bid > 0) || !(ask > 0) || ask < bid) return;
      const mid = (bid + ask) / 2, b = get(coin);
      if (b.o == null) b.o = mid;
      b.h = Math.max(b.h, mid); b.l = Math.min(b.l, mid); b.c = mid;
      b.sprSum += (ask - bid) / mid * 1e4; b.sprN++;
      last.set(coin, mid);
    },
    trade(t) {
      const b = get(t.coin);
      if (t.buy) b.buy += t.usd; else b.sell += t.usd;
      b.n++; if (t.usd >= bigUsd) b.big++;
    },
    // close the forming bars: {coin: bar} for every coin that has a price; starts the next bar from the last mid
    close(coins) {
      const out = {};
      for (const coin of coins) {
        const b = cur.get(coin), m = last.get(coin);
        if (m == null) continue;
        if (!b || b.o == null) { out[coin] = [sig6(m), sig6(m), sig6(m), sig6(m), null, Math.round(b?.buy || 0), Math.round(b?.sell || 0), b?.n || 0, b?.big || 0]; continue; }
        out[coin] = [sig6(b.o), sig6(b.h), sig6(b.l), sig6(b.c), b.sprN ? r2(b.sprSum / b.sprN) : null, Math.round(b.buy), Math.round(b.sell), b.n, b.big];
      }
      cur.clear();
      return out;
    },
    last: (coin) => last.get(coin) ?? null,
  };
}

// six 10 s bars of one coin -> one 1 minute bar (same shape; spread = mean of the bars that had quotes)
export function rollup(bars) {
  const xs = bars.filter(Boolean);
  if (!xs.length) return null;
  const spr = xs.map((b) => b[4]).filter((x) => x != null);
  return [xs[0][0], Math.max(...xs.map((b) => b[1])), Math.min(...xs.map((b) => b[2])), xs.at(-1)[3], spr.length ? r2(spr.reduce((a, x) => a + x, 0) / spr.length) : null,
    xs.reduce((a, b) => a + b[5], 0), xs.reduce((a, b) => a + b[6], 0), xs.reduce((a, b) => a + b[7], 0), xs.reduce((a, b) => a + b[8], 0)];
}

// Warm start rows (2026-11-23): a restart for a code change leaves a 40..240 s hole in the bar file, and the old warm
// start stopped at the first hole over 3 bars, so after each restart the cells waited up to 2 h (KEEP_BARS) for their
// vol window. A hole up to max_gap_s is filled with flat zero flow bars (what the bar maker writes for a quiet coin),
// a longer hole still cuts. Rows must reach to within 60 s of now. Returns the rows to push, at most keep of them.
export const WARM = Object.freeze({ max_gap_s: 300, fresh_s: 60 });
export function warmRows(rows, nowS, keep = KEEP_BARS, W = WARM, barS = BAR_S) {
  const xs = rows.filter((r) => r && Number.isFinite(r.t) && r.c).sort((a, b) => a.t - b.t);
  if (!xs.length || xs.at(-1).t < nowS - W.fresh_s) return [];
  let i = xs.length - 1;
  while (i > 0 && xs[i].t - xs[i - 1].t <= W.max_gap_s && xs.length - i < keep) i--;
  const out = [];
  for (let k = i; k < xs.length; k++) {
    const r = xs[k], p = out.at(-1);
    if (p && r.t - p.t > barS) {
      const flat = Object.fromEntries(Object.entries(p.c).map(([coin, b]) => [coin, [b[3], b[3], b[3], b[3], null, 0, 0, 0, 0]]));
      for (let t = p.t + barS; t < r.t; t += barS) out.push({ t, c: flat });
    }
    if (!p || r.t > p.t) out.push(r);
  }
  return out.slice(-keep);
}

// rolling series per coin (bounded): t (s), close, spread, buy, sell
export function makeSeries(keep = KEEP_BARS) {
  const m = new Map();
  return {
    push(t, bars) {
      for (const [coin, b] of Object.entries(bars)) {
        const a = m.get(coin) || [];
        if (a.length && a.at(-1).t >= t) continue;
        a.push({ t, c: b[3], spr: b[4], buy: b[5], sell: b[6] });
        if (a.length > keep) a.splice(0, a.length - keep);
        m.set(coin, a);
      }
    },
    get: (coin) => m.get(coin) || [],
    coins: () => [...m.keys()],
    size: () => [...m.values()].reduce((a, x) => a + x.length, 0),
  };
}
