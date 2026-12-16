// fclab strategy lab (owner 2026-11-30 "다른 전략을 계속해서 만들어야 한다"). New families the scalp engine does not have,
// tested on Binance 1 minute bars (data.mjs) before any of them gets a paper cell. Pure: rows in, trades and verdicts out.
//
// Honest by construction, because the scalp paper taught three lessons:
//   1. many cells firing on the same minute are one bet, not many: the t value is taken over DAILY sums (days without a
//      trade count as 0), never over trades.
//   2. a grid read on the same days it is judged on always finds a winner: the history is cut in FOLDS by time, a config
//      is chosen per family on the earlier folds only and scored on the next one (walk forward, expanding window).
//   3. costs decide small edges: every trade pays LAB.cost_bps (HL taker 4.5 + 4.5, slip 1 + 1 = 11bp a round trip);
//      the gross mean is kept next to it so the break even cost of every config is visible.
// Entry = the open of the bar after the signal bar. Exits on 1 minute bars: stop first when stop and tp share a bar
// (pessimistic), stop and tp fill at their level, time exit at the close, a data hole closes at the last close before it.
export const LAB = Object.freeze({ cost_bps: 11, folds: 4, atr_n: 60, z_win: 1440, min_n: 30, version: 'lab-1' });

// exits in units of ATR = mean 1 minute high-low range over the last atr_n bars, in bp, at the signal bar
export const LAB_EXITS = Object.freeze([
  { id: 'E1', tp: 2, sl: 2, hold: 30 },
  { id: 'E2', tp: 4, sl: 3, hold: 120 },
  { id: 'E3', tp: null, sl: 4, hold: 60 },
  { id: 'E4', tp: 6, sl: 4, hold: 360 },
  { id: 'E5', tp: 1.5, sl: 3, hold: 60 },
]);

// ---------- series prep ----------
export function prep(rows) {
  const n = rows.length, A = () => new Float64Array(n);
  const t = A(), o = A(), h = A(), l = A(), c = A(), v = A(), tb = A(), atr = A();
  for (let i = 0; i < n; i++) { const r = rows[i]; t[i] = r[0]; o[i] = r[1]; h[i] = r[2]; l[i] = r[3]; c[i] = r[4]; v[i] = r[5]; tb[i] = r[6]; }
  let s = 0;
  for (let i = 0; i < n; i++) {
    s += c[i] > 0 ? (h[i] - l[i]) / c[i] * 1e4 : 0;
    if (i >= LAB.atr_n) s -= c[i - LAB.atr_n] > 0 ? (h[i - LAB.atr_n] - l[i - LAB.atr_n]) / c[i - LAB.atr_n] * 1e4 : 0;
    atr[i] = i >= LAB.atr_n - 1 ? s / LAB.atr_n : NaN;
  }
  const idx = new Map(); for (let i = 0; i < n; i++) idx.set(t[i], i);
  return { n, t, o, h, l, c, v, tb, atr, idx };
}

// k bar log return ending at i, in bp
const ret = (P, i, k) => (i >= k && P.c[i - k] > 0 ? Math.log(P.c[i] / P.c[i - k]) * 1e4 : NaN);

// rolling z of x[i] against the previous W values (NaN skipped)
export function rollZ(x, W = LAB.z_win) {
  const n = x.length, z = new Float64Array(n).fill(NaN);
  let s = 0, q = 0, m = 0;
  for (let i = 0; i < n; i++) {
    if (m >= W / 2) { const mu = s / m, sd = Math.sqrt(Math.max(q / m - mu * mu, 0)); if (sd > 0 && Number.isFinite(x[i])) z[i] = (x[i] - mu) / sd; }
    if (Number.isFinite(x[i])) { s += x[i]; q += x[i] * x[i]; m++; }
    const j = i - W;
    if (j >= 0 && Number.isFinite(x[j])) { s -= x[j]; q -= x[j] * x[j]; m--; }
  }
  return z;
}

