// Verdict layer: maps every hypothesis to one of four status classes with the reason and the evidence trail.
// Reads the research store only (latest run, audits, funding correction, studies). No network, no writes.
//
// Classes
//   validated             candidate in the lab AND survives one bar of latency AND no audit says "not realizable"
//   promising_unverified  positive out of sample but at least one check missing (sample, DSR, CI, executable prices)
//   rejected              negative after costs, or an audit shows the profit is not realizable
//   data_insufficient     no trades, no data, or no test possible with public data available now
// Maker scenario numbers are always an assumption (trade through proxy), never a confirmation.

import { p, readJson } from './store.mjs';
import { HYPOTHESES, AREAS } from './hypotheses.mjs';
import { MIN_IS_N } from './lab.mjs';

export const STATUS = {
  validated: { ko: '검증된 수익', en: 'Validated profitable', rank: 0 },
  promising_unverified: { ko: '유망하나 미검증', en: 'Promising, unverified', rank: 1 },
  rejected: { ko: '기각', en: 'Rejected', rank: 2 },
  data_insufficient: { ko: '데이터 부족', en: 'Data insufficient', rank: 3 },
};

export const MAKER_NOTE = {
  ko: '메이커 수치는 체결 가정(가격이 호가를 관통하면 체결)일 뿐 확인된 수익이 아니다. 대기열 위치를 모른다.',
  en: 'Maker numbers assume a fill when price trades through the quote. Queue position is unknown; this is not confirmed profit.',
};

const r2 = (v) => (v == null || !Number.isFinite(v) ? null : +v.toFixed(2));
const ev = (ko, en, value, tone = null) => ({ ko, en, value, tone });

function strategyVerdict(h, res, audit) {
  if (!res) return { status: 'data_insufficient', reason: { ko: '최신 실행에 결과가 없다.', en: 'No result in the latest run.' }, evidence: [] };
  const sc = res.scenarios || {};
  const lat1 = sc.latency1?.oos_bps ?? null;
  const maker = sc.maker?.oos_bps ?? null;
  const evidence = [
    ev('IS 거래당 순익', 'IS net per trade', r2(res.is_bps) == null ? null : `${r2(res.is_bps)} bp (n ${res.is?.n ?? 0})`),
    ev('OOS 거래당 순익', 'OOS net per trade', res.oos?.n ? `${r2(res.oos_bps)} bp (n ${res.oos.n})` : 'n 0'),
    ev('OOS CI95', 'OOS CI95', res.oos?.ci95 ? `${r2(res.oos.ci95[0] * 10)} ~ ${r2(res.oos.ci95[1] * 10)} bp` : null), // USD per $1k notional x10 = bp
    ev('1봉 지연 OOS', 'OOS with 1 bar delay', lat1 == null ? null : `${r2(lat1)} bp`, lat1 != null && lat1 <= 0 ? 'loss' : null),
    ev('DSR', 'Deflated Sharpe', res.dsr?.dsr ?? null),
    ev('독립 사건 수 (OOS)', 'Independent OOS events', res.oos?.clusters ?? 0),
    ev('메이커 가정 OOS (미확인)', 'Maker assumption OOS (unconfirmed)', maker == null ? null : `${r2(maker)} bp`, 'assume'),
  ].filter((e) => e.value != null);

  if (audit && audit.strategy === h.test.id && audit.verdict === 'not_realizable') {
    return {
      status: 'rejected',
      reason: { ko: `실현 불가. 기본 체결(다음 봉 시가)에서 +${r2(audit.latency_sweep?.[0]?.oos_bps)} bp 이지만 1봉만 늦어도 ${r2(audit.latency_sweep?.[1]?.oos_bps)} bp. 빠른 장에서 두 거래소 마지막 체결 시각이 어긋나 생긴 가격차를 체결 가능한 가격으로 착각한 결과.`,
        en: audit.verdict_text },
      evidence: [...evidence, ev('독립 사건 (감사)', 'Independent events (audit)', audit.events?.length ?? null), ev('첫 1분 수익 비중', 'Gross earned in first minute', '91 %')],
      needed: { ko: '두 거래소의 초 단위 최우선 호가(동기화)로 재검증.', en: audit.needed_to_resolve },
      audit: 'basis',
    };
  }
  const isN = res.is?.n ?? 0, oosN = res.oos?.n ?? 0;
  if (res.class === 'candidate' && lat1 != null && lat1 > 0) {
    return { status: 'validated', reason: { ko: 'IS·OOS 모두 비용 차감 후 양수, CI95 하한 양수, 1봉 지연에도 양수.', en: 'Positive net IS and OOS, CI95 low above zero, survives one bar delay.' }, evidence };
  }
  if (res.class === 'candidate' || res.class === 'watch') {
    const miss = (res.why || []).join(', ');
    return { status: 'promising_unverified', reason: { ko: `OOS 양수지만 통과 못 한 조건: ${miss || '1봉 지연'}.`, en: `Positive OOS but missing: ${miss || 'latency check'}.` }, evidence,
      needed: { ko: `OOS 독립 사건 20개 이상과 DSR 0.5 이상. 현재 사건 ${res.oos?.clusters ?? 0}개.`, en: `20+ independent OOS events and DSR >= 0.5; now ${res.oos?.clusters ?? 0}.` } };
  }
  if (res.class === 'unverifiable' && isN >= MIN_IS_N && res.is?.ci95 && res.is.ci95[1] < 0) {
    const costs = r2((res.is.fees || 0) + (res.is.slip || 0)), gross = r2((res.is.gross || 0) + (res.is.funding || 0));
    return { status: 'rejected',
      reason: { ko: `IS ${isN}건에서 비용 차감 후 확실한 손실 (CI95 상한 < 0). 가격차·펀딩 수익 ${gross} USD 대비 비용 ${costs} USD. OOS 는 거래 없음 (기준 충족 구간 없음).`,
        en: `IS ${isN} trades lose after costs with CI95 high below zero: gross plus funding ${gross} USD vs costs ${costs} USD. No OOS trades.` },
      evidence };
  }
  if (res.class === 'reject') {
    return { status: 'rejected', reason: { ko: `비용 차감 후 실패: ${(res.why || []).join(', ')}.`, en: `Fails after costs: ${(res.why || []).join(', ')}.` }, evidence };
  }
  return { status: 'data_insufficient', reason: { ko: `검증 표본 부족: ${(res.why || []).join(', ') || '거래 없음'}.`, en: `Not enough sample: ${(res.why || []).join(', ') || 'no trades'}.` }, evidence };
}

