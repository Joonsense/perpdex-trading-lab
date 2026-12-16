// Per opportunity analysis: the ten questions, capacity, capital, the matching strategy and the status bucket.
// Everything here is computed from detect + replay + paper numbers; nothing is generated text about outcomes.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RULES, orderApi } from './config.mjs';
import { depthAt } from './load.mjs';

const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
const b = (ko, en) => ({ ko, en });
const fmt = (x, d = 1) => (x == null ? '—' : Number(x).toFixed(d));

// opportunity type → research hypothesis id (lib/fcresearch/hypotheses.mjs) it is an instance of
export const STRATEGY_OF = {
  funding_carry: 'carry_xv', price_gap: 'basis_xv', spot_perp: 'spot_perp_basis', stable_peg: 'stable_depeg',
  shock: 'meanrev', vol_premium: 'vol_risk_premium', yield_spike: 'onchain_rates',
};

const CAUSE = {
  funding_carry: (o) => b(`두 거래소의 예상 펀딩이 1시간에 ${fmt(o.metrics.gap_1h_bps, 2)}bp 차이 납니다. 한쪽에 레버리지 수요가 몰리면 그 거래소 펀딩만 올라갑니다 (지속 ${o.metrics.run_h ?? '—'}시간).`, `Expected funding differs by ${fmt(o.metrics.gap_1h_bps, 2)}bp per hour; leverage demand concentrated on one venue lifts only its funding (running ${o.metrics.run_h ?? '—'}h).`),
  price_gap: (o) => b(`${o.instruments[1].venue} 매수호가가 ${o.instruments[0].venue} 매도호가보다 ${fmt(o.gap_bps)}bp 높습니다. 거래소 간 차익거래 자금이 느리거나 한쪽 호가가 얇을 때 생깁니다.`, `${o.instruments[1].venue} bid sits ${fmt(o.gap_bps)}bp above ${o.instruments[0].venue} ask; slow arbitrage capital or a thin book on one side.`),
  spot_perp: (o) => b(`무기한 가격이 지수 대비 ${fmt(o.metrics.premium_bps)}bp, 24시간 펀딩 ${fmt(o.metrics.funding_hold_bps)}bp. 한 방향 포지션 쏠림의 대가입니다.`, `Perp trades ${fmt(o.metrics.premium_bps)}bp from index with ${fmt(o.metrics.funding_hold_bps)}bp funding over 24h: the price of one sided positioning.`),
  stable_peg: (o) => b(`${o.c} 가 USDT 대비 ${fmt(o.metrics.dev_bps)}bp 벗어났습니다. 상환 경로 지연, 거래소 유동성 이동, 발행사 신뢰 변화가 원인 후보입니다.`, `${o.c} is ${fmt(o.metrics.dev_bps)}bp off peg vs USDT: redemption friction, venue liquidity shifts or issuer confidence.`),
  shock: (o) => b(`1시간 동안 가격 ${fmt(o.metrics.d_px_pct, 2)}%, 미결제약정 ${fmt(o.metrics.d_oi_pct)}% 변했습니다. 대량 주문·청산·뉴스가 후보이며 청산 데이터가 없어 구분하지 못합니다.`, `Price moved ${fmt(o.metrics.d_px_pct, 2)}% and OI ${fmt(o.metrics.d_oi_pct)}% in 1h. Large orders, liquidations or news; liquidation prints are not collected so they cannot be told apart.`),
  vol_premium: (o) => b(`내재변동성(DVOL ${fmt(o.metrics.dvol)})이 30일 실현변동성(${fmt(o.metrics.rv30)})보다 ${fmt(o.metrics.premium_vol_pts)}포인트 높습니다. 옵션 매수자가 보험료를 더 냅니다.`, `Implied vol (DVOL ${fmt(o.metrics.dvol)}) exceeds 30d realized (${fmt(o.metrics.rv30)}) by ${fmt(o.metrics.premium_vol_pts)} points: buyers pay an insurance premium.`),
  yield_spike: (o) => b(`${o.metrics.project} 풀 APY ${fmt(o.metrics.apy, 2)}% 가 30일 평균 ${fmt(o.metrics.apy_mean30, 2)}% 보다 ${fmt(o.metrics.excess_pp, 2)}%p 높습니다. 보상 토큰·일시 수요·자금 유출 후 잔여 이자가 후보입니다.`, `${o.metrics.project} APY ${fmt(o.metrics.apy, 2)}% runs ${fmt(o.metrics.excess_pp, 2)}pp above its 30d mean: reward tokens, a demand burst or outflows.`),
};