// ---------- families: (P, p, ctx) -> [{i, side}] ----------
// flow: net taker flow (buy minus sell volume over N bars, share of volume), z scored; follow = trade with the flow
function flow(P, p) {
  const x = new Float64Array(P.n).fill(NaN);
  let b = 0, vv = 0;
  for (let i = 0; i < P.n; i++) {
    b += 2 * P.tb[i] - P.v[i]; vv += P.v[i];
    if (i >= p.N) { b -= 2 * P.tb[i - p.N] - P.v[i - p.N]; vv -= P.v[i - p.N]; }
    if (i >= p.N - 1 && vv > 0) x[i] = b / vv;
  }
  const z = rollZ(x), out = [];
  for (let i = 1; i < P.n; i++) if (Math.abs(z[i]) >= p.Z && !(Math.abs(z[i - 1]) >= p.Z)) out.push({ i, side: Math.sign(z[i]) * (p.dir === 'fade' ? -1 : 1) });
  return out;
}
// brk: close breaks the high (low) of the previous N bars, first bar of the break
function brk(P, p) {
  const out = [], hi = [], lo = [];
  for (let i = 0; i < P.n; i++) {
    while (hi.length && hi[0] < i - p.N) hi.shift();
    while (lo.length && lo[0] < i - p.N) lo.shift();
    if (i >= p.N && hi.length && lo.length) {
      const H = P.h[hi[0]], L = P.l[lo[0]], pc = P.c[i - 1];
      const s = P.c[i] > H && !(pc > H) ? 1 : P.c[i] < L && !(pc < L) ? -1 : 0;
      if (s) out.push({ i, side: s * (p.dir === 'fade' ? -1 : 1) });
    }
    while (hi.length && P.h[hi.at(-1)] <= P.h[i]) hi.pop(); hi.push(i);
    while (lo.length && P.l[lo.at(-1)] >= P.l[i]) lo.pop(); lo.push(i);
  }
  return out;
}
// lead: BTC moved hard over k bars (z >= Z) and the alt has not followed yet (alt z < 1 the same way): alt trades with BTC
function lead(P, p, ctx) {
  const B = ctx?.btc; if (!B || B === P) return [];
  const bx = new Float64Array(B.n), ax = new Float64Array(P.n);
  for (let i = 0; i < B.n; i++) bx[i] = ret(B, i, p.k);
  for (let i = 0; i < P.n; i++) ax[i] = ret(P, i, p.k);
  const bz = rollZ(bx), az = rollZ(ax), out = [];
  let last = -1e9;
  for (let i = 1; i < P.n; i++) {
    const j = B.idx.get(P.t[i]); if (j == null || !(Math.abs(bz[j]) >= p.Z)) continue;
    const s = Math.sign(bz[j]);
    if (s * az[i] < 1 && i - last > p.k) { out.push({ i, side: s }); last = i; }
  }
  return out;
}
// wick: a bar whose lower (upper) wick is K x ATR: fade the spike (long after a long lower wick)
function wick(P, p) {
  const out = [];
  for (let i = LAB.atr_n; i < P.n; i++) {
    const a = P.atr[i - 1], c = P.c[i]; if (!(a > 0) || !(c > 0)) continue;
    const lw = (Math.min(P.o[i], c) - P.l[i]) / c * 1e4, uw = (P.h[i] - Math.max(P.o[i], c)) / c * 1e4;
    if (lw >= p.K * a && lw > uw) out.push({ i, side: 1 }); else if (uw >= p.K * a && uw > lw) out.push({ i, side: -1 });
  }
  return out;
}
// squeeze: the last 120 bars' range is under R x its median of the last 3 days (sampled hourly), then a break of it
function squeeze(P, p) {
  const W = 120, out = [], rng = new Float64Array(P.n).fill(NaN), hi = [], lo = [];
  for (let i = 0; i < P.n; i++) {
    while (hi.length && hi[0] <= i - W) hi.shift(); while (lo.length && lo[0] <= i - W) lo.shift();
    while (hi.length && P.h[hi.at(-1)] <= P.h[i]) hi.pop(); hi.push(i);
    while (lo.length && P.l[lo.at(-1)] >= P.l[i]) lo.pop(); lo.push(i);
    if (i >= W) rng[i] = (P.h[hi[0]] - P.l[lo[0]]) / P.l[lo[0]] * 1e4;
  }
  const samp = []; let med = NaN, armed = false;
  for (let i = W + 1; i < P.n; i++) {
    if (i % 60 === 0 && Number.isFinite(rng[i])) { samp.push(rng[i]); if (samp.length > 72) samp.shift(); if (samp.length >= 24) { const a = [...samp].sort((x, y) => x - y); med = a[a.length >> 1]; } }
    if (Number.isFinite(med) && rng[i - 1] < p.R * med) armed = true;
    if (!armed) continue;
    // the box = the previous W bars (ending at i - 1)
    let H = -Infinity, L = Infinity; for (let j = i - W; j < i; j++) { if (P.h[j] > H) H = P.h[j]; if (P.l[j] < L) L = P.l[j]; }
    const s = P.c[i] > H ? 1 : P.c[i] < L ? -1 : 0;
    if (s) { out.push({ i, side: s }); armed = false; }
  }
  return out;
}
// sess: the first 15 minutes after a session hour (UTC) set the direction; follow or fade it from minute 15
function sess(P, p) {
  const out = [];
  for (let i = 15; i < P.n; i++) {
    const s = P.t[i] % 86400; if (s !== p.H * 3600 + 15 * 60 - 60) continue;   // bar opening at H:14 closes H:15
    const j = P.idx.get(P.t[i] - 15 * 60); if (j == null) continue;
    const r = ret(P, i, i - j); if (!Number.isFinite(r) || r === 0) continue;
    out.push({ i, side: Math.sign(r) * (p.dir === 'fade' ? -1 : 1) });
  }
  return out;
}
// zr: L bar return z scored, mom = with it, rev = against it (the scalp families at 15 and 60 minutes instead of 1 and 5)
function zr(P, p) {
  const x = new Float64Array(P.n); for (let i = 0; i < P.n; i++) x[i] = ret(P, i, p.L);
  const z = rollZ(x), out = [];
  for (let i = 1; i < P.n; i++) if (Math.abs(z[i]) >= p.Z && !(Math.abs(z[i - 1]) >= p.Z)) out.push({ i, side: Math.sign(z[i]) * (p.dir === 'rev' ? -1 : 1) });
  return out;
}

