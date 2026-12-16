// gr-3 gaprec RWA pair (owner 2026-12-01 "gaprec 실주문 경로 준비 (권장)"): plan, guards, compounding, dry and live
// open/close with a fake sidecar, auto promotion, and the scalp reconcile counting gr-3 legs. No network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.FCOPP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fcgap-live-test-'));
const { GR3, newGrBook, grLegUsd, grGuard, grPlan, grOpen, grClose, grBookClose, grPromote, grWantOn, grBusyCoins, grBusyKeys } = await import('../lib/fcgap/live.mjs');
const { stepDir, newDirBook, DIR_EXEC, grStopFile } = await import('../lib/fcopp/direxec.mjs');

const NOW = Date.parse('2026-12-01T10:00:00Z');
const XS = 'NVDA_24_5-USD';
// touch gap: lighter bid 100.3 vs extended ask 100.0 = about 30bp, minus 7.6bp fee = 22bp > 10bp
const TOB = (lbid = 100.3, eask = 100.0, ts = NOW) => ({ q: { NVDA: { cat: 'RWA',
  extended: { sym: XS, bid: eask - 0.02, ask: eask, ts }, lighter: { sym: 'NVDA', bid: lbid, ask: lbid + 0.02, ts } } } });
const BASE = (entry_T = NOW - 30_000, extra = {}) => ({ open: { 'NVDA:extended>lighter': { key: 'NVDA:extended>lighter', c: 'NVDA', cat: 'RWA', entry_T, funding_bps: 0.5, ...extra } } });

function fakeSidecar({ pos = {}, fill = () => 'all', free = 80 } = {}) {
  const calls = [];
  const p = { extended: { ...(pos.extended || {}) }, lighter: { ...(pos.lighter || {}) } };
  const fn = async (req, { live }) => {
    calls.push({ ...req, live });
    if (req.cmd === 'markets') return { ok: true, result: Object.fromEntries(req.syms.map((s) => [s, { size_step: '0.01', px_step: '0.01', min_size: '0.01', min_notional: req.venue === 'lighter' ? 10 : null }])) };
    if (req.cmd === 'state') return { ok: true, result: { equity: free, available: free, positions: Object.fromEntries(Object.entries(p[req.venue]).map(([s, size]) => [s, { size }])) } };
    if (req.cmd === 'order') {
      return { ok: true, result: req.orders.map((o) => {
        let q = fill(req.venue, o);
        q = q === 'all' ? Number(o.size) : Number(q);
        if (live && q) { const s = o.side === 'buy' ? 1 : -1; p[req.venue][o.sym] = Math.round(((p[req.venue][o.sym] || 0) + s * q) * 1e8) / 1e8; }
        return { client_id: o.client_id, status: live ? 'sent' : 'signed', filled: q, avg_px: live ? Number(o.limit_px) : 0 };
      }) };
    }
    return { ok: false, error: 'unknown' };
  };
  fn.calls = calls; fn.pos = p;
  return fn;
}

test('grLegUsd starts at $20 and compounds by realized net up to $100', () => {
  const b = newGrBook(NOW, 'live');
  assert.equal(grLegUsd(b), 20);
  b.tot.live = { n: 3, net: 12.5, peak: 12.5 };
  assert.equal(grLegUsd(b), 32.5);
  b.tot.live.net = 500;
  assert.equal(grLegUsd(b), 100);
  b.tot.live.net = -4;
  assert.equal(grLegUsd(b), 20);
  assert.equal(grLegUsd(b, 'dry'), 20);
});

test('grGuard: day loss waits, peak drop and poor record stop', () => {
  const b = newGrBook(NOW, 'live');
  assert.deepEqual(grGuard(b, 'live', NOW), { entry: true });
  b.days['2026-12-01'] = { live: { n: 2, net: -5, fees: 0, vol: 0 } };
  const d = grGuard(b, 'live', NOW);
  assert.equal(d.entry, false); assert.equal(d.stop, undefined); assert.match(d.why, /day net/);
  assert.equal(grGuard(b, 'live', NOW + 86_400_000).entry, true);
  b.tot.live = { n: 5, net: 2, peak: 17 };
  assert.match(grGuard(b, 'live', NOW + 86_400_000).stop, /peak drop/);
  const p = newGrBook(NOW, 'dry');
  p.closed = Array.from({ length: 10 }, () => ({ mode: 'dry', net: -0.01 }));
  assert.match(grGuard(p, 'dry', NOW).stop, /poor record/);
  p.closed[0].net = 1;
  assert.equal(grGuard(p, 'dry', NOW).entry, true);
});

