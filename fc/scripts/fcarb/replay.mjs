#!/usr/bin/env node
// fcarb replay (F03): run a recording (FCARB_RECORD=<file> node scripts/fcarb/run.mjs) back through the engine.
//   node scripts/fcarb/replay.mjs <rec.jsonl[.gz]>                         base (P) only: trades, pnl, counters
//   node scripts/fcarb/replay.mjs <rec> --trades <trades.jsonl>            reproduction table vs the trades booked live
//   node scripts/fcarb/replay.mjs <rec> --var 'z4={"z_enter":4}' ...       extra variants (P overrides) side by side
//   --json <out.json>                                                       write the result
// Read only: no network, no keys, nothing written unless --json.
import fs from 'node:fs';
import { P } from '../../lib/fcarb/config.mjs';
import { replay, compareTrades } from '../../lib/fcarb/replay.mjs';

const argv = process.argv.slice(2);
const src = argv[0];
if (!src || !fs.existsSync(src)) { console.error('usage: replay.mjs <rec.jsonl[.gz]> [--trades f] [--var name=json]... [--json out]'); process.exit(2); }
const opt = (k) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : null);
const variants = { base: P };
argv.forEach((a, i) => { if (a === '--var') { const [n, j] = argv[i + 1].split(/=(.*)/s); variants[n] = { ...P, ...JSON.parse(j) }; } });

const { header, runs } = await replay(src, { variants });
const base = runs.base;
const sum = (xs, f) => xs.reduce((s, x) => s + (x[f] || 0), 0);
const fmt = (x) => (Math.round(x * 100) / 100).toFixed(2);
console.log(`recording ${header?.v ?? '?'} ${new Date(base.t0).toISOString()} → ${new Date(base.t1).toISOString()} (${Math.round((base.t1 - base.t0) / 60_000)} min), ticks ${base.ticks}`);
console.log('| variant | trades | net $ | fee $ | gross $ | win | errors |');
console.log('| --- | --- | --- | --- | --- | --- | --- |');
for (const r of Object.values(runs)) {
  const w = r.trades.filter((t) => t.pnl_usd > 0).length;
  console.log(`| ${r.name} | ${r.trades.length} | ${fmt(sum(r.trades, 'pnl_usd'))} | ${fmt(sum(r.trades, 'fee_usd'))} | ${fmt(sum(r.trades, 'gross_usd'))} | ${r.trades.length ? Math.round((w / r.trades.length) * 100) : 0}% | ${r.errors} |`);
}
let cmp = null;
const tf = opt('--trades');
if (tf) {
  // live trades decided inside the recording window (the recording starts with the runner, so both engines start cold)
  const live = fs.readFileSync(tf, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    .filter((t) => t.t_decide >= base.t0 && t.t_close <= base.t1);
  cmp = compareTrades(live, base.trades);
  console.log(`\nreproduction vs ${tf}: matched ${cmp.matched}/${live.length}, ${cmp.ok ? 'OK' : 'DIFF'}`);
  console.log('| metric | live | replay | err % |');
  console.log('| --- | --- | --- | --- |');
  for (const r of cmp.rows) console.log(`| ${r.metric} | ${r.live} | ${r.replay} | ${fmt(r.err_pct)} |`);
}
const out = opt('--json');
if (out) fs.writeFileSync(out, JSON.stringify({ header, cmp, runs: Object.fromEntries(Object.entries(runs).map(([k, r]) => [k, { ...r }])) }, null, 1));
