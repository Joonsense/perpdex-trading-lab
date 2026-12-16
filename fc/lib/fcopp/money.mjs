// 내 돈 한 장 (owner 2026-11-20 "최종적으로 나의 자금 얼마 ... 입금하거나 넣은거 얼마 봇1,2,3,4 들이 어떠하게 이익본거 얼마
// 그리고 최종자산"). Read only: nothing here orders, signs or moves money.
//
//   원금        = capital.json 의 입금 − 출금 (거래소별). HL 은 공개 ledger 로 자동(scripts/fcmoney-sync.mjs), 나머지는 첫 관측 잔고(추정)
//   봇 손익     = 실거래 봇은 exec_book 의 live 청산 실현 손익, 페이퍼 봇은 가상 $ (돈 합계에 넣지 않음)
//   현재 자산   = realLedger 의 거래소 잔고 합 (venuecheck 감시·메인넷 검사)
//   설명 안 된 차이 = 현재 자산 − 원금 − 실거래 봇 손익 (검사 주문 수수료·펀딩·환산 오차). 숨기지 않고 한 줄로 보인다.
//
// 봇 사다리: 페이퍼 → 후보 → 채택 → 실거래. 단계는 손으로 정하지 않고 ev.json 판정·수동 게이트·실거래 모드에서 계산한다.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { balancePlan } from './balances.mjs';
import { FCOPP_DIR } from './config.mjs';

export const MONEY = Object.freeze({ version: 'money-1', recent_n: 20, reject_min_n: 100 });
export const MONEY_DIR = FCOPP_DIR;   // same folder, same test guard (config.mjs)

// Bot numbers are fixed: a new bot gets the next number, a retired one keeps its number (never reused).
export const BOTS = Object.freeze([
  { id: 1, key: 'gap_live', name: '가격차 실거래', what: '같은 코인 거래소 사이 가격차가 비용 뒤 10bp 이상이고 그 쌍이 PASS_RULE 통과면 양쪽 동시 진입, 닫히면 청산', money: 'real', ev: 'price_gap' },
  { id: 2, key: 'gap_paper', name: '가격차 실시간 페이퍼', what: '봇 1 과 같은 규칙을 실시간 호가로 가상 체결. 봇 1 의 실거래 판정 근거', money: 'paper', book: 'paper_live', type: 'price_gap', ev: 'price_gap' },
  { id: 3, key: 'spot_perp_real', name: '현물·선물 (Bybit 실차입)', what: '현물과 무기한 선물 가격차, Bybit 차입 이자까지 뺀 값', money: 'paper', book: 'paper_real', type: 'spot_perp_real', ev: 'spot_perp_real' },
  { id: 4, key: 'funding_carry', name: '펀딩 캐리', what: '거래소 사이 펀딩비 차이를 양쪽 헤지로 받음', money: 'paper', book: 'paper', type: 'funding_carry', ev: 'funding_carry' },
  { id: 5, key: 'var_long', name: 'Variational 수동 신호 long', what: 'Variational 이 싼 쪽 long 신호. 주문 API 없어 알림만, 손으로 진입', money: 'paper', gate: 'variational:long' },
  { id: 6, key: 'var_short', name: 'Variational 수동 신호 short', what: '반대 방향 short 신호', money: 'paper', gate: 'variational:short' },
  { id: 7, key: 'points', name: '포인트 농사 (Lighter RH)', what: 'RH·Core 양쪽 반대 포지션으로 가격 위험 없이 포인트 적립', money: 'paper', points: true },
  { id: 8, key: 'spot_perp', name: '현물·선물 (기본)', what: '차입 비용 없이 본 현물·선물 가격차', money: 'paper', book: 'paper', type: 'spot_perp', ev: 'spot_perp' },
  { id: 9, key: 'shock', name: '급변 역추세', what: '급등락 뒤 되돌림 베팅. 손실이 커 대조군으로만 둠', money: 'paper', book: 'paper', type: 'shock', ev: 'shock' },
  { id: 10, key: 'gap_auto_paper', name: '가격차 자동 쌍 페이퍼', what: '봇 1 이 직접 주문하는 거래소끼리(lighter·extended·hyperliquid)만 같은 규칙으로 가상 체결. 매시 호가 기록(live_bbo)을 다시 읽음', money: 'paper', book: 'paper_auto', type: 'price_gap' },
  { id: 11, key: 'gap_manual_quick', name: '수동 쌍 빠른 익절 페이퍼', what: 'Variational·Paradex·Bybit 이 낀 쌍 신호를 1시간 뒤 호가로 진입(가격차 남아 있을 때만), 비용 뒤 +5bp 면 바로 청산, 최대 24시간. 매시 호가 기록(live_bbo)을 다시 읽음', money: 'paper', book: 'paper_quick', type: 'price_gap' },
]);

