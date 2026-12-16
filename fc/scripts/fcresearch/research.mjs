#!/usr/bin/env node
// Multi strategy replay on the local research store (no network, no keys, no orders).
//   node scripts/fcresearch/research.mjs                     all strategies
//   node scripts/fcresearch/research.mjs --only carry_xv,meanrev [--tag t]
//   node scripts/fcresearch/research.mjs --list              show strategies and untestable hypotheses
import fs from 'node:fs';
import { runBatch } from '../../lib/fcresearch/lab.mjs';
import { STRATEGIES, UNTESTABLE } from '../../lib/fcresearch/strategies.mjs';
import { UNIVERSE } from './acquire.mjs';
import { p } from '../../lib/fcresearch/store.mjs';

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
if (args.includes('--list')) {
  for (const s of STRATEGIES) console.log(`${s.id.padEnd(14)} ${s.version.padEnd(6)} grid ${String(s.grid.length).padStart(3)}  ${s.title}`);
  for (const u of UNTESTABLE) console.log(`${u.id.padEnd(14)} untestable  ${u.title}: ${u.reason}`);
  process.exit(0);
}
const only = opt('--only') ? opt('--only').split(',') : null;
fs.mkdirSync(p('logs'), { recursive: true });
const logFile = p('logs', `research-${Date.now()}.log`);
const log = (s) => { const line = `${new Date().toISOString().slice(11, 19)} ${s}`; console.log(line); fs.appendFileSync(logFile, line + '\n'); };
const out = runBatch(UNIVERSE, { only, log, tag: opt('--tag') || '' });
log(`done ${out.exp}`);
console.table(out.ranking.map((r) => ({ id: r.id, class: r.class, oos_n: r.oos_n, oos_bps: r.oos_bps?.toFixed(2), ci_bps: r.oos_ci95_bps?.join('..'), lat1: r.latency1_bps?.toFixed(2), maker: r.maker_bps?.toFixed(2), dsr: r.dsr, edge: r.edge_verdict })));
console.log('combo', JSON.stringify({ ...out.combination.combo, curve: undefined }), 'corr', JSON.stringify(out.combination.corr));
