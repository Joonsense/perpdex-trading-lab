#!/usr/bin/env node
// fcarb 페이퍼 실적 해부 (F02, 2026-12-02). 읽기 전용: trades.jsonl 을 읽어 손익을 총괴리·수수료·펀딩·지연·기대 대비 부족분으로
// 나누고 거래소·종목·시간대·보유시간별 표와 "수수료만 바꾸면 이기는가" 재계산을 Markdown 으로 낸다. 엔진·장부는 건드리지 않는다.
// 사용: node scripts/fcarb/anatomy.mjs [--trades <path>] [--out <md>]
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { homedir } from 'node:os';
import { FEES, P } from '../../lib/fcarb/config.mjs';
import { pickMaker } from '../../lib/fcarb/edge.mjs';

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const N = P.notional_usd;

// 다리별 수수료 이벤트: 실제 엔진 규칙 재현. TT = 전부 테이커. MT = 메이커 거래소 진입은 메이커,
// revert/target 청산은 메이커 거래소가 메이커로 나가고 나머지(stop·max_hold·*_taker·orphan)는 테이커.
export function legEvents(t) {
  const ev = [];
  const makerExit = t.mode === 'MT' && (t.reason === 'revert' || t.reason === 'target');
  for (const side of ['L', 'S']) {
    const venue = t[side];
    const inPx = t.px[`${side}_in`], outPx = t.px[`${side}_out`];
    if (inPx == null) continue;
    const isMakerVenue = t.mode === 'MT' && t.maker === venue;
    ev.push({ venue, phase: 'in', kind: isMakerVenue ? 'maker' : 'taker', px: inPx, ref: inPx });
    if (outPx != null) ev.push({ venue, phase: 'out', kind: isMakerVenue && makerExit ? 'maker' : 'taker', px: outPx, ref: inPx });
  }
  return ev;
}

// 시나리오별 수수료(USD). qty = N / 진입가 이므로 다리 명목 = N * px / 진입가.
export function feeUsd(t, scen) {
  let s = 0;
  const mk = pickMaker(t.L, t.S);
  for (const e of legEvents(t)) {
    const f = FEES[e.venue] || { taker: 5, maker: 2 };
    let kind = e.kind;
    if (scen === 'one_maker') kind = e.venue === mk ? 'maker' : 'taker';
    else if (scen === 'both_maker') kind = 'maker';
    let bp = f[kind];
    if (scen === 'vip30') bp *= 0.7;
    else if (scen === 'vip50') bp *= 0.5;
    else if (scen === 'zero') bp = 0;
    s += (N * e.px / e.ref) * bp / 1e4;
  }
  return s;
}

const SCENS = [
  ['base', '기본 (기록 규칙 재계산)'],
  ['vip30', '전 다리 수수료 −30% (VIP 1~2등급 상당, 가정)'],
  ['vip50', '전 다리 수수료 −50% (상위 VIP 상당, 가정)'],
  ['one_maker', '한쪽 메이커 (pickMaker 거래소 진입·청산 모두 메이커, 미체결 위험 0 = 상한)'],
  ['both_maker', '양쪽 메이커 (4다리 메이커, 미체결 위험 0 = 상한)'],
  ['zero', '수수료 0 (총괴리 + 펀딩만)'],
];

