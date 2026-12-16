#!/usr/bin/env node
// fl-1 crash short forward lock (lib/fcscalp/fwdlock.mjs, owner 2026-12-05 "B로 진행해"). Report only, no order, no HL call.
//   node scripts/fcscalp/fwdlock.mjs lock      write scalp/fwdlock.json once (refuses to move locked_at; --force to relock)
//   node scripts/fcscalp/fwdlock.mjs report    read paper trades, write scalp/fwdlock-report.json, print the table
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { SCALP } from '../../lib/fcscalp/store.mjs';
import { FWDLOCK, fwdReport } from '../../lib/fcscalp/fwdlock.mjs';

const LOCK = path.join(SCALP, 'fwdlock.json');
const OUT = path.join(SCALP, 'fwdlock-report.json');
const cmd = process.argv[2] || 'report';

function readLock() { try { return JSON.parse(fs.readFileSync(LOCK, 'utf8')); } catch { return null; } }

if (cmd === 'lock') {
  const old = readLock();
  if (old && !process.argv.includes('--force')) {
    console.log(`already locked at ${new Date(old.locked_at).toISOString()} (${old.version}); --force to relock`);
    process.exit(0);
  }
  const { version, cells, regimes, ...rule } = FWDLOCK;
  const lock = { version, locked_at: Date.now(), cells, regimes, rule, approved_by_owner: '2026-12-05 B (급락 숏 2칸 전진 기록 잠금)', report_only: true };
  fs.writeFileSync(LOCK, JSON.stringify(lock, null, 2));
  console.log(`locked ${cells.length} cells, regimes ${regimes.join(',')}, at ${new Date(lock.locked_at).toISOString()}`);
  process.exit(0);
}

if (cmd !== 'report') { console.error('usage: fwdlock.mjs lock|report'); process.exit(2); }
const lock = readLock();
if (!lock) { console.error('no lock: run `fwdlock.mjs lock` first'); process.exit(1); }

const files = fs.readdirSync(SCALP).filter((f) => /^trades-\d{4}-\d{2}\.jsonl$/.test(f)).sort();
const trades = [];
for (const f of files) {
  const rl = readline.createInterface({ input: fs.createReadStream(path.join(SCALP, f)), crlfDelay: Infinity });
  for await (const l of rl) {
    if (!lock.cells.some((c) => l.includes(`"cell":"${c}"`))) continue;
    try { trades.push(JSON.parse(l)); } catch { /* torn line */ }
  }
}
const rep = fwdReport(lock, trades);
fs.writeFileSync(OUT, JSON.stringify(rep, null, 2));
console.log(`fl-1 locked ${new Date(lock.locked_at).toISOString().slice(0, 16)}Z · regimes ${lock.regimes.join(',')}`);
for (const [cell, r] of Object.entries(rep.cells)) {
  const f = r.forward;
  console.log(`${cell}\n  forward  ${f.verdict} n ${f.n} mean ${f.mean_bps}bp t ${f.t} episodes ${f.episodes.length}${f.missing.length ? ` · missing ${f.missing.join(',')}` : ''}`);
  if (f.skipped_running) console.log(`  skipped (crash running at lock) ${f.skipped_running}`);
  console.log(`  in-sample (not counted) n ${r.in_sample.n} mean ${r.in_sample.mean_bps}bp t ${r.in_sample.t} episodes ${r.in_sample.episodes}`);
}
