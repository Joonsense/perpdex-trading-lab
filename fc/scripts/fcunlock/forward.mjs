#!/usr/bin/env node
// Daily forward paper step for the unlock basket hedge (rule ub-1, lib/fcunlock/forward.mjs). Paper only.
//   node scripts/fcunlock/forward.mjs        snapshot (Binance premiumIndex, one public call), events, step, write ledger + md
// Sources (free, keyless): fapi premiumIndex, cached DefiLlama emission docs (docs of tokens with a Binance perp are
// re-downloaded when older than 3 days, at most 40 per run), coins.llama.fi symbol cache from scripts/fcunlock/run.mjs.
import fs from 'node:fs';
import { getJson, stats } from '../../lib/fcresearch/http.mjs';
import { p, readJson, writeJson } from '../../lib/fcresearch/store.mjs';
import { DAY } from '../../lib/fcunlock/unlock.mjs';
import { UB, snapFromPremium, upcoming, newBook, step, summary } from '../../lib/fcunlock/forward.mjs';

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const RAW = p('raw', 'unlock');
const DIR = p('forward', 'unlock');
const SNAPS = `${DIR}/snaps.json`, BOOK = `${DIR}/book.json`, SUM = `${DIR}/summary.json`, MD = `${DIR}/report.md`;
const STALE = 3 * DAY, REFRESH_CAP = 40, ON_TIME_MS = 45 * 60_000;
const iso = (ms) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
const fmtPct = (x) => (x == null ? '' : (x * 100).toFixed(2) + '%');

async function main() {
  fs.mkdirSync(DIR, { recursive: true });
  const now = Date.now();
  const rows = await getJson('https://fapi.binance.com/fapi/v1/premiumIndex');
  // snapshot time = the 00:00 UTC close it stands for (the job runs a few minutes after)
  const t = Math.floor(now / DAY) * DAY;
  const cur = snapFromPremium(rows, t);
  // the mark only stands for the close when taken soon after it; later runs register events and store nothing
  const onTime = now - t <= ON_TIME_MS;
  log(`snapshot ${Object.keys(cur.px).length} USDT perps${onTime ? '' : ' (off schedule: register only, not stored)'}`);
  const snaps = (readJson(SNAPS) || []).filter((s) => !(onTime && s.t === t));
  if (onTime) snaps.push(cur);
  snaps.sort((a, b) => a.t - b.t);
  const keep = snaps.filter((s) => s.t >= t - 120 * DAY);
  writeJson(SNAPS, keep);

  const symbols = readJson(`${RAW}/_symbols.json`) || {};
  const list = readJson(`${RAW}/_list.json`) || [];
  const docs = [];
  let refreshed = 0;
  for (const name of list) {
    const f = `${RAW}/${name}.json`;
    let d = readJson(f);
    const sym = symbols[d?.metadata?.token]?.symbol?.toUpperCase();
    const onPerp = sym && [`${sym}USDT`, `1000${sym}USDT`, `1000000${sym}USDT`].some((s) => cur.px[s]);
    if (onPerp && refreshed < REFRESH_CAP && (!fs.existsSync(f) || now - fs.statSync(f).mtimeMs > STALE)) {
      try { d = await getJson(`https://defillama-datasets.llama.fi/emissions/${name}`); writeJson(f, d); refreshed++; } catch (e) { log(`doc ${name} ${e.message}`); }
    }
    if (d && !d.error && d.metadata) docs.push(d);
  }
  const events = upcoming(docs, symbols, cur, t);
  log(`docs ${docs.length} (refreshed ${refreshed}), upcoming events ${events.length}`);

  const book = readJson(BOOK) || newBook(t);
  const out = step(book, cur, keep, events, t, UB, { registerOnly: !onTime });
  writeJson(BOOK, book);
  const s = { at: now, snapshot_t: t, rule: UB, ...summary(book), log: out, requests: stats.requests };
  writeJson(SUM, s);
  fs.writeFileSync(MD, report(book, s));
  for (const l of out) log(l);
  log(`${s.verdict}, open ${s.open}, pending ${s.pending}`);
}

function report(book, s) {
  const L = [`# 언락 바스켓 헤지 전진 페이퍼 (${UB.version}) ${iso(s.at)}Z`, '',
    `규칙: 언락 7일 전 종가에 토큰 숏 + 알트 바스켓 롱 각 $${UB.notional_usd}, 언락 다음날 종가에 청산, 비용 ${UB.cost_bp}bp, 예상 ${UB.predicted_bp}bp. 과거 결과를 본 뒤 만든 규칙이라 전진 기록만 판정에 쓴다. 실주문 없음.`, '',
    `판정: **${s.verdict}** · 청산 ${s.n}건 평균 ${s.mean_bp == null ? '없음' : s.mean_bp.toFixed(1) + 'bp'} · t ${s.t == null ? '없음' : s.t.toFixed(2)} · 보유 ${s.open} · 대기 ${s.pending}`, '',
    '## 보유', '', '| 토큰 | 언락일 | 비율 | 진입 | 토큰 | 바스켓 | 가격 손익 | 펀딩 추정 | 청산 예정 |', '|---|---|---|---|---|---|---|---|---|'];
  for (const o of Object.values(book.open)) {
    const tr = o.last?.token_ret, br = o.last?.basket_ret;
    const pb = tr != null && br != null ? ((br - tr) * 1e4).toFixed(0) + 'bp' : '없음';
    L.push(`| ${o.sym} | ${iso(o.ev_day).slice(0, 10)} | ${(o.frac * 100).toFixed(1)}% | ${iso(o.entry_at)} | ${fmtPct(tr)} | ${fmtPct(br)} | ${pb} | ${o.funding_bp.toFixed(1)}bp | ${iso(o.exit_ts)} |`);
  }
  L.push('', '## 대기 (등록 뒤 진입 전)', '', '| 토큰 | 언락일 | 비율 | 진입 예정 |', '|---|---|---|---|');
  for (const e of Object.values(book.pending).sort((a, b) => a.entry_ts - b.entry_ts)) L.push(`| ${e.sym} | ${iso(e.ev_day).slice(0, 10)} | ${(e.frac * 100).toFixed(1)}% | ${iso(e.entry_ts)} |`);
  L.push('', '## 청산', '', '| 토큰 | 언락일 | 순손익 | 가격 | 펀딩 추정 |', '|---|---|---|---|---|');
  for (const c of book.closed.slice(-30).reverse()) L.push(`| ${c.sym} | ${iso(c.ev_day).slice(0, 10)} | ${c.net_bp.toFixed(1)}bp | ${c.price_bp.toFixed(1)}bp | ${c.funding_bp_est.toFixed(1)}bp |`);
  if (Object.keys(book.skipped).length) L.push('', `건너뜀: ${Object.entries(book.skipped).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  return L.join('\n') + '\n';
}

main().catch((e) => { console.error(e); process.exit(1); });
