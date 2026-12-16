// fcarb record: summaries per bucket (mode x venue pair x class), bootstrap, gate verdict. Same gate shape as the
// fcopp / fcscalp gates so a live request reads the same way: n >= 30, mean > 0, bootstrap P(mean > 0) >= 0.9,
// both halves positive → 'candidate'. A candidate is NOT live: live needs the owner's approval (feedback_no_entry_without_edge).
import fs from 'node:fs';
import path from 'node:path';

export function readTrades(dir) {
  const f = path.join(dir, 'trades.jsonl');
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

export const bucketOf = (t) => `${t.mode}|${[t.L, t.S].sort().join('×')}|${t.cls}`;

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

// seeded so the verdict is stable between runs on the same data
export function bootP(xs, iters = 2000, seed = 7) {
  if (xs.length < 2) return null;
  let s = seed >>> 0;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  let pos = 0;
  for (let k = 0; k < iters; k++) {
    let sum = 0;
    for (let i = 0; i < xs.length; i++) sum += xs[(rnd() * xs.length) | 0];
    if (sum > 0) pos++;
  }
  return pos / iters;
}

export function summarize(trades) {
  const by = new Map();
  for (const t of trades) { const k = bucketOf(t); if (!by.has(k)) by.set(k, []); by.get(k).push(t); }
  const rows = [];
  for (const [k, ts] of by) {
    ts.sort((a, b) => a.t_close - b.t_close);
    const bp = ts.map((t) => t.pnl_bp);
    const h = ts.length >> 1;
    const m1 = mean(bp.slice(0, h)), m2 = mean(bp.slice(h));
    const mu = mean(bp), pb = bootP(bp);
    const reasons = {};
    for (const t of ts) reasons[t.reason] = (reasons[t.reason] || 0) + 1;
    const verdict = ts.length < 30 ? 'collect' : mu > 0 && pb >= 0.9 && m1 > 0 && m2 > 0 ? 'candidate' : 'reject';
    rows.push({
      bucket: k, n: ts.length, mean_bp: r(mu), median_bp: r(bp.slice().sort((a, b) => a - b)[bp.length >> 1]),
      win: r(ts.filter((t) => t.pnl_bp > 0).length / ts.length, 3), p_boot: r(pb, 3), half1: r(m1), half2: r(m2),
      usd: r(ts.reduce((a, t) => a + t.pnl_usd, 0), 4), fund_usd: r(ts.reduce((a, t) => a + (t.fund_usd || 0), 0), 4),
      hold_s: Math.round(mean(ts.map((t) => t.hold_s))), naked_ms: Math.round(mean(ts.map((t) => t.naked_ms || 0))),
      orphan: ts.filter((t) => t.reason === 'orphan').length, reasons, verdict,
    });
  }
  return rows.sort((a, b) => (b.mean_bp ?? -1e9) - (a.mean_bp ?? -1e9));
}

export function byMode(trades) {
  const out = {};
  for (const t of trades) {
    const o = (out[t.mode] ||= { n: 0, usd: 0, bp: [] });
    o.n++; o.usd += t.pnl_usd; o.bp.push(t.pnl_bp);
  }
  for (const k of Object.keys(out)) { const o = out[k]; o.mean_bp = r(mean(o.bp)); o.p_boot = r(bootP(o.bp), 3); o.usd = r(o.usd, 4); delete o.bp; }
  return out;
}

function r(x, d = 2) { return x == null || !Number.isFinite(x) ? null : Math.round(x * 10 ** d) / 10 ** d; }