// ---------- external evidence (files only, no network) ----------
let verdictCache = null;
export async function verdictMap() {
  if (verdictCache) return verdictCache;
  try {
    const { loadVerdicts } = await import('../fcresearch/verdicts.mjs');
    const v = loadVerdicts();
    verdictCache = Object.fromEntries(v.items.map((i) => [i.id, { status: i.status, title: i.title, reason: i.reason ?? null, oos_bps: i.oos_bps ?? null, oos_n: i.oos_n ?? null }]));
  } catch { verdictCache = {}; }
  return verdictCache;
}

const FCPAPER_EVENTS = process.env.FCPAPER_DIR ? path.join(process.env.FCPAPER_DIR, 'forward', 'events.jsonl') : path.join(os.homedir(), '.perpdex-lab', 'fcpaper', 'forward', 'events.jsonl');
export function fcpaperDecisions(T, file = FCPAPER_EVENTS) {
  // latest fcpaper forward verdict per canonical|long|short at the same hour T (the funding carry paper engine)
  const out = new Map();
  let txt = '';
  try {
    const st = fs.statSync(file), len = Math.min(st.size, 2_000_000), fd = fs.openSync(file, 'r'), buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, st.size - len); fs.closeSync(fd); txt = buf.toString('utf8');
  } catch { return out; }
  for (const line of txt.split('\n')) {
    if (!line.includes('"signal_')) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    if (e.T !== T || !e.canonical) continue;
    out.set(`${e.canonical}|${e.long_venue}|${e.short_venue}`, { type: e.type, reasons: e.reasons ?? [], at: e.at ?? null });
  }
  return out;
}

// ---------- capacity and capital ----------
async function capacity(sql, o, T) {
  if (!['funding_carry', 'price_gap', 'spot_perp', 'shock'].includes(o.type)) return { usd: null, basis: 'not_applicable' };
  const legs = o.instruments.filter((i) => i.kind === 'perp');
  const books = [];
  for (const l of legs) {
    const d = sql ? await depthAt(sql, o.c, l.venue, T).catch(() => null) : null;
    if (d) books.push({ venue: l.venue, d });
  }
  if (books.length === legs.length && books.length) {
    // largest size (1k/10k/100k) whose worst leg impact stays under a quarter of the gross edge
    const edge = Math.max(o.gap_bps ?? 0, 0) / 4;
    let best = 0;
    for (const [sz, k] of [[1e3, '1k'], [1e4, '10k'], [1e5, '100k']]) {
      const worst = Math.max(...books.map(({ d }) => Math.max(d[`buy_${k}_bps`] ?? Infinity, d[`sell_${k}_bps`] ?? Infinity)));
      if (worst <= edge) best = sz;
    }
    return { usd: best, basis: 'orderbook_depth', note: 'impact <= 1/4 gross edge' };
  }
  const oi = o.metrics.oi_min_usd ?? o.metrics.oi_usd;
  return { usd: oi ? r2(oi * 0.001) : null, basis: 'heuristic_0.1pct_oi', note: 'no depth snapshot for this coin, ASSUMED' };
}

function capital(o) {
  const n = RULES.notional_usd;
  const perp = o.instruments.filter((i) => i.kind === 'perp').length, spot = o.instruments.filter((i) => i.kind === 'spot').length;
  if (o.type === 'yield_spike') return { usd: n, legs: 'deposit' };
  if (o.type === 'vol_premium') return { usd: null, legs: 'options margin, not modelled' };
  return { usd: r2(perp * n * RULES.perp_margin + spot * n), legs: `${perp} perp x ${n} / ${1 / RULES.perp_margin}x margin + ${spot} spot x ${n}`, assumption: 'margin ASSUMED' };
}

