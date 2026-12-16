// fcgrid report: markdown with the fixed header (no real orders, per strategy disclosure), ranked by day t.

import { STRATEGIES, independence } from './strategies.mjs';
import { multiTest, passCheck, rankBots, PASS_RULE } from './stats.mjs';

const f = (v, d = 2) => (v == null || !Number.isFinite(v) ? '·' : v.toFixed(d));
const usd = (v) => (v == null || !Number.isFinite(v) ? '·' : `${v < 0 ? '−' : ''}$${Math.abs(v).toFixed(0)}`);
const pct = (v) => (v == null || !Number.isFinite(v) ? '·' : `${(v * 100).toFixed(1)}%`);
const day = (ts) => (ts ? new Date(ts).toISOString().slice(0, 16).replace('T', ' ') : '·');

export function header(strategyIds) {
  const L = ['> **실제 주문은 내지 않습니다.** 모든 숫자는 페이퍼(가상) 장부다. API 키·서명·주문 경로 없음.', ''];
  for (const id of strategyIds) {
    const s = STRATEGIES[id];
    L.push(`- **${s.title.ko}** (${s.version})`, `  - 출처: ${s.source.ko}`, `  - 임계값 선택: ${s.threshold_choice.ko}`, `  - 입력: ${s.inputs.join(', ')}`);
  }
  const dep = independence(strategyIds);
  L.push(`- 신호 독립성: ${dep.length ? dep.map((d) => `${d.a}·${d.b} 같은 지표 공유 (${d.shared.join(', ')}) → 분산 아님`).join('; ') : strategyIds.length > 1 ? '공유 입력 없음' : '전략 1개 (한 거래소 신호를 모든 거래소 봇이 공유하므로 거래소 봇끼리도 독립 아님)'}`);
  return L.join('\n');
}

// rows: runBot results. forward: { [botId]: { realized_bp } } from the forward ledger, optional.
export function render({ title, rows, forward = {}, engine = null, stale = null }) {
  const live = rows.filter((r) => !r.skipped);
  const ranked = rankBots(live);
  const mt = multiTest(live.map((r) => r.stats.all.t));
  const strategyIds = [...new Set(live.map((r) => r.strategy))];
  const L = [`# ${title}`, '', header(strategyIds), ''];
  if (engine) L.push(`엔진 시작 ${day(engine.started_at)} UTC · 리플레이 구간 = 장부 시작 이전 저장 데이터, 실시간 구간 = 엔진 시작 이후 (봇별 시작 시각은 표).`, '');
  if (stale) L.push(`거래소 호가 상태: ${Object.entries(stale).map(([v, s]) => `${v} ${s.state}${s.age_s != null ? ` (${s.age_s}s)` : ''}`).join(' · ')}`, '');
  L.push('## 순위 (일 t값 순, 승률 순위 아님)', '',
    '| 봇 | 기간 | 건수 | 순손익 | 단순 보유 | 일 t | 학습 t | 검증 t | 상위3일 제외 | 상위3일 비중 | 최대낙폭 | 합격 |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
  for (const r of ranked) {
    const d = r.decomposition, s = r.stats;
    const pc = passCheck({ stats: s, mdd: d.max_drawdown, realizedBp: forward[r.id]?.realized_bp ?? null, predictedBp: r.trades?.length ? r.trades.reduce((a, t) => a + t.net_bp, 0) / r.trades.length : null });
    r.pass = pc;
    L.push(`| ${r.venue} ${r.coin} | ${day(r.ledger_started_at).slice(0, 10)} ~ ${day(r.ledger_ended_at).slice(0, 10)} | ${d.trades} | ${usd(d.realized_net_usd)} | ${usd(r.hold.usd)} | ${f(s.all.t)} | ${f(s.is.t)} | ${f(s.oos.t)} | ${usd(s.top3.ex_top)} | ${s.top3.top_share == null ? '·' : pct(s.top3.top_share)} | ${pct(d.max_drawdown)} | ${pc.pass ? '후보' : pc.checks.filter((c) => !c.ok).map((c) => c.k).join(', ')} |`);
  }
  L.push('', `다중 검정: 봇 ${mt.bots}개 중 일 t ≥ 2 는 ${mt.t_ge_2}개, 우연 기대치 ${mt.expected_by_chance}개. ${mt.above_chance ? '우연보다 많다 (그래도 개별 확인 필요).' : '우연 범위 안이다.'}`, '');
  L.push('## 손익 분해 (USD, 봇 시작 10,000)', '',
    '| 봇 | 가격(중간가) | 슬리피지 | 수수료 | 펀딩 | 실현 순 | 미실현 | 롱 건·순 | 숏 건·순 | 평균 익절 bp | 평균 손절 bp | MAE 평균 bp | MFE 평균 bp | 최악 MAE bp |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const r of ranked) {
    const d = r.decomposition;
    L.push(`| ${r.venue} ${r.coin} | ${usd(d.realized_price_usd)} | ${usd(d.slippage_usd)} | ${usd(d.fee_usd)} | ${usd(d.funding_usd)} | ${usd(d.realized_net_usd)} | ${usd(d.unrealized_usd)} | ${d.long.n}·${usd(d.long.net_usd)} | ${d.short.n}·${usd(d.short.net_usd)} | ${f(d.all.avg_win_bp, 1)} | ${f(d.all.avg_loss_bp, 1)} | ${f(d.mae_bp_avg, 1)} | ${f(d.mfe_bp_avg, 1)} | ${f(d.mae_bp_worst, 0)} |`);
  }
  L.push('', `승률은 참고로만: ${ranked.map((r) => `${r.venue} ${r.coin} ${pct(r.decomposition.all.hit)}`).join(' · ')}`, '');
  L.push('## 합격 기준 (전부 충족해야 실전 후보)', '',
    `학습 일 t ≥ ${PASS_RULE.is_t} · 검증 일 t ≥ ${PASS_RULE.oos_t} (시간순 ${PASS_RULE.split * 100}/${100 - PASS_RULE.split * 100}) · 상위 3일 제외 플러스 · 실현/예측 ≥ ${PASS_RULE.realized_over_predicted} (실시간 페이퍼 거래당 / 리플레이 거래당) · 최대낙폭 ≥ ${pct(PASS_RULE.max_drawdown)}.`, '');
  L.push('## 비용 가정', '', '| 거래소 | 테이커 bp | 메이커 bp | 펀딩 주기 h | 스프레드 절반 bp | 최우선 명목 | 지연 bp | 근거 |', '| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
  const seen = new Set();
  for (const r of live) { const k = `${r.venue}|${r.coin}`; if (seen.has(k)) continue; seen.add(k); const c = r.cost; L.push(`| ${r.venue} ${r.coin} | ${c.taker_bp} | ${c.maker_bp} | ${c.funding_h} | ${c.half_spread_bp} | ${usd(c.top_usd)} | ${c.latency_bp} | ${c.spread_basis} |`); }
  const sk = rows.filter((r) => r.skipped);
  if (sk.length) L.push('', `빠진 봇: ${sk.map((r) => `${r.venue} ${r.coin} (${r.skipped})`).join(' · ')}`);
  return L.join('\n') + '\n';
}
