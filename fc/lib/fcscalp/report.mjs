// owner 2026-11-23 "텔레그램에서 중간중간 보고 ... 테스트 paper 경과는 보여주지 않아도 좋다 ... 각 거래소마다 최초 금은 얼마로
// 시작했고 현재 잔액이 얼마인지": a real only progress report every REPORT.every_ms. Paper and test books are never in it.
// start = capital.json net (in − out) per venue (lib/fcopp/money.mjs capitalOf), now = the equity fcscalp already reads.
// closes = real closes since the last report (scalp/reallearn.jsonl, one row per real close with pnl_usd).
import { capitalOf } from '../fcopp/money.mjs';

export const REPORT = Object.freeze({ every_ms: 4 * 3600_000, version: 'report-1' });

const f2 = (x) => Number(x).toFixed(2);
const sgn = (x) => `${x >= 0 ? '+' : '−'}$${f2(Math.abs(x))}`;
const pct = (x) => `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(1)}%`;

export function due(state, now = Date.now(), every = REPORT.every_ms) {
  if (!Number.isFinite(Number(state?.at))) return true;
  const at = Number(state.at);
  return now - at >= every;
}

// equities: { venue: number|null }, capital: capital.json, closes: reallearn rows, open: [{ venue, coin, side }]
// owner 2026-11-24 "신호가 없는거 맞나? ... 계속 감지하면서 시점이되면 진입하는게 맞나": why real entries are quiet right now,
// next to proof that detection runs (paper signals in the last 10 minutes keep coming during a guard).
// stop: dd / day / guard / null. guard = crashGuard().why. lastRealAt ms of the last real open, paper10 = paper opens in 10 min.
const kstHm = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(11, 16);
export function entryStatus({ guard = null, regime = 'none', dd = null, dayHit = false, lastRealAt = null, paper10 = 0, now = Date.now() } = {}) {
  let code = 'open', why;
  if (dd?.hit) { code = 'dd'; why = '누적 손실 정지선 도달, 재개는 owner'; }
  else if (dayHit) { code = 'day'; why = '오늘 손실 한도 도달, 내일(KST) 재개'; }
  else if (guard && regime === 'blocked') {
    code = 'guard';
    const m = String(guard).match(/until (\d\d):(\d\d)Z/);
    const until = m ? `${String((Number(m[1]) + 9) % 24).padStart(2, '0')}:${m[2]} KST까지` : '(BTC 급락 진행 중)';
    why = `BTC 급락 가드 ${until} · 급락 전용 칸(K 롱)만 실거래, 그 신호를 기다리는 중`;
  } else if (guard && regime === 'slow') { code = 'slow'; why = '7일 하락 구간 · 그 구간을 통과한 칸만 실거래'; }
  else why = '조건 맞는 신호가 오면 바로 진입';
  const last = lastRealAt ? `${kstHm(lastRealAt)} (${Math.round((now - lastRealAt) / 60_000)}분 전)` : '-';
  return { code, why, paper10, last_real_at: lastRealAt,
    line: `진입 상태: ${why} · 감시 중 (최근 10분 신호 ${paper10}건) · 마지막 실거래 진입 ${last}` };
}

