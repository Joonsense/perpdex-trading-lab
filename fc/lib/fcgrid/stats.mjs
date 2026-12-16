// fcgrid verdict statistics. Day clustered: trades are summed per UTC exit day, the t value is over days,
// so ten trades on one day count as one observation.

const DAY = 86_400_000;
export const CHANCE_T2 = 0.025;                // one sided P(t >= 2) under no edge, roughly

export const PASS_RULE = Object.freeze({
  is_t: 2, oos_t: 2, ex_top3_positive: true, realized_over_predicted: 0.7, max_drawdown: -0.2, split: 0.6,
});

export function dailyPnl(trades) {
  const m = new Map();
  for (const t of trades) { const d = Math.floor(t.exit_ts / DAY) * DAY; m.set(d, (m.get(d) || 0) + t.net_usd); }
  return [...m.entries()].sort((a, b) => a[0] - b[0]);
}

export function tStat(xs) {
  const n = xs.length;
  if (n < 3) return { n, mean: n ? xs.reduce((s, x) => s + x, 0) / n : null, t: null };
  const mean = xs.reduce((s, x) => s + x, 0) / n;
  const sd = Math.sqrt(xs.reduce((s, x) => s + (x - mean) ** 2, 0) / (n - 1));
  return { n, mean, t: sd > 0 ? mean / (sd / Math.sqrt(n)) : null };
}

// Top 3 days: profit without them, and their share of the total (share > 1 = everything else loses).
export function topDays(days, k = 3) {
  const total = days.reduce((s, [, v]) => s + v, 0);
  const top = [...days].sort((a, b) => b[1] - a[1]).slice(0, k);
  const topSum = top.reduce((s, [, v]) => s + v, 0);
  return { total, ex_top: total - topSum, top_share: total > 0 ? topSum / total : null, top_days: top.map(([d, v]) => [new Date(d).toISOString().slice(0, 10), v]) };
}

// Chronological split at a time point: the first `frac` of the bot's span is in sample.
export function splitTs(fromTs, toTs, frac = PASS_RULE.split) { return fromTs + (toTs - fromTs) * frac; }

export function botStats(trades, { fromTs, toTs, frac = PASS_RULE.split } = {}) {
  const days = dailyPnl(trades);
  const cut = splitTs(fromTs ?? days[0]?.[0] ?? 0, toTs ?? (days.at(-1)?.[0] ?? 0) + DAY, frac);
  const isD = days.filter(([d]) => d < cut).map(([, v]) => v), oosD = days.filter(([d]) => d >= cut).map(([, v]) => v);
  return { split_ts: cut, all: tStat(days.map(([, v]) => v)), is: tStat(isD), oos: tStat(oosD), top3: topDays(days) };
}

// Multiple testing: with N bots and no edge anywhere about 2.5 % still show t >= 2.
export function multiTest(tvals) {
  const v = tvals.filter(Number.isFinite);
  const hits = v.filter((t) => t >= 2).length, expected = v.length * CHANCE_T2;
  return { bots: v.length, t_ge_2: hits, expected_by_chance: +expected.toFixed(2), above_chance: hits > Math.max(1, expected * 2),
    note: hits === 0 ? 'no bot reaches t 2' : hits > Math.max(1, expected * 2) ? 'more t >= 2 bots than chance would give (still check each one)' : 'count of t >= 2 bots is within what chance gives' };
}

// Pass = every rule. predicted = backtest net per trade over the same rules; realized = forward paper net per trade.
export function passCheck({ stats, mdd, realizedBp = null, predictedBp = null, rule = PASS_RULE }) {
  const ratio = realizedBp != null && predictedBp > 0 ? realizedBp / predictedBp : null;
  const checks = [
    ['is_t', stats.is.t != null && stats.is.t >= rule.is_t, stats.is.t],
    ['oos_t', stats.oos.t != null && stats.oos.t >= rule.oos_t, stats.oos.t],
    ['ex_top3_positive', stats.top3.ex_top > 0, stats.top3.ex_top],
    ['realized_over_predicted', ratio != null && ratio >= rule.realized_over_predicted, ratio],
    ['max_drawdown', mdd != null && mdd >= rule.max_drawdown, mdd],
  ].map(([k, ok, v]) => ({ k, ok, v }));
  return { pass: checks.every((c) => c.ok), checks, pending: ratio == null ? 'forward paper has no closed trades yet' : null };
}

// Ranking: by day t, never by hit rate.
export function rankBots(rows) {
  return [...rows].sort((a, b) => (b.stats.all.t ?? -Infinity) - (a.stats.all.t ?? -Infinity));
}
