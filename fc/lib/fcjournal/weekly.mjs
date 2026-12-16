// Weekly why report and filter proposals (owner 2026-11-20). Rule based, deterministic; proposals are only written as
// '승인 대기' and never applied (no rule changes itself). Each proposal "exclude when X" is checked on the kept trades in
// time order 60/40 with PASS_RULE (lib/fcgrid/stats.mjs): day clustered t on in sample and out of sample, without the best 3
// days still positive, max drawdown. pnl is normalised to $1,000 a trade (realized bp / 10) so books of any size compare.
import { botStats, passCheck, PASS_RULE } from '../fcgrid/stats.mjs';
import { issuesText } from './issues.mjs';

export const WEEKLY = Object.freeze({
  version: 'weekly-1',
  quantiles: [0.75, 0.9],        // "exclude when feature >= top 25% / top 10%"
  min_trades: 20,                 // per strategy, below this no proposal
  min_removed: 3,                 // a filter must drop at least this many trades
  notional: 1000,
});

const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
const quant = (a, q) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : null; };

// features at entry: name -> value (null = unknown, never filtered)
export const FEATURES = {
  vol_1h_bp: (r) => r.entry_ctx?.vol_1h_bp,
  vol_24h_bp: (r) => r.entry_ctx?.vol_24h_bp,
  abs_funding_1h_bp: (r) => (r.entry_ctx?.funding_1h_bp == null ? null : Math.abs(r.entry_ctx.funding_1h_bp)),
  abs_oi_chg_24h_pct: (r) => (r.entry_ctx?.oi_chg_24h_pct == null ? null : Math.abs(r.entry_ctx.oi_chg_24h_pct)),
  spread_bps: (r) => r.entry_ctx?.spread_bps,
  abs_btc_1h_bp: (r) => (r.entry_ctx?.btc_1h_bp == null ? null : Math.abs(r.entry_ctx.btc_1h_bp)),
  pred_edge_bp: (r) => r.pred_edge_bp,
  exp_cost_bp: (r) => r.exp_cost_bp,
};
export const flagsOf = (r) => [...new Set([...(r.inputs?.flags || []), ...(r.entry_ctx?.flags || [])])];

const statRow = (rs) => {
  const bp = rs.map((r) => r.realized_bp).filter((x) => x != null);
  return { n: rs.length, win_pct: bp.length ? r2(100 * bp.filter((x) => x > 0).length / bp.length) : null, mean_bp: r2(mean(bp)), median_bp: r2(median(bp)) };
};

export function breakdown(rows) {
  const by = (keyFn) => {
    const m = new Map();
    for (const r of rows) for (const k of [].concat(keyFn(r))) { if (!m.has(k)) m.set(k, []); m.get(k).push(r); }
    return [...m].map(([k, rs]) => ({ key: k, ...statRow(rs) })).sort((a, b) => b.n - a.n);
  };
  const losers = rows.filter((r) => r.realized_bp < 0);
  const lossTags = new Map();
  for (const r of losers) for (const t of r.tags) if (!['SIGNAL_RIGHT', 'NO_CONTEXT', 'PARTS_ESTIMATED'].includes(t)) {
    const x = lossTags.get(t) ?? { tag: t, n: 0, lost_bp: 0 }; x.n++; x.lost_bp += r.realized_bp; lossTags.set(t, x);
  }
  return {
    strategies: by((r) => `${r.ledger}/${r.strategy}`),
    tags: by((r) => r.tags),
    loss_top3: [...lossTags.values()].map((x) => ({ ...x, lost_bp: r2(x.lost_bp) })).sort((a, b) => a.lost_bp - b.lost_bp).slice(0, 3),
  };
}

const asTrades = (rs) => rs.filter((r) => r.exit_at && r.realized_bp != null).map((r) => ({ exit_ts: Date.parse(r.exit_at), net_usd: r.realized_bp / 1e4 * WEEKLY.notional }));
function mdd(trades) { // as a fraction of the $1,000 notional
  let eq = 0, peak = 0, dd = 0;
  for (const t of [...trades].sort((a, b) => a.exit_ts - b.exit_ts)) { eq += t.net_usd; peak = Math.max(peak, eq); dd = Math.min(dd, eq - peak); }
  return dd / WEEKLY.notional;
}
export function judge(kept) {
  const trades = asTrades(kept);
  if (trades.length < 2) return { pass: false, why: '거래 부족', n: trades.length };
  const stats = botStats(trades, { frac: PASS_RULE.split });
  const pred = mean(kept.map((r) => r.pred_edge_bp).filter((x) => x > 0));
  const realized = mean(kept.map((r) => r.realized_bp));
  const pc = passCheck({ stats, mdd: mdd(trades), realizedBp: realized, predictedBp: pred ?? null });
  return { pass: pc.pass, checks: pc.checks, pending: pc.pending, n: trades.length, is_t: r2(stats.is?.t), oos_t: r2(stats.oos?.t), is_days: stats.is?.n ?? 0, oos_days: stats.oos?.n ?? 0,
    why: stats.is?.t == null || stats.oos?.t == null ? `거래 일수 부족 (IS ${stats.is?.n ?? 0}일·OOS ${stats.oos?.n ?? 0}일, 각 3일 이상 필요)` : null, mean_bp: r2(realized), split_at: stats.split_ts ? new Date(stats.split_ts).toISOString() : null };
}

