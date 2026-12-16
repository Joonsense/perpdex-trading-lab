#!/usr/bin/env node
// ml-1 big move forward lock (lib/fcscalp/movelock.mjs). Report only, no order, no HL call.
//   node scripts/fcscalp/movelock.mjs lock             write scalp/movelock.json once (--force to relock)
//   node scripts/fcscalp/movelock.mjs report [--all]   judge paper rows after the lock (--all: every row, in sample view)
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { SCALP } from '../../lib/fcscalp/store.mjs';
import { MOVELOCK, moveReport } from '../../lib/fcscalp/movelock.mjs';

const LOCK = path.join(SCALP, 'movelock.json');
const OUT = path.join(SCALP, 'movelock-report.json');
const VENUES = ['hl', 'lighter', 'extended', 'binance', 'bybit', 'pacifica', 'ondo'];
const cmd = process.argv[2] || 'report';
const readLock = () => { try { return JSON.parse(fs.readFileSync(LOCK, 'utf8')); } catch { return null; } };

if (cmd === 'lock') {
  const old = readLock();
  if (old && !process.argv.includes('--force')) { console.log(`already locked at ${new Date(old.locked_at).toISOString()} (${old.version}); --force to relock`); process.exit(0); }
  const lock = { ...MOVELOCK, locked_at: Date.now(), approved_by_owner: '2026-12-06 "트레이딩 학습법에 적용해라" (fomo STRK replay)', report_only: true };
  fs.writeFileSync(LOCK, JSON.stringify(lock, null, 2));
  console.log(`locked ${lock.version}: 6h move beyond ${lock.th_bps / 100}% at ${new Date(lock.locked_at).toISOString()}`);
  process.exit(0);
}
if (cmd !== 'report') { console.error('usage: movelock.mjs lock|report [--all]'); process.exit(2); }
const all = process.argv.includes('--all');
let lock = readLock();
if (all) lock = { ...(lock || MOVELOCK), locked_at: 0 };
if (!lock) { console.error('no lock: run `movelock.mjs lock` first'); process.exit(1); }
const fromS = Math.floor(lock.locked_at / 1000) - lock.win_s - 3600;

async function lines(f, fn) {
  if (!fs.existsSync(f)) return;
  const rl = readline.createInterface({ input: fs.createReadStream(f), crlfDelay: Infinity });
  for await (const l of rl) fn(l);
}
const months = (dir, re) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => re.test(f)).sort() : []);

const closes = new Map();
for (const f of months(path.join(SCALP, 'b1m'), /^\d{4}-\d{2}\.jsonl$/)) {
  await lines(path.join(SCALP, 'b1m', f), (l) => {
    let r; try { r = JSON.parse(l); } catch { return; }
    if (!(r?.t >= fromS)) return;
    for (const [coin, v] of Object.entries(r.c || {})) {
      if (!closes.has(coin)) closes.set(coin, { ts: [], px: new Map() });
      const c = closes.get(coin); c.ts.push(r.t); c.px.set(r.t, v[3]);
    }
  });
}
for (const c of closes.values()) c.ts.sort((a, b) => a - b);

const rows = [];
for (const v of VENUES) {
  const dir = v === 'hl' ? SCALP : path.join(SCALP, v);
  for (const f of months(dir, /^trades-\d{4}-\d{2}\.jsonl$/)) {
    await lines(path.join(dir, f), (l) => {
      let r; try { r = JSON.parse(l); } catch { return; }
      if (r?.bps == null || !(r.ts_in >= fromS)) return;
      rows.push({ venue: v, coin: r.coin, side: r.side, ts_in: r.ts_in, bps: r.bps });
    });
  }
}
const rep = moveReport(lock, rows, closes);
if (!all) fs.writeFileSync(OUT, JSON.stringify(rep, null, 2));
console.log(`${rep.version} ${all ? 'ALL ROWS (in sample, not a verdict)' : `locked ${rep.locked_at.slice(0, 16)}Z`} · 6h move beyond ${rep.th_pct}%`);
for (const [g, r] of Object.entries(rep.groups)) {
  console.log(`${g.padEnd(9)} expect ${r.expect.padEnd(4)} ${r.verdict.padEnd(10)} n ${r.n} days ${r.days} coins ${r.coins} mean ${r.mean_bps}bp win ${r.win} day t ${r.day_t}${r.without_best_coin ? ` · without ${r.without_best_coin.coin} ${r.without_best_coin.mean_bps}bp` : ''}`);
}
