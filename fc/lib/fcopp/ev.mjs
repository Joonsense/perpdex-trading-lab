// Probability weighted expected value gate for real orders (owner 2026-11-18: "실주문은 수익가능성이 있을 때, 기회비용을
// 확률로 때렸을 때"). Pure: input is closed paper trades, output is one row per bucket (type x tier x edge band) with
// win probability, average win and loss, EV after costs and after the capital opportunity cost, and the bootstrap
// probability that the true EV beats that hurdle. Nothing here places an order; it only says which buckets would
// be allowed to ask owner for one. The bar is fixed below and never tuned on outcomes.
import { RULES } from './config.mjs';

export const EV_RULES = Object.freeze({
  hurdle_apy: 0.05,         // what idle capital earns instead (stablecoin lending, ASSUMED 5% a year)
  iters: 2000, seed: 11,    // bootstrap
  replay_min_n: 100, replay_min_p: 0.95,   // history must say EV > hurdle with 95% bootstrap probability
  fwd_min_n: 30, fwd_min_p: 0.80,          // and the live (forward) record must agree with 80% on 30+ trades
  edge_bands: [0, 10, 30, 100],            // signal net edge after costs at detection, bps (lower bounds)
});

// capital tied up per $ of notional at 1x (owner 2026-11-20, same base as desk lev-1): a perp leg ties up its notional,
// spot legs in full. Situational leverage (desk LEV) only frees margin when the balance is short, so the hurdle is
// charged on the unlevered capital (conservative). ev-1 used RULES.perp_margin = 1/3 (3x) here.
export const PERP_MARGIN_1X = 1;
export const CAPITAL_FRAC = Object.freeze({ funding_carry: 2 * PERP_MARGIN_1X, price_gap: 2 * PERP_MARGIN_1X, spot_perp: PERP_MARGIN_1X + 1, spot_perp_real: PERP_MARGIN_1X + 1, shock: PERP_MARGIN_1X, stable_peg: 1 });
// flags that make a trade impossible or unreliable to execute for real
const BLOCKING = ['not_executable', 'no_order_api', 'spot_short_needs_borrow', 'needs_inventory', 'index_as_spot', 'low_oi', 'mixed_quote_source', 'fee_assumed', 'px_mismatch', 'suspect_gap', 'stale'];

export const tierOf = (flags = []) => (flags.some((f) => BLOCKING.includes(f)) ? 'flagged' : 'clean');
export function bandOf(edge) {
  if (edge == null || !Number.isFinite(edge)) return 'unknown';
  const b = EV_RULES.edge_bands.filter((x) => edge >= x).at(-1);
  return b == null ? 'lt0' : `ge${b}`;
}
// opportunity cost in bps of notional for holding the trade's capital for held_h hours
export const hurdleBps = (type, heldH) => EV_RULES.hurdle_apy * (CAPITAL_FRAC[type] ?? 1) * (Math.max(heldH, 1) / 8760) * 1e4;

function rng(seed) { let s = seed >>> 0; return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);

// excess = pnl minus that trade's own opportunity cost; the gate asks whether mean excess > 0
export function evStats(trades) {
  const xs = trades.map((t) => t.pnl_bps - hurdleBps(t.type, t.held_h ?? 1)).filter(Number.isFinite);
  const n = xs.length;
  if (!n) return { n: 0 };
  const pn = trades.map((t) => t.pnl_bps).filter(Number.isFinite);
  const wins = pn.filter((x) => x > 0), losses = pn.filter((x) => x <= 0);
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  let pPos = null, lo = null;
  if (n >= 2) {
    const r = rng(EV_RULES.seed), means = [];
    for (let k = 0; k < EV_RULES.iters; k++) { let s = 0; for (let i = 0; i < n; i++) s += xs[Math.floor(r() * n)]; means.push(s / n); }
    means.sort((a, b) => a - b);
    pPos = means.filter((m) => m > 0).length / EV_RULES.iters;
    lo = means[Math.floor(0.05 * EV_RULES.iters)];
  }
  const p = wins.length / pn.length;
  return {
    n, p_win: r2(p), avg_win: r2(wins.length ? wins.reduce((a, b) => a + b, 0) / wins.length : 0), avg_loss: r2(losses.length ? losses.reduce((a, b) => a + b, 0) / losses.length : 0),
    ev_bps: r2(pn.reduce((a, b) => a + b, 0) / pn.length), hurdle_bps: r2(pn.length ? trades.reduce((a, t) => a + hurdleBps(t.type, t.held_h ?? 1), 0) / trades.length : null),
    excess_bps: r2(mean), excess_lo5_bps: r2(lo), p_beats_hurdle: r2(pPos), worst: r2(Math.min(...pn)),
    ev_usd: r2((mean / 1e4) * RULES.notional_usd),
  };
}