test('grPlan follows fresh recorder RWA entries that still clear the fee at the touch', () => {
  const b = newGrBook(NOW, 'dry');
  const p = grPlan(b, BASE(), TOB(), NOW);
  assert.equal(p.opens.length, 1);
  assert.equal(p.opens[0].A, 'extended'); assert.equal(p.opens[0].B, 'lighter');
  // stale recorder entry, thin touch gap, stale quote, coin held by a scalp book, max open
  assert.equal(grPlan(b, BASE(NOW - 200_000), TOB(), NOW).opens.length, 0);
  assert.match(grPlan(b, BASE(), TOB(100.1), NOW).skipped[0].why, /touch gap/);
  assert.match(grPlan(b, BASE(), TOB(100.3, 100, NOW - 20_000), NOW).skipped[0].why, /stale/);
  assert.match(grPlan(b, BASE(), TOB(), NOW, { skip: new Set(['NVDA']) }).skipped[0].why, /another book/);
  assert.equal(grPlan(b, BASE(), TOB(), NOW, { entry: false }).opens.length, 0);
  const full = newGrBook(NOW, 'dry');
  for (const k of ['A', 'B', 'C']) full.open[`${k}:extended>lighter`] = { c: k, at: NOW, base_entry_T: 1, legs: [] };
  const base3 = { open: { ...BASE().open, ...Object.fromEntries(['A', 'B', 'C'].map((k) => [`${k}:extended>lighter`, { key: `${k}:extended>lighter`, entry_T: 1 }])) } };
  assert.match(grPlan(full, base3, TOB(), NOW).skipped[0].why, /max open 3/);
  // non RWA and other venues are not followed
  assert.equal(grPlan(b, { open: { x: { key: 'NVDA:extended>lighter', c: 'NVDA', cat: 'crypto', entry_T: NOW } } }, TOB(), NOW).opens.length, 0);
});

test('grPlan closes when the recorder closed, re-entered or max hold passed', () => {
  const b = newGrBook(NOW, 'dry');
  b.open['NVDA:extended>lighter'] = { c: 'NVDA', at: NOW - 3600_000, base_entry_T: NOW - 3600_000, legs: [] };
  assert.equal(grPlan(b, { open: {} }, TOB(), NOW).closes[0].why, 'recorder closed');
  assert.equal(grPlan(b, BASE(NOW - 10), TOB(), NOW).closes[0].why, 'recorder closed');
  assert.equal(grPlan(b, BASE(NOW - 3600_000), TOB(), NOW).closes.length, 0);
  assert.equal(grPlan(b, BASE(NOW - 3600_000), TOB(), NOW + 25 * 3600_000).closes[0].why, 'max hold');
});

test('dry open signs two taker IOC legs, sends nothing, fills at the touch; dry close books net', async () => {
  const call = fakeSidecar();
  const p = grPlan(newGrBook(NOW, 'dry'), BASE(), TOB(), NOW).opens[0];
  const r = await grOpen(p, TOB(), { call, live: false, legUsd: 20, now: NOW, tag: 1 });
  assert.equal(r.ok, true);
  const orders = call.calls.filter((c) => c.cmd === 'order');
  assert.equal(orders.length, 2);
  assert.ok(orders.every((o) => o.live === false && o.orders[0].reduce_only === false));
  assert.ok(!call.calls.some((c) => c.cmd === 'state'));
  assert.equal(orders.find((o) => o.venue === 'extended').orders[0].side, 'buy');
  assert.equal(orders.find((o) => o.venue === 'lighter').orders[0].side, 'sell');
  assert.equal(r.open.legs[0].px, 100); assert.equal(r.open.legs[1].px, 100.3);
  assert.equal(r.open.legs[0].size, 0.19); assert.equal(r.open.legs[1].size, -0.19);
  // gap closes: lighter bid 100.0 / ask 100.02, extended bid 100.0
  const t2 = TOB(100.0, 100.02, NOW + 3600_000);
  const c = await grClose(r.open, t2, 'recorder closed', { call, live: false, now: NOW + 3600_000 });
  assert.equal(c.ok, true);
  assert.ok(c.row.mark > 0.05 && c.row.fees > 0 && c.row.net < c.row.mark, JSON.stringify(c.row));
  const b = newGrBook(NOW, 'dry'); b.open[r.open.key] = r.open;
  grBookClose(b, c.row);
  assert.equal(b.tot.dry.n, 1); assert.equal(b.tot.dry.net, c.row.net); assert.equal(Object.keys(b.open).length, 0);
});

