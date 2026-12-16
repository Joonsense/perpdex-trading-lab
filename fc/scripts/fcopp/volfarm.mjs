#!/usr/bin/env node
// vf-1 hedged volume farm, paper (lib/fcopp/volfarm.mjs). One step per run: read the top of book on Pacifica (REST) and
// Ondo (one WebSocket snapshot), close the pair opened last run, open the swapped pair, write FCOPP volfarm_paper.json.
// vf-2 (carry) runs on the same quotes plus hourly funding of both venues, book volfarm2_paper.json.
// vf-3 (carry with the fee profit gate, maker fills) book volfarm3_paper.json: the paper twin of the live runner.
// bc-2: also appends one row of Pacifica - Ondo gaps per run to basis_track.jsonl.
// launchd com.perpdexlab.fcvolfarm every 10 min. Public keyless reads only, no order, no HL call.
// Usage: node scripts/fcopp/volfarm.mjs            one paper step
//        node scripts/fcopp/volfarm.mjs --plan     cost table for daily volume targets (no network)
import { fp, readJ, writeJ, appendL } from '../../lib/fcopp/store.mjs';
import { BC2, basisRow } from '../../lib/fcopp/basisrec.mjs';
import { readVfQuotes } from '../../lib/fcopp/volquotes.mjs';
import { VOLFARM, VOLFARM2, VOLFARM3, volPlan, newVolBook, stepVolBook, volSummary, fundGapBph, newCarryBook, stepCarryBook, carryCostBps } from '../../lib/fcopp/volfarm.mjs';

if (process.argv.includes('--plan')) {
  for (const d of [5_000, 20_000, 50_000]) console.log(JSON.stringify(volPlan({ day_usd: d })));
  process.exit(0);
}

const quotes = await readVfQuotes(VOLFARM.coins);
const now = Date.now(), today = new Date(now).toISOString().slice(0, 10);
const gaps = VOLFARM.coins.map((c) => `${c} ${fundGapBph(quotes, c)?.toFixed(3) ?? '-'}`).join(', ');
console.log(`${new Date(now).toISOString()} quoted pac ${Object.keys(quotes.pacifica).length} ondo ${Object.keys(quotes.ondo).length} | funding gap bp/h: ${gaps}`);
// bc-2: record the Pacifica - Ondo gap of every coin for the basis recovery report (scripts/fcopp/basis-report.mjs)
{ const br = basisRow(quotes, VOLFARM3.coins, now); if (br) appendL(fp(BC2.file), br); }
for (const [V, file] of [[VOLFARM, 'volfarm_paper.json'], [VOLFARM2, 'volfarm2_paper.json']]) {
  const FILE = fp(file);
  let book = readJ(FILE, null);
  if (!book || book.version !== V.version) book = newVolBook(now, V);
  const r = stepVolBook(book, quotes, now, V);
  writeJ(FILE, r.book);
  const s = volSummary(r.book.tot), d = volSummary(r.book.days[today] || { vol: {}, fee: 0, spread: 0, basis: 0, maker_fee: 0, funding: 0, cycles: 0 });
  console.log(`  ${V.version} ${JSON.stringify(r.events)}`);
  console.log(`    today vol $${d.vol} cost $${d.taker_cost} funding $${d.funding} (${d.taker_per_1m}/1M taker, ${d.maker_per_1m}/1M maker bound) | total cycles ${s.cycles} vol $${s.vol} ${s.taker_per_1m}/1M`);
}
{
  const FILE = fp('volfarm3_paper.json');
  let book = readJ(FILE, null);
  if (!book || book.version !== VOLFARM3.version) book = newCarryBook(now, VOLFARM3);
  const r = stepCarryBook(book, quotes, now, VOLFARM3);
  writeJ(FILE, r.book);
  const t = r.book.tot, d = r.book.days[today] || {};
  console.log(`  vf-3 ${JSON.stringify(r.events)}`);
  console.log(`    cost ${carryCostBps(VOLFARM3)}bp x margin ${VOLFARM3.margin} | today net $${d.net ?? 0} funding $${d.funding ?? 0} | total cycles ${t.cycles} net $${t.net} funding $${t.funding} fees $${t.maker_fee}`);
}