export const FAMILIES = Object.freeze({ flow, brk, lead, wick, squeeze, sess, zr });
const grid = (o) => Object.entries(o).reduce((acc, [k, vs]) => acc.flatMap((a) => vs.map((v) => ({ ...a, [k]: v }))), [{}]);
export const LAB_GRID = Object.freeze({
  flow: grid({ N: [5, 15, 60], Z: [2, 3], dir: ['follow', 'fade'] }),
  brk: grid({ N: [60, 240, 720], dir: ['follow', 'fade'] }),
  lead: grid({ k: [1, 3], Z: [3, 4] }),
  wick: grid({ K: [3, 5] }),
  squeeze: grid({ R: [0.4, 0.6] }),
  sess: grid({ H: [0, 8, 13, 14], dir: ['follow', 'fade'] }),
  zr: grid({ L: [15, 60], Z: [3, 4], dir: ['mom', 'rev'] }),
});
export const configId = (fam, p, e) => `${fam} ${Object.entries(p).map(([k, v]) => `${k}${v}`).join(' ')} ${e.id}`;

// ---------- simulation ----------
export function simulate(P, sigs, e, coin) {
  const out = []; let busy = -1;
  for (const { i, side } of sigs) {
    const k = i + 1; if (k >= P.n || k <= busy) continue;
    const a = P.atr[i], px = P.o[k]; if (!(a > 0) || !(px > 0)) continue;
    const sl = px * (1 - side * e.sl * a / 1e4), tp = e.tp ? px * (1 + side * e.tp * a / 1e4) : null;
    let exit = null, why = 'time', j = k;
    for (; j < P.n && j <= i + e.hold; j++) {
      if (j > k && P.t[j] - P.t[j - 1] > 120) { exit = P.c[j - 1]; why = 'hole'; j--; break; }
      if (side === 1 ? P.l[j] <= sl : P.h[j] >= sl) { exit = sl; why = 'sl'; break; }
      if (tp && (side === 1 ? P.h[j] >= tp : P.l[j] <= tp)) { exit = tp; why = 'tp'; break; }
    }
    if (exit == null) { j = Math.min(j, P.n - 1, i + e.hold); exit = P.c[j]; }
    out.push({ t: P.t[k], coin, side, gross: side * (exit - px) / px * 1e4, why, hold: j - k + 1 });
    busy = j;
  }
  return out;
}

