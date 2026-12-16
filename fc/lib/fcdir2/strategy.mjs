// dir2 strategy (owner 2026-11-21): directional, both sides, top 15 HL coins, 1h bars, entries the moment a bar closes.
// Family = time series momentum (tsmom, the lab family whose forward record is the only positive one) with a REGIME
// filter, so a long is only taken in an up regime and a short only in a down regime (the 11-21 split: shorts +158bp,
// longs -105bp in a falling market = the side was right, the regime was missing).
// Pre registered grid (fixed before any result was seen, 2026-11-21):
//   L   lookback bars       4, 12, 24
//   th  return threshold    0.5, 1.0  x ATR14/close
//   R   regime              none | own (close vs EMA168 of the coin) | btc (BTC close vs its EMA168)
//   H   max hold bars       6, 24
//   stop 2 ATR14 from entry, intrabar (high/low), checked before the time exit
// Entry at the NEXT bar open after the signal bar closes (what the live runner does seconds after the close).
// Cost per round trip: 2 x (HL taker 4.5bp + slippage 3bp) = 15bp. Funding not counted (shorts mostly receive it in a
// falling market; stated in the report). One position per coin per config; a signal while in a position is ignored.

export const COST_BPS = 15;
export const GRID = Object.freeze({ L: [4, 12, 24], th: [0.5, 1.0], R: ['none', 'own', 'btc'], H: [6, 24] });
export const STOP_ATR = 2;
export const EMA_N = 168;
export const ATR_N = 14;

// Stage 2 (pre registered 2026-11-21 AFTER stage 1 failed on IS, BEFORE any stage 2 result): slow trend, multi day holds, so the
// 15bp round trip is small next to the move. Stop in hourly ATR units scaled for the longer hold (S).
export const GRID2 = Object.freeze({ L: [72, 168, 336], th: [0, 1.0, 2.0], R: ['none', 'own', 'btc'], H: [72, 168], S: [4, 8] });
// Stage 4 = funding family (pre registered 2026-11-21 upgrade round, written BEFORE any stage 4 result was seen):
// crowding contrarian on Binance USDT-M funding (per 8h equivalent). Mean of the last F settlements minus the 0.01% base;
// above +th = longs crowded -> short, below -th = shorts crowded -> long. Regime filter as tsmom (none | btc). Hold H, stop
// S x hourly ATR. Carry: the funding a held position pays or receives is added to the trade (this family's thesis is the
// crowd pays), Binance rates as the estimate of HL's.
export const GRID4 = Object.freeze({ F: [3, 21], th: [0.0002, 0.0005], R: ['none', 'btc'], H: [24, 72], S: [4, 8] });
export const FUND_BASE = 0.0001;
export const cfgId = (c) => c.fam === 'fund' ? `fund F${c.F} th${Math.round(c.th * 1e4)} ${c.R} H${c.H} S${c.S}` : `tsmom L${c.L} th${c.th} ${c.R} H${c.H}${c.S && c.S !== STOP_ATR ? ` S${c.S}` : ''}`;
export function grid(stage = 1) {
  const out = [];
  if (stage === 4) {
    for (const F of GRID4.F) for (const th of GRID4.th) for (const R of GRID4.R) for (const H of GRID4.H) for (const S of GRID4.S) out.push({ fam: 'fund', F, th, R, H, S });
    return out;
  }
  if (stage === 2) {
    for (const L of GRID2.L) for (const th of GRID2.th) for (const R of GRID2.R) for (const H of GRID2.H) for (const S of GRID2.S) out.push({ L, th, R, H, S, scale: true });
    return out;
  }
  for (const L of GRID.L) for (const th of GRID.th) for (const R of GRID.R) for (const H of GRID.H) out.push({ L, th, R, H, S: STOP_ATR });
  return out;
}