// venues bot 1 can order on by itself (exec sidecars). A pair with any other venue is manual at best.
export const AUTO_VENUES = Object.freeze(['lighter', 'extended', 'hyperliquid']);

// price_gap paper split by venue pair ('SOL:extended>lighter' -> 'extended>lighter'), so it is visible which pair carries the mean
export function pairStats(trades) {
  const by = {};
  for (const t of trades || []) { const p = String(t.key || '').split(':')[1]; if (p && Number.isFinite(t?.pnl_bps)) (by[p] ??= []).push(t); }
  return Object.entries(by).map(([pair, ts]) => {
    const v = ts.map((x) => x.pnl_bps), n = v.length, m = v.reduce((a, x) => a + x, 0) / n;
    const sd = Math.sqrt(v.reduce((a, x) => a + (x - m) ** 2, 0) / Math.max(1, n - 1));
    const sorted = v.slice().sort((a, b) => a - b);
    const venues = pair.split('>');
    return { pair, n, mean_bps: r1(m), median_bps: r1(sorted[n >> 1]), win_pct: r1((100 * v.filter((x) => x > 0).length) / n),
      t: n > 1 && sd > 0 ? r2(m / (sd / Math.sqrt(n))) : null, ex_top_bps: n > 1 ? r1((v.reduce((a, x) => a + x, 0) - sorted[n - 1]) / (n - 1)) : null,
      cost_bps: r1(ts.reduce((a, x) => a + (Number(x.cost_bps) || 0), 0) / n), coins: new Set(ts.map((x) => x.c)).size,
      auto: venues.every((x) => AUTO_VENUES.includes(x)), paper_usd: r2(ts.reduce((a, x) => a + (Number(x.pnl_usd) || 0), 0)) };
  }).sort((a, b) => b.n - a.n);
}

export const STAGES = Object.freeze(['실거래', '채택', '후보', '페이퍼', '막힘', '기각']);

const r2 = (x) => (x == null || !Number.isFinite(Number(x)) ? null : Math.round(Number(x) * 100) / 100);
const r1 = (x) => (x == null || !Number.isFinite(Number(x)) ? null : Math.round(Number(x) * 10) / 10);
const readJ = (f, d = null) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };

// ── 원금 ──────────────────────────────────────────────────────
export function capitalOf(cap) {
  const flows = (cap?.flows || []).filter((f) => f && Number.isFinite(Number(f.usd)) && (f.dir === 'in' || f.dir === 'out'))
    .map((f) => ({ ...f, usd: r2(f.usd) })).sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const by = {};
  for (const f of flows) {
    const v = (by[f.venue] ??= { venue: f.venue, in_usd: 0, out_usd: 0, estimate: false });
    if (f.dir === 'in') v.in_usd = r2(v.in_usd + f.usd); else v.out_usd = r2(v.out_usd + f.usd);
    if (f.estimate) v.estimate = true;
  }
  for (const v of Object.values(by)) v.net_usd = r2(v.in_usd - v.out_usd);
  const net = r2(Object.values(by).reduce((s, v) => s + v.net_usd, 0));
  return { flows, by, in_usd: r2(flows.filter((f) => f.dir === 'in').reduce((s, f) => s + f.usd, 0)),
    out_usd: r2(flows.filter((f) => f.dir === 'out').reduce((s, f) => s + f.usd, 0)), net_usd: net, estimate: flows.some((f) => f.estimate) };
}

