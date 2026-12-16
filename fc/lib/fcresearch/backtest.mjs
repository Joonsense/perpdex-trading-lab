// Common executor and statistics for every strategy family.
//
// Timing (no look-ahead): a strategy decides at the close of bar i using bars <= i only. The earliest fill
// is the open of bar i + 1 + latency. Close based exits (spread stop, signal exit) decide at a close and
// fill at the next open + latency. Resting single leg stops / targets fill intrabar at their price
// (stop checked first when one bar touches both). The max hold exit fills at the open after `hold` bars.
//
// Funding: a leg pays side * rate * notional for every settlement strictly inside (entry, exit).
// Costs: each fill pays fee + slippage (bps of notional). Taker by default. Maker entries are a scenario:
// a resting limit at the decision close fills only if a later bar trades strictly through it within the
// window; queue position is not known, so maker results are labeled trade_through_proxy, never verified.

import { fundingBetween, HOUR } from './panel.mjs';
import { feeBps, slipBps } from './costs.mjs';

export function simulate(entries, o = {}) {
  const { notional = 1_000, latency = 0, mode = 'taker', costMult = 1, makerWindow = 5, feeMult = 1 } = o;
  const busy = new Map();
  const trades = [];
  const stats = { signals: entries.length, skipped_busy: 0, skipped_data: 0, maker_missed: 0, hedge_fail: 0 };
  entries.sort((a, b) => a.i - b.i);
  for (const en of entries) {
    const slot = en.slot ?? 'x';
    if ((busy.get(slot) ?? -1) > en.i) { stats.skipped_busy++; continue; }
    const B = en.legs[0].bars;
    let e = en.i + 1 + latency;
    const entryPx = [];
    let entryMode = 'taker', hedgeFail = false;
    if (mode === 'maker') {
      const fills = en.legs.map((L) => {
        const lim = L.bars.c[en.i];
        for (let k = e; k < Math.min(e + makerWindow, L.bars.n); k++) {
          if (L.side > 0 ? L.bars.l[k] < lim : L.bars.h[k] > lim) return { k, px: lim };
        }
        return null;
      });
      const ok = fills.filter(Boolean);
      if (!ok.length) { stats.maker_missed++; continue; }
      if (ok.length < fills.length) hedgeFail = true;
      entryMode = 'maker';
      e = Math.max(...ok.map((f) => f.k));
      fills.forEach((f, j) => entryPx.push(f ? f.px : NaN));
    } else {
      if (e >= B.n) { stats.skipped_data++; continue; }
      for (const L of en.legs) entryPx.push(L.bars.o[e]);
    }
    if (!hedgeFail && entryPx.some((x) => !Number.isFinite(x))) { stats.skipped_data++; continue; }

    // exit search
    let xBar = null, reason = null, xPx = null;
    const last = Math.min(e + en.hold, B.n - 1);
    if (hedgeFail) { xBar = Math.min(e + 1, B.n - 1); reason = 'hedge_fail'; stats.hedge_fail++; }
    const single = en.legs.length === 1;
    for (let j = e; j < last && xBar == null; j++) {
      if (single) {
        const L = en.legs[0], px0 = entryPx[0], s = L.side;
        if (en.sl_bps != null) {
          const stop = px0 * (1 - s * en.sl_bps / 1e4);
          const hit = s > 0 ? L.bars.l[j] <= stop : L.bars.h[j] >= stop;
          if (hit) { xBar = j; reason = 'stop_loss'; const op = L.bars.o[j]; const gap = j > e && (s > 0 ? op < stop : op > stop); xPx = [gap ? op : stop]; break; } // gapped through: fill at the open
        }
        if (en.tp_bps != null) {
          const tgt = px0 * (1 + s * en.tp_bps / 1e4);
          const hit = s > 0 ? L.bars.h[j] >= tgt : L.bars.l[j] <= tgt;
          if (hit) { xBar = j; reason = 'take_profit'; xPx = [tgt]; break; }
        }
      } else if (en.tp_bps != null || en.sl_bps != null) {
        let pnl = 0, ok = true;
        en.legs.forEach((L, k) => { const c = L.bars.c[j]; if (!Number.isFinite(c)) ok = false; pnl += L.side * (c / entryPx[k] - 1); });
        if (ok) {
          const bps = (pnl / en.legs.length) * 1e4;
          if (en.sl_bps != null && bps <= -en.sl_bps) { xBar = Math.min(j + 1 + latency, B.n - 1); reason = 'stop_loss'; break; }
          if (en.tp_bps != null && bps >= en.tp_bps) { xBar = Math.min(j + 1 + latency, B.n - 1); reason = 'take_profit'; break; }
        }
      }
      if (en.exitFn) {
        const r = en.exitFn(j, entryPx);
        if (r) { xBar = Math.min(j + 1 + latency, B.n - 1); reason = r; break; }
      }
    }
    if (xBar == null) { xBar = last; reason = last < e + en.hold ? 'data_end' : 'max_hold'; }
    if (!xPx) xPx = en.legs.map((L) => L.bars.o[xBar]);
    // a missing exit price: walk forward to the next available open (the position is still open meanwhile)
    for (let k = 0; k < en.legs.length; k++) {
      let b = xBar;
      while (!Number.isFinite(xPx[k]) && b < B.n - 1) { b++; xPx[k] = en.legs[k].bars.o[b]; }
      // no open left to the end of the series: mark at the last known close, back to the entry bar (the series ended
      // on missing bars, 5 momentum trades of exp-20261122T1931 came out with exit_px null and net null). Nothing
      // known after the entry -> the entry price itself (flat before costs).
      if (!Number.isFinite(xPx[k])) {
        for (let j = B.n - 1; j >= e && !Number.isFinite(xPx[k]); j--) xPx[k] = en.legs[k].bars.c[j];
        if (!Number.isFinite(xPx[k])) xPx[k] = entryPx[k];
        if (!reason.includes('+no_px')) reason += '+no_px';
      }
      if (b > xBar && !reason.includes('+late_exit')) reason += '+late_exit';
    }
    const tEntry = B.ts[e], tExit = B.ts[xBar];
    let gross = 0, funding = 0, fees = 0, slip = 0, fundingCovered = true, settlements = 0;
    const legsOut = [];
    en.legs.forEach((L, k) => {
      const filled = Number.isFinite(entryPx[k]);
      if (!filled) return; // maker leg that never filled (hedge failure): no position on it
      const g = L.side * (xPx[k] / entryPx[k] - 1) * notional;
      const f = fundingBetween(L.funding, tEntry, tExit);
      if (!f.covered && L.funding !== undefined) fundingCovered = false;
      const fu = -L.side * f.sum * notional;
      const sIn = entryMode === 'maker' ? 0 : slipBps(L.venue, L.sym, notional).bps * costMult;
      const sOut = slipBps(L.venue, L.sym, notional).bps * costMult;
      const fIn = feeBps(L.venue, entryMode) * feeMult, fOut = feeBps(L.venue, 'taker') * feeMult;
      gross += g; funding += fu; settlements += f.n;
      fees += (fIn + fOut) / 1e4 * notional; slip += (sIn + sOut) / 1e4 * notional;
      legsOut.push({ venue: L.venue, sym: L.sym, side: L.side, entry_px: entryPx[k], exit_px: xPx[k], gross: g, funding: fu, settlements: f.n });
    });
    const net = gross + funding - fees - slip;
    const capital = notional * en.legs.length;
    trades.push({
      slot, sym: en.sym ?? en.legs[0].sym, t_signal: B.ts[en.i] + B.step, t_entry: tEntry, t_exit: tExit, reason, entry_mode: entryMode,
      hold_bars: xBar - e, hours: (tExit - tEntry) / HOUR, legs: legsOut,
      gross, funding, fees, slip, net, capital, settlements, funding_covered: fundingCovered,
      slip_basis: [...new Set(en.legs.map((L) => slipBps(L.venue, L.sym, notional).basis))].join(','),
      meta: en.meta || null,
    });
    busy.set(slot, xBar + 1);
  }
  return { trades, stats };
}

