// One view of every open paper position across the ledgers: how long it has been held, where the price is against
// entry, and which rule closes it and how far away that rule is. Read only, pure; the loader reads files only.
// Ledgers: fcopp paper (hourly snapshot), paper_live (live quotes, price_gap), paper_real (Bybit spot vs perp),
// points_paper (points farm), fcgrid forward bots, unlock basket hedge forward (rule ub-1).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RULES } from '../fcopp/config.mjs';
import { REAL_RULES } from '../fcopp/spreal.mjs';

const HOUR = 3_600_000;
const GRACE_H = 6; // lib/fcopp/paper.mjs: missing exit quote waits this long, then closes at the last mark
const MAX_HOLD = { funding_carry: RULES.fc_hold_h, price_gap: RULES.pg_max_hold_h, spot_perp: RULES.sp_hold_h, stable_peg: RULES.st_max_hold_h, shock: RULES.shock_follow_h };
const SHOCK_RULE = 'shock_stop50';
const r1 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10) / 10);

// exit rule text and distance for one fcopp paper position (same rules as lib/fcopp/paper.mjs exitNow)
function paperExit(p, markBp) {
  const due = p.entry_T + MAX_HOLD[p.type] * HOUR;
  const out = { due_at: due, rule: `${MAX_HOLD[p.type]}시간 보유 뒤 청산`, trigger: null, trigger_dist_bp: null };
  if (p.type === 'shock' && p.rule === SHOCK_RULE) {
    out.trigger = `손절 −${RULES.shock_stop_bps}bp`;
    out.trigger_dist_bp = markBp == null ? null : markBp + RULES.shock_stop_bps;
  } else if (p.type === 'shock') out.trigger = '손절 없음 (손절 규칙 이전 진입)';
  if (p.type === 'price_gap') out.trigger = '갭 닫힘 (숏 매도호가 ≤ 롱 매수호가)';
  if (p.type === 'stable_peg') {
    const band = RULES.st_threshold_bps / 4;
    out.trigger = `페그 복귀 (1달러 ±${band}bp)`;
    if (p.e?.px > 0 && markBp != null) { const px = p.e.px + (markBp / 1e4) / (p.side || 1); out.trigger_dist_bp = Math.abs(px - 1) * 1e4 - band; }
  }
  return out;
}

export function fromPaper(book, ledger, now) {
  if (!book?.open) return [];
  return book.open.map((p) => {
    const mark = p.last?.mark ?? null;
    const cost = p.type === 'price_gap' || p.type === 'shock' ? (p.fee ?? p.cost_bps ?? 0) : (p.cost_bps ?? 0);
    const x = paperExit(p, mark);
    return {
      ledger, type: p.type, group: p.group ?? null, name: p.key || p.c, tier: p.tier || null, entry_at: p.entry_T, mark_at: p.last?.T ?? null,
      price_bp: r1(mark), funding_bp: r1(p.accrued_bps ?? 0), cost_bp: r1(cost), net_bp: r1((mark ?? 0) + (p.accrued_bps ?? 0) - cost),
      ...x, late_after: x.due_at + GRACE_H * HOUR,
    };
  });
}

export function fromReal(book, now) {
  if (!book?.open) return [];
  return book.open.map((p) => {
    const perp = p.last?.perp && p.e?.perp ? p.side * (p.last.perp / p.e.perp - 1) * 1e4 : null;
    const spot = p.last?.spot && p.e?.spot ? -p.side * (p.last.spot / p.e.spot - 1) * 1e4 : null;
    const price = perp != null && spot != null ? perp + spot : null;
    const due = p.entry_at + REAL_RULES.hold_h * HOUR;
    return {
      ledger: 'paper_real', type: 'spot_perp_real', name: p.key, tier: null, entry_at: p.entry_at, mark_at: p.last_at,
      price_bp: r1(price), funding_bp: null, cost_bp: r1((p.fee ?? 0) + (p.borrow_bps ?? 0)), net_bp: price == null ? null : r1(price - (p.fee ?? 0) - (p.borrow_bps ?? 0)),
      due_at: due, rule: `${REAL_RULES.hold_h}시간 보유 뒤 청산 (펀딩은 청산 때 정산 기록으로)`, trigger: null, trigger_dist_bp: null, late_after: due + REAL_RULES.grace_h * HOUR,
    };
  });
}

