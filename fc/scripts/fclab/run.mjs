#!/usr/bin/env node
// fclab runner: node scripts/fclab/run.mjs [--fetch] [--coins BTC,ETH]
//   --fetch  refresh the Binance 1 minute history first (free public REST, incremental)
// Runs every family x params x exit of lib/fclab/lab.mjs on every coin, judges them (folds, walk forward, daily t) and
// writes FCOPP_DIR/lab/report.json. Read only for trading: nothing here places an order or feeds a live gate.
import path from 'node:path';
import { writeJ } from '../../lib/fcopp/store.mjs';
import { LAB_DIR, LAB_COINS, readK, fetchCoin } from '../../lib/fclab/data.mjs';
import { prep, runCoin, judgeLab, LAB } from '../../lib/fclab/lab.mjs';

const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
const coins = (arg('--coins') || LAB_COINS.join(',')).split(',');
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

if (process.argv.includes('--fetch')) {
  for (const c of coins) { try { log(JSON.stringify(await fetchCoin(c))); } catch (e) { log(c, 'fetch error', e.message); } }
}

const btc = prep(readK('BTC'));
const acc = new Map(); let t0 = Infinity, t1 = -Infinity; const used = [];
for (const c of coins) {
  const rows = readK(c); if (rows.length < 7 * 1440) { log(c, 'skip, rows', rows.length); continue; }
  const P = c === 'BTC' ? btc : prep(rows);
  t0 = Math.min(t0, P.t[0]); t1 = Math.max(t1, P.t[P.n - 1] + 60);
  runCoin(P, c, { btc }, acc);
  used.push({ coin: c, rows: rows.length });
  log(c, 'done', rows.length);
}
const rep = judgeLab([...acc.values()], t0, t1);
const out = { at: new Date().toISOString(), coins: used, ...rep };
writeJ(path.join(LAB_DIR, 'report.json'), out);

const f = (x) => (x == null ? '·' : String(x));
console.log(`\nfclab ${LAB.version}  cost ${LAB.cost_bps}bp  ${new Date(t0 * 1000).toISOString().slice(0, 10)} .. ${new Date(t1 * 1000).toISOString().slice(0, 10)}  coins ${used.length}  configs ${rep.configs.length}`);
console.log('\nwalk forward per family (choose on earlier folds, score the next)');
for (const w of rep.walk_forward) console.log(`  ${w.fam.padEnd(8)} oos n ${f(w.oos.n).padStart(6)}  gross ${f(w.oos.gross).padStart(7)}  net ${f(w.oos.net).padStart(7)}  t_day ${f(w.oos.t_day).padStart(6)}  ${w.pass ? 'PASS' : 'fail'}  picks ${w.picks.map((p) => p.id).join(' | ')}`);
console.log('\ntop 15 configs by daily t (all folds)');
for (const r of [...rep.configs].sort((a, b) => (b.all.t_day ?? -99) - (a.all.t_day ?? -99)).slice(0, 15)) {
  console.log(`  ${r.id.padEnd(34)} n ${f(r.all.n).padStart(6)} gross ${f(r.all.gross).padStart(7)} net ${f(r.all.net).padStart(7)} t ${f(r.all.t_day).padStart(6)} folds+ ${r.pos_folds}/${LAB.folds} [${r.folds.map((x) => f(x.net)).join(', ')}]`);
}
console.log('\nbest gross (break even cost) top 10');
for (const r of [...rep.configs].filter((r) => r.all.n >= 100).sort((a, b) => b.all.gross - a.all.gross).slice(0, 10)) console.log(`  ${r.id.padEnd(34)} n ${f(r.all.n).padStart(6)} gross ${f(r.all.gross).padStart(7)} win ${f(r.all.win)}`);
console.log(`\ncandidates (family passes walk forward, every fold positive, t_day >= 2): ${rep.candidates.length ? rep.candidates.join(' | ') : 'none'}`);