// ---------- statistics ----------
export function rng(seed = 42) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

export function metrics(trades, { boot = 1000 } = {}) {
  const n = trades.length;
  if (!n) return { n: 0 };
  const x = trades.map((t) => t.net);
  const sum = x.reduce((a, b) => a + b, 0), mean = sum / n;
  const sd = Math.sqrt(x.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, n - 1));
  const sorted = [...x].sort((a, b) => a - b);
  const qs = (f) => sorted[Math.min(n - 1, Math.floor(f * n))];
  let ci = null;
  if (n >= 5 && boot) {
    const r = rng(n * 7919 + 13), means = [];
    for (let b = 0; b < boot; b++) { let s = 0; for (let k = 0; k < n; k++) s += x[Math.floor(r() * n)]; means.push(s / n); }
    means.sort((a, b) => a - b);
    ci = [means[Math.floor(0.025 * boot)], means[Math.floor(0.975 * boot)]];
  }
  const byExit = [...trades].sort((a, b) => a.t_exit - b.t_exit);
  let eq = 0, peak = 0, mdd = 0;
  for (const t of byExit) { eq += t.net; peak = Math.max(peak, eq); mdd = Math.min(mdd, eq - peak); }
  const capHours = trades.reduce((a, t) => a + t.capital * Math.max(t.hours, 1 / 60), 0);
  const days = new Set(trades.map((t) => Math.floor(t.t_entry / 86_400_000))).size;
  // overlapping holding windows (any symbol) collapse into one cluster: a rough count of independent bets
  const iv = trades.map((t) => [t.t_entry, t.t_exit]).sort((a, b) => a[0] - b[0]);
  let clusters = 0, end = -Infinity;
  for (const [s, e] of iv) { if (s >= end) clusters++; end = Math.max(end, e); }
  const skew = sd ? x.reduce((a, b) => a + ((b - mean) / sd) ** 3, 0) / n : 0;
  const kurt = sd ? x.reduce((a, b) => a + ((b - mean) / sd) ** 4, 0) / n : 3;
  const sumOf = (k) => trades.reduce((a, t) => a + t[k], 0);
  const reasons = {};
  for (const t of trades) { const r = t.reason.split('+')[0]; reasons[r] ||= { n: 0, net: 0 }; reasons[r].n++; reasons[r].net += t.net; }
  return {
    n, net: sum, mean, median: qs(0.5), sd, p05: qs(0.05), p95: qs(0.95), worst: sorted[0], best: sorted[n - 1],
    win: x.filter((v) => v > 0).length / n, t: sd ? mean / (sd / Math.sqrt(n)) : 0, ci95: ci, sharpe_trade: sd ? mean / sd : 0, skew, kurt,
    mdd, gross: sumOf('gross'), funding: sumOf('funding'), fees: sumOf('fees'), slip: sumOf('slip'),
    avg_hours: trades.reduce((a, t) => a + t.hours, 0) / n,
    bps_per_capital_hour: (sum / capHours) * 1e4, capital_hours: capHours,
    days, clusters, reasons,
    first: byExit[0].t_entry, last: byExit[n - 1].t_exit,
  };
}