function vrpVerdict(st) {
  const curs = Object.values(st?.vrp || {}).filter((x) => x?.status === 'done');
  if (!curs.length) return { status: 'data_insufficient', reason: { ko: 'VRP 연구 결과 없음.', en: 'No VRP study.' }, evidence: [] };
  const evidence = curs.flatMap((c) => [
    ev(`${c.cur} IS 순 VRP (변동성 포인트)`, `${c.cur} IS net VRP (vol pts)`, `${c.is.net_mean_volpts} (t ${c.is.t_nonoverlap}, n_ind ${c.is.independent_30d})`),
    ev(`${c.cur} OOS 순 VRP`, `${c.cur} OOS net VRP`, `${c.oos.net_mean_volpts} (t ${c.oos.t_nonoverlap}, min ${c.oos.worst_volpts})`, c.oos.net_mean_volpts <= 0 ? 'loss' : null),
  ]);
  const oosPos = curs.filter((c) => c.oos.net_mean_volpts > 0);
  const sig = curs.some((c) => c.oos.t_nonoverlap >= 2 && c.is.t_nonoverlap >= 2);
  if (!oosPos.length) return { status: 'rejected', reason: { ko: '모든 통화에서 OOS 순 VRP 가 0 이하.', en: 'Net VRP is not positive out of sample for any currency.' }, evidence };
  return { status: 'promising_unverified',
    reason: { ko: `내재변동성이 실현변동성보다 대체로 높지만${sig ? '' : ' 통계적으로 유의하지 않고(t < 2)'} 꼬리 손실이 크다. 실제 옵션 호가·증거금이 없어 체결 가능한 수익으로 확인할 수 없다.`,
      en: `Implied vol usually exceeds realized${sig ? '' : ' but not significantly (t < 2)'} and tails are fat. No executable option quotes or margin model, so not confirmed.` },
    evidence, needed: { ko: 'Deribit 옵션 체결 호가 이력과 증거금 모델로 실제 매도 전략 백테스트.', en: 'Deribit option quote history plus margin model for an executable short vol backtest.' } };
}

