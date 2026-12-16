// Evidence weight (owner 2026-11-20 "시간이나 기간이 너무 길어지면안됨 ... 계속해서 수집하면서 그때그때 실전략이나 이런것을
// 반영하고 가중치를 넣거나 적용하는방식"). Instead of waiting for a fixed count before anything happens, every strategy gets a
// weight in [0, 1] that moves with each new closed trade:
//   1. recency: trade i weighs 0.5^(age / half_life), so the last week counts most and an old run fades on its own.
//   2. shrink: the weighted mean is pulled toward 0 as if prior_n trades of zero edge were already in the book,
//      so a few lucky trades can not make a big weight.
//   3. P(edge > 0) = normal CDF of shrunk mean / its standard error (n_eff + prior_n).
//   4. tail check: the mean without the best 3 trades, and without the best 3 days, must stay above 0 (2026-11-20 Bybit basis: +77bp mean, −48bp
//      without its top 3). Below 0 the weight is 0 whatever P says.
//   5. clustering: trades closed on one UTC day move together, so n_eff is capped at per_day_cap x distinct days.
// weight = clamp((P − 0.5) / 0.5, 0, 1) when n_eff >= min_n_eff and the tail check holds, else 0.
// stage: 'early' = P >= early_p and n_eff >= early_n_eff (small real size allowed, see execGate), 'build' = weight > 0,
// 'watch' = weight 0. All numbers below are agent proposed (2026-11-20), not tuned on outcomes; changing one = new version.
export const EVIDENCE = Object.freeze({
  version: 'ew-1',
  half_life_days: 7,
  prior_n: 10,
  min_n_eff: 5,
  per_day_cap: 4,
  early_p: 0.9,
  early_n_eff: 10,
  live_mult: 0.5,          // an 'early' pair trades at live_mult x weight of the compound size until PASS_RULE passes
});

const DAY = 86_400_000;
const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
const r3 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 1000) / 1000);

// standard normal CDF (Abramowitz and Stegun 7.1.26, error < 1.5e-7)
export function phi(z) {
  const t = 1 / (1 + 0.3275911 * Math.abs(z) / Math.SQRT2);
  const e = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(z * z) / 2);
  return z >= 0 ? 0.5 * (1 + e) : 0.5 * (1 - e);
}

// xs: [{ bps, T }] closed trades (T = close time ms). Returns the weight and the numbers it came from.
export function evidence(xs, { now = Date.now(), rule = EVIDENCE } = {}) {
  const ok = (xs || []).filter((x) => Number.isFinite(x?.bps) && Number.isFinite(x?.T));
  const n = ok.length;
  const base = { version: rule.version, n, n_eff: 0, days: 0, mean_bps: null, shrunk_bps: null, sd_bps: null, p: null, ex_top3_bps: null, weight: 0, stage: 'watch', why: '' };
  if (!n) return { ...base, why: '거래 없음' };
  const w = ok.map((x) => 0.5 ** (Math.max(0, now - x.T) / (rule.half_life_days * DAY)));
  const sw = w.reduce((a, b) => a + b, 0), sw2 = w.reduce((a, b) => a + b * b, 0);
  const mean = ok.reduce((a, x, i) => a + w[i] * x.bps, 0) / sw;
  const sd = Math.max(1, Math.sqrt(ok.reduce((a, x, i) => a + w[i] * (x.bps - mean) ** 2, 0) / sw));
  const days = new Set(ok.map((x) => Math.floor(x.T / DAY))).size;
  // sw caps n_eff too: Kish n_eff alone is scale free, so a record that went quiet 2 months ago would keep its full count.
  const nEff = Math.min((sw * sw) / sw2, sw, rule.per_day_cap * days);
  const shrunk = (mean * nEff) / (nEff + rule.prior_n);
  const p = phi(shrunk / (sd / Math.sqrt(nEff + rule.prior_n)));
  const sorted = ok.map((x) => x.bps).sort((a, b) => b - a);
  const exTrades = n >= 6 ? sorted.slice(3).reduce((a, b) => a + b, 0) / (n - 3) : null;
  // and without the best 3 days (one good day can hold many trades), the stricter of the two counts
  const byDay = new Map(); for (const x of ok) { const d = Math.floor(x.T / DAY); byDay.set(d, (byDay.get(d) || 0) + x.bps); }
  const topDays = new Set([...byDay.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([d]) => d));
  const rest = ok.filter((x) => !topDays.has(Math.floor(x.T / DAY)));
  const exDays = days >= 4 && rest.length ? rest.reduce((a, x) => a + x.bps, 0) / rest.length : null;
  const exTop3 = exTrades == null ? exDays : exDays == null ? exTrades : Math.min(exTrades, exDays);
  const out = { ...base, n_eff: r2(nEff), days, mean_bps: r2(mean), shrunk_bps: r2(shrunk), sd_bps: r2(sd), p: r3(p), ex_top3_bps: r2(exTop3) };
  if (nEff < rule.min_n_eff) return { ...out, why: `유효 표본 ${r2(nEff)} < ${rule.min_n_eff}` };
  if (exTop3 != null && !(exTop3 > 0)) return { ...out, why: `상위 3건 빼면 ${r2(exTop3)}bp` };
  const weight = Math.min(1, Math.max(0, (p - 0.5) / 0.5));
  const stage = p >= rule.early_p && nEff >= rule.early_n_eff && exTop3 != null ? 'early' : weight > 0 ? 'build' : 'watch';
  const why = stage === 'early' ? `P ${r3(p)} ≥ ${rule.early_p}, 유효 ${r2(nEff)}건` : weight > 0 ? `P ${r3(p)}, 유효 ${r2(nEff)}건 (조기 기준 P ${rule.early_p}·${rule.early_n_eff}건)` : `P ${r3(p)} ≤ 0.5`;
  return { ...out, weight: r3(weight), stage, why };
}

// the real size multiplier an evidence result allows before PASS_RULE: 0 unless 'early'
export const earlyMult = (ev, rule = EVIDENCE) => (ev?.stage === 'early' ? r2(rule.live_mult * ev.weight) : 0);
