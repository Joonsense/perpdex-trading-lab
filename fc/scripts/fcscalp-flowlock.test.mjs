// fo-1 flow forward lock: signals, trade math, basket excess, one position per coin, verdicts, report only
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { FLOWLOCK, buildSeries, signalsAt, tradeOf, basketMove, simulate, flowReport } from '../lib/fcscalp/flowlock.mjs';

const H = 3600, D = 86400;
const cfg = { ...FLOWLOCK, venues: ['hl'], holds: [1, 4] };
// 25 coins, 10 days hourly. C0 has the top funding and drifts down 50bp an hour; the rest are flat.
const rows = [];
for (let h = 0; h < 240; h++) {
  const t = h * H;
  for (let k = 0; k < 25; k++) {
    const m = k === 0 ? 100 * 0.995 ** h : 100;
    rows.push({ venue: 'hl', c: `C${k}`, t, m, i: k === 1 ? m / 1.003 : m, f: k === 0 ? 0.0001 : k === 24 ? -0.0001 : 0.00001, oi: 5e6, s: 1 });
  }
  rows.push({ venue: 'binance', c: 'C2', t, m: 100 / 1.004 });
}
const S = buildSeries(rows);
const sig = signalsAt(S, 'hl', 0, cfg);
assert.ok(sig.some((x) => x.sig === 'F1 top' && x.coin === 'C0' && x.dir === 1), 'top funding = crowded long');
assert.ok(sig.some((x) => x.sig === 'F1 bot' && x.coin === 'C24' && x.dir === -1));
assert.ok(sig.some((x) => x.sig === 'P1 hi' && x.coin === 'C1'), 'mark above index by 30bp');
assert.ok(sig.some((x) => x.sig === 'P2 hi' && x.coin === 'C2'), 'mark above Binance by 40bp');
assert.ok(!sig.some((x) => x.sig.startsWith('O1')), 'OI flat, no O1');
// short C0 for 1 h: +50bp move, +1bp funding received, -2*4.5 taker, -1 spread
assert.equal(Math.round(tradeOf(S, 'hl', 'C0', 0, 1, -1, 4.5) * 10) / 10, 50 + 1 - 9 - 1);
assert.equal(tradeOf(S, 'hl', 'C0', 239 * H, 4, -1, 4.5), null, 'no exit price yet');
assert.ok(Math.abs(basketMove(S, 'hl', 0, 1, cfg) - -50 / 25) < 0.01, 'equal weight basket');
// OI jump gives an O1 signal
const o = buildSeries([...rows, { venue: 'hl', c: 'C3', t: 4 * H, m: 102, i: 102, f: 0.00001, oi: 6e6, s: 1 }]);
assert.ok(signalsAt(o, 'hl', 4 * H, cfg).some((x) => x.sig === 'O1 OIup_Pup' && x.coin === 'C3' && x.dir === 1));

const tr = simulate(S, 0, 240 * H, { hl: 4.5 }, cfg);
const fade4 = tr.filter((e) => e.cell === 'F1 top fade h4' && e.coin === 'C0');
for (let i = 1; i < fade4.length; i++) assert.ok(fade4[i].ts_in - fade4[i - 1].ts_in >= 4 * H, 'one open position per coin');
const rep = flowReport({ ...cfg, locked_at: 0 }, tr);
const c = (n) => rep.cells.find((x) => x.cell === n);
assert.ok(c('F1 top fade h1').mean_bps > 0 && c('F1 top follow h1').mean_bps < 0);
assert.equal(c('F1 top follow h1').verdict, 'FAIL');
assert.equal(c('F1 top fade h1').verdict, 'collecting', 'one venue only: needs min_venues');
assert.equal(flowReport({ ...cfg, min_venues: 1, locked_at: 0 }, tr).cells.find((x) => x.cell === 'F1 top fade h1').verdict, 'collecting', 'one coin: without best coin is empty');
assert.equal(flowReport({ ...cfg, locked_at: 5 * D * 1000 }, tr).cells.find((x) => x.cell === 'F1 top follow h1').verdict, 'collecting', '< 7 days after the lock');
assert.ok(Object.isFrozen(FLOWLOCK) && FLOWLOCK.min_t === 3 && FLOWLOCK.fund_pct === 0.05);

// report only: the lib and the script never touch orders or the live run
for (const f of ['../lib/fcscalp/flowlock.mjs', './fcscalp/flowlock.mjs']) {
  const s = fs.readFileSync(new URL(f, import.meta.url), 'utf8');
  for (const bad of ['tryLive', 'placeOrder', 'exchange', 'fetch(', 'hl-info', 'insert ', 'update ', 'delete ']) assert.ok(!s.toLowerCase().includes(bad.toLowerCase()) || bad === 'update ' && !/\bupdate\s+\w+\s+set\b/i.test(s), `${f} has ${bad}`);
}
console.log('fcscalp-flowlock ok');