export function reportText({ equities = {}, capital = null, closes = [], open = [], since = null, now = Date.now(), ladder = null, limits = null, entry = null, bet = null }) {
  const cap = capitalOf(capital);
  const venues = [...new Set([...Object.keys(cap.by), ...Object.keys(equities)])];
  const rows = [];
  let s0 = 0, s1 = 0, est = false;
  for (const v of venues) {
    const start = cap.by[v]?.net_usd ?? null, eq = equities[v];
    const has = eq != null && Number(eq) > 0; // 0 = not read yet (a funded venue never reads exactly 0)
    if (start == null && !has) continue;
    if (start == null) { rows.push(`${v} 시작 · → $${f2(eq)}`); continue; }
    if (!has) { rows.push(`${v} 시작 $${f2(start)} → 잔고 못 읽음`); continue; }
    const d = Number(eq) - start;
    if (cap.by[v].estimate) est = true;
    s0 += start; s1 += Number(eq);
    rows.push(`${v} $${f2(start)} → $${f2(eq)} (${sgn(d)}${start > 0 ? `, ${pct((d / start) * 100)}` : ''})`);
  }
  const L = ['중간 보고 · 실거래만'];
  if (s0 > 0) L.push(`합계 $${f2(s0)} → $${f2(s1)} (${sgn(s1 - s0)}, ${pct(((s1 - s0) / s0) * 100)})`);
  L.push(...rows);
  const c = closes.filter((r) => Number.isFinite(Number(r?.pnl_usd)));
  const hrs = since != null ? Math.max(1, Math.round((now - since) / 3600_000)) : null;
  if (c.length) {
    const pnl = c.reduce((a, r) => a + Number(r.pnl_usd), 0), win = c.filter((r) => Number(r.pnl_usd) > 0).length;
    const byV = {};
    for (const r of c) byV[r.venue] = (byV[r.venue] || 0) + Number(r.pnl_usd);
    L.push(`${hrs ? `지난 ${hrs}시간` : '지난 보고 뒤'} 청산 ${c.length}건 ${sgn(pnl)} · 이긴 ${win}/${c.length}`);
    L.push(`  ${Object.entries(byV).map(([v, x]) => `${v} ${sgn(x)}`).join(' · ')}`);
  } else L.push(`${hrs ? `지난 ${hrs}시간` : '지난 보고 뒤'} 실거래 청산 0건`);
  if (entry?.line) L.push(entry.line);
  if (bet) L.push(bet);
  L.push(open.length ? `보유 중 ${open.length}개: ${open.map((o) => `${o.venue} ${o.coin}${o.side ? ` ${Number(o.side) > 0 ? '롱' : Number(o.side) < 0 ? '숏' : o.side}` : ''}`).join(', ')}` : '보유 중 없음');
  // owner 2026-11-23 단계 사다리와 12월 10일 $5,000 경로 (goalPath: 고른 복리 경로, 약속 아닌 자)
  if (ladder?.goal) {
    const g = ladder.goal;
    L.push(`목표 $5,000 (12/10) 경로 $${f2(g.path_usd)} · 지금 $${f2(g.total_usd)}${g.net_flow_usd ? ` (${g.net_flow_usd < 0 ? '출금' : '입금'} $${f2(Math.abs(g.net_flow_usd))} 빼고 거래만 $${f2(g.trade_total_usd)})` : ''} (${g.ratio != null ? `${Math.round(g.ratio * 100)}%` : '-'}) · 하루 필요 +${g.day_rate_pct}% · ${g.days_left}일 남음`);
  }
  if (ladder?.by) {
    L.push(`단계: ${Object.entries(ladder.by).map(([v, b]) => `${v} ${b.stage}단 $${b.usd ?? '-'}${b.lev != null ? ` (증거금 $${b.margin_usd} × ${b.lev}배)` : ''} (${b.n}건${b.avg_bps != null ? ` ${b.avg_bps}bp` : ''})${b.down ? ' 강등' : ''}`).join(' · ')}`);
    // owner 2026-11-24: the binding numbers, today vs the account day cap and the drop from the peak vs the cumulative stop
    if (limits?.on) L.push(`손실 한도: 오늘 ${limits.day_usd != null ? sgn(limits.day_usd) : '-'} / $${f2(limits.day_cap ?? ladder.day_loss_usd)} · 누적 고점 대비 −$${f2(limits.dd)} / 정지선 $${f2(limits.cap)}${limits.hit ? ' · 정지 중 (재개는 owner)' : ''}`);
    else L.push(`하루 손실 한도 $${f2(ladder.day_loss_usd)}`);
  }
  if (est) L.push('시작 금액 일부는 첫 관측 잔고 추정 (capital.json estimate)');
  return L.join('\n');
}
