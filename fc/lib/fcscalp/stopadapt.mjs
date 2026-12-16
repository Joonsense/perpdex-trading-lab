// sa-1 stop and size auto adjust (owner 2026-11-30 "손절분석과 자동조정 ... 끄는걸로 끝나서는 절대적으로 안된다 개선을 계속해서").
// Evidence 2026-11-30 (scratch replay, 7 days, 66,392 paper trades on HL 1m bars with the live explore exit):
//   live stops 11-20..11-30: 47 stops lost -$36 while every other exit made +$29.5; slippage past the stop 0..3bp;
//   held to expiry instead those 47 would have ended -86.5bp on average (the stop itself about -100bp), so the stops
//   were mostly right. Stop x k for k 0.5..2 moves the group means by under 1.5bp (E -19.2..-20.6, K -20.4..-24.6),
//   while single cells differ by 4..8bp in both halves (rev L6 z2.5 X2h none likes 1.5x, K mom L6 z2.5 X2h likes 0.5x).
// So the lever is per cell, both ways, never off: every hour this replays each cell's recent paper trades on the 1m bars
// over a stop grid and moves that cell's stop multiplier k at most one grid step toward the best k, only when the best
// beats the current k overall by min_gain_bps AND in both halves. The size multiplier r scales the sb-1 stop budget
// (so a wider stop never means more dollars at risk unless r says so), bounded r_min..r_max, one r_step per run, never 0.
// Every live stop is followed after the fact (where the price went during the rest of its hold) and that record nudges
// the cell's k: stops that would have come back (held better than stopped by live_regret_bps over live_min_n stops)
// allow a wider step even with a flat paper replay; stops that were right keep the replay's call.
// The cluster guard halves r for an hour after cluster.n live stops on the same side inside cluster.win_ms (11-26 14:43
// and 11-27 14:26 runs). Pure functions here; scripts/fcscalp/stopadapt.mjs runs them and writes scalp/stopadapt.json.
import fs from 'node:fs';
import path from 'node:path';
export const STOP_ADAPT = Object.freeze({
  on: true, version: 'sa-1',
  grid: [0.6, 0.8, 1, 1.25, 1.6],
  days: 7, min_n: 150, min_gain_bps: 1.5, slip_bps: 2,
  r_min: 0.5, r_max: 1.25, r_step: 0.25, r_live_n: 5, r_bad_n: 3,
  live_min_n: 3, live_regret_bps: 30,
  cluster: { n: 2, win_ms: 30 * 60_000, r: 0.5, hold_ms: 60 * 60_000 },
  every_ms: 3600_000,
});

const r2 = (x) => Math.round(x * 100) / 100;
const STOP_REASONS = new Set(['stop', 'cell_stop', 'hard', 'liquidation', 'adl']);
export const isStopReason = (r) => STOP_REASONS.has(r);

// bars: Map(t seconds -> [o, h, l, c, ...]) for one coin. p: { side, t0, t1 (s), entry, sl, act, give, frac }.
// Order inside a bar: the low touching the stop exits at the stop first (worst case), then the trail on the low against
// the previous peak, then the peak moves with the high, then the trail on the close; time exit at the last close < t1.
export function simPath(bars, p, k = 1, slip = STOP_ADAPT.slip_bps) {
  if (!bars || !(p.entry > 0)) return null;
  const sl = (Number(p.sl) || 0) * k;
  const f = (x) => p.side * (x / p.entry - 1) * 1e4;
  let peak = -1e9, n = 0, last = null;
  for (let t = Math.ceil(p.t0 / 60) * 60; t < p.t1; t += 60) {
    const b = bars.get(t); if (!b) continue; n++;
    const lo = p.side > 0 ? f(b[2]) : f(b[1]), hi = p.side > 0 ? f(b[1]) : f(b[2]);
    if (sl > 0 && lo <= -sl) return { g: -sl - slip, why: 'stop' };
    const give = Math.max(p.give || 0, (p.frac || 0) * peak);
    if (p.act > 0 && peak >= p.act && lo <= peak - give) return { g: peak - give, why: 'trail' };
    peak = Math.max(peak, hi);
    const give2 = Math.max(p.give || 0, (p.frac || 0) * peak);
    last = f(b[3]);
    if (p.act > 0 && peak >= p.act && last <= peak - give2) return { g: last, why: 'trail' };
  }
  return n ? { g: last, why: 'time' } : null;
}

