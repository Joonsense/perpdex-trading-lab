#!/usr/bin/env node
// Step 2 pre validation: liquidation burst reversion (fade) vs continuation (follow). Paper research only.
//   node scripts/fcliq/run.mjs [--days N]     (N first days of month, newest first; default all from 2023-03)
// Sources (free, keyless, already on the allowlist): datasets.tardis.dev free first day of month Binance futures
// liquidation files, data.binance.vision USDT-M daily 1m klines, cached breadth daily klines (prior day volume).
import fs from 'node:fs';
import zlib from 'node:zlib';
import { assertPublic, getZipCsv, pool, stats } from '../../lib/fcresearch/http.mjs';
import { p, readJson, writeJson } from '../../lib/fcresearch/store.mjs';
import { botStats, passCheck, multiTest } from '../../lib/fcgrid/stats.mjs';
import { drawdown } from '../../lib/fcunlock/unlock.mjs';
import { DAY, LQ, bucketLiq, parseTardis, parseKlines, events, trade, gridConfigs } from '../../lib/fcliq/liq.mjs';

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const date = new Date().toISOString().slice(0, 10);
const RAW_T = p('raw', 'tardis_liq'), RAW_K = p('raw', 'bv-1m'), BREADTH = p('breadth', 'sym');
const OUT = p('runs', `prevalid-${date}-liq`);
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
const argDays = (() => { const i = process.argv.indexOf('--days'); return i > 0 ? +process.argv[i + 1] : null; })();

function firstDays() {
  const out = [];
  const end = new Date(); end.setUTCDate(1); end.setUTCHours(0, 0, 0, 0);
  for (let d = Date.UTC(2023, 2, 1); d <= end.getTime(); ) { out.push(d); const x = new Date(d); x.setUTCMonth(x.getUTCMonth() + 1); d = x.getTime(); }
  return argDays ? out.slice(-argDays) : out;
}

async function tardis(day) {
  const d = new Date(day);
  const name = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-01.csv`;
  const f = `${RAW_T}/${name}`;
  if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8');
  const url = `https://datasets.tardis.dev/v1/binance-futures/liquidations/${name.slice(0, 4)}/${name.slice(5, 7)}/01/PERPETUALS.csv.gz`;
  assertPublic(url);
  for (let i = 0; i < 4; i++) {
    stats.requests++;
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(120_000) });
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`${r.status}`);
      const text = zlib.gunzipSync(Buffer.from(await r.arrayBuffer())).toString('utf8');
      fs.mkdirSync(RAW_T, { recursive: true });
      fs.writeFileSync(f, text);
      return text;
    } catch (e) { stats.retries++; await new Promise((res) => setTimeout(res, 2000 * 2 ** i)); if (i === 3) throw e; }
  }
  return null;
}

const volCache = new Map();
function prevVolume(sym, day) {
  if (!volCache.has(sym)) {
    const d = readJson(`${BREADTH}/${sym}.json`);
    volCache.set(sym, d ? new Map(d.k.map((r) => [r[0], r[5]])) : null);
  }
  return volCache.get(sym)?.get(day - DAY) ?? null;
}