// ── 봇 성적 ────────────────────────────────────────────────────
export function bookStats(trades) {
  const t = (trades || []).filter((x) => Number.isFinite(x?.pnl_bps));
  if (!t.length) return { n: 0, mean_bps: null, win: null, paper_usd: 0, recent_mean_bps: null };
  const mean = (xs) => xs.reduce((s, x) => s + x, 0) / xs.length;
  const recent = t.slice(-MONEY.recent_n).map((x) => x.pnl_bps);
  return { n: t.length, mean_bps: r1(mean(t.map((x) => x.pnl_bps))), win: r2(t.filter((x) => x.pnl_bps > 0).length / t.length),
    paper_usd: r2(t.reduce((s, x) => s + (Number(x.pnl_usd) || 0), 0)), recent_mean_bps: r1(mean(recent)) };
}

// best ev verdict among the buckets of one strategy type
export function evOf(ev, type) {
  const rows = (ev?.rows || []).filter((r) => r.type === type);
  const rank = { go: 0, watch: 1, no: 2 };
  rows.sort((a, b) => (rank[a.verdict] ?? 3) - (rank[b.verdict] ?? 3));
  const best = rows[0];
  return best ? { verdict: best.verdict, key: best.key, why: best.why || [], replay_n: best.replay?.n ?? 0, forward_n: best.forward?.n ?? 0,
    need: { replay_n: ev.rules?.replay_min_n ?? null, forward_n: ev.rules?.fwd_min_n ?? null } } : null;
}

export function stageOf(bot, { stats, ev, gate, live, points }) {
  if (bot.money === 'real') {
    if (live?.mode !== 'live') return { stage: '막힘', why: `실거래 모드 ${live?.mode ?? 'off'}` };
    return ev?.verdict === 'go' || (live?.entries ?? 0) > 0
      ? { stage: '실거래', why: '실거래 켜짐, 통과한 쌍만 진입' }
      : { stage: '실거래', why: '켜져 있음, 통과(PASS_RULE)한 쌍이 없어 진입 0' };
  }
  if (bot.points) return points?.blocked ? { stage: '막힘', why: points.blocked } : { stage: '페이퍼', why: '페이퍼 적립 중' };
  if (bot.gate) {
    if (!gate) return { stage: '페이퍼', why: '수동 신호 기록 전' };
    return gate.on ? { stage: '후보', why: `수동 신호 켜짐 (${gate.n}건 평균 ${gate.mean_bps}bp)` }
      : { stage: gate.n >= 20 ? '기각' : '페이퍼', why: `수동 신호 꺼짐 (${gate.n}건 평균 ${gate.mean_bps}bp, 최근 ${gate.recent_mean_bps ?? '–'}bp)` };
  }
  if (ev?.verdict === 'go') return { stage: '채택', why: `판정 통과 (${ev.key})` };
  if (ev?.verdict === 'watch') return { stage: '후보', why: `지켜봄: 리플레이 ${ev.replay_n}/${ev.need.replay_n}건 · 전진 ${ev.forward_n}/${ev.need.forward_n}건` };
  if ((stats?.n ?? 0) >= MONEY.reject_min_n && (stats.mean_bps ?? 0) <= 0) return { stage: '기각', why: `${stats.n}건 평균 ${stats.mean_bps}bp` };
  return { stage: '페이퍼', why: stats?.n ? `${stats.n}건 쌓는 중` : '거래 기록 전' };
}