// paths: [{ t0, cost, p }] of one cell. Returns { [k]: { n, mean, h1, h2, stop_pct } }
export function gridStats(paths, barsOf, mid, A = STOP_ADAPT) {
  const out = {};
  for (const k of A.grid) {
    let n = 0, s = 0, n1 = 0, s1 = 0, n2 = 0, s2 = 0, st = 0;
    for (const x of paths) {
      const r = simPath(barsOf(x.p.coin), x.p, k, A.slip_bps); if (!r) continue;
      const net = r.g - (x.cost || 0);
      n++; s += net; if (r.why === 'stop') st++;
      if (x.t0 < mid) { n1++; s1 += net; } else { n2++; s2 += net; }
    }
    out[k] = { n, mean: n ? r2(s / n) : null, h1: n1 ? r2(s1 / n1) : null, h2: n2 ? r2(s2 / n2) : null, stop_pct: n ? Math.round(100 * st / n) : null };
  }
  return out;
}

const nearestIdx = (grid, k) => grid.reduce((bi, g, i) => (Math.abs(g - k) < Math.abs(grid[bi] - k) ? i : bi), grid.indexOf(1) >= 0 ? grid.indexOf(1) : 0);

// one grid step at most. live: { n, regret_bps } from followStops (held minus stopped, mean over that cell's live stops)
export function stepK(prevK = 1, stats = {}, live = null, A = STOP_ADAPT) {
  const g = A.grid, ci = nearestIdx(g, prevK), cur = stats[g[ci]];
  if (!cur || !(cur.n >= A.min_n) || cur.mean == null) {
    // no paper evidence: the live stop record alone may widen one step, never narrow
    if (live && live.n >= A.live_min_n && live.regret_bps >= A.live_regret_bps && ci < g.length - 1) return { k: g[ci + 1], why: `live stops ${live.n} held +${live.regret_bps}bp vs stopped, paper n ${cur?.n ?? 0}` };
    return { k: g[ci], why: `paper n ${cur?.n ?? 0} < ${A.min_n}` };
  }
  let bi = ci;
  for (let i = 0; i < g.length; i++) {
    const s = stats[g[i]]; if (!s || s.mean == null || s.h1 == null || s.h2 == null) continue;
    const better = s.mean - cur.mean >= A.min_gain_bps && s.h1 >= cur.h1 && s.h2 >= cur.h2;
    if (better && s.mean > stats[g[bi]].mean) bi = i;
  }
  if (bi !== ci) {
    const ni = ci + Math.sign(bi - ci);
    return { k: g[ni], why: `best ${g[bi]}x ${stats[g[bi]].mean}bp vs ${g[ci]}x ${cur.mean}bp (halves ${stats[g[bi]].h1}/${stats[g[bi]].h2} vs ${cur.h1}/${cur.h2}), step to ${g[ni]}x` };
  }
  // paper flat: the live stop record breaks the tie toward wider when stopped trades kept coming back
  const up = stats[g[ci + 1]];
  if (live && live.n >= A.live_min_n && live.regret_bps >= A.live_regret_bps && up && up.mean != null && up.mean >= cur.mean - 0.5)
    return { k: g[ci + 1], why: `live stops ${live.n} held +${live.regret_bps}bp vs stopped, paper ${g[ci + 1]}x ${up.mean}bp ~ ${cur.mean}bp` };
  return { k: g[ci], why: `keep ${g[ci]}x ${cur.mean}bp (halves ${cur.h1}/${cur.h2})` };
}

// size multiplier: one step toward the target, bounded, never 0.
// target up (r_max): live record n >= r_live_n with a positive mean and paper halves both at or above the pool median
// target down (r_min): live record n >= r_bad_n with a negative mean, or paper halves both below the pool median
export function stepR(prevR = 1, ev = null, live = null, median = null, A = STOP_ADAPT) {
  const clamp = (x) => Math.min(A.r_max, Math.max(A.r_min, x));
  const p = clamp(Number(prevR) || 1);
  const paperUp = ev && median != null && ev.h1 != null && ev.h2 != null && ev.h1 >= median && ev.h2 >= median;
  const paperDown = ev && median != null && ev.h1 != null && ev.h2 != null && ev.h1 < median && ev.h2 < median;
  let target = 1, why = 'neutral';
  if (live && live.n >= A.r_live_n && live.mean > 0 && paperUp) { target = A.r_max; why = `live ${live.n} closes +${live.mean}bp, paper above median`; }
  else if (live && live.n >= A.r_bad_n && live.mean < 0) { target = A.r_min; why = `live ${live.n} closes ${live.mean}bp`; }
  else if (paperDown) { target = A.r_min; why = `paper halves ${ev.h1}/${ev.h2} below median ${median}`; }
  else if (live && live.n >= A.r_live_n && live.mean > 0) { target = 1; why = `live +${live.mean}bp, paper not above median`; }
  const r = r2(clamp(p + Math.sign(target - p) * Math.min(A.r_step, Math.abs(target - p))));
  return { r, target, why };
}

