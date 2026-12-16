#!/usr/bin/env node
// hf-1 / hc-1 judge (lib/fcscalp/hourfix.mjs, owner 2026-11-30 "권장으로 진행하고 ... 계속해서 적용될수있어야한다").
// launchd com.perpdexlab.fchourfix every hour. Reads the paper twins run.mjs writes (scalp/hourfix_twin.jsonl) and the H cell
// paper trades (scalp/trades-*.jsonl), writes
//   scalp/hourfix.json    {at, apply: {R, P}, verdict, cells}  direxec reads apply (60 s cache) for the live hold / early close
//   scalp/hourfix.jsonl   one line per apply flag change
// A case turns on only with >= min_n twins in days, mean delta > 0 and both halves > 0, and off again when that stops.
// H cells are not promoted here: they go live only through the gate, sp-1 and explore pick like any cell.
// No HL call, no order, no Telegram.
import fs from 'node:fs';
import path from 'node:path';
import { SCALP } from '../../lib/fcscalp/store.mjs';
import { HOUR_FIX, judgeHourFix, isHourCell } from '../../lib/fcscalp/hourfix.mjs';

const OUT = path.join(SCALP, 'hourfix.json'), LOG = path.join(SCALP, 'hourfix.jsonl'), TWIN = path.join(SCALP, 'hourfix_twin.jsonl');
const readJ = (f, d = null) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const lines = (f) => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } };
const writeAtomic = (f, o) => { fs.writeFileSync(f + '.tmp', JSON.stringify(o)); fs.renameSync(f + '.tmp', f); };
const month = (s) => new Date(s * 1000).toISOString().slice(0, 7);
const r2 = (x) => Math.round(x * 100) / 100;
const log = (...a) => console.log(new Date().toISOString().slice(0, 19), ...a);

const nowS = Date.now() / 1000, cut = nowS - HOUR_FIX.days * 86400;
const twins = lines(TWIN);
const verdict = judgeHourFix(twins.filter((r) => !r.v), nowS);   // HL rows drive apply (live hf-1 is HL only)
const by_venue = {};   // venue paper twins on their own funding, report only
for (const v of [...new Set(twins.map((r) => r.v).filter(Boolean))]) by_venue[v] = judgeHourFix(twins.filter((r) => r.v === v), nowS);
const apply = { R: !!verdict.R.on, P: !!verdict.P.on };

// H cell paper record (taker net bps), for the report only
const cells = {};
for (const m of [...new Set([month(cut), month(nowS)])]) for (const t of lines(path.join(SCALP, `trades-${m}.jsonl`))) {
  if (!isHourCell(t.cell) || !(t.ts_out >= cut) || !Number.isFinite(t.bps)) continue;
  const c = (cells[t.cell] ||= { n: 0, sum: 0, win: 0 });
  c.n++; c.sum += t.bps; if (t.bps > 0) c.win++;
}
for (const c of Object.values(cells)) { c.mean_bps = r2(c.sum / c.n); c.win_pct = Math.round(100 * c.win / c.n); delete c.sum; delete c.win; }

const prev = readJ(OUT, null);
if (!prev || prev.apply?.R !== apply.R || prev.apply?.P !== apply.P) {
  fs.appendFileSync(LOG, JSON.stringify({ at: Math.round(nowS), apply, R: verdict.R.why, P: verdict.P.why }) + '\n');
}
writeAtomic(OUT, { at: Math.round(nowS), version: HOUR_FIX.version, apply, verdict, by_venue, cells });
log(`hf-1 R ${apply.R ? 'on' : 'off'} (${verdict.R.why}) P ${apply.P ? 'on' : 'off'} (${verdict.P.why}) | H cells ${Object.keys(cells).length}`,
  Object.entries(cells).map(([k, c]) => `${k.replace('scalp H ', '')} n${c.n} ${c.mean_bps}bp`).join(', '));
