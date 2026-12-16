// bc-2 basis recovery measurement (owner 2026-12-01 "유지하고 측정"). bc-1 ranks carry entries by a favorable price gap
// between Pacifica and Ondo but credits it 0 toward the fee gate until data shows how much of an entry gap comes back.
// Closed carry rows are rare (24h holds), so the paper runner also records the gap of every coin each run
// (basis_track.jsonl, public quotes it already reads, no new call) and this module asks, for every past gap of at least
// min_bps: how much of it closed after h hours. Measurement only: nothing here changes a gate, a rank or an order.
import { statsDaily, oppJudge } from './oppledger.mjs';

export const BC2 = Object.freeze({
  version: 'bc-2',
  file: 'basis_track.jsonl',
  horizons_h: [1, 4, 8, 24],
  tol_ms: 12 * 60_000,              // the later sample must sit within 12 min of at + h (runner every 10 min)
  buckets: [[3, 10], [10, 20], [20, Infinity]],   // |gap| bp at the start
  keep: 6000,                       // about 41 days of 10 min rows
});

const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
const mid = (q) => (q.bid + q.ask) / 2;
const okQ = (q) => q?.bid > 0 && q?.ask > q.bid;

// one record per run: gap of every coin quoted on both venues, (pacifica mid - ondo mid) / ondo mid in bp
export function basisRow(quotes, coins, now = Date.now()) {
  const b = {};
  for (const c of coins) {
    const p = quotes?.pacifica?.[c], o = quotes?.ondo?.[c];
    if (okQ(p) && okQ(o)) b[c] = r2((mid(p) - mid(o)) / mid(o) * 1e4);
  }
  return Object.keys(b).length ? { at: now, b } : null;
}

// recovered bp = how much the gap moved toward 0: sign(b0) * (b0 - bh). Positive = the gap closed (a pair entered on the
// favorable side earns it), negative = it widened. share = recovered / |b0|.
export function recoveryPairs(rows, h, B = BC2) {
  const out = [], ts = rows.map((x) => x.at);
  let j = 0;
  for (let i = 0; i < rows.length; i++) {
    const want = rows[i].at + h * 3600_000;
    while (j < rows.length && ts[j] < want - B.tol_ms) j++;
    if (j >= rows.length) break;
    if (ts[j] > want + B.tol_ms) continue;
    for (const [c, b0] of Object.entries(rows[i].b)) {
      const bh = rows[j].b[c];
      if (!Number.isFinite(b0) || !Number.isFinite(bh) || Math.abs(b0) < B.buckets[0][0]) continue;
      const rec = Math.sign(b0) * (b0 - bh);
      out.push({ coin: c, at: rows[i].at, b0, bh, x: r2(rec), share: rec / Math.abs(b0) });
    }
  }
  return out;
}

export function basisReport(rows, closed = [], B = BC2) {
  rows = [...rows].filter((x) => x && Number.isFinite(x.at) && x.b).sort((a, b) => a.at - b.at);
  const table = [];
  for (const h of B.horizons_h) {
    const pairs = recoveryPairs(rows, h, B);
    for (const [lo, hi] of B.buckets) {
      const ps = pairs.filter((p) => Math.abs(p.b0) >= lo && Math.abs(p.b0) < hi);
      const s = statsDaily(ps);
      const share = ps.length ? ps.reduce((a, p) => a + p.share, 0) / ps.length : null;
      table.push({ h, bucket: hi === Infinity ? `${lo}+` : `${lo}-${hi}`, n: s.n, mean_rec_bps: r2(s.mean), share_pct: share == null ? null : r2(share * 100),
        t: r2(s.t), days: s.days, t_day: r2(s.t_day), verdict: oppJudge(s) });
    }
  }
  // realized on closed carry pairs (bc-1 rows): basis = (long mid - short mid) / short mid, so the pair gains
  // (out - in) bp of one leg from the gap alone; an entry is favorable when basis_in_bps < 0 (long the cheaper venue)
  const cl = closed.filter((c) => Number.isFinite(c?.basis_in_bps) && Number.isFinite(c?.basis_out_bps))
    .map((c) => ({ at: c.out ?? c.at, x: r2(c.basis_out_bps - c.basis_in_bps), fav: c.basis_in_bps < 0, in: c.basis_in_bps, out: c.basis_out_bps }));
  const cs = statsDaily(cl);
  const span = rows.length ? { from: rows[0].at, to: rows[rows.length - 1].at, rows: rows.length } : null;
  return { version: B.version, span, table, closed: { n: cs.n, mean_gain_bps: r2(cs.mean), t: r2(cs.t), rows: cl.slice(-20) } };
}