export function fromPoints(farm, now) {
  const p = farm?.pos;
  if (!p) return [];
  const net = (p.funding_usd ?? 0) - (p.entry_cost_usd ?? 0);
  return [{
    ledger: 'points_paper', type: 'points', name: `${p.sym} RH ${p.rh}·Core ${p.core}`, tier: null, entry_at: p.entry_at, mark_at: farm.last_at,
    price_bp: 0, funding_bp: r1((p.funding_usd ?? 0) / p.notional * 1e4), cost_bp: r1((p.entry_cost_usd ?? 0) / p.notional * 1e4), net_bp: r1(net / p.notional * 1e4),
    due_at: null, rule: '기한 없음 (양쪽 헤지라 가격 손익 0)', trigger: '부스트 방향 바뀜 또는 더 나은 종목이 교체 비용의 배수 이상', trigger_dist_bp: null, late_after: null,
  }];
}

export function fromGrid(fwd, now) {
  if (!fwd?.bots) return [];
  return Object.values(fwd.bots).filter((b) => b.pos).map((b) => {
    const p = b.pos, mid = b.last_mid;
    const price = mid > 0 && p.px > 0 ? p.dir * (mid / p.px - 1) * 1e4 : null;
    const fund = p.notional ? (p.funding_usd ?? 0) / p.notional * 1e4 : 0;
    return {
      ledger: 'fcgrid', type: b.strategy, name: `${b.venue} ${b.coin} ${p.dir > 0 ? '롱' : '숏'}`, tier: null, entry_at: p.ts, mark_at: fwd.last_step_at ?? null,
      price_bp: r1(price), funding_bp: r1(fund), cost_bp: null, net_bp: price == null ? null : r1(price + fund),
      due_at: p.exit_due ?? null, rule: '정해진 보유 시간 뒤 청산', trigger: null, trigger_dist_bp: null, late_after: null,
    };
  });
}

export function fromUnlock(book, now) {
  if (!book?.open) return [];
  return Object.values(book.open).map((o) => {
    const tr = o.last?.token_ret, br = o.last?.basket_ret;
    const price = tr != null && br != null ? (br - tr) * 1e4 : null;
    return {
      ledger: 'unlock', type: 'unlock_hedge', name: `${o.sym} 숏 + 바스켓 롱`, tier: null, entry_at: o.entry_at, mark_at: o.last?.t ?? null,
      price_bp: r1(price), funding_bp: r1(o.funding_bp ?? 0), cost_bp: 40, net_bp: price == null ? null : r1(price + (o.funding_bp ?? 0) - 40),
      due_at: o.exit_ts, rule: '언락 다음날 종가 청산', trigger: null, trigger_dist_bp: null, late_after: null,
    };
  });
}

// contest bots (lib/fccomp): one row per open hedged cycle; price legs offset, net = realized fees so far
export function fromComp(bots, now) {
  return (bots || []).flatMap((b) => (b?.open || []).map((c) => ({
    ledger: 'comp', type: `contest_${b.mode}`, name: `${b.comp_id} ${b.sym} ${c.comp?.venue} ${c.comp?.side === 'buy' ? '롱' : '숏'} + ${c.hedge?.venue} 헤지`, tier: null,
    entry_at: c.opened_at, mark_at: b.last_tick ?? null, price_bp: 0, funding_bp: null, cost_bp: null, net_bp: null,
    due_at: c.opened_at + (b.limits?.hold_min ?? 5) * 60_000, rule: `${b.limits?.hold_min ?? 5}분 보유 뒤 양쪽 청산`, trigger: c.naked ? '한쪽 미체결, 다음 틱 즉시 청산' : null, trigger_dist_bp: c.naked ? 0 : null, late_after: c.opened_at + ((b.limits?.hold_min ?? 5) + 10) * 60_000,
  })));
}
const readBots = (dir) => { try { return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => readJ(path.join(dir, f))).filter(Boolean); } catch { return []; } };