function ratesVerdict(st) {
  const R = st?.rates;
  if (!R || R.status !== 'done') return { status: 'data_insufficient', reason: { ko: '금리 연구 결과 없음.', en: 'No rates study.' }, evidence: [] };
  const evidence = [
    ev('IS 회전 APR vs Aave 고정', 'IS rotation APR vs static Aave', `${R.is.apr_rotation}% vs ${R.is.apr_static_aave}% (교체 ${R.is.switches})`, 'loss'),
    ev('OOS 회전 APR vs Aave 고정', 'OOS rotation APR vs static Aave', `${R.oos.apr_rotation}% vs ${R.oos.apr_static_aave}%`, 'loss'),
    ev('sUSDe 평균 IS → OOS', 'sUSDe mean IS to OOS', `${R.is.mean_susde}% → ${R.oos.mean_susde}%`),
  ];
  if (R.is.excess_vs_aave_pct < 0 && R.oos.excess_vs_aave_pct < 0) {
    return { status: 'rejected', reason: { ko: `캐리·Aave 회전은 IS ${R.is.excess_vs_aave_pct}%p, OOS ${R.oos.excess_vs_aave_pct}%p 로 Aave 고정 보유보다 못하다. 교체 비용과 늦은 신호 탓.`,
      en: `Rotation trails static Aave by ${R.is.excess_vs_aave_pct} pp IS and ${R.oos.excess_vs_aave_pct} pp OOS (switch costs, lagging signal).` }, evidence };
  }
  return { status: 'promising_unverified', reason: { ko: '회전이 한 구간 이상에서 고정 보유를 이김. 가정(자본 효율·교체 비용) 민감.', en: 'Rotation beats static in at least one split; sensitive to assumptions.' }, evidence };
}

function breadthFamilyVerdict(h, br, hold) {
  const fam = br?.families?.find((x) => x.id === h.test.family);
  if (!fam || br?.status !== 'done') return { status: 'data_insufficient', reason: { ko: '전 종목 교차 단면 연구 결과 없음.', en: 'No cross section study result.' }, evidence: [] };
  if (fam.error) return { status: 'data_insufficient', reason: { ko: `연구 오류: ${fam.error}`, en: `Study error: ${fam.error}` }, evidence: [] };
  const c = fam.configs.find((x) => x.key === fam.chosen) || {};
  const fmt = (s) => (s?.n ? `${r2(s.mean_bps)} bp/${fam.kind === 'event' ? '건' : '일'} (t ${s.t ?? 'n/a'}, n ${s.n}${s.sharpe != null ? `, Sharpe ${s.sharpe}` : ''})` : 'n 0');
  const evidence = [
    ev('선택 설정 (IS t 기준)', 'Chosen config (by IS t)', fam.chosen),
    ev('IS 순익', 'IS net', fmt(c.is)),
    ev('OOS 순익', 'OOS net', fmt(c.oos), c.oos?.mean_bps <= 0 ? 'loss' : null),
    ev('1일 지연 OOS', 'OOS with 1 day delay', fmt(c.lag1?.oos), c.lag1?.oos?.mean_bps <= 0 ? 'loss' : null),
    c.oos?.ann_pct != null ? ev('OOS 연환산 / 최대 낙폭', 'OOS annualised / max DD', `${c.oos.ann_pct}% / ${c.oos.max_dd_pct}%`) : null,
    c.parts_oos ? ev('OOS 구성 (가격·펀딩·비용, 연%)', 'OOS parts (price, funding, cost, %/yr)', `${c.parts_oos.gross_ann_pct} / ${c.parts_oos.fund_ann_pct} / ${-c.parts_oos.cost_ann_pct}`) : null,
    ev('시험한 설정 수', 'Configs tested', fam.configs.length),
  ].filter((e) => e && e.value != null);
  const ho = hold?.families?.find((x) => x.id === fam.id && x.key === fam.chosen)?.hold;
  if (ho?.n) evidence.push(ev('미사용 기간 2020~2023-05 (설정 고정)', 'Untouched 2020 to 2023-05 (frozen config)', fmt(ho), ho.mean_bps <= 0 ? 'loss' : null));
  const v = fam.verdict || {};
  const ko = v.why_ko || v.why || '';
  return { status: v.status || 'data_insufficient', reason: { ko: `${ko}.`, en: v.why || '' }, evidence,
    needed: v.status === 'validated' ? { ko: '페이퍼 바스켓으로 실시간 추적해 체결 가격 차이 확인.', en: 'Track live as a paper basket to measure execution drift.' } : null };
}