// ---------- status ----------
export function statusOf(o, h, paperType, verdict) {
  const why = [];
  const flags = o.quality.flags;
  if (!o.quality.fresh) why.push('stale');
  if (flags.includes('suspect_gap')) why.push('suspect_gap');
  if (h?.episodes == null) why.push(h?.delegated ? 'no_per_opportunity_replay' : 'no_history');
  else if (h.completed < RULES.min_episodes) why.push('few_episodes');
  if (why.length) return { status: 'insufficient', why };
  const d1 = h.by_delay?.[1];
  if ((o.net_bps != null && o.net_bps <= 0) || !(d1?.mean > 0)) return { status: 'unprofitable', why: [o.net_bps != null && o.net_bps <= 0 ? 'net_after_cost_le_0' : 'delay1_mean_le_0'] };
  const blocked = [];
  if (!(d1.win > 0.5)) blocked.push('win_rate_le_50');
  if (flags.includes('not_executable')) blocked.push('not_executable');
  if (flags.includes('no_order_api')) blocked.push('no_order_api');
  if (flags.includes('needs_inventory') || flags.includes('spot_short_needs_borrow')) blocked.push('needs_inventory_or_borrow');
  if (blocked.length) return { status: 'analyzing', why: blocked };
  const p = paperType;
  const meets = p && p.trades >= RULES.val_min_trades && p.episodes >= RULES.val_min_episodes && p.ci?.[0] > 0;
  if (meets && verdict && verdict.status !== 'rejected') return { status: 'validated', why: ['paper_bar_met'] };
  return { status: 'paper_ready', why: [meets ? 'research_verdict_rejected' : 'paper_bar_not_met'] };
}

export const REASON = {
  stale: b('데이터가 오래됐습니다', 'data is stale'), suspect_gap: b('가격 차이가 비정상적으로 커서 다른 자산일 가능성', 'gap too large, probably a different asset'),
  no_history: b('과거 재현 데이터가 없습니다', 'no history to replay'), no_per_opportunity_replay: b('기회 단위 재현이 불가능합니다', 'no per opportunity replay possible'),
  few_episodes: b(`과거 30일 사례가 ${RULES.min_episodes}건 미만`, `fewer than ${RULES.min_episodes} past episodes in 30d`),
  net_after_cost_le_0: b('비용 차감 후 0 이하', 'net after costs <= 0'), delay1_mean_le_0: b('1시간 늦게 들어가면 과거 평균 손실', 'past mean loses with a 1h delay'),
  win_rate_le_50: b('과거 승률 50% 이하', 'past win rate <= 50%'), not_executable: b('수집기가 실행 불가로 표시 (호가·OI 부족)', 'collector marks it not executable (book or OI)'),
  no_order_api: b('주문 API 가 없는 거래소', 'venue has no order API'), needs_inventory_or_borrow: b('현물 재고나 차입이 필요', 'needs spot inventory or borrow'),
  paper_bar_not_met: b(`페이퍼 검증 기준(거래 ${RULES.val_min_trades}건·사례 ${RULES.val_min_episodes}건·신뢰구간 하단 > 0) 미달`, `paper bar (${RULES.val_min_trades} trades, ${RULES.val_min_episodes} episodes, CI low > 0) not met`),
  research_verdict_rejected: b('리서치 판정이 기각 상태', 'research verdict is rejected'), paper_bar_met: b('페이퍼 기준 충족', 'paper bar met'),
};
export const reasonText = (k) => REASON[k] ?? b(k, k);

