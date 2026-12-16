// br-1 bet guard rules: side pause, side cap, equal size, baseline, verdicts, report only
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { BETRULES, kEvents, book, rulesReport } from '../lib/fcscalp/betrules.mjs';

const C = (side) => `scalp K rev L6 z2.5 X30m ${side > 0 ? 'long' : 'short'}`;
const row = (coin, side, ts_in, hold, bps, cell = C(side)) => ({ cell, coin, side, ts_in, ts_out: ts_in + hold, bps });
// filter + dedupe: other cells ignored, same coin x side x minute from two cells is one event
const ev = kEvents([row('A', -1, 0, 60, -300), row('A', -1, 10, 60, -300, 'scalp K mom L12 z2 X2h short'), row('B', 1, 0, 60, 5, 'scalp M foo'), row('C', 1, 0, 0, 5)]);
assert.equal(ev.length, 1, 'dedupe, pattern and ts_out > ts_in');

// R1: two short stops then a third short within the hour is skipped; a long is still allowed
const r1 = [row('A', -1, 0, 100, -300), row('B', -1, 200, 100, -300), row('C', -1, 400, 100, -300), row('D', 1, 400, 100, 50), row('E', -1, 200 + 100 + 3601, 100, 40)];
const g1 = book(kEvents(r1), true);
assert.deepEqual(g1.map((e) => e.coin), ['A', 'B', 'D', 'E'], 'third short paused, pause ends after 60 min');
assert.equal(book(kEvents(r1), false).length, 5, 'baseline takes all');
// R2: one open per side
const r2 = [row('A', 1, 0, 1000, 10), row('B', 1, 10, 100, 10), row('C', -1, 20, 100, 10), row('D', 1, 1001, 100, 10)];
assert.deepEqual(book(kEvents(r2), true).map((e) => e.coin), ['A', 'C', 'D']);
// baseline cap 3 and one per coin
const r3 = [row('A', 1, 0, 1000, 1), row('A', -1, 5, 1000, 1), row('B', 1, 10, 1000, 1), row('C', 1, 20, 1000, 1), row('D', 1, 30, 1000, 1)];
assert.deepEqual(book(kEvents(r3), false).map((e) => e.coin), ['A', 'B', 'C']);

// verdicts: 8 days, 5 winning trades a day on alternating sides -> PASS; losing -> FAIL; 3 days -> collecting
const D = 86400, rows = [];
for (let d = 1; d <= 8; d++) for (let k = 0; k < 5; k++) rows.push(row(`X${k}`, k % 2 ? 1 : -1, d * D + k * 4000, 600, 20 + d + k));
const lock = { ...BETRULES, locked_at: D * 1000 };
const rep = rulesReport(lock, rows);
assert.equal(rep.verdict, 'PASS');
assert.equal(rep.guarded.n, 40);
assert.equal(rep.notional_usd, 240);
assert.ok(Math.abs(rep.guarded.usd - rows.reduce((s, r) => s + r.bps / 1e4 * 240, 0)) < 0.05, 'usd = bps x $240');
assert.equal(rulesReport(lock, rows.map((r) => ({ ...r, bps: -r.bps }))).verdict, 'FAIL');
assert.equal(rulesReport({ ...lock, locked_at: 6 * D * 1000 }, rows).verdict, 'collecting');
assert.ok(Object.isFrozen(BETRULES) && BETRULES.side_max_open === 1 && BETRULES.size_x === 2 && BETRULES.pause_s === 3600);

// report only: the lib and the script never touch orders or the live run
for (const f of ['../lib/fcscalp/betrules.mjs', './fcscalp/betrules.mjs']) {
  const s = fs.readFileSync(new URL(f, import.meta.url), 'utf8');
  for (const bad of ['tryLive', 'placeOrder', 'exchange', 'fetch(']) assert.ok(!s.includes(bad), `${f} has ${bad}`);
}
console.log('fcscalp-betrules ok');
