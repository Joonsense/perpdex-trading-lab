// Venue issues from real orders (owner 2026-11-20 "메인넷 운영 중 이슈 수집"): order rejection codes, slippage against the
// expected price, partial fills and slow venue replies, one row per problem, read from FCOPP_DIR/exec.jsonl legs.
// Rule based, deterministic. Only live legs count for slippage, partial and latency (dry fills are simulated at the touch);
// rejections count in every mode (a dry sign rejection is the same bug a live order would hit).
export const ISSUES = Object.freeze({
  version: 'issues-1',
  slip_bp: 2,          // adverse slippage at or past this vs the expected price is an issue
  latency_ms: 3000,    // one sidecar call (sign + send + fill poll) slower than this
  fill_tol: 0.02,      // same tolerance as exec: within 2% of the asked size is a full fill
});

const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
const codeOf = (err, status) => {
  const t = String(err ?? '');
  const m = t.match(/code[=: ]+(\d+)/i);
  if (m) return `code=${m[1]}`;
  if (/rfq/i.test(t)) return 'rfq_market';
  if (/REJECT_SIZE/.test(t)) return 'REJECT_SIZE';
  if (/timeout|timed out|SIGKILL/i.test(t)) return 'timeout';
  return t ? t.slice(0, 40) : String(status ?? 'none');
};

// legs of one exec step with where they came from
function legsOf(l) {
  const out = [];
  for (const e of l.entered || []) for (const g of e.legs || []) out.push({ g, key: e.key, phase: 'entry' });
  for (const e of l.closed || []) for (const g of e.legs || []) out.push({ g, key: e.key, phase: 'exit' });
  for (const e of l.unwound || []) for (const g of e.legs || []) out.push({ g, key: e.key, phase: 'unwind' });
  for (const e of [...(l.rejected || []), ...(l.skipped || []), ...(l.errors || [])]) for (const g of e.legs || []) out.push({ g, key: e.key, phase: 'entry' });
  return out;
}

export function issuesFromExec(lines, lim = ISSUES) {
  const out = [], seen = new Set();
  for (const l of lines || []) {
    if (l.kind !== 'step') continue;
    const at = l.at != null ? new Date(l.at).toISOString() : null, live = l.mode === 'live';
    for (const { g, key, phase } of legsOf(l)) {
      if (!g?.venue || g.status === 'skipped') continue;
      const base = { at, mode: l.mode ?? null, venue: g.venue, sym: g.sym ?? null, side: g.side ?? null, key: key ?? null, phase, ms: g.ms ?? null };
      const push = (kind, extra) => {
        const id = `${at}:${g.client_id ?? key}:${g.venue}:${kind}`;
        if (seen.has(id)) return;
        seen.add(id);
        out.push({ issue_id: id, ...base, kind, ...extra });
      };
      const bad = ['error', 'rejected'].includes(g.status) || g.error;
      if (bad) push('reject', { code: codeOf(g.error, g.status), expected: g.asked ?? null, actual: g.filled ?? 0, bp: null, detail: String(g.error ?? g.status).slice(0, 300) });
      if (!live) continue;
      const asked = Number(g.asked), filled = Number(g.filled);
      if (asked > 0 && filled <= asked * lim.fill_tol) { if (!bad) push('reject', { code: 'no_fill', expected: asked, actual: filled, bp: null, detail: `IOC unfilled (${g.status})` }); }
      else if (asked > 0 && filled < asked * (1 - lim.fill_tol)) push('partial', { code: 'partial', expected: asked, actual: filled, bp: r2(100 * filled / asked), detail: `${r2(100 * filled / asked)}% filled` });
      if (g.src === 'venue' && Number(g.touch) > 0 && filled > 0) {
        const sgn = g.side === 'buy' ? 1 : -1;
        const slip = sgn * (Number(g.px) - Number(g.touch)) / Number(g.touch) * 1e4; // positive = paid more than expected
        if (slip >= lim.slip_bp) push('slippage', { code: 'slippage', expected: Number(g.touch), actual: Number(g.px), bp: r2(slip), detail: `${r2(slip)}bp worse than expected` });
      }
      if (g.ms != null && g.ms >= lim.latency_ms) push('latency', { code: 'slow', expected: lim.latency_ms, actual: g.ms, bp: null, detail: `${g.ms}ms` });
    }
  }
  return out;
}

// weekly: per venue, the most frequent problems first (kind + code), with the worst slippage and slowest reply
export function topIssues(rows, n = 5) {
  const by = new Map();
  for (const r of rows) {
    const v = by.get(r.venue) ?? { venue: r.venue, n: 0, items: new Map() };
    v.n++;
    const k = `${r.kind}:${r.code}`, x = v.items.get(k) ?? { kind: r.kind, code: r.code, n: 0, worst_bp: null, max_ms: null, last_at: null };
    x.n++;
    if (r.bp != null && r.kind === 'slippage') x.worst_bp = Math.max(x.worst_bp ?? -Infinity, r.bp);
    if (r.ms != null) x.max_ms = Math.max(x.max_ms ?? 0, r.ms);
    if (!x.last_at || (r.at && r.at > x.last_at)) x.last_at = r.at;
    v.items.set(k, x);
    by.set(r.venue, v);
  }
  return [...by.values()].sort((a, b) => b.n - a.n || a.venue.localeCompare(b.venue))
    .map((v) => ({ venue: v.venue, n: v.n, top: [...v.items.values()].sort((a, b) => b.n - a.n || a.code.localeCompare(b.code)).slice(0, n) }));
}

export function issuesText(top) {
  if (!top?.length) return ['거래소 이슈: 기록 없음 (실주문 없음 또는 문제 없음)'];
  const L = [`거래소 이슈 (실주문 거절·슬리피지·부분 체결·지연, ${ISSUES.version})`];
  for (const v of top) {
    L.push(`  ${v.venue} ${v.n}건`);
    for (const x of v.top) L.push(`    ${x.kind.padEnd(8)} ${String(x.code).padEnd(14)} ${String(x.n).padStart(4)}건${x.worst_bp != null ? ` | 최악 ${x.worst_bp}bp` : ''}${x.max_ms != null ? ` | 최장 ${x.max_ms}ms` : ''} | 마지막 ${String(x.last_at ?? '').slice(0, 16)}`);
  }
  return L;
}
