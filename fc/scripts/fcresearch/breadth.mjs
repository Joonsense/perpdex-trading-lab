#!/usr/bin/env node
// Whole universe cross section studies (lib/fcresearch/breadth.mjs) on the archive from breadth_acquire.mjs.
// No network, no keys, no orders. Writes breadth.json in the research store.
//   node scripts/fcresearch/breadth.mjs
import { runBreadth } from '../../lib/fcresearch/breadth.mjs';
import { p, writeJson } from '../../lib/fcresearch/store.mjs';

const t0 = Date.now();
const b = runBreadth();
if (b.status !== 'done') { console.log('breadth', b.status); process.exit(1); }
writeJson(p('breadth.json'), b);
console.log('universe', JSON.stringify(b.universe));
const f = (s) => (s?.n ? `${s.mean_bps}bp t${s.t} n${s.n}${s.sharpe != null ? ` SR${s.sharpe}` : ''}` : 'n0');
for (const fam of b.families) {
  if (fam.error) { console.log(fam.id.padEnd(16), 'ERROR', fam.error); continue; }
  for (const c of fam.configs) {
    const mark = c.key === fam.chosen ? '*' : ' ';
    console.log(`${mark} ${fam.id.padEnd(16)} ${c.key.padEnd(22)} IS ${f(c.is).padEnd(30)} OOS ${f(c.oos).padEnd(30)} lag1 OOS ${f(c.lag1?.oos)}`);
  }
  console.log(`  => ${fam.verdict.status} (${fam.verdict.why})`);
}
console.log(`done ${((Date.now() - t0) / 1000).toFixed(1)}s`);