// ── 전체 화면 ──────────────────────────────────────────────────
// inputs are plain objects so the test can feed them; loadMoney reads them from disk.
// owner 2026-11-30 "자산을 이동하거나 추가한거에 대해서 산정해서는 안되는데 ... 전체 거래들에 대해서 판단을해야지".
// 손익은 거래 기록(체결)에서만: 실현 − 수수료 + 펀딩 + 미실현 (lib/fcreal/cum.mjs, account 범위 = 전략·수동·검사 전부).
// 잔고 − 입금 장부는 손익이 아니라 대조용이다: 거래소별 (잔고 − 장부 원금 − 거래 손익) 이 $1 이상이면 장부에 없는 입출금으로 보고
// 손익에서 뺀다 (장부에 없는 추가 입금이 손익처럼 보이던 문제).
export const FLOW_GAP_USD = 1;
export function reconcile(cap, venues, trades) {
  const tv = trades?.venues || {};
  const names = [...new Set([...Object.keys(cap?.by || {}), ...Object.keys(venues || {}), ...Object.keys(tv)])].sort();
  const rows = names.map((v) => {
    const eq = venues?.[v]?.equity == null ? null : Number(venues[v].equity);
    const principal = cap?.by?.[v]?.net_usd ?? 0;
    const pnl = r2(Number(tv[v]?.net_usd) || 0);
    const gap = eq == null ? null : r2(eq - principal - pnl);
    return { venue: v, equity_usd: eq == null ? null : r2(eq), principal_usd: principal, trade_pnl_usd: pnl, trades: tv[v]?.n ?? 0,
      gap_usd: gap, untracked: gap != null && Math.abs(gap) >= FLOW_GAP_USD };
  });
  const untracked = r2(rows.filter((r) => r.untracked).reduce((s, r) => s + r.gap_usd, 0));
  return { rows, untracked_usd: untracked, small_gap_usd: r2(rows.filter((r) => !r.untracked && r.gap_usd != null).reduce((s, r) => s + r.gap_usd, 0)) };
}

