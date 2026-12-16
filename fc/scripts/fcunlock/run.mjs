#!/usr/bin/env node
// Token unlock hypothesis test on past data (paper research only).
//   node scripts/fcunlock/run.mjs            fetch (cached), test, write runs/prevalid-<date>-unlock/summary.json + report.md
//   --refresh                                re-download the emission documents
// Sources (free, keyless): defillama-datasets.llama.fi emissions documents, coins.llama.fi symbol lookup,
// and the cached Binance USDT-M daily klines + funding from the breadth acquisition (delisted included).
import fs from 'node:fs';
import { getJson, pool, stats } from '../../lib/fcresearch/http.mjs';
import { p, readJson, writeJson } from '../../lib/fcresearch/store.mjs';
import { botStats, passCheck, multiTest } from '../../lib/fcgrid/stats.mjs';
import { DAY, UNLOCK, extractEvents, matchPerp, closes, trade, gridConfigs, drawdown, eventStudy, placeboDays, matchedDiff, altIndex, excessVsBasket } from '../../lib/fcunlock/unlock.mjs';

const args = process.argv.slice(2);
const refresh = args.includes('--refresh');
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const RAW = p('raw', 'unlock');
const BREADTH = p('breadth', 'sym');
const date = new Date().toISOString().slice(0, 10);
const OUT = p('runs', `prevalid-${date}-unlock`);

async function docs() {
  fs.mkdirSync(RAW, { recursive: true });
  const listFile = `${RAW}/_list.json`;
  const list = !refresh && fs.existsSync(listFile) ? readJson(listFile) : await getJson('https://defillama-datasets.llama.fi/emissionsProtocolsList');
  writeJson(listFile, list);
  const out = await pool(list, 4, async (name) => {
    const f = `${RAW}/${name}.json`;
    if (!refresh && fs.existsSync(f)) return readJson(f);
    const d = await getJson(`https://defillama-datasets.llama.fi/emissions/${name}`);
    writeJson(f, d);
    return d;
  });
  return out.filter((d) => d && !d.error && d.metadata);
}

async function symbols(tokens) {
  const f = `${RAW}/_symbols.json`;
  const have = (!refresh && readJson(f)) || {};
  const need = tokens.filter((t) => !(t in have));
  for (let i = 0; i < need.length; i += 40) {
    const batch = need.slice(i, i + 40);
    try {
      const r = await getJson(`https://coins.llama.fi/prices/current/${batch.join(',')}`);
      for (const t of batch) have[t] = r.coins?.[t] ? { symbol: r.coins[t].symbol, price: r.coins[t].price } : null;
    } catch (e) { log(`symbol batch failed ${e.message}`); }
  }
  writeJson(f, have);
  return have;
}

function universe() {
  const u = {};
  for (const f of fs.readdirSync(BREADTH)) if (f.endsWith('.json')) { const d = readJson(`${BREADTH}/${f}`); u[d.sym] = d; }
  return u;
}

// token vs alt basket, day clustered like the grid (only unhedged configs matter: the hedge leg cancels)
function basketStats(live, idx, c, dataFrom, dataTo) {
  const xs = live.map((it) => excessVsBasket(it.ev, it.perp, idx, c.E, c.X)).filter(Boolean);
  const st = botStats(xs, { fromTs: dataFrom, toTs: dataTo + DAY });
  return { n: xs.length, mean_bp: xs.length ? xs.reduce((s, x) => s + x.bp, 0) / xs.length : null, is_t: st.is.t, oos_t: st.oos.t, all_t: st.all.t, ex_top3: st.top3.ex_top };
}
const r2 = (x) => (x == null || !Number.isFinite(x) ? null : +x.toFixed(2));
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);

