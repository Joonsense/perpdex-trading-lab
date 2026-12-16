// tw-1 trail width twins (owner 2026-11-30 "A로 진행해 ... 순차적으로 모두 다"): replay the live exit and its variants on the
// paper entries of the cells that traded live, on the HL 10 s bars, and turn a variant on only when it beats the live
// exit per trade in both halves. Pure functions here; scripts/fcscalp/trailtwin.mjs loads the bars and trades.
//
// Bar walk (same method as the 11-22 / 11-24 replays in explore.mjs, adverse side first):
//   1. the bar's adverse extreme hits the stop -> exit at the stop
//   2. the bar's adverse extreme falls to peak - give (peak from earlier bars) once peak >= act -> exit at that level
//   3. the bar's favourable extreme raises the peak
//   4. the bar that reaches exit_at -> exit at its close
// net = gross - cost (one taker round trip of the venue).
const r2 = (x) => Math.round(x * 100) / 100;

// exits under test. E = non K cells (EXPLORE_TRAIL), K = crash cells (K_TRAIL). 'now' is the live exit at 2026-11-30.
export const TW_VARIANTS = Object.freeze({
  E: {
    now: { act: 50, give: 8, frac: 0.3, sl_k: 0.7 },
    tight: { act: 50, give: 8, frac: 0.2, sl_k: 0.7 },    // hands back less from the peak
    long: { act: 80, give: 8, frac: 0.4, sl_k: 0.7 },     // locks later, holds longer
    stop05: { act: 50, give: 8, frac: 0.3, sl_k: 0.5 },   // live stops were -109bp avg (11-24..30), the biggest loss
    stop10: { act: 50, give: 8, frac: 0.3, sl_k: 1.0 },
    // sl-2 (owner 2026-12-07 "A랑 B 같이"): live stops average 2x the wins; test the trail kept with a narrower stop
    long_s05: { act: 80, give: 8, frac: 0.4, sl_k: 0.5 },
    long_s035: { act: 80, give: 8, frac: 0.4, sl_k: 0.35 },
    tight_s05: { act: 50, give: 8, frac: 0.2, sl_k: 0.5 },
  },
  K: {
    now: { act: 150, give: 8, frac: 0.4, sl_k: 1 },
    tight: { act: 150, give: 8, frac: 0.3, sl_k: 1 },
    long: { act: 200, give: 8, frac: 0.5, sl_k: 1 },
    s07: { act: 150, give: 8, frac: 0.4, sl_k: 0.7 },
    s05: { act: 150, give: 8, frac: 0.4, sl_k: 0.5 },
    tight_s05: { act: 150, give: 8, frac: 0.3, sl_k: 0.5 },
    early_s05: { act: 100, give: 8, frac: 0.3, sl_k: 0.5 },
  },
});
export const TW_JUDGE = Object.freeze({ min_n: 200, costs: [3, 8], version: 'tw-1' });

export const twFamily = (cell) => (/^scalp K /.test(cell || '') ? 'K' : 'E');

// path: [[t, high, low, close], ...] from the entry bar on (t ascending). pos: {side, mid_in, sl_bps, ts_in, exit_at}
export function walkExit(path, pos, v, cost) {
  const s = pos.side, sl = Number.isFinite(pos.sl_bps) ? pos.sl_bps * v.sl_k : Infinity;
  const fav = (px) => s * (px - pos.mid_in) / pos.mid_in * 1e4;
  let peak = 0;
  for (const [t, h, l, c] of path) {
    if (t <= pos.ts_in) continue;
    const adv = fav(s === 1 ? l : h), best = fav(s === 1 ? h : l);
    if (adv <= -sl) return { why: 'sl', gross: -sl, net: r2(-sl - cost), peak: r2(peak), t };
    if (peak >= v.act) {
      const lvl = peak - Math.max(v.give, v.frac * peak);
      if (adv <= lvl) return { why: 'trail', gross: r2(lvl), net: r2(lvl - cost), peak: r2(peak), t };
    }
    peak = Math.max(peak, best);
    if (t >= pos.exit_at) return { why: 'time', gross: r2(fav(c)), net: r2(fav(c) - cost), peak: r2(peak), t };
  }
  return null;   // path ended before the exit: not counted
}

// rows: [{ts_in, net: {variant: bp}}]. Delta of each variant vs 'now', all / first half / second half (split at the median
// entry time). on = n >= min_n and every half mean delta > 0.
export function judgeTwins(rows, names, J = TW_JUDGE) {
  const sorted = [...rows].sort((a, b) => a.ts_in - b.ts_in), mid = Math.floor(sorted.length / 2);
  const mean = (xs) => (xs.length ? r2(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
  const out = {};
  for (const k of names) {
    const d = sorted.map((r) => r.net[k] - r.net.now);
    const all = mean(d), h1 = mean(d.slice(0, mid)), h2 = mean(d.slice(mid));
    const nets = sorted.map((r) => r.net[k]);
    out[k] = { n: d.length, mean_bps: mean(nets), win_pct: nets.length ? Math.round(100 * nets.filter((x) => x > 0).length / nets.length) : null, delta: all, h1, h2,
      on: k !== 'now' && d.length >= J.min_n && all > 0 && h1 > 0 && h2 > 0 };
  }
  return out;
}

// the best variant that passed (largest delta), or null
export function pickTwin(verdict) {
  const ok = Object.entries(verdict).filter(([, v]) => v.on).sort((a, b) => b[1].delta - a[1].delta);
  return ok.length ? ok[0][0] : null;
}