export function moneyView({ capital, real, ev, books = {}, gates = {}, points = null, trades = null, now = Date.now() }) {
  const cap = capitalOf(capital);
  const venues = real?.venues || {};
  const equity = r2(Object.values(venues).reduce((s, v) => s + (Number(v.equity) || 0), 0));
  const tot = real?.strategy?.totals || {};
  const live = { mode: real?.exec?.mode ?? 'off', entries: tot.entries ?? 0 };
  // fc-plan stage 3: the farm row shows its net (funding − spread − fee), not funding alone; points are never priced in
  const pointsState = points ? { blocked: points.live_blocked || null, hours: r1(points.totals?.hours), funding_usd: r2(points.totals?.funding_usd),
    net_usd: r2((points.totals?.funding_usd ?? 0) - (points.totals?.spread_usd ?? 0) - (points.totals?.fee_usd ?? 0)) } : null;

  const bots = BOTS.map((b) => {
    const stats = b.book ? bookStats((books[b.book]?.trades || []).filter((t) => !b.type || t.type === b.type)) : null;
    const e = b.ev ? evOf(ev, b.ev) : null;
    const gate = b.gate ? gates[b.gate] ?? null : null;
    const st = stageOf(b, { stats, ev: e, gate, live, points: pointsState });
    const row = { id: b.id, key: b.key, name: b.name, what: b.what, money: b.money, stage: st.stage, why: st.why, ev: e };
    if (b.type === 'price_gap' && b.book) row.pairs = pairStats((books[b.book]?.trades || []).filter((t) => t.type === 'price_gap'));
    if (b.book === 'paper_auto' || b.book === 'paper_quick') row.open = (books[b.book]?.open || []).length;
    if (b.book === 'paper_quick') { const q = books.paper_quick || {}; const m = (q.variants || []).find((v) => v.id === q.main); row.quick = { variants: q.variants || [], main: q.main ?? null, hours: q.hours ?? null, with_open_mean_bps: m?.with_open_mean_bps ?? null, open_mark_bps: m?.open_mark_bps ?? null }; }
    if (b.money === 'real') Object.assign(row, { trades: tot.closed ?? 0, open: (real?.strategy?.open || []).length, win_pct: tot.win_pct ?? null, realized_usd: r2(tot.realized_usd ?? 0) });
    else if (stats) Object.assign(row, { trades: stats.n, mean_bps: stats.mean_bps, recent_mean_bps: stats.recent_mean_bps, win_pct: stats.win == null ? null : r1(stats.win * 100), paper_usd: stats.paper_usd });
    else if (gate) Object.assign(row, { trades: gate.n, mean_bps: gate.mean_bps, recent_mean_bps: gate.recent_mean_bps ?? null, win_pct: gate.win == null ? null : r1(gate.win * 100) });
    else if (b.points && pointsState) Object.assign(row, { trades: null, hours: pointsState.hours, paper_usd: pointsState.net_usd });
    return row;
  });

  const botPnl = r2(bots.filter((b) => b.money === 'real').reduce((s, b) => s + (b.realized_usd || 0), 0));
  const unexplained = r2(equity - cap.net_usd - botPnl);
  // every venue with a balance clock (lib/fcopp/balances.mjs): blocked and empty ones stay on the list so a new deposit shows up
  const plan = balancePlan(venues, { now });
  const pv = Object.fromEntries(plan.rows.map((r) => [r.venue, r]));
  const vrows = [...new Set([...Object.keys(cap.by), ...Object.keys(venues)])].sort().map((v) => {
    const c = cap.by[v], q = venues[v], b = pv[v];
    const eq = q?.equity == null ? null : r2(q.equity);
    return { venue: v, principal_usd: c?.net_usd ?? 0, principal_estimate: !!c?.estimate, equity_usd: eq, equity_at: q?.equity_at ?? null,
      diff_usd: eq == null ? null : r2(eq - (c?.net_usd ?? 0)), functional_ok: q?.functional_ok ?? false,
      src: q?.equity_src ?? null, age_h: b?.age_h ?? null, state: b?.state ?? null, cadence_h: b?.cadence_h ?? null, next_at: b?.next_at ?? null, cadence_why: b?.why ?? null };
  }).sort((a, b) => (b.equity_usd ?? -1) - (a.equity_usd ?? -1));

  const rec = trades ? reconcile(cap, venues, trades) : null;
  const tradePnl = trades && Number.isFinite(Number(trades.total_usd)) ? r2(trades.total_usd) : null;
  const base = tradePnl == null ? cap.net_usd : r2(equity - tradePnl);
  if (rec) { const rv = Object.fromEntries(rec.rows.map((r) => [r.venue, r])); for (const v of vrows) Object.assign(v, { trade_pnl_usd: rv[v.venue]?.trade_pnl_usd ?? 0, gap_usd: rv[v.venue]?.gap_usd ?? null, untracked: !!rv[v.venue]?.untracked }); }
  const ladder = Object.fromEntries(STAGES.map((s) => [s, bots.filter((b) => b.stage === s).map((b) => b.id)]));
  return {
    at: new Date(now).toISOString(), version: MONEY.version,
    summary: { principal_usd: cap.net_usd, principal_estimate: cap.estimate, deposits_usd: cap.in_usd, withdrawals_usd: cap.out_usd,
      bot_pnl_usd: botPnl, unexplained_usd: unexplained, equity_usd: equity,
      // 손익 = 거래 기록만. 거래 기록이 없을 때만 옛 잔고 − 원금 (pnl_src 로 구분)
      total_pnl_usd: tradePnl ?? r2(equity - cap.net_usd), pnl_src: tradePnl == null ? 'balance' : 'trades',
      total_pnl_pct: base ? r2((100 * (tradePnl ?? r2(equity - cap.net_usd))) / base) : null,
      trade: trades ? { n: trades.n ?? 0, wins: trades.wins ?? 0, realized_usd: r2(trades.realized_usd), fees_usd: r2(trades.fees_usd), funding_usd: r2(trades.funding_usd),
        unrealized_usd: r2(trades.unrealized_usd), since: trades.since ?? null, funding_missing: trades.funding_missing ?? 0 } : null,
      // 실제로 넣어 둔 돈 = 지금 자산 − 거래 손익 (장부 원금 + 장부에 없는 입출금)
      principal_actual_usd: tradePnl == null ? null : r2(equity - tradePnl), untracked_flow_usd: rec?.untracked_usd ?? null,
      live_mode: live.mode, blockers: real?.exec?.blockers || [] },
    waterfall: tradePnl == null ? [
      { k: '넣은 돈 (입금 − 출금)', usd: cap.net_usd, kind: 'base' },
      ...bots.filter((b) => b.money === 'real').map((b) => ({ k: `봇 ${b.id} ${b.name}`, usd: b.realized_usd || 0, kind: 'bot' })),
      { k: '설명 안 된 차이 (검사 주문 수수료·펀딩·잔고 시각 차)', usd: unexplained, kind: 'other' },
      { k: '지금 자산', usd: equity, kind: 'total' },
    ] : [
      { k: '장부 입금 − 출금', usd: cap.net_usd, kind: 'base' },
      ...(rec.untracked_usd ? [{ k: `장부에 없는 입출금 (${rec.rows.filter((r) => r.untracked).map((r) => r.venue).join('·')}, 잔고 대조)`, usd: rec.untracked_usd, kind: 'flow' }] : []),
      { k: `거래 손익 (체결 ${trades.n ?? 0}건, 수수료·펀딩 포함)`, usd: tradePnl, kind: 'bot' },
      { k: '잔고 시각 차·반올림', usd: rec.small_gap_usd, kind: 'other' },
      { k: '지금 자산', usd: equity, kind: 'total' },
    ],
    reconcile: rec,
    balance: { version: plan.version, total_usd: plan.total_usd, funded: plan.funded, venues: plan.rows.length, calls_day: plan.calls_day, calls_day_flat3h: plan.calls_day_flat3h, rule: plan.rule },
    bots, ladder, venues: vrows, flows: cap.flows.slice().reverse(),
  };
}

