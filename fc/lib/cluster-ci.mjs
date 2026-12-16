// The day-cluster 95% interval (moved from lib/cohorts.mjs on 2026-11-02 unchanged, re-exported there). See the comment
// above the export in lib/cohorts.mjs for the formula; kept free of imports so build scripts and pure modules can load it.
const T975 = [0, 12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.16, 2.145, 2.131,
  2.12, 2.11, 2.101, 2.093, 2.086, 2.08, 2.074, 2.069, 2.064, 2.06, 2.056, 2.052, 2.048, 2.045, 2.042];
export function tCrit975(df) { return df < 1 ? Infinity : df <= 30 ? T975[df] : df <= 40 ? 2.021 + (40 - df) * 0.0021 : df <= 60 ? 2.0 + (60 - df) * 0.00105 : df <= 120 ? 1.98 + (120 - df) * 0.00033 : 1.96; }
export function dayClusterCI(mean, clusters) {
  const g = clusters.filter((c) => c.n > 0);
  const G = g.length, N = g.reduce((a, c) => a + c.n, 0);
  if (G < 2 || !(N > 0) || mean == null) return null;
  const ss = g.reduce((a, c) => a + (c.sum - c.n * mean) ** 2, 0);
  const se = Math.sqrt((G / (G - 1)) * ss) / N, t = tCrit975(G - 1);
  return isFinite(se) ? { ci: [mean - t * se, mean + t * se], se, t, days: G } : null;
}