// Normal CDF / inverse (Acklam) for the deflated Sharpe ratio.
export function ncdf(z) { const t = 1 / (1 + 0.2316419 * Math.abs(z)); const d = 0.3989423 * Math.exp(-z * z / 2); const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274)))); return z > 0 ? 1 - p : p; }
export function ninv(p) {
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const pl = 0.02425;
  if (p < pl) { const q = Math.sqrt(-2 * Math.log(p)); return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  if (p > 1 - pl) return -ninv(1 - p);
  const q = p - 0.5, r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

// Bailey & Lopez de Prado deflated Sharpe: probability the chosen per-trade Sharpe beats the best you would
// expect from `trials` tries of pure noise. trialSRs = IS per-trade Sharpe of every grid point tried.
export function deflatedSharpe(sr, n, skew, kurt, trialSRs) {
  const N = trialSRs.length;
  if (N < 2 || n < 3) return null;
  const m = trialSRs.reduce((a, b) => a + b, 0) / N;
  const v = trialSRs.reduce((a, b) => a + (b - m) ** 2, 0) / (N - 1);
  const g = 0.5772156649;
  const sr0 = Math.sqrt(v) * ((1 - g) * ninv(1 - 1 / N) + g * ninv(1 - 1 / (N * Math.E)));
  const den = Math.sqrt(Math.max(1e-12, 1 - skew * sr + ((kurt - 1) / 4) * sr * sr));
  return { dsr: ncdf(((sr - sr0) * Math.sqrt(n - 1)) / den), sr0, trials: N };
}

export function slim(m) {
  if (!m || !m.n) return { n: 0 };
  const r = (v, d = 2) => (v == null ? null : +Number(v).toFixed(d));
  return { n: m.n, net: r(m.net), mean: r(m.mean, 3), median: r(m.median, 3), sd: r(m.sd, 3), p05: r(m.p05, 3), worst: r(m.worst), win: r(m.win, 3), t: r(m.t), ci95: m.ci95 ? m.ci95.map((v) => r(v, 3)) : null, mdd: r(m.mdd), gross: r(m.gross), funding: r(m.funding), fees: r(m.fees), slip: r(m.slip), avg_hours: r(m.avg_hours, 3), bps_per_capital_hour: r(m.bps_per_capital_hour, 4), days: m.days, clusters: m.clusters, sharpe_trade: r(m.sharpe_trade, 4), reasons: m.reasons ? Object.fromEntries(Object.entries(m.reasons).map(([k, v]) => [k, { n: v.n, net: r(v.net) }])) : undefined, first: m.first, last: m.last };
}
