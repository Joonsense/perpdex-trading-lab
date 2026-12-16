// tg-1 (owner 2026-11-21 "실거래만 알람받으면 될듯함, 현재 총잔액·몇회 진입·승률 이것만"): which fcopp lines reach Telegram.
//   real  = 실거래 진입·청산·한쪽 정리·실행 오류·실거래 켜짐·장부 불일치 정지. Always sent, with one summary line.
//   sys   = 루프 고장·계산 실패. Sent only while live trading is on (then a dead loop can strand a real position).
//   paper = 모의 데스크·포인트·탐색·배치·전략 교체·수동 신호. Log only, unless FCOPP_TG=all.
// Plus one silent daily brief (balance, entries, win rate, how far each pair is from the live gate).
import { realLedger } from '../fcreal/real.mjs';
import { fp, readJ, readL } from './store.mjs';
import { closeNet, sinceEpoch } from './direxec.mjs';
import { marginUsd, MARGIN } from '../fcscalp/explore.mjs';

export const TG_CLASSES = Object.freeze(['real', 'sys', 'paper']);
export const tgMode = (env = process.env) => (env.FCOPP_TG === 'all' ? 'all' : 'real');

export function tgSends(cls, { live = false, env = process.env } = {}) {
  if (tgMode(env) === 'all') return true;
  if (cls === 'real' || cls === 'brief') return true;
  if (cls === 'sys') return !!live;
  return false;
}

const usd = (x) => (x == null || !Number.isFinite(Number(x)) ? '·' : `$${Number(x).toFixed(2)}`);
const sgnUsd = (x) => (x == null || !Number.isFinite(Number(x)) ? '·' : `${x >= 0 ? '+' : '−'}$${Math.abs(Number(x)).toFixed(2)}`);

// owner 2026-11-23 "실현이나 실거래 진입이 제대로 안 뜬다": the line used to count only the old pair strategy (exec_book), so
// every scalp alert said "진입 0회 · 실현 $0" and showed a 3 h old balance. Now it adds the live engine ledger
// (dir_trades.jsonl: fcscalp and fcdir2 opens and closes, net of fees as closeNet) and takes the balance from the
// fcscalp venue reads (scalp/state.json, 15 min) while they are fresh.
// "누적 진입 75회 · 청산 72건 · 승률 64% · 실현 +$5.88\n오늘(KST) 청산 9건 +$1.20 · 총잔액 $538.95"
const KST = 9 * 3600e3;
const kstDay = (ms) => new Date(ms + KST).toISOString().slice(0, 10);
export function scalpTotals(rows = [], now = Date.now()) {
  const live = rows.filter((r) => r && r.mode !== 'dry');
  const c = live.filter((r) => r.kind === 'close' && Number.isFinite(Number(r.pnl_usd))).map((r) => ({ ...r, pnl: closeNet(r).pnl_usd }));
  const today = c.filter((r) => kstDay(r.at) === kstDay(now));
  const sum = (a) => a.reduce((x, r) => x + r.pnl, 0);
  return { entries: live.filter((r) => r.kind === 'open').length, closed: c.length, wins: c.filter((r) => r.pnl > 0).length, realized_usd: sum(c),
    today_closed: today.length, today_usd: sum(today) };
}
export function freshEquity(state, now = Date.now(), maxAgeMs = 30 * 60_000) {
  const v = Object.values(state?.venues || {});
  if (!v.length || !(now - Number(state?.at) <= maxAgeMs)) return null;
  const e = v.map((x) => Number(x?.equity));
  return e.every((x) => Number.isFinite(x) && x > 0) ? e.reduce((a, x) => a + x, 0) : null;
}
export function summaryLine(r, { scalp = null, equity = null } = {}) {
  if (!r && !scalp) return null;
  const t = r?.strategy?.totals || {};
  const s = scalp || { entries: 0, closed: 0, wins: 0, realized_usd: 0, today_closed: 0, today_usd: 0 };
  const entries = (t.entries ?? 0) + s.entries, closed = (t.closed ?? 0) + s.closed;
  const wins = s.wins + (t.wins ?? (t.win_pct != null && t.closed ? Math.round(t.win_pct / 100 * t.closed) : 0));
  const realized = (t.realized_usd ?? 0) + s.realized_usd;
  const l1 = `누적 진입 ${entries}회 · 청산 ${closed}건 · 승률 ${closed ? `${Math.round(wins / closed * 100)}%` : '아직 없음'} · 실현 ${sgnUsd(realized)}`;
  const l2 = [scalp ? `오늘(KST) 청산 ${s.today_closed}건 ${sgnUsd(s.today_usd)}` : null, `총잔액 ${usd(equity ?? r?.equity_usd)}`,
    equity > 0 && MARGIN.on ? `다음 담보 $${marginUsd(equity).toFixed(2)}` : null].filter(Boolean).join(' · ');
  return `${l1}\n${l2}`;
}
export function safeSummary(ledger = realLedger, { rows = () => sinceEpoch(readL(fp('dir_trades.jsonl'), Infinity)), state = () => readJ(fp('scalp', 'state.json'), null), now = Date.now() } = {}) {
  let r = null, scalp = null, equity = null;
  try { r = ledger(); } catch { /* below */ }
  try { scalp = scalpTotals(rows(), now); } catch { /* below */ }
  try { equity = freshEquity(state(), now); } catch { /* below */ }
  try { return summaryLine(r, { scalp, equity }); } catch { return null; }
}

// gates: [{ pair, basis, n, days, realized_bps, on, why }] from execGate per venue pair
export function briefText(r, gates = [], { mode = 'off', fwd = { n: 30, days: 5 } } = {}) {
  const L = [`하루 요약 · 실거래 ${mode === 'live' ? '켜짐' : mode === 'dry' ? '모의 실행' : '꺼짐'}`];
  const s = summaryLine(r);
  if (s) L.push(s);
  const open = r?.strategy?.open?.length ?? 0;
  if (open) L.push(`보유 중 ${open}쌍`);
  for (const g of gates) {
    const pair = String(g.pair).replace('|', '·');
    if (g.on) { L.push(`${pair}: 진입 가능 (${g.n}건 ${g.days}일 ${g.realized_bps}bp)`); continue; }
    const prog = g.basis === 'forward_only' ? `${g.n}/${fwd.n}건 ${g.days}/${fwd.days}일` : `${g.n}건 ${g.days}일`;
    L.push(`${pair}: 대기 ${prog} 실현 ${g.realized_bps ?? '·'}bp`);
  }
  return L.join('\n');
}

// one Telegram body for every real fill alert: the event lines, a blank line, the running record (no "[fcopp]" tag)
export function alertBody(text, cls, summary = safeSummary) {
  return [text, cls === 'real' ? summary() : null].filter(Boolean).join('\n\n');
}
