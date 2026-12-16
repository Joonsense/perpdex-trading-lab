#!/usr/bin/env node
// Hypothesis studies that are not trade backtests (option VRP, on chain rates rotation).
// No network, no keys, no orders. Reads the research store, writes studies.json.
//   node scripts/fcresearch/studies.mjs
import { runStudies } from '../../lib/fcresearch/hypotheses.mjs';
import { p, writeJson } from '../../lib/fcresearch/store.mjs';

const t0 = Date.now();
const s = runStudies();
writeJson(p('studies.json'), s);
const brief = (o) => JSON.stringify(Object.fromEntries(Object.entries(o || {}).filter(([k]) => k !== 'series')));
for (const cur of Object.keys(s.vrp || {})) {
  const v = s.vrp[cur];
  if (v?.error) { console.log('vrp', cur, 'error', v.error); continue; }
  console.log('vrp', cur, 'IS', brief(v.is), '\n    OOS', brief(v.oos));
}
const r = s.rates;
if (r?.error) console.log('rates error', r.error);
else console.log('rates IS', brief(r?.is), '\n    OOS', brief(r?.oos));
console.log(`done ${((Date.now() - t0) / 1000).toFixed(1)}s`);