// ---------- judging ----------
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN);
function tOf(a) {
  if (a.length < 3) return NaN;
  const m = mean(a), sd = Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1));
  return sd > 0 ? m / (sd / Math.sqrt(a.length)) : NaN;
}
const r2 = (x) => (Number.isFinite(x) ? Math.round(x * 100) / 100 : null);

// trades over [t0, t1) -> {n, gross, net, win, t_day, days}; t over daily sums, empty days = 0
export function stats(trades, t0, t1, cost = LAB.cost_bps) {
  const d0 = Math.floor(t0 / 86400), d1 = Math.ceil(t1 / 86400), days = new Float64Array(Math.max(d1 - d0, 1));
  const net = [];
  for (const x of trades) { if (x.t < t0 || x.t >= t1) continue; const v = x.gross - cost; net.push(v); days[Math.floor(x.t / 86400) - d0] += v; }
  return { n: net.length, gross: r2(mean(net.map((v) => v + cost))), net: r2(mean(net)), win: net.length ? r2(net.filter((v) => v > 0).length / net.length * 100) : null,
    t_day: r2(tOf([...days])), per_day: r2(net.reduce((s, v) => s + v, 0) / days.length) };
}

export const foldEdges = (t0, t1, k = LAB.folds) => Array.from({ length: k + 1 }, (_, i) => t0 + (t1 - t0) * i / k);

// configs {id, fam, trades} over [t0, t1) -> per config fold table + per family walk forward + verdicts
export function judgeLab(configs, t0, t1, L = LAB) {
  const E = foldEdges(t0, t1, L.folds);
  const rows = configs.map((c) => {
    const folds = E.slice(0, -1).map((a, k) => stats(c.trades, a, E[k + 1], L.cost_bps));
    const all = stats(c.trades, t0, t1, L.cost_bps);
    const posFolds = folds.filter((f) => f.n >= 10 && f.net > 0).length;
    return { id: c.id, fam: c.fam, all, folds, pos_folds: posFolds, min_fold_net: r2(Math.min(...folds.map((f) => (f.n ? f.net : -Infinity)))) };
  });
  // walk forward: per family, pick on folds [0, k) by daily t (n >= min_n), score fold k
  const fams = [...new Set(configs.map((c) => c.fam))], wf = [];
  for (const fam of fams) {
    const cs = configs.filter((c) => c.fam === fam), oos = [], picks = [];
    for (let k = 1; k < L.folds; k++) {
      let best = null;
      for (const c of cs) { const s = stats(c.trades, E[0], E[k], L.cost_bps); if (s.n >= L.min_n && Number.isFinite(s.t_day) && (!best || s.t_day > best.s.t_day)) best = { c, s }; }
      if (!best) continue;
      picks.push({ fold: k, id: best.c.id, is_t: best.s.t_day, is_net: best.s.net });
      oos.push(...best.c.trades.filter((x) => x.t >= E[k] && x.t < E[k + 1]));
    }
    const s = stats(oos, E[1], E[L.folds], L.cost_bps);
    wf.push({ fam, picks, oos: s, pass: s.n >= L.min_n && s.net > 0 && s.t_day >= 2 });
  }
  // a config is a paper candidate only when its family survives walk forward AND it is positive in every fold
  const okFam = new Set(wf.filter((w) => w.pass).map((w) => w.fam));
  const candidates = rows.filter((r) => okFam.has(r.fam) && r.pos_folds === L.folds && r.all.t_day >= 2).sort((a, b) => b.all.t_day - a.all.t_day).map((r) => r.id);
  return { version: L.version, cost_bps: L.cost_bps, t0, t1, folds: E, configs: rows, walk_forward: wf, candidates };
}

// one coin: every family x params x exit -> Map(id -> {fam, trades})
export function runCoin(P, coin, ctx, acc = new Map(), grids = LAB_GRID, exits = LAB_EXITS) {
  for (const [fam, ps] of Object.entries(grids)) for (const p of ps) {
    const sigs = FAMILIES[fam](P, p, ctx);
    for (const e of exits) {
      const id = configId(fam, p, e);
      if (!acc.has(id)) acc.set(id, { id, fam, trades: [] });
      const tr = simulate(P, sigs, e, coin);
      const a = acc.get(id).trades; for (const x of tr) a.push(x);
    }
  }
  return acc;
}
