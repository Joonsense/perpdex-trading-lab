// Cumulative loss stop and midpoint checks for real entries (owner 2026-11-24 "손실한도를 정해두었다면 그거 보고 중간 체크만
// 하고 진행", then "오케이 추천 수치를 제안해라"). The daily account cap ($5, lib/fcreal/cum.mjs ACCOUNT_LOSS) resets every
// KST day, so a run of bad days had no stop. This one does:
//   cum  = realized net (closeNet, fees in) of every live close in dir_trades.jsonl since reset_at
//   peak = highest cum on that path (starts at 0)
//   cap  = max(floor_usd, pct x total equity)   (grows with the account, never under $15)
//   peak − cum >= cap        -> hit: no new real entry on fcscalp until owner says resume (exits run unchanged)
//   peak − cum >= cap x warn -> one Telegram line per episode (midpoint check)
// bt-1 bet closes (r.bet) have their own pot and kill line (lib/fcscalp/bet.mjs) and are left out here.
// Resume = write scalp/ddstop.json reset_at = now (the peak restarts from there). Revert = DD_STOP.on false.
import { closeNet } from '../fcopp/direxec.mjs';

export const DD_STOP = Object.freeze({
  on: true, version: 'dd-1', pct: 0.03, floor_usd: 15, warn_frac: 0.5, day_warn_frac: 0.5,
  approved: 'owner 2026-11-24 "오케이 추천 수치를 제안해라 계속해서 수익창출" (proposal: 3% of equity, floor $15, 50% checks)',
});
const r2 = (x) => Math.round(x * 100) / 100;

export function ddCap(equity, D = DD_STOP) {
  return r2(Math.max(D.floor_usd, Number(equity) > 0 ? D.pct * Number(equity) : 0));
}

export function ddState(rows = [], { equity = null, resetAt = 0, D = DD_STOP } = {}) {
  const cap = ddCap(equity, D);
  if (!D.on) return { on: false, hit: false, warn: false, cap, cum: 0, peak: 0, dd: 0, n: 0 };
  let cum = 0, peak = 0, n = 0, peakAt = Number(resetAt) || 0;
  for (const r of rows) {
    if (!r || r.bet || r.mode === 'dry' || r.kind !== 'close' || !Number.isFinite(Number(r.pnl_usd)) || !(r.at > (Number(resetAt) || 0))) continue;
    cum += closeNet(r).pnl_usd; n++;
    if (cum > peak) { peak = cum; peakAt = r.at; }
  }
  const dd = r2(peak - cum);
  return { on: true, cap, cum: r2(cum), peak: r2(peak), peak_at: peakAt, dd, n, reset_at: Number(resetAt) || 0,
    hit: dd >= cap, warn: dd >= cap * D.warn_frac };
}

export function ddWhy(s) {
  return s?.hit ? `cumulative loss stop: $${s.dd} below the peak >= $${s.cap} (resume needs owner)` : null;
}

// Telegram lines that are due now, at most one per kind per episode (episode = peak time for dd, KST day for the day cap).
// notified = what was already sent (scalp/ddstop.json). Returns { lines, notified } with the new notified map.
export function ddNotices(s, day, notified = {}, D = DD_STOP) {
  const lines = [], next = { ...notified };
  if (s?.on) {
    const ep = `${s.reset_at}|${s.peak_at}`;
    if (s.hit && next.hit !== ep) {
      next.hit = ep; next.warn = ep;
      lines.push(`[단타 실거래 정지] 누적 손실 정지선 도달\n고점 대비 −$${s.dd.toFixed(2)} (정지선 $${s.cap.toFixed(2)}) · 새 진입 멈춤, 열린 포지션은 자기 규칙대로 청산\n재개는 운영자 지시로만`);
    } else if (!s.hit && s.warn && next.warn !== ep) {
      next.warn = ep;
      lines.push(`[단타 중간 점검] 누적 손실 정지선의 ${Math.round(s.dd / s.cap * 100)}%\n고점 대비 −$${s.dd.toFixed(2)} / 정지선 $${s.cap.toFixed(2)} · 진입은 계속`);
    }
  }
  if (day && day.cap > 0 && Number.isFinite(day.usd) && day.usd <= -day.cap * D.day_warn_frac && next.day !== day.key) {
    next.day = day.key;
    lines.push(`[단타 중간 점검] 오늘 손실이 하루 한도의 ${Math.min(100, Math.round(-day.usd / day.cap * 100))}%\n오늘 −$${(-day.usd).toFixed(2)} / 하루 한도 $${day.cap.toFixed(2)} (미실현 포함) · 한도에 닿으면 오늘 새 진입 멈춤`);
  }
  return { lines, notified: next };
}