async function main() {
  const t0 = Date.now();
  const days = firstDays();
  const cfgs = gridConfigs();
  const trades = Object.fromEntries(cfgs.map((c) => [c.id, []]));
  const funnel = { days: days.length, days_missing: 0, liq_rows: 0, symbol_days: 0, symbol_days_vol_ok: 0, symbol_days_with_event: 0, kline_missing: 0, trades_dropped_past_day: 0 };
  const perDay = [];
  for (const day of days) {
    const text = await tardis(day);
    if (!text) { funnel.days_missing++; log(`${iso(day)} no file`); continue; }
    const rows = parseTardis(text).filter((r) => r.ts >= day && r.ts < day + DAY && r.symbol.endsWith('USDT'));
    funnel.liq_rows += rows.length;
    const byS = bucketLiq(rows);
    const work = [];
    for (const [sym, minutes] of byS) {
      funnel.symbol_days++;
      const pv = prevVolume(sym, day);
      if (!(pv >= LQ.min_prev_volume_usd)) continue;
      funnel.symbol_days_vol_ok++;
      // events per config share the same minutes; the cooldown is the hold (non overlapping per config)
      const ev = {};
      for (const c of cfgs) ev[c.id] = events(minutes, pv, c.thr, c.H);
      if (Object.values(ev).some((x) => x.length)) work.push({ sym, ev });
    }
    funnel.symbol_days_with_event += work.length;
    let n = 0;
    await pool(work, 6, async (w) => {
      const url = `https://data.binance.vision/data/futures/um/daily/klines/${w.sym}/1m/${w.sym}-1m-${iso(day)}.zip`;
      let csv = null;
      try { csv = await getZipCsv(url, `${RAW_K}/${w.sym}`); } catch (e) { csv = null; }
      if (!csv) { funnel.kline_missing++; return; }
      const k = parseKlines(csv);
      for (const c of cfgs) for (const e of w.ev[c.id]) {
        const tr = trade(e, k, c.H, c.mode);
        if (!tr) { funnel.trades_dropped_past_day++; continue; }
        trades[c.id].push({ ...tr, sym: w.sym, push: e.push, ratio: e.ratio });
        n++;
      }
    });
    perDay.push({ day: iso(day), rows: rows.length, symbols: byS.size, with_event: work.length, trades: n });
    log(`${iso(day)} rows ${rows.length} symbols ${byS.size} with event ${work.length} trades ${n}`);
  }

  const fromTs = days[0], toTs = days.at(-1) + DAY;
  const grid = cfgs.map((c) => {
    const tr = trades[c.id].sort((a, b) => a.entry_ts - b.entry_ts);
    const st = botStats(tr, { fromTs, toTs });
    const mdd = drawdown(tr).mdd;
    const pc0 = passCheck({ stats: st, mdd, predictedBp: null });
    // backtest pass = every rule except realized/predicted (that one needs forward paper)
    const checks = pc0.checks.filter((c) => c.k !== 'realized_over_predicted');
    const pc = { pass: checks.every((c) => c.ok), checks, reasons: checks.filter((c) => !c.ok).map((c) => c.k) };
    const gross = tr.length ? tr.reduce((s, x) => s + x.gross_bp, 0) / tr.length : null;
    const net = tr.length ? tr.reduce((s, x) => s + x.net_bp, 0) / tr.length : null;
    return { ...c, n: tr.length, gross_bp: gross, net_bp: net, stats: st, mdd, pass: pc };
  });
  const mt = multiTest(grid.map((g) => g.stats?.all?.t ?? 0));
  const passed = grid.filter((g) => g.pass?.pass);
  const verdict = passed.length ? `통과 ${passed.length}설정 (전진 검증 전, 실주문 없음)` : '통과 0, 기각';
  const f1 = (x) => (x == null ? '' : x.toFixed(1));
  const f2 = (x) => (x == null ? '' : x.toFixed(2));
  const rows = grid.map((g) => [g.id, g.n, f1(g.gross_bp), f1(g.net_bp), f2(g.stats?.all?.t), f2(g.stats?.is?.t), f2(g.stats?.oos?.t), g.stats?.all?.n ?? '', g.pass?.pass ? '통과' : (g.pass?.reasons || []).slice(0, 2).join(', ')]);
  const best = [...grid].sort((a, b) => (b.net_bp ?? -1e9) - (a.net_bp ?? -1e9))[0];
  const summary = {
    title: `청산 몰림 되돌림 사전 검증 ${date}`,
    verdict,
    rule: `5분 창 한쪽 청산액 ≥ 전날 거래량 × {0.02%, 0.1%, 0.4%}, 그쪽 비중 ≥ 75%, 전날 거래량 $20M 이상. 다음 분 시가 진입, H 분 뒤 종가 청산(15·60·240), fade = 밀린 반대, follow = 같은 방향. 비용 ${LQ.cost_bp}bp 왕복(추정). 규칙은 결과를 보기 전 고정(2026-11-19).`,
    items: [{ name: '설정 18개', verdict, why: `가장 높은 순평균은 ${best.id} ${f1(best.net_bp)}bp (n ${best.n}). 다중 검정: ${JSON.stringify(mt)}.`,
      tables: [{ title: '설정별', cols: ['설정', '건수', '총bp', '순bp', 't 전체', 't IS', 't OOS', '일수', '판정'], rows }] },
    { name: '날짜별 표본', verdict: '', why: 'Tardis 무료 파일은 매달 1일만 있다. 바이낸스 청산 스트림은 종목당 초당 1건이라 청산액은 실제보다 작다.',
      tables: [{ title: '날짜별', cols: ['날짜', '청산 행', '종목', '이벤트 종목', '거래'], rows: perDay.map((d) => [d.day, d.rows, d.symbols, d.with_event, d.trades]) }] }],
    funnel, multi_test: mt,
    caveats: ['하루 경계를 넘는 청산은 버렸다(H240 은 23시 이후 이벤트가 빠져 표본이 줄어듦).', '1일만 쓰므로 일자 군집 표본은 최대 45일.', '비용 20bp 는 큰 종목 기준 추정, 작은 종목은 더 비쌈.'],
    sources: ['datasets.tardis.dev binance-futures liquidations, free first day of month (keyless)', 'data.binance.vision USDT-M daily 1m klines (keyless)', 'cached breadth daily klines (prior day quote volume)'],
    seconds: Math.round((Date.now() - t0) / 1000), requests: stats.requests,
  };
  fs.mkdirSync(OUT, { recursive: true });
  writeJson(`${OUT}/summary.json`, summary);
  writeJson(`${OUT}/grid.json`, grid);
  const md = [`# ${summary.title}`, '', `판정: ${verdict}`, '', `규칙: ${summary.rule}`, '', '## 걸러진 수', '', ...Object.entries(funnel).map(([k, v]) => `- ${k}: ${v}`), '',
    ...summary.items.flatMap((it) => [`## ${it.name}${it.verdict ? ` (${it.verdict})` : ''}`, '', it.why, '', ...it.tables.flatMap((t) => [`### ${t.title}`, '', `| ${t.cols.join(' | ')} |`, `|${t.cols.map(() => '---').join('|')}|`, ...t.rows.map((r) => `| ${r.map((x) => x ?? '').join(' | ')} |`), ''])]),
    '## 주의', '', ...summary.caveats.map((c) => `- ${c}`), ''].join('\n');
  fs.writeFileSync(`${OUT}/report.md`, md);
  log(`wrote ${OUT}`);
  console.log(md);
}

main().catch((e) => { console.error(e); process.exit(1); });