// bars: [[t, o, h, l, c, v]] -> {t, o, h, l, c, atr, ema}; fund: [[t_ms, rate, interval_h]] (optional) ->
// fT settlement times, fR rate per 8h equivalent, fRaw raw rate, fi[i] = last settlement at or before bar i's close
export function prep(bars, fund = null) {
  const n = bars.length;
  const t = new Float64Array(n), o = new Float64Array(n), h = new Float64Array(n), l = new Float64Array(n), c = new Float64Array(n);
  const atr = new Float64Array(n).fill(NaN), ema = new Float64Array(n).fill(NaN);
  for (let i = 0; i < n; i++) { [t[i], o[i], h[i], l[i], c[i]] = bars[i]; }
  let a = 0, e = 0;
  const k = 2 / (EMA_N + 1);
  for (let i = 0; i < n; i++) {
    const tr = i ? Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1])) : h[i] - l[i];
    a = i < ATR_N ? (a * i + tr) / (i + 1) : a + (tr - a) / ATR_N;   // Wilder
    if (i >= ATR_N - 1) atr[i] = a;
    e = i ? e + k * (c[i] - e) : c[i];
    if (i >= EMA_N - 1) ema[i] = e;
  }
  const p = { n, t, o, h, l, c, atr, ema };
  if (fund?.length) {
    const m = fund.length;
    p.fT = new Float64Array(m); p.fR = new Float64Array(m); p.fRaw = new Float64Array(m);
    for (let j = 0; j < m; j++) { p.fT[j] = fund[j][0]; p.fRaw[j] = fund[j][1]; p.fR[j] = fund[j][1] * 8 / (fund[j][2] || 8); }
    p.fi = new Int32Array(n).fill(-1);
    for (let i = 0, j = -1; i < n; i++) { const close = t[i] + 3600_000; while (j + 1 < m && p.fT[j + 1] <= close) j++; p.fi[i] = j; }
  }
  return p;
}

// funding carry (bps, signed for the position) of settlements in (tIn, tOut] ms
export function carryBps(p, side, tIn, tOut) {
  if (!p.fT) return 0;
  let s = 0;
  for (let j = 0; j < p.fT.length; j++) { const t = p.fT[j]; if (t > tOut) break; if (t > tIn) s += p.fRaw[j]; }
  return -side * s * 1e4;
}

// regime of a bar index: +1 up, -1 down, 0 unknown
const regimeAt = (p, i) => (Number.isFinite(p.ema[i]) ? (p.c[i] > p.ema[i] ? 1 : -1) : 0);

// side wanted at bar i (signal on the close of bar i), 0 = none
export function signalAt(p, i, cfg, btc = null, btcIdx = null) {
  if (cfg.fam === 'fund') {
    if (!p.fi || !Number.isFinite(p.atr[i])) return 0;
    const j = p.fi[i];
    if (j < cfg.F - 1 || p.fT[j] < p.t[i] - 24 * 3600_000) return 0;   // no settlement within a day = stale feed
    let m = 0; for (let k = j - cfg.F + 1; k <= j; k++) m += p.fR[k];
    const d = m / cfg.F - FUND_BASE;
    const s = d > cfg.th ? -1 : d < -cfg.th ? 1 : 0;
    if (!s || cfg.R === 'none') return s;
    const reg = cfg.R === 'own' ? regimeAt(p, i) : (btc && btcIdx ? (() => { const jj = btcIdx.get(p.t[i]); return jj == null ? 0 : regimeAt(btc, jj); })() : 0);
    return reg === s ? s : 0;
  }
  if (i < cfg.L || !Number.isFinite(p.atr[i]) || !(p.c[i - cfg.L] > 0)) return 0;
  const r = p.c[i] / p.c[i - cfg.L] - 1;
  const th = cfg.th * p.atr[i] / p.c[i] * (cfg.scale ? Math.sqrt(cfg.L / 4) : 1);   // stage 2: threshold scales with the lookback's noise (1h ATR x sqrt(L/4))
  const s = r > th ? 1 : r < -th ? -1 : 0;
  if (!s || cfg.R === 'none') return s;
  const reg = cfg.R === 'own' ? regimeAt(p, i) : (btc && btcIdx ? (() => { const j = btcIdx.get(p.t[i]); return j == null ? 0 : regimeAt(btc, j); })() : 0);
  return reg === s ? s : 0;
}

