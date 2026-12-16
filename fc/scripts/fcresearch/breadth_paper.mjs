#!/usr/bin/env node
// Daily forward paper book for the promising cross section families (lib/fcresearch/breadth.mjs paperMerge).
// Public Binance USDT-M daily klines and settled funding only. No keys, no orders.
//   node scripts/fcresearch/breadth_paper.mjs [--dry]
import { getJson, pool, stats } from '../../lib/fcresearch/http.mjs';
import { p, readJson, writeJson, DAY } from '../../lib/fcresearch/store.mjs';
import { BREADTH, buildPanel, formTranches, FAMILIES, paperFamilies, paperMerge } from '../../lib/fcresearch/breadth.mjs';

const dry = process.argv.includes('--dry');
const log = (...a) => console.log(new Date().toISOString().slice(0, 19), ...a);
const F = 'https://fapi.binance.com/fapi/v1';
const t0 = Date.now();
const to = Math.floor(Date.now() / DAY) * DAY;          // today 00:00 UTC, exclusive: only complete days
const from = to - 150 * DAY;
const R = { ...BREADTH, data_from: from, data_to: to, study_from: from + 95 * DAY };

const fams = paperFamilies(readJson(p('breadth.json')));
if (!fams.length) { log('no promising basket family in breadth.json, nothing to track'); process.exit(0); }

const info = await getJson(`${F}/exchangeInfo`);
const live = info.symbols.filter((s) => s.contractType === 'PERPETUAL' && s.quoteAsset === 'USDT' && s.status === 'TRADING' && /^[A-Z0-9]+USDT$/.test(s.symbol));
log(`perps ${live.length}, families ${fams.map((f) => `${f.id}(${f.key})`).join(' ')}`);
const series = [];
await pool(live, 6, async (s) => {
  const k = await getJson(`${F}/klines?symbol=${s.symbol}&interval=1d&startTime=${from}&limit=200`);
  const rows = k.map((x) => [+x[0], +x[1], +x[2], +x[3], +x[4], +x[7]]).filter((x) => x[0] < to);
  if (rows.length) series.push({ sym: s.symbol, first_archived_month: new Date(s.onboardDate).toISOString().slice(0, 7), k: rows, f: [] });
});
series.sort((a, b) => a.sym.localeCompare(b.sym));
// funding only for names the tracked books held in the last 12 days (a fundingRate call per name is rate limited)
let P = buildPanel(series, { from, to, R });
const held = new Set();
for (const pf of fams) {
  const tr = formTranches(P, FAMILIES.find((f) => f.id === pf.id).spec(pf.g));
  for (let d = P.nd - 12; d < P.nd; d++) for (const i of (tr[d]?.keys() || [])) held.add(P.syms[i]);
}
await pool([...held], 4, async (sym) => {
  const f = await getJson(`${F}/fundingRate?symbol=${sym}&startTime=${to - 14 * DAY}&limit=200`);
  series.find((x) => x.sym === sym).f = f.map((x) => [+x.fundingTime, +x.fundingRate]);
});
P = buildPanel(series, { from, to, R });

const file = p('breadth', 'paper.json');
const L = paperMerge(readJson(file), P, fams);
for (const [id, b] of Object.entries(L.families)) {
  log(`${id} ${b.key} days ${b.summary.days} cum ${b.summary.cum_bps}bp | target ${b.target.for_day} long ${b.target.long.length} short ${b.target.short.length}: ${b.target.long.slice(0, 4).map((x) => x[0]).join(',')} / ${b.target.short.slice(0, 4).map((x) => x[0]).join(',')}`);
}
if (!dry) writeJson(file, L);
log(`done ${series.length} series, funding ${held.size}, requests ${stats.requests}, ${((Date.now() - t0) / 1000).toFixed(1)}s${dry ? ' (dry)' : ''}`);
