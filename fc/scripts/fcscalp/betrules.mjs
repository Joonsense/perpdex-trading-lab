#!/usr/bin/env node
// br-1 bet guard rules paper forward lock (lib/fcscalp/betrules.mjs). Report only, no order, no HL call.
//   node scripts/fcscalp/betrules.mjs lock             write scalp/betrules/lock.json once (--force to relock)
//   node scripts/fcscalp/betrules.mjs report [--from ISO]   judge K paper after the lock (--from: in sample view, writes nothing)
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { SCALP } from '../../lib/fcscalp/store.mjs';
import { BETRULES, rulesReport } from '../../lib/fcscalp/betrules.mjs';

const DIR = path.join(SCALP, 'betrules');
const LOCK = path.join(DIR, 'lock.json');
const cmd = process.argv[2] || 'report';
const readLock = () => { try { return { ...BETRULES, ...JSON.parse(fs.readFileSync(LOCK, 'utf8')), pattern: BETRULES.pattern }; } catch { return null; } };
fs.mkdirSync(DIR, { recursive: true });

if (cmd === 'lock') {
  const old = readLock();
  if (old && !process.argv.includes('--force')) { console.log(`already locked at ${new Date(old.locked_at).toISOString()} (${old.version}); --force to relock`); process.exit(0); }
  const { pattern, ...plain } = BETRULES;
  const lock = { ...plain, pattern: String(pattern), locked_at: Date.now(), approved_by_owner: '2026-12-06 "A로 진행해" (bet off, guard rules on paper)', report_only: true };
  fs.writeFileSync(LOCK, JSON.stringify(lock, null, 2));
  console.log(`locked ${lock.version} at ${new Date(lock.locked_at).toISOString()}`);
  process.exit(0);
}
if (cmd !== 'report') { console.error('usage: betrules.mjs lock|report [--from ISO]'); process.exit(2); }
const fi = process.argv.indexOf('--from');
let lock = readLock();
if (fi > 0) lock = { ...(lock || BETRULES), pattern: BETRULES.pattern, locked_at: Date.parse(process.argv[fi + 1]) };
if (!lock) { console.error('no lock: run `betrules.mjs lock` first'); process.exit(1); }
const fromS = Math.floor(lock.locked_at / 1000);

const rows = [];
const files = fs.readdirSync(SCALP).filter((f) => /^trades-\d{4}-\d{2}\.jsonl$/.test(f)).sort();
for (const f of files) {
  const rl = readline.createInterface({ input: fs.createReadStream(path.join(SCALP, f)), crlfDelay: Infinity });
  for await (const l of rl) {
    if (!l.includes('"scalp K ')) continue;
    let r; try { r = JSON.parse(l); } catch { continue; }
    if (r.ts_in >= fromS) rows.push(r);
  }
}
const rep = rulesReport(lock, rows);
if (fi < 0) fs.writeFileSync(path.join(DIR, 'report.json'), JSON.stringify(rep, null, 2));
const line = (k, s) => `${k.padEnd(8)} n ${s.n} days ${s.days} mean ${s.mean_bps}bp win ${s.win} day t ${s.day_t} usd ${s.usd} (long n${s.long.n} ${s.long.usd} · short n${s.short.n} ${s.short.usd})`;
console.log(`${new Date().toISOString()} ${rep.version} ${fi > 0 ? `FROM ${rep.locked_at.slice(0, 16)}Z (in sample)` : `locked ${rep.locked_at.slice(0, 16)}Z`} · events ${rep.events} · $${rep.notional_usd} each · ${rep.verdict}`);
console.log(line('guarded', rep.guarded));
console.log(line('baseline', rep.baseline));