export const bucketKey = (t) => `${t.type}|${t.tier ?? tierOf(t.flags)}|${bandOf(t.edge_bps)}`;

export function liveGate(rep, fwd, tier) {
  const why = [];
  if (tier !== 'clean') why.push('tier_flagged');
  if (!(rep?.n >= EV_RULES.replay_min_n)) why.push('replay_thin');
  else if (!(rep.p_beats_hurdle >= EV_RULES.replay_min_p)) why.push('replay_ev_not_proven');
  if (!(fwd?.n >= EV_RULES.fwd_min_n)) why.push('forward_thin');
  else if (!(fwd.p_beats_hurdle >= EV_RULES.fwd_min_p)) why.push('forward_ev_not_proven');
  // a bucket whose history already fails is "no", not "wait for more forward trades"
  const verdict = !why.length ? 'go' : why.some((w) => w.endsWith('_not_proven') || w === 'tier_flagged') ? 'no' : (rep?.excess_bps > 0 ? 'watch' : 'no');
  return { verdict, why };
}

// One row per bucket seen in either book, plus a per type roll up of the clean tier.
export function evTable(forwardTrades = [], replayTrades = []) {
  const group = (tr) => { const m = new Map(); for (const t of tr) { const k = bucketKey(t); (m.get(k) || m.set(k, []).get(k)).push(t); } return m; };
  const F = group(forwardTrades), R = group(replayTrades);
  const rows = [];
  for (const k of new Set([...F.keys(), ...R.keys()])) {
    const [type, tier, band] = k.split('|');
    const rep = evStats(R.get(k) || []), fwd = evStats(F.get(k) || []);
    rows.push({ key: k, type, tier, band, replay: rep, forward: fwd, ...liveGate(rep, fwd, tier) });
  }
  const order = { go: 0, watch: 1, no: 2 };
  rows.sort((a, b) => order[a.verdict] - order[b.verdict] || (b.replay.excess_bps ?? -1e9) - (a.replay.excess_bps ?? -1e9));
  return { at: new Date().toISOString(), rules: EV_RULES, rows, go: rows.filter((r) => r.verdict === 'go').map((r) => r.key) };
}

// gate for one live opportunity: the bucket its signal falls in
export function evForOpp(o, table) {
  const k = `${o.type}|${tierOf(o.quality?.flags)}|${bandOf(o.net_bps)}`;
  const row = table?.rows?.find((r) => r.key === k) ?? null;
  return { bucket: k, verdict: row?.verdict ?? 'no', why: row ? row.why : ['no_bucket_history'], p_beats_hurdle: row?.replay?.p_beats_hurdle ?? null, ev_bps: row?.replay?.excess_bps ?? null };
}

export const EV_REASON = {
  tier_flagged: { ko: '실제 주문이 어렵거나 자료가 불확실한 표시가 붙음', en: 'flagged as hard to execute or unreliable' },
  replay_thin: { ko: `과거 재현 거래 ${EV_RULES.replay_min_n}건 미만`, en: `fewer than ${EV_RULES.replay_min_n} replay trades` },
  replay_ev_not_proven: { ko: `과거 재현에서 기회비용 뺀 기대값이 양수일 확률 ${EV_RULES.replay_min_p * 100}% 미만`, en: `replay EV beats the hurdle with < ${EV_RULES.replay_min_p * 100}% probability` },
  forward_thin: { ko: `실시간 페이퍼 거래 ${EV_RULES.fwd_min_n}건 미만`, en: `fewer than ${EV_RULES.fwd_min_n} forward trades` },
  forward_ev_not_proven: { ko: `실시간 페이퍼에서 기대값이 양수일 확률 ${EV_RULES.fwd_min_p * 100}% 미만`, en: `forward EV beats the hurdle with < ${EV_RULES.fwd_min_p * 100}% probability` },
  no_bucket_history: { ko: '같은 묶음의 과거 거래가 없음', en: 'no trades in this bucket yet' },
};