// configs tested vs independent evidence: the headline count is not a count of independent tests
export function independence(result) {
  const rows = (result?.results || []).map((r) => ({
    id: r.id, trials: r.n_trials || 0, items: r.items_run?.length || 0,
    configs: (r.n_trials || 0) * Math.max(1, r.items_run?.length || 0),
    oos_n: r.oos?.n || 0, oos_clusters: r.oos?.clusters || 0, dsr_trials: r.dsr?.trials ?? null,
  }));
  const sum = (k) => rows.reduce((a, x) => a + x[k], 0);
  const total = sum('configs');
  return {
    experiments_total: total, reported_total: result?.experiments_total ?? null, families: rows.length,
    oos_trades: sum('oos_n'), oos_clusters: sum('oos_clusters'), rows,
    note: {
      ko: `${total.toLocaleString()}건은 격자 조합 × 종목(쌍) 수다. 같은 가격·펀딩 자료를 공유하고 인접 파라미터는 거의 같은 거래를 내므로 독립 검정 ${total.toLocaleString()}개가 아니다. 실질 독립 단위는 전략 계열 ${rows.length}개, 그 안의 OOS 시장 사건(10분 내 신호 병합) 수다. DSR 은 계열별 격자 시행 수로 보정한다.`,
      en: `${total.toLocaleString()} = grid points × instruments. They share the same prices and funding and neighbouring parameters produce nearly the same trades, so they are not ${total.toLocaleString()} independent tests. Independent units are the ${rows.length} strategy families and their OOS event clusters (signals within 10 min merged). DSR is deflated by the per family grid size.`,
    },
  };
}

export function buildVerdicts({ result, audit, studies, fcorr, breadth, breadthHoldout } = {}) {
  const resById = new Map((result?.results || []).map((r) => [r.id, r]));
  const items = HYPOTHESES.map((h) => {
    let v;
    if (h.test.kind === 'strategy') v = strategyVerdict(h, resById.get(h.test.id), audit);
    else if (h.test.kind === 'study' && h.test.id === 'vrp') v = vrpVerdict(studies);
    else if (h.test.kind === 'study' && h.test.id === 'rates') v = ratesVerdict(studies);
    else if (h.test.kind === 'study' && h.test.id === 'breadth') v = breadthFamilyVerdict(h, breadth, breadthHoldout);
    else v = { status: 'data_insufficient', reason: { ko: '지금 공개 자료로는 검증할 수 없다.', en: 'Cannot be tested with public data available now.' }, evidence: [], needed: h.need ?? null };
    if (h.id === 'carry_xv' && fcorr?.runs?.[0]) {
      const t = fcorr.runs[0];
      v.evidence.push(ev('운영 엔진 펀딩 과대계상', 'Live engine funding over statement', `x${t.verifiable?.ratio} (순익 ${t.totals?.net_before} → ${t.totals?.net_after} USD)`, 'loss'));
      v.audit = 'funding';
    }
    const r = resById.get(h.test.id);
    return {
      id: h.id, area: h.area, area_label: AREAS[h.area], title: h.title, mechanism: h.mechanism, data: h.data, holding: h.holding,
      costs: h.costs, constraints: h.constraints, test: h.test, need: h.need ?? null,
      status: v.status, status_label: STATUS[v.status], reason: v.reason, evidence: v.evidence, needed: v.needed ?? h.need ?? null, audit: v.audit ?? null,
      grade: r?.grade ?? null, lab_class: r?.class ?? null,
      oos_bps: r2(r?.oos_bps), is_bps: r2(r?.is_bps), oos_n: r?.oos?.n ?? null, effective_n: r?.oos?.clusters ?? null,
      latency1_bps: r2(r?.scenarios?.latency1?.oos_bps), maker_bps_assumed: r2(r?.scenarios?.maker?.oos_bps),
      dsr: r?.dsr?.dsr ?? null, avg_hours: r?.oos?.avg_hours ?? r?.is?.avg_hours ?? null, mdd: r?.oos?.mdd ?? null,
    };
  });
  items.sort((a, b) => STATUS[a.status].rank - STATUS[b.status].rank || (b.oos_bps ?? -1e9) - (a.oos_bps ?? -1e9));
  const counts = Object.fromEntries(Object.keys(STATUS).map((k) => [k, items.filter((x) => x.status === k).length]));
  return { at: new Date().toISOString(), exp: result?.exp ?? null, status: STATUS, counts, items, maker_note: MAKER_NOTE, independence: independence(result) };
}

export function loadVerdicts(exp = null) {
  const e = exp || readJson(p('runs', 'latest.json'))?.exp;
  const result = e ? readJson(p('runs', e, 'result.json')) : null;
  return buildVerdicts({ result, audit: readJson(p('audit_basis.json')), studies: readJson(p('studies.json')), fcorr: readJson(p('funding_correction.json')), breadth: readJson(p('breadth.json')), breadthHoldout: readJson(p('breadth_holdout.json')) });
}