// realLedger has no equity for a venue it does not watch (HL today); the hourly scan reads it for exec sizing, so fill the gap from there.
export function withScanBalances(real, scan) {
  const bal = scan?.exec?.balances || {};
  const venues = { ...(real?.venues || {}) };
  for (const [v, b] of Object.entries(bal)) {
    if (venues[v]?.equity != null || !Number.isFinite(Number(b?.equity)) || b?.src === 'paper') continue;
    venues[v] = { ...(venues[v] || {}), equity: Number(b.equity), equity_at: scan.at ?? null, equity_src: 'scan' };
  }
  return { ...(real || {}), venues };
}
// owner 2026-11-27 one balance source: the scalp engine's real venue reads (balances_now.json) win over an older row
export function withEngineBalances(real, now) {
  const venues = { ...(real?.venues || {}) };
  for (const [v, b] of Object.entries(now?.venues || {})) {
    if (!Number.isFinite(Number(b?.equity)) || b?.src === 'paper') continue;
    const cur = venues[v], at = b.at || now.at;
    if (cur?.equity != null && cur.equity_at && at && Date.parse(cur.equity_at) > Date.parse(at)) continue;
    venues[v] = { ...(cur || {}), equity: Number(b.equity), equity_at: at ?? null, equity_src: 'engine' };
  }
  return { ...(real || {}), venues };
}

export function loadMoney({ dir = MONEY_DIR, real, trades = null, now = Date.now() } = {}) {
  const F = (f) => path.join(dir, f);
  const health = readJ(F('health.json'), {});
  const pts = readJ(F('points_paper.json'));
  const scanLog = (() => { try { return fs.readFileSync(path.join(dir, 'logs', 'scan.log'), 'utf8').slice(-20000); } catch { return ''; } })();
  const blocked = scanLog.match(/points [^\n]*live=blocked\([^\n]*$/gm)?.at(-1)?.match(/live=blocked\((.*)\)\s*$/)?.[1] ?? null;
  return moneyView({
    capital: readJ(F('capital.json'), { flows: [] }), real: withEngineBalances(withScanBalances(real, health?.last_scan), readJ(F('balances_now.json'))), ev: readJ(F('ev.json'), {}),
    books: { paper: readJ(F('paper.json'), {}), paper_live: readJ(F('paper_live.json'), {}), paper_real: readJ(F('paper_real.json'), {}), paper_auto: readJ(F('paper_auto.json'), {}), paper_quick: readJ(F('paper_quick.json'), {}) },
    gates: health?.last_scan?.live_gap?.manual_gates || {}, points: pts ? { ...pts, live_blocked: blocked } : null, trades, now,
  });
}
