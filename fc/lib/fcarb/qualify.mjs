// fcarb carry qualification (owner 2026-11-28 "파일들을 보고 기존 프로젝트에 개선할 점이 있다면 적용"): a read only judge
// over carry_hist.jsonl. Logic taken from the VECTOR v0.18 prototype (qualification / risk / replay), rewritten here:
//   completeness  a pair is judged only when its legs were observed in at least min_coverage of the window's polls;
//                 a poll where the pair is absent is credited 0, never interpolated
//   cost          the funding the same legs paid over the window must beat the 4 taker legs by min_net_bp
//   stress        an isolated perp leg at the policy leverage must keep its maintenance margin through shock_pct,
//                 and positive funding is never credited to that margin
//   forward       a pair qualified at T is scored on what the same legs paid in (T, T + window], so the judge is
//                 never graded on the hours it was fitted on
// Funding only: carry_hist has no prices, so basis moves and exit crossing are not in these numbers.
// Paper and reporting only: nothing here places, signs or sizes an order.
import { fee } from './edge.mjs';

export const QP = Object.freeze({
  window_h: 24,
  poll_min: 10,          // run.mjs polls funding every 10 minutes
  min_coverage: 0.9,     // share of the window's expected polls where these exact legs were listed
  min_bph: 0.3,          // naive baseline: listed at or above this at the decision time
  max_bph: 10,           // above this at any poll in the window: a broken print or a delisting, not carry
  min_net_bp: 5,         // window funding minus 4 taker legs
  notional_usd: 100,
  leverage: 2,           // policy, per perp leg
  maint_bps: 50,         // ASSUMED maintenance margin for every venue (not read from the venues)
  shock_pct: 20,         // adverse move the perp leg must survive
});

const BP = 1e4;
export const keyOf = (coin, kind, L, S) => `${coin}|${kind}|${L}|${S}`;
export const costBp = (L, S) => 2 * fee(L, 'taker') + 2 * fee(S, 'taker');
// capital tied up per pair: a perp leg posts notional / leverage, a spot leg is paid in full
export const capitalUsd = (kind, p = QP) => (kind === 'spot_perp' ? p.notional_usd + p.notional_usd / p.leverage : (2 * p.notional_usd) / p.leverage);

// isolated perp leg after an adverse move of shockPct. fundingBps > 0 is ignored on purpose.
export function stress({ notional, leverage, maintBps, costBps, shockPct, fundingBps = 0 }) {
  if (!(notional > 0) || !(leverage >= 1) || !(maintBps >= 0) || !(shockPct >= 0)) throw new Error('stress: bad input');
  const m = maintBps / BP, s = shockPct / 100;
  const margin = notional / leverage;
  const equity = margin - (notional * costBps) / BP + (notional * Math.min(0, fundingBps)) / BP;
  const stressed = equity - notional * s;
  const required = notional * (1 + s) * m;
  return {
    margin, equity, stressed, required, buffer: stressed - required, ok: stressed - required > 0,
    liq_move_pct: ((equity / notional - m) / (1 + m)) * 100,   // adverse move that reaches maintenance
  };
}

// polls = [{ t, rows: [[coin, kind, L, S, bph], ...] }] ascending. Returns per key ascending [t, bph] series.
export function indexPolls(polls) {
  const series = new Map();
  for (const p of polls) for (const [c, k, L, S, b] of p.rows) {
    const key = keyOf(c, k, L, S);
    let a = series.get(key); if (!a) series.set(key, (a = { coin: c, kind: k, L, S, obs: [] }));
    a.obs.push([p.t, b]);
  }
  return { series, times: polls.map((p) => p.t) };
}

// what the legs of one key paid in (t0, t1]
export function windowStats(idx, key, t0, t1, p = QP) {
  const s = idx.series.get(key);
  const expected = Math.max(1, Math.round((t1 - t0) / (p.poll_min * 60_000)));
  const polled = idx.times.filter((t) => t > t0 && t <= t1).length;
  let n = 0, fund = 0, max = -Infinity, min = Infinity;
  if (s) for (const [t, b] of s.obs) { if (t <= t0 || t > t1) continue; n++; fund += (b * p.poll_min) / 60; if (b > max) max = b; if (b < min) min = b; }
  return { n, expected, polled, coverage: Math.min(1, n / expected), poll_coverage: Math.min(1, polled / expected), fund_bp: fund, max_bph: n ? max : null, min_bph: n ? min : null };
}

