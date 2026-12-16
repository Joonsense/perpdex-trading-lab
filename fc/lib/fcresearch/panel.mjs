// Dense, gap-aware bar panels built from the research store. A missing bar stays NaN; strategies skip it.
// Decision rule used everywhere: a bar's values are usable only after the bar closes (ts + step).

import { readSeries, MIN, HOUR, RES_MS } from './store.mjs';

const cache = new Map();

// Dense bars on [from, to) at `res`, resampled from 1m or 1h storage. Returns null when the base series is missing.
export function bars(venue, sym, res, from = -Infinity, to = Infinity) {
  const key = `${venue}|${sym}|${res}|${from}|${to}`;
  if (cache.has(key)) return cache.get(key);
  const step = RES_MS[res];
  const baseRes = step >= HOUR ? '1h' : '1m';
  const s = readSeries(venue, sym, 'kline', baseRes);
  if (!s || !s.n) return null;
  const bstep = RES_MS[baseRes];
  // explicit from/to give every panel of a run the same grid (cross venue alignment); bars outside the stored range stay NaN
  const t0 = Number.isFinite(from) ? Math.ceil(from / step) * step : Math.ceil(s.col.ts[0] / step) * step;
  const t1 = Number.isFinite(to) ? to : s.col.ts[s.n - 1] + bstep;
  const n = Math.max(0, Math.floor((t1 - t0) / step));
  const out = { venue, sym, res, step, n, t0, ts: new Float64Array(n), o: new Float64Array(n).fill(NaN), h: new Float64Array(n).fill(NaN), l: new Float64Array(n).fill(NaN), c: new Float64Array(n).fill(NaN), qv: new Float64Array(n).fill(0), tbq: new Float64Array(n).fill(NaN), filled: new Uint8Array(n) };
  for (let i = 0; i < n; i++) out.ts[i] = t0 + i * step;
  const per = step / bstep;
  const cnt = new Uint16Array(n);
  for (let k = 0; k < s.n; k++) {
    const t = s.col.ts[k];
    if (t < t0 || t >= t0 + n * step) continue;
    const i = Math.floor((t - t0) / step);
    const first = cnt[i] === 0;
    if (first) out.o[i] = s.col.o[k];
    out.h[i] = first ? s.col.h[k] : Math.max(out.h[i], s.col.h[k]);
    out.l[i] = first ? s.col.l[k] : Math.min(out.l[i], s.col.l[k]);
    out.c[i] = s.col.c[k]; // storage is time sorted, so the last write is the last sub bar
    out.qv[i] += s.col.qv[k] || 0;
    const tb = s.col.tbq[k];
    if (!Number.isNaN(tb)) out.tbq[i] = (Number.isNaN(out.tbq[i]) ? 0 : out.tbq[i]) + tb;
    cnt[i]++;
  }
  // a resampled bar with missing sub bars is not trusted
  for (let i = 0; i < n; i++) {
    if (cnt[i] < per) { out.o[i] = out.h[i] = out.l[i] = out.c[i] = NaN; } else out.filled[i] = 1;
  }
  out.index = (t) => { const i = Math.floor((t - t0) / step); return i >= 0 && i < n ? i : -1; };
  cache.set(key, out);
  return out;
}

export function clearCache() { cache.clear(); }

// Event series (funding) as sorted arrays + "rates strictly inside (t0, t1)" accumulation.
export function fundingSeries(venue, sym) {
  const kind = venue === 'hyperliquid' ? 'hlfunding' : 'funding';
  const s = readSeries(venue, sym, kind, 'event');
  if (!s) return null;
  const ts = s.col.ts, rate = s.col.rate;
  // interval of each settlement (hours) from the gap to the previous one; first = venue default
  const iv = new Float64Array(s.n);
  for (let i = 0; i < s.n; i++) iv[i] = i ? Math.round((ts[i] - ts[i - 1]) / HOUR) : venue === 'hyperliquid' ? 1 : 8;
  return { venue, sym, n: s.n, ts, rate, iv, premium: s.col.premium || null, last: ts[s.n - 1], first: ts[0] };
}

export function lowerBound(arr, x) { let lo = 0, hi = arr.length; while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m] < x) lo = m + 1; else hi = m; } return lo; }

// Sum of settled rates with t0 < ts < t1 (a position must be held across the settlement instant).
export function fundingBetween(f, t0, t1) {
  if (!f) return { sum: 0, n: 0, covered: false };
  let i = lowerBound(f.ts, t0);
  if (i < f.n && f.ts[i] === t0) i++;
  let sum = 0, n = 0;
  for (; i < f.n && f.ts[i] < t1; i++) { sum += f.rate[i]; n++; }
  return { sum, n, covered: t1 <= f.last + 8 * HOUR && t0 >= f.first };
}

// last settled rate at or before t (as-of), and the time of the next settlement after t (by interval)
export function fundingAsOf(f, t) {
  if (!f) return null;
  const i = lowerBound(f.ts, t + 1) - 1;
  if (i < 0) return null;
  return { rate: f.rate[i], ts: f.ts[i], iv: f.iv[i], next: f.ts[i] + f.iv[i] * HOUR, premium: f.premium ? f.premium[i] : null };
}

// Rolling mean / std over the previous `w` finite values ending at i (inclusive). Causal.
export function rolling(x, w) {
  const n = x.length, mean = new Float64Array(n).fill(NaN), sd = new Float64Array(n).fill(NaN);
  const ps = new Float64Array(n + 1), pss = new Float64Array(n + 1), pk = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    const v = x[i], ok = Number.isFinite(v);
    ps[i + 1] = ps[i] + (ok ? v : 0); pss[i + 1] = pss[i] + (ok ? v * v : 0); pk[i + 1] = pk[i] + (ok ? 1 : 0);
  }
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i + 1 - w), k = pk[i + 1] - pk[a];
    if (k >= Math.max(3, w * 0.8)) { const m = (ps[i + 1] - ps[a]) / k; mean[i] = m; sd[i] = Math.sqrt(Math.max(0, (pss[i + 1] - pss[a]) / k - m * m)); }
  }
  return { mean, sd };
}

export { MIN, HOUR };