async function main() {
  const t0 = Date.now();
  const ds = await docs();
  log(`emission documents ${ds.length}`);
  const tokens = [...new Set(ds.map((d) => d.metadata.token).filter(Boolean))];
  const sym = await symbols(tokens);
  const uni = universe();
  const now = Date.now();
  const btc = { ...uni.BTCUSDT, closeMap: closes(uni.BTCUSDT.k) };
  const dataFrom = Math.min(...Object.values(uni).map((d) => d.k[0]?.[0] ?? Infinity));
  const dataTo = Math.max(...Object.values(uni).map((d) => d.k.at(-1)?.[0] ?? 0));

  const funnel = { documents: ds.length, with_events: 0, events_all: 0, no_symbol: 0, no_perp: 0, price_reject: 0, matched_tokens: 0, unchecked_tokens: 0, events_in_window: 0, events_perp_live: 0 };
  const items = [];
  const perpCache = {};
  for (const d of ds) {
    const evs = extractEvents(d);
    if (!evs.length) continue;
    funnel.with_events++; funnel.events_all += evs.length;
    const s = sym[d.metadata.token];
    if (!s?.symbol) { funnel.no_symbol++; continue; }
    const m = matchPerp(s.symbol, s.price, uni, now);
    if (!m) { funnel.no_perp++; continue; }
    if (m.rejected) { funnel.price_reject++; continue; }
    funnel.matched_tokens++; if (!m.checked) funnel.unchecked_tokens++;
    const perp = perpCache[m.sym] ||= { ...uni[m.sym], closeMap: closes(uni[m.sym].k) };
    for (const ev of evs) {
      if (ev.day < dataFrom || ev.day > dataTo) continue;
      funnel.events_in_window++;
      items.push({ name: d.name, symbol: s.symbol, perp_sym: m.sym, checked: m.checked, ev, perp });
    }
  }
  // the perp must have traded 15 days before the event (longest entry) to count at all
  const live = items.filter((it) => it.perp.closeMap.has(it.ev.day - 15 * DAY));
  funnel.events_perp_live = live.length;
  log(`events with a live perp ${live.length} (${new Set(live.map((x) => x.perp_sym)).size} tokens)`);

  // every real cliff day of a token (any size, before the size filter) so placebo days avoid all of them
  const allDays = {};
  for (const d of ds) { const s = sym[d.metadata.token]; if (!s?.symbol) continue; const m = matchPerp(s.symbol, s.price, uni, now); if (!m || m.rejected) continue;
    const ev0 = extractEvents(d, { ...UNLOCK, min_frac: 0 }); (allDays[m.sym] ||= []).push(...ev0.map((e) => e.day)); }
  const placeboOf = (it) => placeboDays(it.ev.day, allDays[it.perp_sym] || [it.ev.day])
    .filter((d) => it.perp.closeMap.has(d - 15 * DAY)).map((d) => ({ ...it.ev, day: d }));

  const idx = altIndex(Object.values(uni).filter((d) => d.sym !== 'BTCUSDT' && d.k?.length));
  const grid = [];
  for (const c of gridConfigs()) {
    const pairs = live.map((it) => ({ real: trade(it.ev, it.perp, btc, c.E, c.X, c.hedged), placebo: placeboOf(it).map((pe) => trade(pe, it.perp, btc, c.E, c.X, c.hedged)).filter(Boolean) })).filter((p) => p.real);
    const trades = pairs.map((p) => p.real);
    const st = botStats(trades, { fromTs: dataFrom, toTs: dataTo + DAY });
    const dd = drawdown(trades);
    const meanBp = trades.length ? trades.reduce((s, t) => s + t.net_bp, 0) / trades.length : null;
    const grossBp = trades.length ? trades.reduce((s, t) => s + t.gross_bp, 0) / trades.length : null;
    const pc = passCheck({ stats: st, mdd: dd.mdd, predictedBp: meanBp });
    const hit = trades.length ? trades.filter((t) => t.net_usd > 0).length / trades.length : null;
    grid.push({ ...c, n: trades.length, gross_bp: grossBp, net_bp: meanBp, net_usd: trades.reduce((s, t) => s + t.net_usd, 0), hit,
      is_t: st.is.t, oos_t: st.oos.t, all_t: st.all.t, ex_top3: st.top3.ex_top, mdd: dd.mdd, capital: dd.capital,
      backtest_pass: pc.checks.filter((x) => x.k !== 'realized_over_predicted').every((x) => x.ok), split_ts: st.split_ts,
      placebo: matchedDiff(pairs, st.split_ts), basket: basketStats(live, idx, c, dataFrom, dataTo) });
  }
  const mt = multiTest(grid.map((g) => g.all_t));
  const study = eventStudy(live, btc);
  // larger events only (>= 5% of prior supply), same fixed rule, as a robustness view
  const big = live.filter((it) => it.ev.frac >= 0.05);
  const studyBig = eventStudy(big, btc);

  // unlock specific = beats its own placebo in sample and out of sample (t >= 2 both), on top of the fcgrid rule
  for (const g of grid) g.unlock_specific = ((g.placebo.is.t ?? 0) >= 2 && (g.placebo.oos.t ?? 0) >= 2) || ((g.basket.is_t ?? 0) >= 2 && (g.basket.oos_t ?? 0) >= 2 && g.basket.ex_top3 > 0);
  const passing = grid.filter((g) => g.backtest_pass && g.unlock_specific);
  const plMt = multiTest(grid.map((g) => g.placebo.all.t));
  const verdict = passing.length ? `fcgrid 기준 + 플라시보 대조 통과 ${passing.length}개 (전진 페이퍼 필요)` : `32 설정 최종 통과 0 (fcgrid 백테스트 통과 ${grid.filter((g) => g.backtest_pass).length}, 플라시보 대조 통과 ${grid.filter((g) => g.unlock_specific).length})`;
  const best = [...grid].sort((a, b) => (b.all_t ?? -99) - (a.all_t ?? -99))[0];
  
  const car = (rows, from, to) => r2(rows.filter((r) => r.rel >= from && r.rel <= to).reduce((s, r) => s + (r.mean_bp || 0), 0));

  const gridRows = grid.map((g) => [g.hedged ? 'BTC 헤지' : '단독', g.E, g.X, g.n, r2(g.gross_bp), r2(g.net_bp), r2(g.hit * 100), r2(g.is_t), r2(g.oos_t), r2(g.ex_top3), r2(g.mdd * 100), g.backtest_pass ? '통과' : '미달']);
  const plRows = grid.map((g) => [g.hedged ? 'BTC 헤지' : '단독', g.E, g.X, g.placebo.all.n, r2(g.net_bp), r2(g.placebo.placebo_mean_bp), r2(g.placebo.all.mean), r2(g.placebo.is.t), r2(g.placebo.oos.t), g.backtest_pass && g.unlock_specific ? '통과' : '미달']);
  const studyRows = study.filter((r) => r.rel >= -15 && r.rel <= 10).map((r) => [r.rel, r.n, r2(r.mean_bp), r2(r.t), r2(r.car_bp)]);
  const summary = {
    at: date,
    title: `토큰 언락 숏 (내부자·사모 클리프 >= 공급 1%, ${iso(dataFrom)}~${iso(dataTo)}, 이벤트 ${live.length}건 · 토큰 ${new Set(live.map((x) => x.perp_sym)).size}종)`,
    rule: '학습 일 t>=2 · 검증 일 t>=2 · 상위 3일 제외 합 > 0 · 최대 낙폭 > -20%, 설정 미리 고정 (단독·BTC 헤지 × 진입 E{14,7,3,1}일 전 × 청산 X{0,1,3,7}일 후 = 32)',
    verdict,
    items: [
      { name: '언락 숏 그리드', verdict: passing.length ? '전진 페이퍼 후보' : '기각',
        why: `비용 편도 다리당 테이커 5bp + 슬리피지 5bp(추정), 실제 펀딩 반영. t>=2 설정 ${mt.t_ge_2}개 / 우연 기대 ${mt.expected_by_chance}개 (${mt.note}). 최고 설정 ${best.id} 일 t ${r2(best.all_t)}, 거래당 ${r2(best.net_bp)}bp.`,
        tables: [{ title: '32 설정 (거래당 bp, 일 단위 t)', cols: ['다리', 'E', 'X', '거래', '비용전bp', '순bp', '승률%', '학습t', '검증t', '상위3일 제외$', '낙폭%', '판정'], rows: gridRows }] },
      { name: '플라시보 대조 (같은 토큰, 언락 없는 날 ±40·60·90일)', verdict: passing.length ? '언락 고유 효과' : '언락 고유 효과 없음',
        why: `언락 거래 순bp − 같은 토큰 플라시보 평균 순bp, 이벤트 단위 t. 학습·검증 둘 다 t>=2 인 설정 ${grid.filter((g) => g.unlock_specific).length}개. 차이 t>=2 설정 ${plMt.t_ge_2}개 / 우연 기대 ${plMt.expected_by_chance}개.`,
        tables: [{ title: '언락 − 플라시보', cols: ['다리', 'E', 'X', '짝', '언락 순bp', '플라시보 순bp', '차이bp', '차이 학습t', '차이 검증t', '최종'], rows: plRows }] },
      { name: '알트 바스켓 대조 (같은 기간 바이낸스 전 알트 동일 가중, 가격만)', verdict: grid.some((g) => (g.basket.is_t ?? 0) >= 2 && (g.basket.oos_t ?? 0) >= 2) ? '바스켓보다 더 빠짐' : '바스켓 대비 검증 미달',
        why: '토큰 숏 수익 − 알트 바스켓 숏 수익. 알트 전체 하락분을 빼고 언락 토큰만 더 빠졌는지 본다. 일 단위 t, 같은 60% 분할. 헤지 여부와 무관해 단독 16 설정만.',
        tables: [{ title: '토큰 − 바스켓', cols: ['E', 'X', '건수', '초과bp', '학습t', '검증t', '전체t', '상위3일 제외$'], rows: grid.filter((g) => !g.hedged).map((g) => [g.E, g.X, g.basket.n, r2(g.basket.mean_bp), r2(g.basket.is_t), r2(g.basket.oos_t), r2(g.basket.all_t), r2(g.basket.ex_top3)]) }] },
      { name: '이벤트 스터디 (토큰 − BTC 일 수익률)', verdict: 'info',
        why: `언락 15일 전~1일 전 누적 ${car(study, -15, -1)}bp, 당일 ${car(study, 0, 0)}bp, 다음 1~7일 ${car(study, 1, 7)}bp. 공급 5% 이상 ${big.length}건만: 15일 전~1일 전 ${car(studyBig, -15, -1)}bp, 당일~7일 ${car(studyBig, 0, 7)}bp.`,
        tables: [{ title: '상대일별 평균 초과수익 (전체)', cols: ['상대일', '건수', '평균bp', 't', '누적bp'], rows: studyRows }] },
    ],
    funnel, multi_test: mt, sources: ['defillama-datasets.llama.fi emissions (free)', 'coins.llama.fi prices/current (free, symbol only)', 'data.binance.vision USDT-M daily klines + funding (cached breadth set)'],
    seconds: Math.round((Date.now() - t0) / 1000), requests: stats.requests,
  };
  fs.mkdirSync(OUT, { recursive: true });
  writeJson(`${OUT}/summary.json`, summary);
  writeJson(`${OUT}/events.json`, live.map((it) => ({ name: it.name, symbol: it.symbol, perp: it.perp_sym, checked: it.checked, day: iso(it.ev.day), frac: +it.ev.frac.toFixed(4), recipients: it.ev.recipients })));
  writeJson(`${OUT}/grid.json`, { grid, study, study_big: studyBig });
  const md = [`# ${summary.title}`, '', `판정: ${verdict}`, '', `규칙: ${summary.rule}`, '', '## 걸러진 수', '', ...Object.entries(funnel).map(([k, v]) => `- ${k}: ${v}`), '',
    ...summary.items.flatMap((it) => [`## ${it.name} (${it.verdict})`, '', it.why, '', ...it.tables.flatMap((t) => [`### ${t.title}`, '', `| ${t.cols.join(' | ')} |`, `|${t.cols.map(() => '---').join('|')}|`, ...t.rows.map((r) => `| ${r.map((x) => x ?? '').join(' | ')} |`), ''])])].join('\n');
  fs.writeFileSync(`${OUT}/report.md`, md);
  log(`wrote ${OUT}`);
  console.log(md);
}

main().catch((e) => { console.error(e); process.exit(1); });