// Adds held hours, hours to the timed exit and a state word, sorted by what closes first.
export function finish(rows, now) {
  return rows.map((r) => {
    const held_h = r.entry_at ? (now - r.entry_at) / HOUR : null;
    const left_h = r.due_at ? (r.due_at - now) / HOUR : null;
    const stale_h = r.mark_at ? (now - r.mark_at) / HOUR : null;
    let state = '보유';
    if (r.trigger_dist_bp != null && r.trigger_dist_bp <= 0) state = '조건 닿음 (다음 마크에 청산)';
    else if (left_h != null && left_h <= 0) state = r.late_after && now > r.late_after ? '청산 늦음' : '청산 대기 (다음 마크)';
    else if (r.trigger_dist_bp != null && r.trigger_dist_bp <= 15) state = '조건 근접';
    return { ...r, held_h: r1(held_h), left_h: r1(left_h), stale_h: r1(stale_h), state };
  }).sort((a, b) => (a.left_h ?? 1e9) - (b.left_h ?? 1e9));
}

// per ledger and type: count, mean held, mean and worst net, how many close within 1 hour
export function groups(rows) {
  const m = new Map();
  for (const r of rows) {
    const k = `${r.ledger}|${r.type}|${r.group ?? ''}`;
    const g = m.get(k) || { ledger: r.ledger, type: r.type, group: r.group ?? null, n: 0, held: 0, net: 0, netN: 0, worst: null, best: null, soon: 0, alerts: 0 };
    g.n++; g.held += r.held_h ?? 0;
    if (r.net_bp != null) { g.net += r.net_bp; g.netN++; g.worst = g.worst == null ? r.net_bp : Math.min(g.worst, r.net_bp); g.best = g.best == null ? r.net_bp : Math.max(g.best, r.net_bp); }
    if (r.left_h != null && r.left_h <= 1) g.soon++;
    if (r.state !== '보유') g.alerts++;
    m.set(k, g);
  }
  return [...m.values()].map((g) => ({ ledger: g.ledger, type: g.type, group: g.group, n: g.n, mean_held_h: r1(g.held / g.n), mean_net_bp: g.netN ? r1(g.net / g.netN) : null, worst_bp: g.worst, best_bp: g.best, closing_1h: g.soon, flagged: g.alerts }));
}

export function dirs() {
  const home = os.homedir();
  return {
    fcopp: process.env.FCOPP_DIR || path.join(home, '.perpdex-lab', 'fcopp'),
    fcgrid: process.env.FCGRID_DIR || path.join(home, '.perpdex-lab', 'fcgrid'),
    research: process.env.FCRESEARCH_DIR || path.join(home, '.perpdex-lab', 'fcresearch'),
  };
}
const readJ = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };

export function load(now = Date.now(), d = dirs()) {
  const rows = [
    ...fromPaper(readJ(path.join(d.fcopp, 'paper.json')), 'paper', now),
    ...fromPaper(readJ(path.join(d.fcopp, 'paper_live.json')), 'paper_live', now),
    ...fromReal(readJ(path.join(d.fcopp, 'paper_real.json')), now),
    ...fromPoints(readJ(path.join(d.fcopp, 'points_paper.json')), now),
    ...fromGrid(readJ(path.join(d.fcgrid, 'forward.json')), now),
    ...fromUnlock(readJ(path.join(d.research, 'forward', 'unlock', 'book.json')), now),
    ...fromComp(readBots(path.join(d.fcopp, 'comps', 'bots')), now),
  ];
  const all = finish(rows, now);
  return { at: now, rows: all, groups: groups(all) };
}

export const LEDGER_KO = { paper: '스냅샷 페이퍼', paper_live: '실시간 호가 페이퍼', paper_real: 'Bybit 실호가', points_paper: '포인트 농사', fcgrid: '그리드 전진', unlock: '언락 헤지 전진', comp: '대회 봇' };
export const fmtH = (h) => (h == null ? '' : Math.abs(h) < 1 ? `${Math.round(h * 60)}분` : `${h.toFixed(1)}시간`);
