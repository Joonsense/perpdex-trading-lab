#!/usr/bin/env node
// es-1 entry condition scan (lib/fcscalp/entryscan.mjs). Reads the E paper trades (scalp/trades-*.jsonl), writes
//   scalp/entryscan.json  {at, version, days, rows, split_at, tested, enough_n, base, passed, top_train}
// watch = conditions that passed, fixed at found_at and judged again on later entries only (esForward).
// launchd com.perpdexlab.fcentryscan every 6 h. Report only: no order, no HL call, no live setting changes. Usage: node scripts/fcscalp/entryscan.mjs [--days 10]
import fs from 'node:fs';
import path from 'node:path';
import { SCALP } from '../../lib/fcscalp/store.mjs';
import { ES_JUDGE, isECell, esFeatures, esScan, esForward, esWatch } from '../../lib/fcscalp/entryscan.mjs';

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const DAYS = Number(arg('--days', 10));
const nowS = Date.now() / 1000, cut = nowS - DAYS * 86400;
const read = (f) => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } };
const OUT = path.join(SCALP, 'entryscan.json');
let prev = null; try { prev = JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch {}
const prevWatch = prev?.version === ES_JUDGE.version ? prev.watch || [] : [];
// forward rows reach back to the oldest found_at, so a condition keeps its whole record even after it leaves --days
const from = Math.min(cut, ...prevWatch.map((w) => w.found_at));
const months = [];
for (let d = new Date(from * 1000); d.toISOString().slice(0, 7) <= new Date(nowS * 1000).toISOString().slice(0, 7); d.setUTCMonth(d.getUTCMonth() + 1, 1)) months.push(d.toISOString().slice(0, 7));
const all = months.flatMap((m) => read(path.join(SCALP, `trades-${m}.jsonl`)))
  .filter((t) => isECell(t.cell) && t.ts_in >= from && Number.isFinite(t.gross_bps))
  .map((t) => ({ coin: t.coin, side: t.side, ts_in: t.ts_in, gross: t.gross_bps, f: esFeatures(t) }));
const rows = all.filter((t) => t.ts_in >= cut);

const r = esScan(rows);
const watch = esForward(all, esWatch(prevWatch, r.passed, nowS));
const out = { at: Math.round(nowS), version: ES_JUDGE.version, days: DAYS, costs: ES_JUDGE.costs, rows: rows.length, ...r, watch };
fs.writeFileSync(path.join(SCALP, 'entryscan.json.tmp'), JSON.stringify(out));
fs.renameSync(path.join(SCALP, 'entryscan.json.tmp'), OUT);

const line = (x) => `${x.cond.padEnd(40)} train n ${String(x.train.n).padStart(5)} ${String(x.train.mean).padStart(7)}bp | test n ${String(x.test.n).padStart(5)} ${String(x.test.mean).padStart(7)}bp`;
console.log(`es-1 ${DAYS}d E paper rows ${rows.length}, split ${new Date(r.split_at * 1000).toISOString().slice(0, 16)}, tested ${r.tested}, enough n ${r.enough_n}`);
console.log(`base: train n ${r.base.train.n} ${r.base.train.mean}bp | test n ${r.base.test.n} ${r.base.test.mean}bp (gross, cost ${ES_JUDGE.costs.join('/')}bp not taken)`);
console.log(`passed ${r.passed.length}`); for (const x of r.passed) console.log('  ' + line(x));
console.log('best on train, then test:'); for (const x of r.top_train) console.log('  ' + line(x));
console.log('forward (entries after found_at only):');
for (const w of watch) console.log(`  ${w.cond.padEnd(40)} found ${new Date(w.found_at * 1000).toISOString().slice(0, 16)} fwd n ${w.fwd.n} ${w.fwd.mean ?? '-'}bp ${w.fwd_on ? 'PASS' : ''}`);