export async function analyzeOpp(sql, o, h, { T, paperByType = {}, verdicts = {}, fcpaper = new Map() } = {}) {
  const sid = STRATEGY_OF[o.type];
  const verdict = verdicts[sid] ?? null;
  const st = statusOf(o, h, paperByType[o.type], verdict);
  const d = h?.by_delay || {};
  const cap = await capacity(sql, o, T);
  const capUsd = capital(o);
  const fcp = o.type === 'funding_carry' ? fcpaper.get(`${o.c}|${o.instruments[0].venue}|${o.instruments[1].venue}`) ?? null : null;
  const hist = h?.episodes != null;
  const A = {
    cause: CAUSE[o.type](o),
    entry: b(
      o.quality.flags.includes('not_executable') || o.quality.flags.includes('no_order_api') ? '지금 이 가격에 진입할 수 없습니다 (실행 불가 표시 또는 주문 API 없음).' : `호가 기준으로 진입 가능한 신호입니다. 수용 규모 약 $${cap.usd ?? '—'} (${cap.basis}).`,
      o.quality.flags.includes('not_executable') || o.quality.flags.includes('no_order_api') ? 'Not enterable at this price (not executable or no order API).' : `Enterable on quotes. Capacity about $${cap.usd ?? '—'} (${cap.basis}).`),
    net: b(o.net_bps == null ? `탐지 시점 순이익은 정의되지 않습니다. 과거 1시간 지연 평균 ${fmt(d[1]?.mean)}bp.` : `총 ${fmt(o.gap_bps)}bp − 예상 비용 ${fmt(o.cost_bps)}bp = ${fmt(o.net_bps)}bp. 과거 1시간 지연 평균 ${fmt(d[1]?.mean)}bp.`,
      o.net_bps == null ? `No entry net at detection. Past delay 1h mean ${fmt(d[1]?.mean)}bp.` : `${fmt(o.gap_bps)}bp gross − ${fmt(o.cost_bps)}bp cost = ${fmt(o.net_bps)}bp. Past delay 1h mean ${fmt(d[1]?.mean)}bp.`),
    frequency: hist ? b(`과거 30일 ${h.episodes}회 (주 ${fmt(h.per_week)}회), 완료 ${h.completed}회.`, `${h.episodes} times in 30d (${fmt(h.per_week)}/week), ${h.completed} completed.`) : b('과거 빈도를 잴 이력이 없습니다.', 'No history to count frequency.'),
    normalize: h?.normalize_h ? b(`신호가 꺼지기까지 중앙값 ${h.normalize_h.median}시간, 최장 ${h.normalize_h.max}시간.`, `Signal lasted a median ${h.normalize_h.median}h, max ${h.normalize_h.max}h.`) : b('정상화 시간을 잴 사례가 없습니다.', 'No episodes to time normalization.'),
    losses: h?.losses?.length ? b(`손실 사례 ${h.losses.length}건 표시, 최악 ${fmt(h.losses[0].pnl)}bp (${h.losses[0].why ?? '원인 미분류'}).`, `${h.losses.length} losing cases shown, worst ${fmt(h.losses[0].pnl)}bp (${h.losses[0].why ?? 'unclassified'}).`) : b(hist ? '과거 손실 사례가 없거나 완료된 사례가 없습니다.' : '손실 사례를 볼 이력이 없습니다.', hist ? 'No losing or completed cases.' : 'No history for loss cases.'),
    delay: hist ? b(`즉시 ${fmt(d[0]?.mean)} · 1시간 ${fmt(d[1]?.mean)} · 2시간 ${fmt(d[2]?.mean)} bp (평균). 1시간 해상도라 분 단위 반응은 재지 못합니다.`, `Now ${fmt(d[0]?.mean)} · 1h ${fmt(d[1]?.mean)} · 2h ${fmt(d[2]?.mean)} bp mean. Hourly data cannot measure minute reactions.`) : b('지연 민감도를 잴 이력이 없습니다.', 'No history for delay sensitivity.'),
    trust: b(`등급 ${o.quality.grade}, 경과 ${fmt(o.quality.age_h)}시간, 표시: ${o.quality.flags.join(', ') || '없음'}.${h?.funding_estimated ? ` 정산 펀딩 없이 추정한 사례 ${h.funding_estimated}건.` : ''}`, `Grade ${o.quality.grade}, age ${fmt(o.quality.age_h)}h, flags: ${o.quality.flags.join(', ') || 'none'}.${h?.funding_estimated ? ` ${h.funding_estimated} cases used estimated funding.` : ''}`),
    strategy: b(`${sid} (${verdict?.status ?? '판정 없음'})${fcp ? `, fcpaper 판정: ${fcp.type === 'signal_rejected' ? '거절 ' + fcp.reasons.join(', ') : fcp.type}` : ''}`, `${sid} (${verdict?.status ?? 'no verdict'})${fcp ? `, fcpaper: ${fcp.type === 'signal_rejected' ? 'rejected ' + fcp.reasons.join(', ') : fcp.type}` : ''}`),
    why_not: b(['실거래는 별도 승인과 위험 한도 설정 전에는 하지 않습니다.', ...st.why.map((k) => reasonText(k).ko)].join(' '), ['No live trading before separate approval and risk limits.', ...st.why.map((k) => reasonText(k).en)].join(' ')),
  };
  return {
    status: st.status, status_why: st.why, strategy: { id: sid, verdict: verdict?.status ?? null, fcpaper: fcp },
    capacity: cap, capital: capUsd, fill_probability: { value: null, basis: 'unmeasured: hourly quotes, no queue or trade prints' },
    answers: A,
  };
}

// An opportunity with no matching research hypothesis becomes a new hypothesis, registered for replay only.
export function newHypothesis(o) {
  if (o.type === 'shock' && Math.abs(o.metrics.d_px_pct) < RULES.shock_px_pct) {
    return { id: `oi_shock_${o.metrics.d_oi_pct >= 0 ? 'build' : 'unwind'}`, from: o.id, kind: 'oi_only_shock',
      rule: `OI ${o.metrics.d_oi_pct >= 0 ? '+' : '-'}${RULES.shock_oi_pct}% in 1h without a ${RULES.shock_px_pct}% price move; fade the price over ${RULES.shock_follow_h}h`,
      title: b('가격 변화 없는 미결제약정 급변', 'OI shock without a price move'), status: 'registered_for_replay' };
  }
  return null;
}
