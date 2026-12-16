#!/usr/bin/env node
// Opportunity board runner, hourly (owner 2026-11-30 "오케이 그것으로 순차적으로 진행", scope A = P1 + P2, points value 0).
//   P1 points score board (lib/fcopp/pointsboard.mjs) + opportunity ledger over every paper / forward / screen source
//      (lib/fcopp/oppledger.mjs)
//   P2 fx-1 Pacifica funding extreme fade paper book (lib/fcopp/fxpaper.mjs), stepped here
// Reads: local swan GET /api/venues/summary (read only), Pacifica info/prices, Lighter RH orderBookDetails (public,
// keyless). No HL call, no order path, no key. Writes opp_board.json, fx_paper.json, appends opp_ledger.jsonl.
// launchd com.perpdexlab.fcoppboard every hour. Usage: node scripts/fcopp/oppboard.mjs [--json]
import { fp, readJ, writeJ, appendL, readL } from '../../lib/fcopp/store.mjs';
import { takerOf } from '../../lib/fcopp/config.mjs';
import { VOLFARM } from '../../lib/fcopp/volfarm.mjs';
import { pointsBoard } from '../../lib/fcopp/pointsboard.mjs';
import { FX1, stepFx, median } from '../../lib/fcopp/fxpaper.mjs';
import { OJ1, buildLedger, fromGaprec, fromGr, fromFcarb, fromCarryQualify, fromVf, fromEntryscan, fromFx, fromSummaryGaps } from '../../lib/fcopp/oppledger.mjs';

const now = Date.now();
const get = async (u, ms = 15000) => { try { const r = await fetch(u, { signal: AbortSignal.timeout(ms) }); return r.ok ? await r.json() : null; } catch { return null; } };
const readAllL = (f) => readL(f, 1e6);

const [summary, pac, rh] = await Promise.all([
  get(process.env.SWAN_SUMMARY_URL || 'http://127.0.0.1:8019/api/venues/summary'),
  get('https://api.pacifica.fi/api/v1/info/prices'),
  get('https://api.rh.lighter.xyz/api/v1/orderBookDetails'),
]);

// ---- P1 points board
const vol24 = {}, fees = {};
for (const v of summary?.venues || []) { vol24[v.id] = v.vol24_usd; fees[v.id] = { maker: v.maker_bps, taker: v.taker_bps }; }
const rhVol = (rh?.order_book_details || []).reduce((s, m) => s + (Number(m.daily_quote_token_volume) || 0), 0);
vol24.lighter_rh = rhVol > 0 ? rhVol : null;
fees.lighter_rh = { maker: 0, taker: 0 };                    // standard account (points.mjs FARM fee_bps note)
vol24.ondo = null;                                           // no public volume endpoint found (2026-11-30) = 미확인
fees.ondo = { maker: VOLFARM.maker_bps.ondo, taker: takerOf('ondo').bps };
const board = pointsBoard(vol24, fees, undefined, now);

// ---- P2 fx-1 step
const marks = {}, pf = {};
for (const x of pac?.data || []) { marks[x.symbol] = Number(x.mark); pf[x.symbol] = Number(x.funding); }
const med = {};
for (const c of summary?.coins || []) {
  const others = Object.entries(c.f || {}).filter(([v]) => v !== 'pacifica' && !(c.thin || []).includes(v)).map(([, f]) => f);
  if (others.length >= 2) med[c.coin] = median(others);
}
const inputsOk = pac && summary;
let fx = readJ(fp('fx_paper.json'), null), fxStep = { opened: [], closed: [] };
if (inputsOk) { fxStep = stepFx(fx, { marks, pf, med }, now, FX1); fx = fxStep.book; writeJ(fp('fx_paper.json'), fx); }
for (const c of fxStep.closed) appendL(fp('fx_trades.jsonl'), c);

// ---- P1 ledger
const ledger = buildLedger([
  fromGaprec(readAllL(fp('gaprec', 'trades.jsonl'))),
  fromGr(readJ(fp('gaplive_book.json'), null)),
  fromFcarb(readAllL(fp('arb', 'trades.jsonl'))),
  fromCarryQualify(readJ(fp('arb', 'carry_qualify.json'), null)),
  fromVf(readJ(fp('volfarm_paper.json'), null), 'vf-1 paper'),
  fromVf(readJ(fp('volfarm2_paper.json'), null), 'vf-2 paper'),
  fromVf(readJ(fp('volfarm3_paper.json'), null), 'vf-3 paper'),
  fromVf(readJ(fp('volfarm_live.json'), null), 'vf-3 live'),
  fromEntryscan(readJ(fp('scalp', 'entryscan.json'), null)),
  fromFx(fx),
  fromSummaryGaps(summary),
]);

const out = { at: now, judge: OJ1, fx: { params: FX1, opened: fxStep.opened, closed: fxStep.closed, inputs_ok: !!inputsOk }, points: board, ledger, inputs: { summary: !!summary, pacifica: !!pac, lighter_rh: !!rh } };
writeJ(fp('opp_board.json'), out);
appendL(fp('opp_ledger.jsonl'), { at: now, rows: ledger.map((x) => ({ src: x.src, version: x.version, grade: x.grade, n: x.n, mean: x.mean_net_bps, t: x.t, days: x.days, t_day: x.t_day, verdict: x.verdict })), points: board.rows.map((x) => ({ id: x.id, vol24: x.vol24_usd, share: x.share_ppm_per_1k })) });

if (process.argv.includes('--json')) { console.log(JSON.stringify(out, null, 1)); process.exit(0); }
const pad = (s, n) => String(s ?? '-').padEnd(n);
console.log(`${new Date(now).toISOString()} opp board  inputs summary ${!!summary} pacifica ${!!pac} rh ${!!rh}`);
console.log('POINTS (value $0, tie break only)');
for (const x of board.rows) console.log(`  ${pad(x.rank, 3)}${pad(x.id, 18)}${pad(x.status, 8)}vol24 ${pad(x.vol24_usd == null ? '미확인' : `$${Math.round(x.vol24_usd / 1e6)}M`, 9)}share/1k ${pad(x.share_ppm_per_1k, 7)}pts/1k ${pad(x.pts_per_1k, 7)}maker ${pad(x.maker_bps, 4)}taker ${x.taker_bps ?? '-'}`);
console.log('LEDGER');
for (const x of ledger) console.log(`  ${pad(x.grade, 12)}${pad(x.verdict, 11)}${pad(`${x.src}:${x.version}`, 34)}n ${pad(x.n, 6)}mean ${pad(x.mean_net_bps, 8)}t ${pad(x.t, 7)}days ${pad(x.days, 4)}t_day ${pad(x.t_day, 7)}${x.points_venue ? 'PTS ' : ''}${x.note || ''}`);
console.log(`fx-1 opened ${fxStep.opened.map((s) => `${s.coin}${s.side > 0 ? 'L' : 'S'}(${s.f_bph}bp/h)`).join(' ') || 'none'} closed ${fxStep.closed.length} open ${Object.keys(fx?.open || {}).length}`);