function agg(rows) {
  const n = rows.length;
  const sum = (f) => rows.reduce((a, r) => a + f(r), 0);
  return {
    n, net: sum((r) => r.pnl_usd), gross: sum((r) => r.gross_usd), fee: sum((r) => r.fee_usd), fund: sum((r) => r.fund_usd),
    win: n ? rows.filter((r) => r.pnl_usd > 0).length / n : 0,
    grossWin: n ? rows.filter((r) => r.gross_usd + r.fund_usd > 0).length / n : 0,
    oneMaker: sum((r) => r.gross_usd + r.fund_usd - feeUsd(r, 'one_maker')),
    bothMaker: sum((r) => r.gross_usd + r.fund_usd - feeUsd(r, 'both_maker')),
  };
}
const f2 = (x) => (x >= 0 ? '' : '−') + Math.abs(x).toFixed(2);
const pct = (x) => (x * 100).toFixed(1) + '%';
function table(title, groups, { min = 1, limit = 0, sort = 'net' } = {}) {
  let rows = [...groups.entries()].map(([k, v]) => [k, agg(v)]).filter(([, a]) => a.n >= min);
  if (sort === 'net') rows.sort((a, b) => a[1].net - b[1].net); else if (sort === 'key') rows.sort((a, b) => String(a[0]).localeCompare(String(b[0]), 'en', { numeric: true }));
  const total = rows.length;
  if (limit) rows = rows.slice(0, limit);
  const out = [`### ${title}${limit && total > limit ? ` (손실 큰 순 ${limit}/${total})` : ''}`, '',
    '| 구분 | 건수 | 순손익 $ | 총괴리 $ | 수수료 $ | 펀딩 $ | 승률 | 총괴리 양수율 | 한쪽 메이커 $ | 양쪽 메이커 $ |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |'];
  for (const [k, a] of rows) out.push(`| ${k} | ${a.n} | ${f2(a.net)} | ${f2(a.gross)} | ${f2(a.fee)} | ${f2(a.fund)} | ${pct(a.win)} | ${pct(a.grossWin)} | ${f2(a.oneMaker)} | ${f2(a.bothMaker)} |`);
  return out.join('\n') + '\n';
}
const groupBy = (rows, f) => { const m = new Map(); for (const r of rows) { const k = f(r); if (!m.has(k)) m.set(k, []); m.get(k).push(r); } return m; };
const q = (arr, p) => { if (!arr.length) return NaN; const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };

export function analyze(trades, src) {
  const lines = [];
  const all = agg(trades);
  const t0 = Math.min(...trades.map((t) => t.t_open)), t1 = Math.max(...trades.map((t) => t.t_close));
  const iso = (ms) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
  const recFee = all.fee, reFee = trades.reduce((a, t) => a + feeUsd(t, 'base'), 0);
  lines.push(`# fcarb 실적 해부 (F02, 생성 ${iso(Date.now())} UTC)`, '',
    `원천: \`${src}\` (읽기 전용), ${trades.length}건, ${iso(t0)} ~ ${iso(t1)} UTC. 다리당 명목 $${N}. 생성: \`node scripts/fcarb/anatomy.mjs\`.`, '',
    '## 1. 결론', '');
  const fund = all.fund, gross = all.gross;
  const legsTotal = trades.reduce((a, t) => a + legEvents(t).length, 0);
  const beBp = ((gross + fund) / (legsTotal * N)) * 1e4;
  lines.push(`- 순손익 $${f2(all.net)} = 총괴리 $${f2(gross)} + 펀딩 $${f2(fund)} − 수수료 $${recFee.toFixed(2)}. 손실의 ${pct(recFee / -all.net)} 가 수수료 크기와 같다.`,
    `- 총괴리 자체가 음수라 **수수료를 0 으로 만들어도 이기지 않는다** (수수료 0 시 $${f2(gross + fund)}). 손익분기 다리당 수수료 = ${beBp.toFixed(2)}bp (음수 = 불가능).`,
    `- 원인은 orphan 이다: 양다리 거래만 보면 총괴리 $${f2(agg(trades.filter((t) => t.reason !== 'orphan')).gross)} 로 양수이고, orphan ${trades.filter((t) => t.reason === 'orphan').length}건이 총괴리 $${f2(agg(trades.filter((t) => t.reason === 'orphan')).gross)} 를 깎는다. 다만 양다리 거래도 양쪽 메이커 상한(미체결 위험 0)에서조차 음수라, 수수료 등급·메이커 전환만으로는 이기지 않는다.`,
    `- |z| 가 클수록 나쁘다 (6 이상 ${trades.filter((t) => Math.abs(t.entry?.z ?? 0) >= 6).length}건·순 $${f2(agg(trades.filter((t) => Math.abs(t.entry?.z ?? 0) >= 6)).net)}, 승률 최저). 큰 괴리는 수렴 기회보다 호가 오류·급변 신호일 가능성 → z 상한 하향도 F04 시험 대상.`,
    '- the arb autopilot reports 에 T323·fcarb 해부 보고서는 없음 (fee_groups_20261202 는 CEX 수수료 그룹 표류 점검이라 무관). 대조 대상 없이 새로 집계.',
    `- 수수료 재계산 검산: 기록 $${recFee.toFixed(2)} vs 규칙 재계산 $${reFee.toFixed(2)} (오차 ${pct(Math.abs(reFee - recFee) / recFee)}).`, '');

  // 2. 수수료 시나리오
  lines.push('## 2. 수수료만 바꾸면 이기는가 (같은 거래 집합 재계산)', '',
    '주의: 수수료가 바뀌면 진입 문턱(evTT·makerQuote)도 바뀌어 거래 집합이 달라진다. 아래는 **같은 거래**에 수수료만 바꾼 값이고, 메이커 시나리오는 미체결·역선택 비용을 0 으로 둔 상한이다.', '',
    '| 시나리오 | 수수료 $ | 순손익 $ | 승률 | TT 순손익 $ | MT 순손익 $ | 비오펀 순손익 $ |', '| --- | --- | --- | --- | --- | --- | --- |');
  for (const [k, label] of SCENS) {
    const net = (r) => r.gross_usd + r.fund_usd - feeUsd(r, k);
    const s = (rs) => rs.reduce((a, r) => a + net(r), 0);
    const fee = trades.reduce((a, r) => a + feeUsd(r, k), 0);
    lines.push(`| ${label} | ${fee.toFixed(2)} | ${f2(s(trades))} | ${pct(trades.filter((r) => net(r) > 0).length / trades.length)} | ${f2(s(trades.filter((r) => r.mode === 'TT')))} | ${f2(s(trades.filter((r) => r.mode === 'MT')))} | ${f2(s(trades.filter((r) => r.reason !== 'orphan')))} |`);
  }
  lines.push('');

  // 3. 손익 구성요소
  const orph = trades.filter((t) => t.reason === 'orphan'), non = trades.filter((t) => t.reason !== 'orphan');
  const ao = agg(orph), an = agg(non);
  const lat = trades.map((t) => t.t_open - t.t_decide);
  const shortfall = non.map((t) => (t.pnl_usd / N) * 1e4 - (t.entry?.ev ?? 0));
  const grossBpNon = non.map((t) => (t.gross_usd / N) * 1e4);
  lines.push('## 3. 손익 구성요소', '',
    '| 요소 | 값 | 설명 |', '| --- | --- | --- |',
    `| 총괴리 (양다리 거래) | $${f2(an.gross)} (${an.n}건, 중앙 ${q(grossBpNon, 0.5).toFixed(2)}bp) | 괴리 수렴으로 번 가격 손익 |`,
    `| 총괴리 (orphan) | $${f2(ao.gross)} (${ao.n}건) | 한쪽만 체결돼 즉시 되돌린 다리의 가격 손익 |`,
    `| 수수료 (양다리) | $${an.fee.toFixed(2)} | |`,
    `| 수수료 (orphan) | $${ao.fee.toFixed(2)} | 헤지 실패 비용, 기대값 0 인 거래에 낸 수수료 |`,
    `| 펀딩 | $${f2(all.fund)} | 보유 짧아 무시할 수준 |`,
    `| 지연 (결정→첫 체결) | 중앙 ${q(lat, 0.5)}ms, p90 ${q(lat, 0.9)}ms | 표본 시간 대비 손익은 4절 |`,
    `| 기대 대비 부족분 (실현 bp − 진입 ev bp, 양다리) | 중앙 ${q(shortfall, 0.5).toFixed(2)}bp, 평균 ${(shortfall.reduce((a, b) => a + b, 0) / shortfall.length).toFixed(2)}bp | 슬리피지·지연·모델 오차의 합. 원시 호가가 없어 슬리피지 단독 분리는 불가 (F03 호가 녹화 필요) |`,
    '');

  // 4. 세부 표
  const holdB = (h) => (h <= 1 ? '1) 0~1초' : h <= 10 ? '2) 2~10초' : h <= 60 ? '3) 11~60초' : h <= 600 ? '4) 1~10분' : h <= 3600 ? '5) 10~60분' : '6) 1시간+');
  const latB = (ms) => (ms <= 400 ? '1) ≤400ms' : ms <= 800 ? '2) 401~800ms' : ms <= 1500 ? '3) 801~1500ms' : '4) 1.5초+');
  const zB = (z) => { const a = Math.abs(z ?? 0); return a < 3 ? '2~3' : a < 4 ? '3~4' : a < 6 ? '4~6' : a < 9 ? '6~9' : '9~12'; };
  lines.push('## 4. 세부 표', '',
    '"한쪽 메이커·양쪽 메이커" 열은 2절과 같은 상한 재계산이다.', '',
    table('모드', groupBy(trades, (t) => t.mode)),
    table('청산 사유', groupBy(trades, (t) => `${t.mode} ${t.reason}`)),
    table('거래소 쌍 (L / S)', groupBy(trades, (t) => `${t.L} / ${t.S}`), { min: 5 }),
    table('종목 (5건 이상)', groupBy(trades, (t) => t.coin), { min: 5, limit: 15 }),
    table('자산 종류', groupBy(trades, (t) => t.cls)),
    table('시간대 (UTC 진입 시각)', groupBy(trades, (t) => String(new Date(t.t_open).getUTCHours()).padStart(2, '0') + '시'), { sort: 'key' }),
    table('보유시간', groupBy(trades, (t) => holdB(t.hold_s)), { sort: 'key' }),
    table('지연 (결정→첫 체결)', groupBy(trades, (t) => latB(t.t_open - t.t_decide)), { sort: 'key' }),
    table('진입 |z|', groupBy(trades, (t) => zB(t.entry?.z)), { sort: 'key' }));

  // 5. 양수 칸
  const cells = [...groupBy(non, (t) => `${t.mode} ${t.L}/${t.S} ${t.coin}`).entries()].map(([k, v]) => [k, agg(v)]).filter(([, a]) => a.n >= 10);
  const pos = cells.filter(([, a]) => a.gross + a.fund > a.fee).sort((a, b) => b[1].net - a[1].net);
  lines.push('## 5. 수수료 넘는 칸 (양다리, 10건 이상, 모드·쌍·종목)', '',
    pos.length ? pos.map(([k, a]) => `- ${k}: ${a.n}건 순 $${f2(a.net)} (총괴리 $${f2(a.gross)})`).join('\n') : `- 없음 (10건 이상 칸 ${cells.length}개 전부 수수료 못 넘음)`, '');
  const posOne = cells.filter(([, a]) => a.oneMaker > 0).sort((a, b) => b[1].oneMaker - a[1].oneMaker).slice(0, 10);
  lines.push('한쪽 메이커 상한에서 양수가 되는 칸 (상위 10):', '',
    posOne.length ? posOne.map(([k, a]) => `- ${k}: ${a.n}건 한쪽 메이커 $${f2(a.oneMaker)}, 기본 $${f2(a.net)}`).join('\n') : '- 없음', '');

  // 6. 원인 상위 3·다음 작업
  lines.push('## 6. 원인 상위 3 (F04~F06 입력)', '',
    `1. 수수료 $${recFee.toFixed(2)}: 4다리 테이커 왕복 11~22bp 가 양다리 거래 총괴리 중앙 ${q(grossBpNon, 0.5).toFixed(2)}bp 를 크게 넘는다. → F04 ①(문턱 = 왕복 비용 + 여유)·③(양쪽 메이커).`,
    `2. orphan ${ao.n}건 (${pct(ao.n / trades.length)}), 순 $${f2(ao.net)}: 기대값 0 인 거래에 수수료 $${ao.fee.toFixed(2)}. → 헤지 다리 깊이·지연 확인 후 진입 (F05 깔때기에서 orphan 원인 분리).`,
    `3. 기대 대비 부족: 양다리 거래 실현 bp 가 진입 ev 보다 중앙 ${q(shortfall, 0.5).toFixed(2)}bp 모자라고 총괴리 중앙은 ${q(grossBpNon, 0.5).toFixed(2)}bp 뿐이다. 모델이 수렴 폭을 과대 추정하거나 체결가가 결정 시점보다 나쁘다 → F06 청산 규칙(stop 비중)·z 상한 하향, F03 호가 녹화로 슬리피지 분리.`, '');
  return lines.join('\n');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const src = arg('--trades', `${process.env.FCARB_DIR || homedir() + '/.perpdex-lab/fcopp/arb'}/trades.jsonl`);
  const out = arg('--out', `reports/fc_anatomy_${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.md`);
  const trades = readFileSync(src, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((t) => t.px && t.t_open);
  const md = analyze(trades, src.replace(homedir(), '~'));
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, md);
  console.log(`wrote ${out} (${trades.length} trades)`);
}