// full replay of one config on one coin -> trades [{coin, side, ts_in (sec), ts_out, entry, exit, bps (net), why}]
// only: 1 or -1 = that side alone (a resting side never blocks the other). openAt: when the last trade is still open at the end it is returned with open: true (forward paper uses it)
// tail: the live runner sees closed bars only, so a signal on the LAST closed bar opens now at its close (the next bar's open,
// ts_in = its open time); the next replay, once that bar exists, yields the same ts_in, so the live position keeps its signal.
export function runCoin(coin, p, cfg, { btc = null, btcIdx = null, from = 0, cost = COST_BPS, only = 0, tail = false } = {}) {
  const out = [];
  let pos = null;
  for (let i = 0; i < p.n; i++) {
    if (pos) {
      // bar i is held: stop intrabar first, then time exit at the close
      const stopHit = pos.side === 1 ? p.l[i] <= pos.stop : p.h[i] >= pos.stop;
      if (stopHit) {
        const px = pos.side === 1 ? Math.min(pos.stop, p.o[i]) : Math.max(pos.stop, p.o[i]);   // gap through the stop fills at the open
        out.push(close(pos, px, p.t[i] + 3600_000, 'stop'));
        pos = null;
      } else if (i - pos.i0 + 1 >= cfg.H) {
        out.push(close(pos, p.c[i], p.t[i] + 3600_000, 'time'));
        pos = null;
      }
    }
    if (!pos && i + 1 < p.n && p.t[i + 1] >= from) {
      const s = signalAt(p, i, cfg, btc, btcIdx);
      if (s && (!only || s === only)) {
        const entry = p.o[i + 1];
        pos = { coin, side: s, i0: i + 1, ts_in: p.t[i + 1] / 1000, entry, stop: entry - s * (cfg.S || STOP_ATR) * p.atr[i], sig_t: p.t[i] };
      }
    } else if (!pos && tail && i === p.n - 1 && p.t[i] + 3600_000 >= from) {
      const s = signalAt(p, i, cfg, btc, btcIdx);
      if (s && (!only || s === only)) pos = { coin, side: s, i0: p.n, ts_in: (p.t[i] + 3600_000) / 1000, entry: p.c[i], stop: p.c[i] - s * (cfg.S || STOP_ATR) * p.atr[i], sig_t: p.t[i] };
    }
  }
  if (pos) out.push({ coin, side: pos.side, ts_in: pos.ts_in, entry: pos.entry, stop: pos.stop, open: true, bars_held: p.n - pos.i0 });
  return out;
  function close(ps, px, tOut, why) {
    const gross = ps.side * (px / ps.entry - 1) * 1e4;
    const carry = cfg.fam === 'fund' ? carryBps(p, ps.side, ps.ts_in * 1000, tOut) : 0;
    return { coin, side: ps.side, ts_in: ps.ts_in, ts_out: tOut / 1000, entry: ps.entry, exit: px, gross_bps: +gross.toFixed(2), ...(carry ? { carry_bps: +carry.toFixed(2) } : {}), bps: +(gross + carry - cost).toFixed(2), why };
  }
}

export const stats = (b) => {
  const n = b.length;
  const avg = n ? b.reduce((s, x) => s + x, 0) / n : null;
  const sd = n > 1 ? Math.sqrt(b.reduce((s, x) => s + (x - avg) ** 2, 0) / (n - 1)) : null;
  return { n, avg, t: n > 1 && sd > 0 ? avg / (sd / Math.sqrt(n)) : null, win: n ? b.filter((x) => x > 0).length / n : null, sum: b.reduce((s, x) => s + x, 0) };
};
const r1 = (x) => (x == null ? null : +x.toFixed(1));
const r2 = (x) => (x == null ? null : +x.toFixed(2));
export const brief = (b) => { const s = stats(b); return { n: s.n, avg_bps: r1(s.avg), t: r2(s.t), win_pct: s.win == null ? null : Math.round(100 * s.win) }; };