test('live open equalizes legs, live close goes flat, a stuck leg writes a stop', async () => {
  const call = fakeSidecar();
  const p = grPlan(newGrBook(NOW, 'live'), BASE(), TOB(), NOW).opens[0];
  const r = await grOpen(p, TOB(), { call, live: true, legUsd: 20, now: NOW, tag: 2 });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(call.pos.extended[XS], 0.19); assert.equal(call.pos.lighter.NVDA, -0.19);
  const c = await grClose(r.open, TOB(100.0, 100.02, NOW + 60_000), 'recorder closed', { call, live: true, now: NOW + 60_000, tag: 3 });
  assert.equal(c.ok, true, JSON.stringify(c));
  assert.equal(call.pos.extended[XS], 0); assert.equal(call.pos.lighter.NVDA, 0);

  // lighter fills 0.1 of 0.19 then the top up fills: legs end equal
  let n = 0;
  const half = fakeSidecar({ fill: (v, o) => (v === 'lighter' && !o.reduce_only && n++ === 0 ? 0.1 : 'all') });
  const r2 = await grOpen(p, TOB(), { call: half, live: true, legUsd: 20, now: NOW, tag: 4 });
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.equal(half.pos.extended[XS], -half.pos.lighter.NVDA);

  // lighter never fills: equalize trims extended reduce only, then nothing held
  const none = fakeSidecar({ fill: (v, o) => (v === 'lighter' ? 0 : 'all') });
  const r3 = await grOpen(p, TOB(), { call: none, live: true, legUsd: 20, now: NOW, tag: 5 });
  assert.equal(r3.ok, false);
  assert.equal(none.pos.extended[XS], 0);
  assert.ok(!r3.stop, JSON.stringify(r3));

  // close where lighter never fills: stop
  const call4 = fakeSidecar();
  const o4 = (await grOpen(p, TOB(), { call: call4, live: true, legUsd: 20, now: NOW, tag: 6 })).open;
  const stuck = async (req, opt) => (req.cmd === 'order' && req.venue === 'lighter' ? { ok: true, result: [{ status: 'sent', filled: 0 }] } : call4(req, opt));
  const c4 = await grClose(o4, TOB(100.0, 100.02, NOW + 60_000), 'recorder closed', { call: stuck, live: true, now: NOW + 60_000, tag: 7 });
  assert.equal(c4.ok, false); assert.match(c4.stop, /not flat/);
});

test('grPromote only proposes on dry + auto + ledger PASS + no stop, never live, no approval words', () => {
  const board = (v) => ({ ledger: [{ version: 'gaprec-1:rwa-fwd', verdict: v, n: 40, mean_net_bps: 12, days: 7, t_day: 2.4 }] });
  const mf = { mode: 'dry', auto_promote: true };
  assert.equal(grPromote(mf, board('COLLECTING'), false), null);
  assert.equal(grPromote(mf, board('PASS'), true), null);
  assert.equal(grPromote({ mode: 'dry', auto_promote: false }, board('PASS'), false), null);
  assert.equal(grPromote({ mode: 'live', auto_promote: true }, board('PASS'), false), null);
  const p = grPromote(mf, board('PASS'), false, NOW);
  assert.notEqual(p.mode, 'live'); assert.equal(p.kind, 'proposal'); assert.equal(p.needs, 'owner_approval');
  assert.equal('approved_by_owner' in p, false); assert.equal('approved_at' in p, false); assert.equal(p.promoted_on.n, 40);
  // a mode file that already carries approval words must not leak them into the proposal
  const q = grPromote({ ...mf, approved_by_owner: 'old', approved_at: '2026-12-01' }, board('PASS'), false, NOW);
  assert.equal('approved_by_owner' in q, false); assert.equal(q.mode, 'dry');
  console.log(`R08 PASS 입력 → grPromote: mode=${p.mode} kind=${p.kind} approved_by_owner 키=${'approved_by_owner' in p}`);
});

