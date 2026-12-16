// ml-1 big move forward lock: move math, groups, dedupe, verdicts, report only
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { MOVELOCK, moveBps, groupOf, dayT, moveReport } from '../lib/fcscalp/movelock.mjs';

const closes = new Map([['X', { ts: [0, 21600], px: new Map([[0, 100], [21600, 80]]) }]]);
assert.equal(Math.round(moveBps(closes, 'X', 21600)), -2000, '-20 % over 6 h');
assert.equal(moveBps(closes, 'Y', 21600), null, 'unknown coin');
assert.equal(moveBps(closes, 'X', 21600 + 3600), null, 'stale minute (> 10 min) is null');
assert.equal(groupOf(-2000, 1), 'dn_long');
assert.equal(groupOf(-2000, -1), 'dn_short');
assert.equal(groupOf(1600, -1), 'up_short');
assert.equal(groupOf(1400, 1), null, 'inside the threshold');
assert.equal(groupOf(null, 1), null);
assert.equal(dayT([{ ts_in: 0, bps: 1 }]).days, 1);

// synthetic: 8 days, flush every day; longs win, shorts lose; one venue duplicate in the same hour is one event
const D = 86400, ts = [], px = new Map();
for (let d = 0; d < 9; d++) for (let k = 0; k < 3; k++) { const a = d * D + k * 3600, b = a + 21600; ts.push(a, b); px.set(a, 100); px.set(b, 80); }
ts.sort((a, b) => a - b);
const cl = new Map([['A', { ts, px }], ['B', { ts, px }]]);
const rows = [];
for (let d = 1; d < 9; d++) {
  const t = d * D + 21600;
  for (const coin of ['A', 'B']) for (let k = 0; k < 3; k++) {
    rows.push({ venue: 'hl', coin, side: 1, ts_in: t + k * 3600, bps: 50 + d + k });
    rows.push({ venue: 'hl', coin, side: -1, ts_in: t + k * 3600, bps: -60 - d });
  }
  rows.push({ venue: 'hl', coin: 'A', side: 1, ts_in: t + 60, bps: 51 + d }); // same hour, same venue: averaged into one event
  rows.push({ venue: 'bybit', coin: 'A', side: 1, ts_in: t, bps: 40 }); // other venue: counted
}
rows.push({ venue: 'hl', coin: 'A', side: 1, ts_in: 100, bps: -5000 }); // before the lock: ignored
const rep = moveReport({ ...MOVELOCK, locked_at: D * 1000 }, rows, cl);
assert.equal(rep.groups.dn_long.n, 8 * 7, '3 hours × 2 coins + 1 bybit per day');
assert.equal(rep.groups.dn_long.verdict, 'PASS');
assert.ok(rep.groups.dn_long.mean_bps > 0 && rep.groups.dn_long.day_t > 2);
assert.equal(rep.groups.dn_short.verdict, 'PASS', 'expected loser that reliably loses passes');
assert.ok(rep.groups.dn_short.mean_bps < 0 && rep.groups.dn_short.day_t < -2, 'raw direction shown');
assert.equal(rep.groups.up_long.verdict, 'collecting', 'open groups are never judged');
const few = moveReport({ ...MOVELOCK, locked_at: 7 * D * 1000 }, rows, cl);
assert.equal(few.groups.dn_long.verdict, 'collecting', '< 7 days');
const lose = rows.map((r) => (r.side > 0 ? { ...r, bps: -Math.abs(r.bps) } : r));
assert.equal(moveReport({ ...MOVELOCK, locked_at: D * 1000 }, lose, cl).groups.dn_long.verdict, 'FAIL');
assert.ok(Object.isFrozen(MOVELOCK) && MOVELOCK.th_bps === 1500 && MOVELOCK.win_s === 21600);

// report only: the lib and the script never touch orders or the live run
for (const f of ['../lib/fcscalp/movelock.mjs', './fcscalp/movelock.mjs']) {
  const s = fs.readFileSync(new URL(f, import.meta.url), 'utf8');
  for (const bad of ['tryLive', 'placeOrder', 'exchange', 'fetch(']) assert.ok(!s.includes(bad), `${f} has ${bad}`);
}
console.log('fcscalp-movelock ok');