// verdict for one key at decision time t, from (t − window, t] only
export function judge(idx, key, t, p = QP) {
  const s = idx.series.get(key); if (!s) return null;
  const w = windowStats(idx, key, t - p.window_h * 3600_000, t, p);
  const cost = costBp(s.L, s.S);
  const net = w.fund_bp - cost;
  const st = stress({ notional: p.notional_usd, leverage: p.leverage, maintBps: p.maint_bps, costBps: cost / 2, shockPct: p.shock_pct });
  const cap = capitalUsd(s.kind, p);
  let verdict = 'QUALIFIED';
  if (w.coverage < p.min_coverage) verdict = 'INCOMPLETE';
  else if (w.max_bph > p.max_bph) verdict = 'RATE_CAP';
  else if (net < p.min_net_bp) verdict = 'NET';
  else if (!st.ok) verdict = 'STRESS';
  return {
    key, coin: s.coin, kind: s.kind, L: s.L, S: s.S, verdict, coverage: w.coverage, n: w.n, fund_bp: w.fund_bp, cost_bp: cost, net_bp: net,
    max_bph: w.max_bph, min_bph: w.min_bph, liq_move_pct: st.liq_move_pct, stress_buffer_usd: st.buffer, capital_usd: cap,
    // funding net of one round trip per window, on the capital actually posted, annualised. Past window, not a forecast.
    apr_on_capital_pct: ((net / BP) * p.notional_usd / cap) * (8760 / p.window_h) * 100,
  };
}

export function judgeAll(idx, t, p = QP) {
  const out = [];
  for (const key of idx.series.keys()) { const j = judge(idx, key, t, p); if (j && j.n) out.push(j); }
  return out.sort((a, b) => b.net_bp - a.net_bp);
}

const summ = (xs) => {
  if (!xs.length) return { n: 0, mean_bp: null, median_bp: null, pos_share: null, mean_cov: null };
  const v = xs.map((x) => x.fwd_net_bp).sort((a, b) => a - b);
  return {
    n: xs.length, mean_bp: v.reduce((a, b) => a + b, 0) / v.length, median_bp: v[v.length >> 1],
    pos_share: v.filter((x) => x > 0).length / v.length, mean_cov: xs.reduce((a, x) => a + x.fwd_coverage, 0) / xs.length,
  };
};

// walk forward: decide at T on (T − window, T], score on (T, T + window]. Baseline = every pair listed at or above
// min_bph at T (what chasing the leaderboard would have taken). A pair absent from a forward poll is credited 0:
// carry_hist keeps the best legs per coin only, so absence means the legs stopped being the best, and the true
// figure for those polls can be lower than 0. fwd_coverage says how much of the score is observed.
export function forward(polls, p = QP, stepH = p.window_h) {
  const idx = indexPolls(polls);
  if (!idx.times.length) return { folds: [], qualified: summ([]), baseline: summ([]) };
  const W = p.window_h * 3600_000, first = idx.times[0], last = idx.times.at(-1);
  const folds = [], allQ = [], allB = [];
  for (let t = first + W; t + W <= last; t += stepH * 3600_000) {
    const judged = judgeAll(idx, t, p);
    const score = (j) => {
      const f = windowStats(idx, j.key, t, t + W, p);
      return { key: j.key, verdict: j.verdict, past_net_bp: j.net_bp, fwd_fund_bp: f.fund_bp, fwd_net_bp: f.fund_bp - j.cost_bp, fwd_coverage: f.coverage };
    };
    const q = judged.filter((j) => j.verdict === 'QUALIFIED').map(score);
    const tol = p.poll_min * 60_000;
    const b = judged.filter((j) => { const o = idx.series.get(j.key).obs; for (let i = o.length - 1; i >= 0; i--) { if (o[i][0] > t) continue; return t - o[i][0] <= tol && o[i][1] >= p.min_bph; } return false; }).map(score);
    folds.push({ t, judged: judged.length, qualified: summ(q), baseline: summ(b), rows: q });
    allQ.push(...q); allB.push(...b);
  }
  return { folds, qualified: summ(allQ), baseline: summ(allB), overlapping: stepH < p.window_h };
}