test('grWantOn, grBusyCoins and grBusyKeys only count live pairs and current busy', () => {
  const b = newGrBook(NOW, 'live');
  b.open.a = { mode: 'live', c: 'NVDA', legs: [{ venue: 'extended', sym: XS, size: 0.2 }, { venue: 'lighter', sym: 'NVDA', size: -0.2 }] };
  b.open.b = { mode: 'dry', c: 'TSLA', legs: [{ venue: 'lighter', sym: 'TSLA', size: -1 }] };
  assert.deepEqual(grWantOn(b, 'lighter'), { 'lighter:NVDA': -0.2 });
  assert.deepEqual([...grBusyCoins(b, NOW)], ['NVDA']);
  b.busy = { coins: ['AAPL'], keys: ['lighter:AAPL', `extended:AAPL_24_5-USD`], until: NOW + 1000 };
  assert.deepEqual([...grBusyKeys(b, 'lighter', NOW)], ['lighter:AAPL']);
  assert.deepEqual([...grBusyKeys(b, 'lighter', NOW + 2000)], []);
});

// stepDir on Lighter with a live gr-3 book holding NVDA
const LIM = { ...DIR_EXEC, venue: 'lighter', venue_stop: true };
const FNL = { venues: { lighter: { functional_ok: true, nets: ['mainnet'] } } };
const FAM = { id: 'tsmom-1h', family: 'tsmom', tf: '1h', coins: ['BTC', 'NVDA'], on: true, signals: { BTC: { side: 0 }, NVDA: { vid: 'v2', side: 1, ts_in: NOW / 1000 - 600 } } };
const getMids = async () => ({ BTC: 60000, NVDA: 100 });
const grLive = (extra = {}) => ({ mode: 'live', open: { 'NVDA:extended>lighter': { mode: 'live', c: 'NVDA', legs: [{ venue: 'extended', sym: XS, size: 0.2 }, { venue: 'lighter', sym: 'NVDA', size: -0.2 }] } }, busy: null, ...extra });

test('stepDir counts gr-3 legs, keeps the scalp book off the coin, and stops only gr-3 on a gr mismatch', async () => {
  const ok = fakeSidecar({ pos: { lighter: { NVDA: -0.2 } } });
  const ev = await stepDir({ book: newDirBook(), mode: 'live', fam: FAM, call: ok, getMids, now: NOW, lim: LIM, functional: FNL, pairBook: { open: [] }, vfBook: null, grBook: grLive() });
  assert.deepEqual(ev.errors, []);
  assert.equal(ev.opened.length, 0);
  assert.ok(ev.skipped.some((s) => s.coin === 'NVDA' && /gr-3/.test(s.why)), JSON.stringify(ev.skipped));
  assert.ok(!fs.existsSync(grStopFile()));

  const off = fakeSidecar({ pos: { lighter: { NVDA: -0.1 } } });
  const ev2 = await stepDir({ book: newDirBook(), mode: 'live', fam: FAM, call: off, getMids, now: NOW, lim: LIM, functional: FNL, pairBook: { open: [] }, vfBook: null, grBook: grLive() });
  assert.match(ev2.errors[0].error, /gr reconcile/);
  assert.ok(fs.existsSync(grStopFile()));
  assert.ok(!ev2.errors.some((e) => /lighter stopped|dir exec stopped/.test(e.error)));
  fs.rmSync(grStopFile());

  const mid = fakeSidecar({ pos: { lighter: { NVDA: -0.1 } } });
  const ev3 = await stepDir({ book: newDirBook(), mode: 'live', fam: FAM, call: mid, getMids, now: NOW, lim: LIM, functional: FNL, pairBook: { open: [] }, vfBook: null, grBook: grLive({ busy: { coins: ['NVDA'], keys: ['lighter:NVDA', `extended:${XS}`], until: NOW + 60_000 } }) });
  assert.deepEqual(ev3.errors, []);
  assert.ok(!fs.existsSync(grStopFile()));

  // a dry gr-3 book never counts as wanted: a real stray NVDA position still stops the scalp venue
  const stray = fakeSidecar({ pos: { lighter: { NVDA: -0.2 } } });
  const ev4 = await stepDir({ book: newDirBook(), mode: 'live', fam: FAM, call: stray, getMids, now: NOW, lim: LIM, functional: FNL, pairBook: { open: [] }, vfBook: null, grBook: { ...grLive(), open: { x: { ...grLive().open['NVDA:extended>lighter'], mode: 'dry' } } } });
  assert.ok(ev4.errors.some((e) => /lighter stopped/.test(e.error)), JSON.stringify(ev4.errors));
});