// candidate filters per strategy, judged on what is left. Deterministic order; nothing is applied.
export function proposals(rows, now = new Date().toISOString()) {
  const out = [];
  const groups = new Map();
  for (const r of rows) { const k = `${r.ledger}/${r.strategy}`; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
  for (const [strategy, rs] of [...groups].sort()) {
    if (rs.length < WEEKLY.min_trades) continue;
    const base = judge(rs);
    const cands = [];
    for (const [name, f] of Object.entries(FEATURES)) {
      const vals = rs.map(f).filter((x) => x != null && Number.isFinite(x));
      if (vals.length < WEEKLY.min_trades) continue;
      for (const q of WEEKLY.quantiles) {
        const cut = quant(vals, q);
        cands.push({ rule: `${name} >= ${r2(cut)}`, feature: name, op: '>=', value: r2(cut), q, drop: (r) => { const v = f(r); return v != null && v >= cut; } });
      }
    }
    const flags = new Set(rs.flatMap(flagsOf));
    for (const fl of [...flags].sort()) cands.push({ rule: `flag ${fl}`, feature: 'flag', op: 'has', value: fl, drop: (r) => flagsOf(r).includes(fl) });
    const seen = new Set();
    for (const c of cands) {
      if (seen.has(c.rule)) continue; // two quantiles can land on the same cut
      seen.add(c.rule);
      const removed = rs.filter(c.drop), kept = rs.filter((r) => !c.drop(r));
      if (removed.length < WEEKLY.min_removed || kept.length < 2) continue;
      const rm = statRow(removed);
      if (!(rm.mean_bp < 0)) continue; // only propose dropping trades that lost on average
      const j = judge(kept);
      out.push({ id: `${WEEKLY.version}:${strategy}:${c.rule}`, strategy, rule: `조건 ${c.rule} 일 때 제외`, feature: c.feature, op: c.op, value: c.value, quantile: c.q ?? null,
        removed: rm, kept: statRow(kept), before: { mean_bp: base.mean_bp, is_t: base.is_t, oos_t: base.oos_t, pass: base.pass },
        after: j, improves_mean_bp: r2((j.mean_bp ?? 0) - (base.mean_bp ?? 0)), status: '승인 대기', created_at: now, applied: false });
    }
  }
  // best first: PASS_RULE pass, then mean improvement
  return out.sort((a, b) => Number(b.after.pass) - Number(a.after.pass) || b.improves_mean_bp - a.improves_mean_bp);
}

// merge into proposals.json: keep decisions already made on the same id, add new ones as 승인 대기
export function mergeProposals(prev, next) {
  const by = new Map((prev?.items || []).map((p) => [p.id, p]));
  for (const p of next) { const old = by.get(p.id); by.set(p.id, old && old.status !== '승인 대기' ? { ...p, status: old.status, decided_at: old.decided_at, applied: old.applied } : p); }
  return [...by.values()];
}

export function weeklyText(rep) {
  const L = [`[주간 원인 리포트 ${rep.version}] ${rep.at} | 분석 거래 ${rep.n} (규칙 ${rep.rules})`, '', '전략별'];
  for (const s of rep.breakdown.strategies) L.push(`  ${s.key.padEnd(30)} n ${String(s.n).padStart(4)} | 승률 ${s.win_pct ?? '-'}% | 평균 ${s.mean_bp}bp | 중앙값 ${s.median_bp}bp`);
  L.push('', '태그별');
  for (const s of rep.breakdown.tags) L.push(`  ${s.key.padEnd(20)} n ${String(s.n).padStart(4)} | 평균 ${s.mean_bp}bp | 중앙값 ${s.median_bp}bp`);
  L.push('', '손실 원인 상위 3');
  for (const s of rep.breakdown.loss_top3) L.push(`  ${s.tag.padEnd(20)} 손실 거래 ${s.n} | 합계 ${s.lost_bp}bp`);
  L.push('', `필터 후보 ${rep.proposals.length}개 (PASS_RULE 통과 ${rep.proposals.filter((p) => p.after.pass).length}) | 모두 승인 대기, 자동 적용 없음`);
  for (const p of rep.proposals.slice(0, 10)) L.push(`  ${p.after.pass ? 'PASS' : '불통과'} ${p.strategy} ${p.rule} | 빠지는 ${p.removed.n}건 평균 ${p.removed.mean_bp}bp | 남는 평균 ${p.before.mean_bp} → ${p.after.mean_bp}bp | IS t ${p.after.is_t ?? '-'} OOS t ${p.after.oos_t ?? '-'}${p.after.why ? ` (${p.after.why})` : ''}`);
  if (rep.rejects?.length) { L.push('', `사이즈 가드·주문 거절 ${rep.rejects.length}건`); for (const r of rep.rejects.slice(0, 10)) L.push(`  ${r.reject_code} ${r.signal?.key ?? r.trade_id}`); }
  if (rep.issues) L.push('', '거래소별 이슈 상위 (최근 7일)', ...issuesText(rep.issues));
  return L.join('\n');
}
