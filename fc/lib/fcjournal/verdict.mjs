// fc-plan stage 2: one verdict over every strategy cell (owner 2026-11-22 "2단계 판정 체계").
// Pure calculations only. Nothing here is imported by an order path; thresholds and costs below are PROPOSALS
// (owner approves before any of them reaches rules.mjs, config.mjs or a gate).
//
// 1. cost table per venue from real fills (fee) and the paper ↔ real join of the same scalp signal (slippage, delay, gap)
// 2. paper scalp gross is already touch to touch (ask in, bid out); real minus paper per cell is the implementation gap
// 3. gate: chronological split (selection 60 % / validation 40 %), trades clustered by entry time bucket, multiple
//    comparison correction over every tested cell, median > 0, mean without the best 3 trades > 0
// 4. hold time buckets with MFE / MAE where the row has them
// 5. filter proposals re-learned on the early part and checked on the later part
// 6. funding carry control vs filtered: per flag, per period, per cost component, bootstrap CI of the small control

const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
export const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
export const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const quant = (a, q) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : null; };
const sd = (a) => { const m = mean(a); return a.length > 1 ? Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)) : null; };

// ── statistics ──────────────────────────────────────────────────────────────────────────────
// log gamma (Lanczos) and the regularized incomplete beta (continued fraction), for the Student t tail
function lgamma(x) {
  const c = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
  let y = x, t = x + 5.5; t -= (x + 0.5) * Math.log(t);
  let s = 1.000000000190015; for (const k of c) s += k / ++y;
  return -t + Math.log(2.5066282746310005 * s / x);
}
function betacf(a, b, x) {
  const EPS = 3e-14, FPMIN = 1e-300; let qab = a + b, qap = a + 1, qam = a - 1, c = 1, d = 1 - qab * x / qap;
  if (Math.abs(d) < FPMIN) d = FPMIN; d = 1 / d; let h = d;
  for (let m = 1; m <= 300; m++) {
    const m2 = 2 * m; let aa = m * (b - m) * x / ((qam + m2) * (a + m2));
    d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN; c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN; d = 1 / d; h *= d * c;
    aa = -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2));
    d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN; c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN; d = 1 / d;
    const del = d * c; h *= del; if (Math.abs(del - 1) < EPS) break;
  }
  return h;
}
export function ibeta(a, b, x) {
  if (x <= 0) return 0; if (x >= 1) return 1;
  const bt = Math.exp(lgamma(a + b) - lgamma(a) - lgamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  return x < (a + 1) / (a + b + 2) ? bt * betacf(a, b, x) / a : 1 - bt * betacf(b, a, 1 - x) / b;
}
// one sided P(T >= t) for Student t with df degrees of freedom
export function tTail(t, df) {
  if (t == null || !Number.isFinite(t) || df < 1) return null;
  const p = 0.5 * ibeta(df / 2, 0.5, df / (df + t * t));
  return t >= 0 ? p : 1 - p;
}
export function tTest(xs) {
  const n = xs.length; if (n < 3) return { n, mean: r2(mean(xs)), t: null, p: null };
  const m = mean(xs), s = sd(xs);
  const t = s > 0 ? m / (s / Math.sqrt(n)) : null;
  return { n, mean: m, t, p: t == null ? null : tTail(t, n - 1) };
}
// Welch t of a minus b
export function welch(a, b) {
  if (a.length < 2 || b.length < 2) return null;
  const v = sd(a) ** 2 / a.length + sd(b) ** 2 / b.length;
  return v > 0 ? (mean(a) - mean(b)) / Math.sqrt(v) : null;
}
// Benjamini Hochberg: p values -> rejected flags at q
export function bh(ps, q) {
  const idx = ps.map((p, i) => [p, i]).filter(([p]) => p != null).sort((x, y) => x[0] - y[0]);
  const m = idx.length; let k = 0;
  idx.forEach(([p], j) => { if (p <= ((j + 1) / m) * q) k = j + 1; });
  const out = ps.map(() => false);
  for (let j = 0; j < k; j++) out[idx[j][1]] = true;
  return out;
}
// seeded bootstrap of the mean (deterministic, LCG)
export function bootMean(xs, { reps = 4000, seed = 7, lo = 0.05, hi = 0.95 } = {}) {
  if (xs.length < 2) return { lo: null, hi: null };
  let s = seed >>> 0; const rnd = () => ((s = (Math.imul(1664525, s) + 1013904223) >>> 0) / 4294967296);
  const ms = [];
  for (let r = 0; r < reps; r++) { let t = 0; for (let i = 0; i < xs.length; i++) t += xs[Math.floor(rnd() * xs.length)]; ms.push(t / xs.length); }
  return { lo: r2(quant(ms, lo)), hi: r2(quant(ms, hi)), p_le0: r2(ms.filter((x) => x <= 0).length / reps) };
}

// trades with the same entry bucket are one observation (their mean)
export function clusterBy(trades, bucketMs) {
  const m = new Map();
  for (const t of trades) { const k = Math.floor(t.t_in / bucketMs); if (!m.has(k)) m.set(k, []); m.get(k).push(t.net_bp); }
  return [...m.entries()].sort((a, b) => a[0] - b[0]).map(([k, v]) => ({ t: k * bucketMs, v: mean(v), n: v.length }));
}
// mean of the trades left after dropping the best k
export function exTop(xs, k = 3) {
  if (xs.length <= k) return null;
  const s = [...xs].sort((a, b) => b - a).slice(k);
  return mean(s);
}

// ── gate candidates (proposals, owner picks one) ──────────────────────────────────────────────────
export const GATES = Object.freeze({
  A: Object.freeze({ name: 'A 엄격', split: 0.6, oos_min: 20, correction: 'bonferroni', alpha: 0.05, median_pos: true, ex_top3_pos: true, is_pos: true }),
  B: Object.freeze({ name: 'B 중간', split: 0.6, oos_min: 10, correction: 'bh', alpha: 0.10, median_pos: true, ex_top3_pos: true, is_pos: true }),
  C: Object.freeze({ name: 'C 느슨 (보정 없음)', split: 0.6, oos_min: 5, correction: 'none', t_min: 2, median_pos: false, ex_top3_pos: false, is_pos: false }),
});
export const MAIN_GATE = 'A';
// fc-plan 04 (owner 2026-11-22 승인 5): promotion is two-stage.
//   observe = BH q 0.1 pass -> real money only at the fill-measurement size (scalp/measure.json usd)
//   size    = Bonferroni pass -> may size up
// Common to both: 60/40 time split, time-bucket clusters, < ENOUGH_CLUSTERS clusters = 보류, median > 0, ex top 3 > 0.
export const PROMOTION = Object.freeze({ observe: 'B', size: 'A' });
export function stageOf(gates, s) {
  if (!(s.clusters >= ENOUGH_CLUSTERS)) return null;
  if (gates[PROMOTION.size]) return 'size';
  if (gates[PROMOTION.observe]) return 'observe';
  return null;
}
export const ENOUGH_CLUSTERS = 20;   // below this a negative cell is 보류 (표본 부족), not 탈락

// trades: [{ t_in ms, net_bp }]. Stats only; the pass flags need every cell's p (see judgeAll).
export function cellStats(trades, { bucketMs, split = 0.6 } = {}) {
  const xs = trades.map((t) => t.net_bp).filter(Number.isFinite);
  const cl = clusterBy(trades.filter((t) => Number.isFinite(t.net_bp)), bucketMs);
  const t0 = cl[0]?.t ?? 0, t1 = cl.at(-1)?.t ?? 0, cut = t0 + (t1 - t0) * split;
  const is = cl.filter((c) => c.t < cut || t1 === t0).map((c) => c.v), oos = t1 === t0 ? [] : cl.filter((c) => c.t >= cut).map((c) => c.v);
  const tO = tTest(oos);
  return {
    n: xs.length, clusters: cl.length, mean: r2(mean(xs)), median: r2(median(xs)), ex_top3: r2(exTop(xs, 3)),
    is_n: is.length, is_mean: r2(mean(is)), oos_n: oos.length, oos_mean: r2(mean(oos)), oos_t: r2(tO.t), oos_p: tO.p,
    from: t0, to: t1,
  };
}

// cells: [{ strategy, cell, stats, ... }] -> adds gate flags and the main verdict
export function judgeAll(cells) {
  const m = cells.filter((c) => c.stats.oos_p != null).length || 1;
  const ps = cells.map((c) => c.stats.oos_p);
  const bhB = bh(ps, GATES.B.alpha);
  return cells.map((c, i) => {
    const s = c.stats;
    const base = (g) => s.oos_n >= g.oos_min && s.mean > 0 && s.oos_mean > 0 && (!g.is_pos || s.is_mean > 0)
      && (!g.median_pos || s.median > 0) && (!g.ex_top3_pos || s.ex_top3 > 0);
    const A = base(GATES.A) && s.oos_p != null && s.oos_p <= GATES.A.alpha / m;
    const B = base(GATES.B) && bhB[i];
    const C = base(GATES.C) && s.oos_t != null && s.oos_t >= GATES.C.t_min;
    const gates = { A, B, C }, stage = stageOf(gates, s);
    const verdict = stage === 'observe' && !A
      ? { v: '관찰', why: `BH q ${GATES.B.alpha} 통과 (p ${fmtP(s.oos_p)}), Bonferroni 미달: 체결 측정 크기로만 실돈 관찰` }
      : verdictOf(s, A, m);
    return { ...c, gates, stage, verdict };
  });
}
export function verdictOf(s, pass, m) {
  if (pass) return { v: '통과', why: `검증 구간 ${s.oos_n}묶음 평균 ${s.oos_mean}bp, p ${fmtP(s.oos_p)} ≤ ${fmtP(0.05 / m)} (보정)` };
  const bad = [];
  if (s.n && !(s.mean > 0)) bad.push(`평균 ${s.mean}bp`);
  if (s.n && !(s.median > 0)) bad.push(`중앙값 ${s.median}bp`);
  if (s.n && !(s.ex_top3 > 0)) bad.push(`상위 3건 빼면 ${s.ex_top3 ?? '·'}bp`);
  if (s.oos_n >= GATES.A.oos_min && !(s.oos_mean > 0)) bad.push(`검증 구간 평균 ${s.oos_mean}bp`);
  if (s.clusters >= ENOUGH_CLUSTERS && bad.length) return { v: '탈락', why: bad.join(', ') };
  if (s.clusters < ENOUGH_CLUSTERS) return { v: '보류', why: `표본 부족 (독립 묶음 ${s.clusters} < ${ENOUGH_CLUSTERS})${bad.length ? ', ' + bad.join(', ') : ''}` };
  if (s.oos_n < GATES.A.oos_min) return { v: '보류', why: `검증 구간 묶음 ${s.oos_n} < ${GATES.A.oos_min}` };
  return { v: '보류', why: `양수지만 보정 후 유의 아님 (p ${fmtP(s.oos_p)}, 기준 ${fmtP(0.05 / m)})` };
}
const fmtP = (p) => (p == null ? '·' : p < 0.001 ? p.toExponential(1) : String(Number(p.toPrecision(3))));

// ── 1. cost table ────────────────────────────────────────────────────────────────────────────
export const COST_MIN_N = 20;   // proposal: below this many joined trips a venue is "표본 부족"
const VENUE_ALIAS = { hl: 'hyperliquid' };
export const venueId = (v) => VENUE_ALIAS[v] || v;

// fills: real_fills rows. fee bp per side over taker perp fills
export function feeTable(fills) {
  const out = {};
  for (const f of fills) {
    if (f.kind === 'spot' || !(f.usd > 0) || f.fee_usd == null) continue;
    const v = venueId(f.venue); out[v] ??= { fills: 0, taker: 0, usd: 0, fee: 0 };
    out[v].fills++; if (f.is_taker) { out[v].taker++; out[v].usd += f.usd; out[v].fee += f.fee_usd; }
  }
  for (const v of Object.values(out)) { v.fee_bp = v.usd > 0 ? r2(v.fee / v.usd * 1e4) : null; v.usd = r2(v.usd); v.fee = r2(v.fee); }
  return out;
}

// dir rows (dir_trades.jsonl, live) joined to the paper trade of the same signal: (venue, cell, coin, ts_in)
export function joinPaperReal(dirRows, paperByVenue) {
  const opens = new Map();
  const key = (v, cell, coin, ts) => `${venueId(v)}|${cell}|${coin}|${ts}`;
  for (const r of dirRows) if (r.mode === 'live' && r.kind === 'open' && r.vid && r.lab_ts != null) opens.set(key(r.venue, r.vid, r.coin, r.lab_ts), r);
  const paper = new Map();
  for (const [v, rows] of Object.entries(paperByVenue)) for (const p of rows) paper.set(key(v, p.cell, p.coin, p.ts_in), p);
  const out = [];
  for (const c of dirRows) {
    if (c.mode !== 'live' || c.kind !== 'close' || !c.vid || c.lab_ts == null) continue;
    const k = key(c.venue, c.vid, c.coin, c.lab_ts), o = opens.get(k), p = paper.get(k);
    const side = c.side ?? o?.side;
    const realGross = c.entry > 0 && c.px > 0 ? side * (c.px - c.entry) / c.entry * 1e4 : c.bps;
    const row = { venue: venueId(c.venue), cell: c.vid, coin: c.coin, ts_in: c.lab_ts, side, explore: !!(c.explore || o?.explore), measure: !!(c.measure || o?.measure),
      real_gross_bp: r2(realGross), held_h: c.held_h ?? null, reason: c.reason,
      entry_slip_bp: o?.mid > 0 && o?.px > 0 ? r2(side * (o.px - o.mid) / o.mid * 1e4) : null,
      exit_slip_bp: c.mid > 0 && c.px > 0 ? r2(side * (c.mid - c.px) / c.mid * 1e4) : null,
      paper: !!p };
    if (p) {
      row.paper_gross_bp = p.gross_bps;
      row.delay_bp = o?.mid > 0 && p.mid_in > 0 ? r2(side * (o.mid - p.mid_in) / p.mid_in * 1e4) : null;
      row.gap_bp = r2(p.gross_bps - realGross);
      row.paper_why = p.why;
    }
    out.push(row);
  }
  return out;
}

// assumed round trip per venue (rules.mjs today): 2 x taker + 2 x 1 bp slip
export function costTable({ fees, joined, assumedRt, venues }) {
  const rows = {};
  const gapsAll = [];
  for (const v of venues) {
    const f = fees[v] || {}, j = joined.filter((r) => r.venue === v), g = j.filter((r) => r.gap_bp != null);
    const row = {
      venue: v, fee_fills: f.taker ?? 0, fee_bp: f.fee_bp ?? null, trips: j.length, joined: g.length,
      entry_slip_bp: r2(mean(j.map((r) => r.entry_slip_bp).filter(Number.isFinite))),
      exit_slip_bp: r2(mean(j.map((r) => r.exit_slip_bp).filter(Number.isFinite))),
      delay_bp: r2(mean(g.map((r) => r.delay_bp).filter(Number.isFinite))),
      gap_bp: r2(mean(g.map((r) => r.gap_bp))), gap_median_bp: r2(median(g.map((r) => r.gap_bp))),
      assumed_rt: assumedRt[v] ?? null,
    };
    // execution extra over the paper touch price: slip vs mid on both legs + signal to order delay, losses only.
    // gap (paper gross − real gross) also holds a different exit moment, so it is reported, not charged as cost.
    const ex = j.map((r) => Math.max(0, r.entry_slip_bp ?? 0) + Math.max(0, r.exit_slip_bp ?? 0) + Math.max(0, r.delay_bp ?? 0)).filter(Number.isFinite);
    row.exec_extra_bp = j.length ? r2(mean(ex)) : null;
    row.measured_rt = row.fee_bp != null && row.exec_extra_bp != null ? r2(2 * row.fee_bp + row.exec_extra_bp) : null;
    row.status = row.trips >= COST_MIN_N && row.fee_fills >= COST_MIN_N ? '실측' : '표본 부족';
    if (row.exec_extra_bp != null && row.trips >= 3) gapsAll.push(row.exec_extra_bp);
    rows[v] = row;
  }
  const worstGap = gapsAll.length ? Math.max(...gapsAll) : 0;
  for (const r of Object.values(rows)) {
    const feeUsed = Math.max(r.fee_bp ?? 0, (r.assumed_rt ?? 0) / 2 - 1);   // never below the assumed taker
    r.conservative_rt = r2(Math.max(r.assumed_rt ?? 0, r.measured_rt ?? -Infinity, 2 * feeUsed + 2 + Math.max(0, worstGap)));
    r.used_rt = r.status === '실측' ? r.measured_rt : r.conservative_rt;
  }
  return { rows, worst_extra_bp: r2(worstGap) };
}

// ── pair / hourly books: fee legs re-costed with the measured taker where the venue has one ─────────
// fee_bp in attribution = -2 x (sum of leg takers). venue strings: 'a>b' (two perp legs), 'v:long_perp' (spot + perp), 'v'
export function legsOf(venue) {
  if (!venue) return [];
  if (venue.includes('>')) return venue.split('>').map((v) => ({ v: venueId(v), spot: false }));
  if (venue.includes(':')) return [{ v: venueId(venue.split(':')[0]), spot: true }, { v: venueId(venue.split(':')[0]), spot: false }];
  return [{ v: venueId(venue), spot: false }];
}
export function refee(row, feeBp, { takerOf, spotTaker }) {
  const legs = legsOf(row.venue);
  if (!legs.length || row.fee_bp == null) return { net: row.realized_bp, d: 0 };
  let assumed = 0, used = 0;
  for (const l of legs) {
    const a = l.spot ? spotTaker : takerOf(l.v).bps;
    const m = l.spot ? null : feeBp[l.v];
    assumed += a; used += m?.status === '실측' ? m.fee_bp : Math.max(a, m?.fee_bp ?? a);
  }
  // only replace the fee the book charged; when it charged something else (desk, manual control) keep its number
  if (Math.abs(-2 * assumed - row.fee_bp) > 0.6) return { net: row.realized_bp, d: 0 };
  const d = -2 * (used - assumed);
  return { net: r2(row.realized_bp + d), d: r2(d) };
}

// ── 4. hold buckets ──────────────────────────────────────────────────────────────────────────
export const HOLD_BUCKETS = [[0, 60, '1분 미만'], [60, 300, '1~5분'], [300, 900, '5~15분'], [900, 3600, '15~60분'], [3600, 14400, '1~4시간'], [14400, 86400, '4~24시간'], [86400, Infinity, '24시간 이상']];
export function holdTable(rows) {   // rows: { hold_s, net_bp, mfe_bp?, mae_bp? }
  return HOLD_BUCKETS.map(([a, b, label]) => {
    const rs = rows.filter((r) => r.hold_s != null && r.hold_s >= a && r.hold_s < b);
    const mf = rs.map((r) => r.mfe_bp).filter(Number.isFinite), ma = rs.map((r) => r.mae_bp).filter(Number.isFinite);
    const xs = rs.map((r) => r.net_bp);
    return { label, n: rs.length, mean: r2(mean(xs)), median: r2(median(xs)), win_pct: rs.length ? r2(100 * xs.filter((x) => x > 0).length / rs.length) : null,
      mfe: r2(mean(mf)), mae: r2(mean(ma)), mfe_n: mf.length };
  }).filter((r) => r.n);
}

// ── 5. proposals re-learned on the early part, checked on the later part ─────────────────────────
// rows: whyRows with t_in ms. feature(r) -> number. Survives = later part: removed >= 3, removed mean < 0,
// kept mean > all mean, Welch t(kept - removed) >= 2 (proposal: strict)
export function revalidate(proposals, rows, { features, flagsOf, split = 0.6, welchMin = 2 }) {
  const groups = new Map();
  for (const r of rows) { const k = `${r.ledger}/${r.strategy}`; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
  return proposals.map((p) => {
    const rs = (groups.get(p.strategy) || []).filter((r) => Number.isFinite(r.realized_bp)).sort((a, b) => a.t_in - b.t_in);
    const t0 = rs[0]?.t_in ?? 0, t1 = rs.at(-1)?.t_in ?? 0, cut = t0 + (t1 - t0) * split;
    const early = rs.filter((r) => r.t_in < cut), late = rs.filter((r) => r.t_in >= cut);
    let drop;
    if (p.op === 'has') drop = (r) => flagsOf(r).includes(p.value);
    else {
      const f = features[p.feature]; const vals = early.map(f).filter((x) => x != null && Number.isFinite(x));
      const c = vals.length >= 5 ? quant(vals, p.quantile ?? 0.75) : null;
      if (c == null) return { id: p.id, strategy: p.strategy, rule: p.rule, ok: false, why: `앞 구간 값 ${vals.length}개라 문턱 재학습 불가`, early_n: early.length, late_n: late.length };
      drop = (r) => { const v = f(r); return v != null && v >= c; };
      p = { ...p, relearned: r2(c) };
    }
    const rem = late.filter(drop).map((r) => r.realized_bp), kept = late.filter((r) => !drop(r)).map((r) => r.realized_bp), all = late.map((r) => r.realized_bp);
    const w = welch(kept, rem);
    const loose = rem.length >= 3 && mean(rem) < 0 && kept.length >= 2 && mean(kept) > mean(all);
    const ok = loose && w != null && w >= welchMin;
    const why = !late.length ? '뒤 구간 거래 없음' : rem.length < 3 ? `뒤 구간에서 걸러지는 거래 ${rem.length}건 < 3` : !(mean(rem) < 0) ? `뒤 구간 걸러진 거래 평균 ${r2(mean(rem))}bp ≥ 0`
      : !(mean(kept) > mean(all)) ? '뒤 구간에서 남긴 거래가 나아지지 않음' : w == null || w < welchMin ? `Welch t ${r2(w)} < ${welchMin}` : `뒤 구간 제외 ${rem.length}건 ${r2(mean(rem))}bp, 남김 ${r2(mean(kept))}bp, t ${r2(w)}`;
    return { id: p.id, strategy: p.strategy, rule: p.rule, relearned: p.relearned ?? null, ok, loose, why, early_n: early.length, late_n: late.length,
      late_removed: rem.length, late_removed_mean: r2(mean(rem)), late_kept_mean: r2(mean(kept)), late_all_mean: r2(mean(all)), welch_t: r2(w) };
  });
}

// ── 6. funding carry: control vs filtered ──────────────────────────────────────────────────────
export function carryDecompose(rows, { flagsOf, controlLabel = '대조군', relabelAt, hourMs = 3_600_000 }) {
  const ctl = rows.filter((r) => r.grp === controlLabel), fil = rows.filter((r) => r.grp !== controlLabel);
  const m = (rs, k = 'realized_bp') => r2(mean(rs.map((r) => r[k]).filter(Number.isFinite)));
  const comp = (rs) => ({ n: rs.length, realized: m(rs), median: r2(median(rs.map((r) => r.realized_bp))), signal: m(rs, 'signal_bp'), fee: m(rs, 'fee_bp'), slip: m(rs, 'slip_bp'), funding: m(rs, 'funding_bp'), timing: m(rs, 'timing_bp'),
    clusters: new Set(rs.map((r) => Math.floor(r.t_in / hourMs))).size, coins: new Set(rs.map((r) => r.coin)).size,
    from: rs.length ? new Date(Math.min(...rs.map((r) => r.t_in))).toISOString().slice(0, 16) : null, to: rs.length ? new Date(Math.max(...rs.map((r) => r.t_in))).toISOString().slice(0, 16) : null });
  const flags = [...new Set(rows.flatMap(flagsOf))].sort();
  const per = flags.map((fl) => {
    const fh = fil.filter((r) => flagsOf(r).includes(fl)), fn = fil.filter((r) => !flagsOf(r).includes(fl)), ch = ctl.filter((r) => flagsOf(r).includes(fl));
    const share = fil.length ? fh.length / fil.length : null;
    const contrib = share != null && fh.length && fn.length ? r2(share * (mean(fh.map((r) => r.realized_bp)) - mean(fn.map((r) => r.realized_bp)))) : null;
    return { flag: fl, filtered_n: fh.length, filtered_share: r2(100 * share), filtered_with: m(fh), filtered_without: m(fn), control_n: ch.length, control_share: ctl.length ? r2(100 * ch.length / ctl.length) : null, control_with: m(ch), contrib_bp: contrib };
  });
  const filAfter = fil.filter((r) => r.t_in >= relabelAt), filBefore = fil.filter((r) => r.t_in < relabelAt);
  const ctlHours = clusterBy(ctl.map((r) => ({ t_in: r.t_in, net_bp: r.realized_bp })), hourMs).map((c) => c.v);
  const best = [...ctl].sort((a, b) => b.realized_bp - a.realized_bp).slice(0, 3);
  return {
    filtered: comp(fil), control: comp(ctl), filtered_before: comp(filBefore), filtered_after: comp(filAfter), per_flag: per,
    control_ci: bootMean(ctl.map((r) => r.realized_bp)), control_ci_hourly: bootMean(ctlHours), control_ex_top3: r2(exTop(ctl.map((r) => r.realized_bp), 3)),
    control_top3: best.map((r) => ({ coin: r.coin, bp: r2(r.realized_bp), funding: r2(r.funding_bp), signal: r2(r.signal_bp) })),
  };
}

// ── one verdict over every cell ────────────────────────────────────────────────────────────────
// inputs (all already read by the caller, read only):
//   scalp: { state, paperByVenue {venue: rows}, dirRows }   journal: { rows (whyRows), fills (real_fills) }
//   proposals: proposals.json items   cfg: { takerOf, spotTaker, features, flagsOf }
const LEDGER_PREV = {
  'fcopp_paper': '페이퍼 (discover 통과 0)', 'fcopp_real': '실주문 운영 중', 'fcopp_live': '실시간 호가 페이퍼', 'fcopp_desk': '데스크 기록',
  'manual_variational_control': '수동 대조 기록', 'obs_prem': '관측 전용', 'fcgrid_forward': '전진 페이퍼 (PASS_RULE)',
};
export const ORDER_PATH_LEDGERS = new Set(['fcopp_real']);   // journal ledgers whose rows are real orders

export function buildVerdict({ scalp, journal, proposals = [], cfg, at = new Date().toISOString() }) {
  const fees = feeTable(journal.fills || []);
  const venues = Object.keys(scalp.paperByVenue);
  // assumed round trip = what each venue's paper book charged today (gross_bps − bps), so it matches the rows exactly
  const assumedRt = Object.fromEntries(venues.map((v) => [v, r2(median(scalp.paperByVenue[v].map((p) => p.gross_bps - p.bps).filter(Number.isFinite)))]));
  const joined = joinPaperReal(scalp.dirRows || [], scalp.paperByVenue);
  const cost = costTable({ fees, joined, assumedRt, venues });
  const picks = new Set(scalp.state?.explore?.cells || scalp.state?.explore?.picks || []);
  const liveCells = new Set((scalp.state?.cells || []).filter((c) => c.live).map((c) => c.id));
  for (const [v, vc] of Object.entries(scalp.state?.venue_cells || {})) for (const c of vc?.cells || []) if (c.live) liveCells.add(`${venueId(v)}|${c.id}`);

  const cells = [];
  // scalp paper cells, per venue
  for (const v of venues) {
    const rt = cost.rows[v].used_rt;
    const by = new Map();
    for (const p of scalp.paperByVenue[v]) {
      if (!Number.isFinite(p.gross_bps) || p.ts_in == null) continue;
      if (!by.has(p.cell)) by.set(p.cell, []);
      by.get(p.cell).push({ t_in: p.ts_in * 1000, net_bp: p.gross_bps - rt, old_bp: p.bps, hold_s: p.ts_out != null ? p.ts_out - p.ts_in : null, mfe_bp: p.mfe_bps, mae_bp: p.mae_bps });
    }
    for (const [cell, ts] of by) {
      const prev = liveCells.has(cell) && v === 'hyperliquid' || liveCells.has(`${v}|${cell}`) ? '게이트 통과 실주문' : picks.has(cell) ? '탐색 실주문' : '페이퍼 (게이트 미통과)';
      cells.push({ strategy: `단타 ${v}`, cell, prev, order_path: prev !== '페이퍼 (게이트 미통과)', trades: ts, old_mean: r2(mean(ts.map((t) => t.old_bp).filter(Number.isFinite))), stats: cellStats(ts, { bucketMs: 60_000 }) });
    }
  }
  // explore real orders (strategy ledger dir_trades): fill to fill minus measured fee both sides
  const ex = joined.filter((r) => r.explore && Number.isFinite(r.real_gross_bp));
  if (ex.length) {
    const ts = ex.map((r) => ({ t_in: r.ts_in * 1000, net_bp: r.real_gross_bp - 2 * (fees[r.venue]?.fee_bp ?? takerBp(cfg, r.venue)), hold_s: r.held_h != null ? r.held_h * 3600 : null }));
    cells.push({ strategy: '단타 탐색 실거래', cell: `${[...new Set(ex.map((r) => r.venue))].join('·')} ${new Set(ex.map((r) => r.cell)).size}칸 합`, prev: '탐색 실주문 (증명 미통과로 운영 중)', order_path: true, trades: ts, stats: cellStats(ts, { bucketMs: 60_000 }) });
  }
  // dir2: forward trades of its one cell
  cells.push({ strategy: 'dir2', cell: scalp.dir2Cell || 'fund F3 th5 none H24 S4 L', prev: '보류 (전진 0건)', order_path: true, trades: scalp.dir2Trades || [], stats: cellStats(scalp.dir2Trades || [], { bucketMs: 3_600_000 }) });

  // journal books: ledger / strategy / group
  const feeStatus = Object.fromEntries(Object.entries(fees).map(([v, f]) => [v, { fee_bp: f.fee_bp, status: f.taker >= COST_MIN_N ? "실측" : "표본 부족" }]));
  const jr = (journal.rows || []).filter((r) => Number.isFinite(r.realized_bp) && r.entry_at).map((r) => {
    const t_in = Date.parse(r.entry_at), t_out = r.exit_at ? Date.parse(r.exit_at) : null;
    const rf = refee(r, feeStatus, cfg);
    return { ...r, t_in, net_bp: rf.net, fee_adj: rf.d, hold_s: t_out ? (t_out - t_in) / 1000 : null };
  });
  const groups = new Map();
  for (const r of jr) { const k = `${r.ledger}|${r.strategy}|${r.grp || ''}`; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
  for (const [k, rs] of groups) {
    const [ledger, strategy, grp] = k.split('|');
    const prev = grp === '대조군' ? '대조군 페이퍼' : LEDGER_PREV[ledger] || ledger;
    cells.push({ strategy: `${strategy}`, cell: `${ledger}${grp ? ' / ' + grp : ''}`, prev, order_path: ORDER_PATH_LEDGERS.has(ledger), trades: rs,
      old_mean: r2(mean(rs.map((r) => r.realized_bp))), fee_adj: r2(mean(rs.map((r) => r.fee_adj))), stats: cellStats(rs, { bucketMs: 3_600_000 }) });
  }

  const judged = judgeAll(cells);
  const m = judged.filter((c) => c.stats.oos_p != null).length;
  for (const c of judged) c.changed = changedWhy(c);

  // 2. paper vs real per cell (scalp signal join) and spot_perp paper vs spot_perp_real
  const gapByCell = [];
  const gc = new Map();
  for (const r of joined.filter((x) => x.gap_bp != null)) { const k = `${r.venue}|${r.cell}`; if (!gc.has(k)) gc.set(k, []); gc.get(k).push(r); }
  for (const [k, rs] of gc) gapByCell.push({ venue: k.split('|')[0], cell: k.split('|')[1], n: rs.length, paper: r2(mean(rs.map((r) => r.paper_gross_bp))), real: r2(mean(rs.map((r) => r.real_gross_bp))), gap: r2(mean(rs.map((r) => r.gap_bp))), delay: r2(mean(rs.map((r) => r.delay_bp).filter(Number.isFinite))), entry_slip: r2(mean(rs.map((r) => r.entry_slip_bp).filter(Number.isFinite))), exit_slip: r2(mean(rs.map((r) => r.exit_slip_bp).filter(Number.isFinite))) });
  gapByCell.sort((a, b) => b.n - a.n);
  const spJoin = spotPerpJoin(jr);

  // 4. hold buckets
  const holds = [];
  for (const v of venues) holds.push({ group: `단타 ${v} (페이퍼, 실측 비용 차감)`, rows: holdTable(judged.filter((c) => c.strategy === `단타 ${v}`).flatMap((c) => c.trades)) });
  for (const [k, rs] of groups) { const [ledger, strategy, grp] = k.split('|'); if (rs.length >= 10) holds.push({ group: `${strategy} ${ledger}${grp ? ' / ' + grp : ''}`, rows: holdTable(rs) }); }

  // 5. proposals
  const reval = revalidate(proposals, jr, { features: cfg.features, flagsOf: cfg.flagsOf });
  // 6. funding carry
  const fc = jr.filter((r) => r.ledger === 'fcopp_paper' && r.strategy === 'funding_carry');
  const ctlStart = Math.min(...fc.filter((r) => r.grp === '대조군').map((r) => r.t_in));
  const carry = fc.length ? carryDecompose(fc, { flagsOf: cfg.flagsOf, relabelAt: Number.isFinite(ctlStart) ? ctlStart : Infinity }) : null;

  return { at, m, fees, cost, joined_n: joined.length, cells: judged, gapByCell, spJoin, holds, reval, carry, gates: GATES };
}
const takerBp = (cfg, v) => cfg.takerOf(v).bps;
function changedWhy(c) {
  const v = c.verdict.v, p = c.prev;
  const was = /실주문|운영 중/.test(p) ? 'order' : 'paper';
  if (v === '통과' && was === 'order') return '유지: 새 기준도 통과';
  if (v === '통과') return '새 기준 통과 (승인 전 주문 경로 연결 안 함)';
  if (v === '관찰') return '관찰 단계: 체결 측정 크기로만 실돈';
  if (was === 'order') return `${v}: ${c.verdict.why}`;
  if (c.old_mean != null && c.stats.mean != null && Math.sign(c.old_mean) !== Math.sign(c.stats.mean)) return `실측 비용 반영으로 평균 부호 바뀜 (${c.old_mean} → ${c.stats.mean}bp); ${c.verdict.why}`;
  return `변화 없음 (주문 경로 밖); ${c.verdict.why}`;
}
// paper spot_perp vs fcopp_real spot_perp_real: same inputs.key, the paper entry nearest the real entry.
// paper opens on the hourly scan (:00) and does not reopen a key it already holds, so a same hour bucket
// misses most pairs; the window is the paper entry from 24h before to 1h after the real entry.
export const SP_JOIN_MS = { before: 24 * 3_600_000, after: 3_600_000 };
export function spotPerpJoin(rows) {
  const paper = new Map();
  for (const r of rows) if (r.ledger === 'fcopp_paper' && r.strategy === 'spot_perp' && r.inputs?.key && Number.isFinite(r.realized_bp)) {
    if (!paper.has(r.inputs.key)) paper.set(r.inputs.key, []);
    paper.get(r.inputs.key).push(r);
  }
  const out = [];
  for (const r of rows) {
    if (r.ledger !== 'fcopp_real' || !r.inputs?.key || !Number.isFinite(r.realized_bp)) continue;
    let best = null;
    for (const p of paper.get(r.inputs.key) || []) {
      const d = r.t_in - p.t_in;
      if (d > SP_JOIN_MS.before || d < -SP_JOIN_MS.after) continue;
      if (!best || Math.abs(d) < Math.abs(r.t_in - best.t_in)) best = p;
    }
    if (best) out.push({ key: r.inputs.key, paper: best.realized_bp, real: r.realized_bp, gap: r2(best.realized_bp - r.realized_bp), lag_min: Math.round((r.t_in - best.t_in) / 60_000) });
  }
  const real = rows.filter((r) => r.ledger === 'fcopp_real').length;
  return { real, joined: out.length, paper_mean: r2(mean(out.map((x) => x.paper))), real_mean: r2(mean(out.map((x) => x.real))), gap_mean: r2(mean(out.map((x) => x.gap))), gap_median: r2(median(out.map((x) => x.gap))), rows: out };
}

// ── markdown: docs/fc-plan/02-verdict.md ────────────────────────────────────────────────────────
const f1 = (x, d = 1) => (x == null || !Number.isFinite(x) ? '·' : (Math.round(x * 10 ** d) / 10 ** d).toString());
const sg = (x) => (x == null || !Number.isFinite(x) ? '·' : (x > 0 ? '+' : '') + f1(x));
const day = (ms) => (ms ? new Date(ms).toISOString().slice(0, 16).replace('T', ' ') : '·');
const tbl = (head, rows) => [`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${r.join(' | ')} |`)].join('\n');
export function verdictMd(rep) {
  const L = [];
  const C = rep.cells;
  const ord = (c) => ({ 통과: 0, 보류: 1, 탈락: 2 }[c.verdict.v]);
  const keep = C.filter((c) => c.order_path && c.verdict.v === '통과');
  const drop = C.filter((c) => c.order_path && c.verdict.v === '탈락');
  const hold = C.filter((c) => c.order_path && c.verdict.v === '보류');
  const newPass = C.filter((c) => !c.order_path && c.verdict.v === '통과');
  const cnt = (v) => C.filter((c) => c.verdict.v === v).length;
  L.push(`# fc-plan 2단계 판정 (${rep.at.slice(0, 16).replace('T', ' ')}Z)`, '');
  L.push('브랜치 `fc-plan/2`. 판정용 계산만 했고 실주문 경로·rules.mjs 비용 가정·임계값은 바꾸지 않았다. 아래 기준값과 비용은 전부 제안이며 운영자 승인 전에는 주문 경로에 연결하지 않는다.', '');
  L.push('## 결론', '');
  L.push(`전체 ${C.length}칸: 통과 ${cnt('통과')} · 관찰 ${cnt('관찰')} · 보류 ${cnt('보류')} · 탈락 ${cnt('탈락')} (기준안 ${rep.gates[MAIN_GATE].name}, 보정 대상 검정 ${rep.m}개).`, '');
  const line = (c) => `| ${c.strategy} | ${c.cell} | ${c.stats.n} | ${sg(c.stats.mean)} | ${c.verdict.why} |`;
  L.push('### 실주문을 계속 낼 후보', '');
  L.push(keep.length ? ['| 전략 | 칸 | n | 비용 뒤 평균 bp | 근거 |', '| --- | --- | --- | --- | --- |', ...keep.map(line)].join('\n') : '없음. 지금 주문 경로에 있는 칸 중 새 기준을 통과한 칸이 없다.');
  L.push('', '### 주문 경로에서 뺄 후보 (탈락)', '');
  L.push(drop.length ? ['| 전략 | 칸 | n | 비용 뒤 평균 bp | 근거 |', '| --- | --- | --- | --- | --- |', ...drop.map(line)].join('\n') : '없음');
  L.push('', '### 주문 경로에 있지만 판정 보류 (표본 부족)', '');
  L.push(hold.length ? ['| 전략 | 칸 | n | 비용 뒤 평균 bp | 근거 |', '| --- | --- | --- | --- | --- |', ...hold.map(line)].join('\n') : '없음');
  L.push('', '보류 칸은 증명 전 실주문을 막는 1단계 규칙(proof_gate)에 따라 탐색 실주문 대상에서 빼는 것을 제안한다. 체결 측정 모드(승인 대기)로만 비용 표본을 모은다.');
  if (newPass.length) { L.push('', '### 주문 경로 밖에서 새 기준을 통과한 칸 (승인 전 연결 안 함)', '', ['| 전략 | 칸 | n | 비용 뒤 평균 bp | 근거 |', '| --- | --- | --- | --- | --- |', ...newPass.map(line)].join('\n')); }

  L.push('', '## 판정표 (모든 칸)', '');
  L.push('평균·중앙값·상위 3건 제외는 실측(또는 보수) 비용을 뺀 거래당 bp. 판정은 시간순 60/40 분리의 뒤 구간을 독립 묶음(단타 1분, 장부 1시간) 평균으로 검정하고 Bonferroni 로 보정했다.', '');
  const rows = [...C].sort((a, b) => ord(a) - ord(b) || (b.order_path - a.order_path) || b.stats.n - a.stats.n);
  L.push(tbl(['전략', '칸', 'n', '묶음', '실측 비용 차감 후 평균', '중앙값', '상위 3건 제외', '검증 구간 (묶음·평균·p)', '보정 후 판정', 'A·B·C', '이전 판정', '바뀐 이유'],
    rows.map((c) => [c.strategy, c.cell, c.stats.n, c.stats.clusters, sg(c.stats.mean), sg(c.stats.median), sg(c.stats.ex_top3),
      `${c.stats.oos_n} · ${sg(c.stats.oos_mean)} · ${c.stats.oos_p == null ? '·' : c.stats.oos_p < 1e-4 ? c.stats.oos_p.toExponential(1) : f1(c.stats.oos_p, 4)}`,
      c.verdict.v, ['A', 'B', 'C'].map((g) => (c.gates[g] ? g : '·')).join(''), c.prev, c.changed])));

  L.push('', '## 1. 거래소별 실측 비용표 (가정 11bp 교체안)', '');
  L.push(`수수료 = journal.db real_fills 테이커 체결의 fee_usd ÷ usd (편도). 슬리피지 = 실주문 체결가 대 주문 직전 mid (양수 = 불리). 지연 = 실주문 mid 대 같은 신호 페이퍼 mid_in. 체결 추가 = 진입 슬립 + 청산 슬립 + 지연 중 불리한 쪽만 (페이퍼가 이미 호가를 냈으므로 보수적). 실측 왕복 = 2×수수료 + 체결 추가. 가정 왕복 = 지금 페이퍼 장부가 뺀 값 (gross − net 중앙값). 실거래 왕복 ${COST_MIN_N}건 미만은 "표본 부족", 보수값 = max(가정, 실측, 2×max(실측 수수료, 가정 테이커) + 2bp (rules.mjs SLIP_BPS 1 × 2편) + 거래소 중 최악 체결 추가 ${f1(rep.cost.worst_extra_bp)}bp). 괴리 (페이퍼 − 실거래) 는 청산 시점 차이가 섞여 비용에 넣지 않고 2절에 따로 적는다.`, '');
  L.push(tbl(['거래소', '수수료 체결', '수수료 bp/편', '실거래 왕복', '페이퍼 연결', '진입 슬립', '청산 슬립', '지연', '체결 추가', '괴리 평균', '가정 왕복', '실측 왕복', '상태', '보수 제안', '판정에 쓴 값'],
    Object.values(rep.cost.rows).map((r) => [r.venue, r.fee_fills, f1(r.fee_bp, 2), r.trips, r.joined, sg(r.entry_slip_bp), sg(r.exit_slip_bp), sg(r.delay_bp), sg(r.exec_extra_bp), sg(r.gap_bp), f1(r.assumed_rt), f1(r.measured_rt), r.status, f1(r.conservative_rt), f1(r.used_rt)])));
  L.push('', '제안: rules.mjs 의 왕복 비용 가정을 위 "보수 제안" 값으로 바꾸고, 거래소별로 실측 표본이 20건을 넘으면 실측 왕복으로 갈아탄다. 승인 전에는 바꾸지 않았다.');

  L.push('', '## 2. 같은 신호의 페이퍼 대 실거래 (칸마다)', '');
  L.push('페이퍼 gross 는 이미 체결 가능한 호가 기준이다 (진입 ask·청산 bid, mid 아님). 그래서 괴리는 호가 대비 추가 손실(지연·부분 체결·청산 시점 차이)이다.', '');
  L.push(rep.gapByCell.length ? tbl(['거래소', '칸', 'n', '페이퍼 bp', '실거래 bp', '괴리', '지연', '진입 슬립', '청산 슬립'], rep.gapByCell.map((g) => [g.venue, g.cell, g.n, sg(g.paper), sg(g.real), sg(g.gap), sg(g.delay), sg(g.entry_slip), sg(g.exit_slip)])) : '연결된 거래 없음');
  const sp = rep.spJoin;
  L.push('', `spot_perp 페이퍼 대 실주문 (같은 inputs.key, 실거래 진입 24시간 전~1시간 뒤 안의 가장 가까운 페이퍼 진입): 실주문 ${sp.real}건 중 연결 ${sp.joined}건, 페이퍼 ${sg(sp.paper_mean)} · 실거래 ${sg(sp.real_mean)} · 괴리 평균 ${sg(sp.gap_mean)} 중앙 ${sg(sp.gap_median)} bp.`);

  L.push('', '## 3. 승격 조건 후보', '');
  L.push(tbl(['후보', '분리', '검증 구간 최소 묶음', '다중 비교 보정', '중앙값 > 0', '상위 3건 빼도 > 0', '앞 구간 > 0', '통과 칸 수'],
    Object.entries(rep.gates).map(([k, g]) => [g.name, `${g.split * 100}/${100 - g.split * 100}`, g.oos_min, g.correction === 'bonferroni' ? `Bonferroni α ${g.alpha}/${rep.m}` : g.correction === 'bh' ? `BH q ${g.alpha}` : `없음 (t ≥ ${g.t_min})`, g.median_pos ? '예' : '아니오', g.ex_top3_pos ? '예' : '아니오', g.is_pos ? '예' : '아니오', C.filter((c) => c.gates[k]).length])));
  L.push('', `공통: 같은 시각에 몰린 거래는 한 묶음 (단타 1분, 장부 1시간) 평균으로 한 표본. 독립 묶음 ${ENOUGH_CLUSTERS}개 미만이면 음수여도 탈락 대신 보류. 위 판정표는 ${rep.gates[MAIN_GATE].name} 기준. 승인 전에는 판정 계산만 하고 실주문 경로(proof_gate·promote)에 연결하지 않는다.`);

  L.push('', '## 4. 보유시간 구간별 기대값', '');
  L.push('MFE·MAE 는 장부 attribution 에만 있다. 단타 페이퍼는 이 브랜치에서 lib/fcscalp/paper.mjs 가 mfe_bps·mae_bps·hold_s 를 쓰도록 고쳤고, com.perpdexlab.fcscalp 재시작(승인 대기) 뒤 기록부터 채워진다.', '');
  for (const h of rep.holds) {
    if (!h.rows.length) continue;
    L.push(`**${h.group}**`, '', tbl(['보유', 'n', '평균 bp', '중앙값', '승률 %', 'MFE 평균', 'MAE 평균'], h.rows.map((r) => [r.label, r.n, sg(r.mean), sg(r.median), f1(r.win_pct), r.mfe_n ? sg(r.mfe) : '재시작 뒤 기록', r.mfe_n ? sg(r.mae) : '·'])), '');
  }

  const rv = rep.reval;
  L.push('## 5. 필터 제안 재검증', '');
  L.push(`제안 ${rv.length}건을 전략별 시간순 앞 60% 로 문턱을 다시 배우고 뒤 40% 에서 확인했다. 엄격 통과 = 뒤 구간에서 걸러진 거래 3건 이상·평균 < 0, 남긴 거래 평균이 전체보다 높고, Welch t ≥ 2. 느슨 = Welch 조건 없이.`, '');
  L.push(`결과: 엄격 통과 **${rv.filter((r) => r.ok).length}건** (승인 목록에 남김), 느슨 통과 ${rv.filter((r) => r.loose).length}건, 탈락 ${rv.filter((r) => !r.loose).length}건.`, '');
  const ok = rv.filter((r) => r.loose);
  if (ok.length) L.push(tbl(['id', '전략', '규칙', '재학습 문턱', '뒤 구간 제외', '제외 평균', '남김 평균', '전체 평균', 'Welch t', '엄격'], ok.map((r) => [r.id, r.strategy, r.rule, r.relearned ?? '·', r.late_removed, sg(r.late_removed_mean), sg(r.late_kept_mean), sg(r.late_all_mean), f1(r.welch_t, 2), r.ok ? '통과' : '·'])), '');
  const why = new Map(); for (const r of rv.filter((x) => !x.loose)) { const k = r.why.replace(/[-+]?\d+(\.\d+)?/g, 'N'); why.set(k, (why.get(k) || 0) + 1); }
  L.push('탈락 사유 분포:', '', tbl(['사유', '건수'], [...why].sort((a, b) => b[1] - a[1]).map(([k, n]) => [k, n])), '');

  const cy = rep.carry;
  L.push('## 6. funding carry 대조군 대 필터 통과분', '');
  if (!cy) L.push('funding_carry 행 없음');
  else {
    const row = (name, x) => [name, x.n, x.clusters, x.coins, sg(x.realized), sg(x.median), sg(x.signal), sg(x.funding), sg(x.fee), sg(x.slip), sg(x.timing), `${x.from ?? '·'} ~ ${x.to ?? '·'}`];
    L.push(tbl(['묶음', 'n', '시간 묶음', '코인', '실현 bp', '중앙', '신호', '펀딩', '수수료', '슬립', '타이밍', '기간 (UTC)'],
      [row('대조군', cy.control), row('필터 통과 전체', cy.filtered), row('필터 통과 (대조군 시작 전)', cy.filtered_before), row('필터 통과 (대조군과 같은 기간)', cy.filtered_after)]), '');
    L.push('필터 조건별 기여 (필터 통과분 안에서 그 조건이 있는 거래와 없는 거래의 평균 차 × 비중, 음수 = 끌어내림):', '');
    L.push(tbl(['조건', '필터 통과 n', '비중 %', '있음 평균', '없음 평균', '기여 bp', '대조군 n', '대조군 비중 %', '대조군 있음 평균'],
      [...cy.per_flag].sort((a, b) => (a.contrib_bp ?? 0) - (b.contrib_bp ?? 0)).map((p) => [p.flag, p.filtered_n, f1(p.filtered_share), sg(p.filtered_with), sg(p.filtered_without), sg(p.contrib_bp), p.control_n, f1(p.control_share), sg(p.control_with)])), '');
    L.push(`대조군 표본 주의: n ${cy.control.n}, 시간 묶음 ${cy.control.clusters}개. 거래 단위 부트스트랩 95% 구간 ${sg(cy.control_ci.lo)} ~ ${sg(cy.control_ci.hi)} bp (평균 ≤ 0 확률 ${f1(cy.control_ci.p_le0 * 100)}%), 시간 묶음 단위 ${sg(cy.control_ci_hourly.lo)} ~ ${sg(cy.control_ci_hourly.hi)} bp. 상위 3건 빼면 ${sg(cy.control_ex_top3)} bp (상위 3건: ${cy.control_top3.map((t) => `${t.coin} ${sg(t.bp)} (펀딩 ${sg(t.funding)}, 신호 ${sg(t.signal)})`).join(', ')}).`, '');
  }

  L.push('## 데이터 시각과 원천', '');
  L.push(tbl(['원천', '내용'], [
    ['FCOPP/scalp/trades-<월>.jsonl, scalp/<거래소>/trades-<월>.jsonl', `단타 페이퍼 ${Object.values(rep.cost.rows).map((r) => r.venue).join('·')}, ${C.filter((c) => c.strategy.startsWith('단타 ') && c.strategy !== '단타 탐색 실거래').length}칸`],
    ['FCOPP/dir_trades.jsonl', `실주문 (탐색) 열기·닫기, 페이퍼와 연결 ${rep.joined_n}건`],
    ['FCOPP/dir2/state.json', 'dir2 칸 1개, 전진 거래'],
    ['~/.perpdex-lab/journal.db (읽기 전용)', 'real_fills 수수료, attribution 장부 (whyRows)'],
    ['FCOPP/journal/proposals.json', `필터 제안 ${rv.length}건`],
    ['계산 시각', rep.at],
  ]));
  L.push('', '사실과 가설 구분: 표의 숫자는 위 원천에서 계산한 사실이다. "보수 제안" 비용과 승격 조건 후보 A·B·C 는 제안(가설)이며 승인 전이다.');
  return L.join('\n');
}