// follow each live stop after it happened. closes: live close rows (dir_trades.jsonl). Returns rows for stops whose hold
// has ended: held_bps = where the trade would have closed at its hold end (gross, from entry), stop_bps = the stop loss
// (gross, from entry), regret = held - stop. Rows without bars are skipped.
export function followStops(closes, barsOf, nowMs, holdOf) {
  const out = [];
  for (const c of closes) {
    if (!isStopReason(c.reason) || !(c.entry > 0) || !c.vid) continue;
    const t0 = (c.at - (Number(c.held_h) || 0) * 3600_000) / 1000, t1 = t0 + holdOf(c.vid);
    if (nowMs / 1000 < t1) continue;
    const m = barsOf(c.coin); if (!m) continue;
    const f = (x) => c.side * (x / c.entry - 1) * 1e4;
    let mx = -1e9, end = null;
    for (let t = Math.ceil(c.at / 60000) * 60; t < t1; t += 60) { const b = m.get(t); if (!b) continue; mx = Math.max(mx, c.side > 0 ? f(b[1]) : f(b[2])); end = f(b[3]); }
    if (end == null) continue;
    const stop = Number.isFinite(c.bps) ? c.bps : -Math.abs(c.stop ? (c.entry - c.stop) / c.entry * 1e4 : 0);
    out.push({ at: c.at, cell: c.vid, coin: c.coin, venue: c.venue, side: c.side, stop_bps: r2(stop), held_bps: r2(end), after_max_bps: r2(mx), back_to_entry: mx >= 0, reached_act: c.trail_act > 0 && mx >= c.trail_act, regret_bps: r2(end - stop), pnl_usd: c.pnl_usd ?? null });
  }
  return out;
}

export function liveRegret(rows) {
  const by = {};
  for (const r of rows) { const a = (by[r.cell] ||= { n: 0, s: 0 }); a.n++; a.s += r.regret_bps; }
  return Object.fromEntries(Object.entries(by).map(([c, a]) => [c, { n: a.n, regret_bps: r2(a.s / a.n) }]));
}

const median = (xs) => { const a = xs.filter((x) => x != null).sort((x, y) => x - y); return a.length ? a[Math.floor(a.length / 2)] : null; };

// stats: { cell: gridStats }, live: { cell: { n, mean } } (reallearn cells), regret: liveRegret, prev: last state cells
export function adaptCells({ stats = {}, live = {}, regret = {}, prev = {}, now = Date.now(), A = STOP_ADAPT }) {
  const cells = {}, changes = [];
  const evAt = (c, k) => stats[c]?.[k] || null;
  const ks = {};
  for (const c of Object.keys({ ...stats, ...prev })) ks[c] = stepK(prev[c]?.k ?? 1, stats[c] || {}, regret[c] || null, A);
  const med = median(Object.keys(stats).map((c) => (evAt(c, ks[c].k)?.n >= A.min_n ? evAt(c, ks[c].k).mean : null)));
  for (const c of Object.keys(ks)) {
    const ev = evAt(c, ks[c].k);
    const lv = live[c] ? { n: live[c].all_n ?? live[c].n, mean: live[c].all_mean_bps ?? live[c].mean_bps } : null;
    const rr = stepR(prev[c]?.r ?? 1, ev && ev.n >= A.min_n ? ev : null, lv, med, A);
    cells[c] = { k: ks[c].k, r: rr.r, k_why: ks[c].why, r_why: rr.why, r_target: rr.target, n: ev?.n ?? 0, ev_bps: ev?.mean ?? null, h1: ev?.h1 ?? null, h2: ev?.h2 ?? null, stop_pct: ev?.stop_pct ?? null, live: lv, regret: regret[c] || null, grid: stats[c] || null, at: now };
    const pk = prev[c]?.k ?? 1, pr = prev[c]?.r ?? 1;
    // pacing: one step per cell per every_ms (a manual run right after the hourly one must not step twice)
    const lastStep = prev[c]?.step_at ?? null;
    if ((pk !== cells[c].k || pr !== cells[c].r) && lastStep != null && now - lastStep < A.every_ms * 0.9) {
      cells[c].k = pk; cells[c].r = pr; cells[c].k_why = cells[c].r_why = `wait (stepped ${Math.round((now - lastStep) / 60000)}m ago)`;
    }
    cells[c].step_at = (pk !== cells[c].k || pr !== cells[c].r) ? now : lastStep;
    if (pk !== cells[c].k || pr !== cells[c].r) changes.push({ at: now, cell: c, k_from: pk, k_to: cells[c].k, r_from: pr, r_to: cells[c].r, k_why: ks[c].why, r_why: rr.why });
  }
  return { cells, changes, median_bps: med };
}

