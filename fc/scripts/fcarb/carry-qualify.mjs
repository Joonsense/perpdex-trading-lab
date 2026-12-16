#!/usr/bin/env node
// fcarb carry qualification report: which funding carry pairs pass completeness, cost and margin stress on the last
// window of carry_hist.jsonl, and how pairs that passed earlier did in the window after (walk forward).
//   node scripts/fcarb/carry-qualify.mjs [--json] [--step 24] [--lev 2] [--shock 20] [--top 15]
// Read only on the bot's files (FCARB_DIR overrides), writes ARB_DIR/carry_qualify.json. No network, no orders.
import fs from 'node:fs';
import path from 'node:path';
import { ARB_DIR } from '../../lib/fcarb/config.mjs';
import { QP, indexPolls, judgeAll, forward } from '../../lib/fcarb/qualify.mjs';

const dir = process.env.FCARB_DIR || ARB_DIR;
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? Number(process.argv[i + 1]) : d; };
const p = { ...QP, leverage: arg('lev', QP.leverage), shock_pct: arg('shock', QP.shock_pct) };
const step = arg('step', QP.window_h), top = arg('top', 15);
const r = (x, d = 2) => (x == null || !Number.isFinite(x) ? null : +x.toFixed(d));

let polls = [];
try {
  polls = fs.readFileSync(path.join(dir, 'carry_hist.jsonl'), 'utf8').split('\n').filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((x) => x && Array.isArray(x.rows)).sort((a, b) => a.t - b.t);
} catch { /* no history yet */ }
if (!polls.length) { console.log('carry_hist.jsonl 없음 또는 비어 있음'); process.exit(0); }

const idx = indexPolls(polls);
const now = idx.times.at(-1);
const judged = judgeAll(idx, now, p);
const counts = {}; for (const j of judged) counts[j.verdict] = (counts[j.verdict] || 0) + 1;
const fw = forward(polls, p, step);
const S = (s) => ({ n: s.n, mean_bp: r(s.mean_bp), median_bp: r(s.median_bp), pos_pct: s.pos_share == null ? null : r(100 * s.pos_share, 1), fwd_cov_pct: s.mean_cov == null ? null : r(100 * s.mean_cov, 1) });

const out = {
  t: now, params: p, step_h: step, hist: { polls: polls.length, from: idx.times[0], to: now, hours: r((now - idx.times[0]) / 3600_000, 1) },
  note: 'funding only (no basis, no exit crossing); maint_bps is assumed for every venue; a missing forward poll is credited 0',
  counts,
  qualified: judged.filter((j) => j.verdict === 'QUALIFIED').map((j) => ({
    coin: j.coin, kind: j.kind, L: j.L, S: j.S, cov_pct: r(100 * j.coverage, 1), fund_bp: r(j.fund_bp), cost_bp: r(j.cost_bp, 1), net_bp: r(j.net_bp),
    max_bph: r(j.max_bph, 3), min_bph: r(j.min_bph, 3), liq_move_pct: r(j.liq_move_pct, 1), capital_usd: r(j.capital_usd, 0), apr_on_capital_pct: r(j.apr_on_capital_pct, 1),
  })),
  forward: { overlapping: fw.overlapping, qualified: S(fw.qualified), baseline: S(fw.baseline), folds: fw.folds.map((f) => ({ t: f.t, judged: f.judged, qualified: S(f.qualified), baseline: S(f.baseline) })) },
};
fs.writeFileSync(path.join(dir, 'carry_qualify.json'), JSON.stringify(out, null, 1));
if (process.argv.includes('--json')) { console.log(JSON.stringify(out)); process.exit(0); }

const pad = (s, n) => String(s ?? '·').padEnd(n);
console.log(`캐리 자격 판정  기록 ${out.hist.polls}회 ${out.hist.hours}시간  창 ${p.window_h}h  레버리지 ${p.leverage}x  충격 ${p.shock_pct}%`);
console.log(`판정 수: ${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join('  ')}`);
console.log(`\n통과 (지난 ${p.window_h}h, 순 bp 큰 순, 상위 ${top})`);
console.log(`${pad('코인', 10)}${pad('종류', 11)}${pad('롱', 13)}${pad('숏', 13)}${pad('관측%', 7)}${pad('펀딩bp', 8)}${pad('비용bp', 8)}${pad('순bp', 8)}${pad('청산거리%', 10)}연환산%(자본)`);
for (const q of out.qualified.slice(0, top)) console.log(`${pad(q.coin, 10)}${pad(q.kind, 11)}${pad(q.L, 13)}${pad(q.S, 13)}${pad(q.cov_pct, 7)}${pad(q.fund_bp, 8)}${pad(q.cost_bp, 8)}${pad(q.net_bp, 8)}${pad(q.liq_move_pct, 10)}${q.apr_on_capital_pct}`);
if (!out.qualified.length) console.log('없음');
console.log(`\n전진 검증 (T 에 판정, 다음 ${p.window_h}h 로 채점${fw.overlapping ? ', 창 겹침' : ''})`);
console.log(`${pad('구분', 22)}${pad('건수', 6)}${pad('평균bp', 9)}${pad('중앙bp', 9)}${pad('이익%', 8)}관측%`);
const line = (name, s) => console.log(`${pad(name, 22)}${pad(s.n, 6)}${pad(s.mean_bp, 9)}${pad(s.median_bp, 9)}${pad(s.pos_pct, 8)}${s.fwd_cov_pct ?? '·'}`);
for (const f of out.forward.folds) { const d = new Date(f.t).toISOString().slice(5, 16); line(`${d} 통과`, f.qualified); line(`${d} 순위표 그대로`, f.baseline); }
line('합계 통과', out.forward.qualified); line('합계 순위표 그대로', out.forward.baseline);
console.log(`\n${out.note}`);
