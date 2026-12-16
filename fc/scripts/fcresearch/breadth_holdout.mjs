#!/usr/bin/env node
// Frozen config test on the untouched period before the study window (breadth/sym_pre from
// breadth_acquire.mjs --from 2019-09 --to 2023-06 --out sym_pre). No network. Writes breadth_holdout.json.
import fs from 'node:fs';
import { p, readJson, writeJson } from '../../lib/fcresearch/store.mjs';
import { BREADTH, buildPanel, runHoldout } from '../../lib/fcresearch/breadth.mjs';

const from = Date.UTC(2019, 8, 1), to = Date.UTC(2023, 5, 1);
const R = { ...BREADTH, data_from: from, data_to: to, study_from: Date.UTC(2020, 0, 1) };
const dir = p('breadth', 'sym_pre');
const series = fs.readdirSync(dir).filter((x) => x.endsWith('.json')).map((x) => readJson(`${dir}/${x}`));
const P = buildPanel(series, { from, to, R });
const out = runHoldout(P, readJson(p('breadth.json')));
writeJson(p('breadth_holdout.json'), { at: new Date().toISOString(), from, to, contracts: P.syms.length, families: out });
for (const x of out) {
  const h = x.hold;
  console.log(`${x.id.padEnd(16)} ${x.key.padEnd(14)} ${x.study_status.padEnd(21)} hold ${h?.n ? `${h.mean_bps}bp t${h.t} n${h.n}${h.sharpe != null ? ` SR${h.sharpe} DD${h.max_dd_pct}%` : ''}` : 'n0'}  ${x.years ? JSON.stringify(x.years) : ''}  from ${x.from ? new Date(x.from).toISOString().slice(0, 10) : '-'}`);
}