// cluster guard: cluster.n live stops on the same side inside win_ms -> r x cluster.r for hold_ms after the last one
export function clusterGuard(closes, now = Date.now(), A = STOP_ADAPT) {
  const C = A.cluster, out = {};
  for (const side of [1, -1]) {
    const st = closes.filter((c) => isStopReason(c.reason) && c.side === side && now - c.at <= C.win_ms + C.hold_ms).map((c) => c.at).sort((a, b) => a - b);
    for (let i = C.n - 1; i < st.length; i++) {
      if (st[i] - st[i - C.n + 1] <= C.win_ms && now - st[i] <= C.hold_ms) out[side] = { r: C.r, until: st[i] + C.hold_ms, why: `${C.n} stops ${side > 0 ? 'long' : 'short'} within ${C.win_ms / 60000}m` };
    }
  }
  return out;
}

// readers for run.mjs. state = scalp/stopadapt.json
// R09 off switch (2026-12-03, plan_opus_20261203_0121): a file scalp/stopadapt.off turns sa-1 off without a code change.
// The hourly runner then writes on:false, and run.mjs reads k = 1 and r = 1 (cells and the cluster guard both ignored).
// No file = the behaviour before (default unchanged).
export const STOP_ADAPT_OFF_FILE = 'stopadapt.off';
export const stopAdaptOff = (dir) => { try { return fs.existsSync(path.join(dir, STOP_ADAPT_OFF_FILE)); } catch { return false; } };
export const offState = (prev = null, now = Date.now()) => ({ ...(prev || {}), version: STOP_ADAPT.version, on: false, at: now, off_by: STOP_ADAPT_OFF_FILE });
// run.mjs input pair: when off, state on:false and no cluster -> stopK 1, riskR 1
export const saInputs = ({ state = null, cluster = {}, off = false, now = Date.now() } = {}) =>
  off ? { state: offState(state, now), cluster: {} } : { state, cluster };
export const stopK = (state, cell) => { const k = Number(state?.cells?.[cell]?.k); return state?.on !== false && k > 0 ? k : 1; };
// cluster: clusterGuard output, computed every minute by run.mjs from the live ledger (the hourly file is too slow for it)
export function riskR(state, cell, side, now = Date.now(), cluster = null, A = STOP_ADAPT) {
  const g = (cluster || state?.cluster)?.[side];
  if (state?.on === false && !g) return { r: 1, why: null };
  const c = state?.on === false ? null : state?.cells?.[cell], r0 = Number(c?.r) > 0 ? Number(c.r) : 1;
  const r = g && g.until > now ? Math.max(A.r_min / 2, r2(r0 * g.r)) : r0;
  const why = [r0 !== 1 ? `${A.version} r ${r0} (${c?.r_why})` : null, g && g.until > now ? `cluster ${g.why} x${g.r}` : null].filter(Boolean).join(', ') || null;
  return { r, why };
}
export function applyStopK(e, k = 1) {
  if (!(k > 0) || k === 1 || !Number.isFinite(e?.sl_bps)) return e;
  return { ...e, sl_bps: r2(e.sl_bps * k), stop_k: k };
}
// hold seconds from a cell id (X60s, X5m, X2h ...), default 1h
export function holdOf(cell) {
  const m = / X(\d+)(s|m|h)\b/.exec(cell || '');
  if (!m) return 3600;
  return Number(m[1]) * (m[2] === 'h' ? 3600 : m[2] === 'm' ? 60 : 1);
}