// pure: closed trades of one config+side -> verdict against the fixed gate
//   OOS (after split): n >= 30, mean > 0, t >= 2, still positive without the best 3
//   brake (last window_d days of replay + live closes): last `recent` closed net > 0  -> live; else resting (auto demote)
// owner 2026-11-21 "짧게 보유하고 빠르게 이익": holds from seconds up to 24 h only. Longer configs stay in the research grids
// for reference but never become candidates or trade live (stage 2 H72/H168 and fund H72 are out).
export const MAX_HOLD_H = 24;
export const holdOk = (cfg) => !(Number(cfg?.H) > MAX_HOLD_H);
export const HOLD_WHY = `보유 ${MAX_HOLD_H}시간 초과 (owner 2026-11-21 단타만)`;
export const DIR2_GATE = Object.freeze({ n: 30, t: 2.0, ex_top: 3, window_d: 14, recent: 8 });
export function judge({ is, oos, recent }, g = DIR2_GATE) {
  const o = stats(oos.map((x) => x.bps));
  const ex = stats(oos.map((x) => x.bps).sort((a, b) => b - a).slice(g.ex_top));
  const rc = stats(recent.slice(-g.recent).map((x) => x.bps));
  const why = [];
  if (o.n < g.n) why.push(`OOS n ${o.n}/${g.n}`);
  if (!(o.avg > 0)) why.push(`OOS 평균 ${r1(o.avg) ?? '·'}bp`);
  if (!(o.t >= g.t)) why.push(`OOS t ${r2(o.t) ?? '·'} < ${g.t}`);
  if (!(ex.avg > 0)) why.push(`상위${g.ex_top} 빼면 ${r1(ex.avg) ?? '·'}bp`);
  const validated = why.length === 0;
  const brakeOk = rc.n > 0 && rc.sum > 0;
  if (validated && !brakeOk) why.push(rc.n ? `최근 ${rc.n}건 합 ${r1(rc.sum)}bp` : '최근 거래 없음');
  return { is: brief(is.map((x) => x.bps)), oos: { ...brief(oos.map((x) => x.bps)), ex_top_avg_bps: r1(ex.avg) }, recent: { n: rc.n, sum_bps: r1(rc.sum) },
    validated, live: validated && brakeOk, why: why.join(', ') || null };
}

// Stage 3 (pre registered 2026-11-21 after stages 1 and 2 failed, before any stage 3 result): auto promotion as the regime.
// A cell's paper trades always run; a trade is taken LIVE only if, at its entry, the cell's paper trades CLOSED in the last
// window_d days pass the existing lab side gate (dirgate SIDE_GATE values, unchanged): n >= 15, t >= 2, positive without the
// best 3, last 8 summed positive. Demotion is the same test failing. Returns the live subset.
export const PROMO_GATE = Object.freeze({ window_d: 14, n: 15, t: 2, ex_top: 3, recent: 8 });
export function promoOk(closedRecent, g = PROMO_GATE) {
  if (closedRecent.length < g.n) return false;
  const b = closedRecent.map((x) => x.bps);
  const s = stats(b);
  if (!(s.avg > 0) || !(s.t >= g.t)) return false;
  if (!(stats([...b].sort((a, c) => c - a).slice(g.ex_top)).avg > 0)) return false;
  return b.slice(-g.recent).reduce((a, x) => a + x, 0) > 0;
}
export function promoted(trades, g = PROMO_GATE) {
  const byOut = trades.filter((x) => !x.open).slice().sort((a, b) => a.ts_out - b.ts_out);
  const out = [];
  let lo = 0, hi = 0;
  for (const x of trades.slice().sort((a, b) => a.ts_in - b.ts_in)) {
    if (x.open) continue;
    while (hi < byOut.length && byOut[hi].ts_out <= x.ts_in) hi++;
    while (lo < hi && byOut[lo].ts_out < x.ts_in - g.window_d * 86400) lo++;
    if (promoOk(byOut.slice(lo, hi), g)) out.push(x);
  }
  return out;
}
