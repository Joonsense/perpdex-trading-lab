// node scripts/fcscalp/idle.mjs [days ...]  : how much of each venue balance live fcscalp trades actually used.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { liveIntervals, idleByVenue, marginByKstHour } from '../../lib/fcscalp/idle.mjs';

const DIR = process.env.FCOPP_DIR || path.join(os.homedir(), '.perpdex-lab/fcopp');
const rows = fs.readFileSync(path.join(DIR, 'dir_trades.jsonl'), 'utf8').split('\n').filter(Boolean)
  .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
const bal = JSON.parse(fs.readFileSync(path.join(DIR, 'balances_now.json'), 'utf8'));
const balances = Object.fromEntries(Object.entries(bal.venues || {}).map(([v, x]) => [v, x.equity]));
const now = Date.now();
const iv = liveIntervals(rows, now);
const f = (x, d = 1) => (x == null ? '-' : x.toFixed(d));
const daysList = process.argv.slice(2).map(Number).filter((x) => x > 0);
for (const days of daysList.length ? daysList : [1, 3, 7]) {
  console.log(`\n${days}일 (잔고 ${bal.at})`);
  console.log('거래소       잔고   거래  보유시간%  평균증거금  증거금/잔고%  평균명목  실현손익  쉬는돈');
  let eq = 0; let m = 0;
  for (const r of idleByVenue(iv, balances, { now, days })) {
    eq += r.equity; m += r.margin_usd;
    console.log(`${r.venue.padEnd(11)} ${f(r.equity).padStart(7)} ${String(r.trades).padStart(5)} ${f(r.busy_pct).padStart(9)} ${f(r.margin_usd).padStart(10)} ${f(r.margin_pct).padStart(12)} ${f(r.notional_usd).padStart(9)} ${f(r.pnl_usd, 2).padStart(9)} ${f(r.idle_usd).padStart(7)}`);
  }
  console.log(`합계        ${f(eq).padStart(7)}  증거금 ${f(m)} = ${f(eq ? (m / eq) * 100 : 0)}%`);
}
const by = marginByKstHour(iv, { now, days: 7 });
console.log('\n7일 KST 시간대별 평균 증거금 $ (4시간 묶음 00 04 08 12 16 20)');
for (const [v, arr] of Object.entries(by).sort()) {
  const b = [0, 4, 8, 12, 16, 20].map((h) => arr.slice(h, h + 4).reduce((s, x) => s + x, 0) / 4);
  console.log(`${v.padEnd(11)} ${b.map((x) => f(x).padStart(6)).join(' ')}`);
}
