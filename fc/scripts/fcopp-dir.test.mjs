// dir-2: family gate (dirgate.mjs) and the directional live path (direxec.mjs), plus reconcile counting dir_book.json.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.FCOPP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fcopp-dir-test-'));
const D = process.env.FCOPP_DIR;
const { judgeFamily, judgeSide, sideOn, familySignals, FAMILY_GATE, SIDE_GATE } = await import('../lib/fcopp/dirgate.mjs');
const { planDir, dirSize, stepDir, newDirBook, awareOk, readDirMode, setDirMode, DIR_EXEC, effectiveMode, ledgerStats, readLedger, ledgerFile, closeNet } = await import('../lib/fcopp/direxec.mjs');
const { reconcile, dirWant, EXEC } = await import('../lib/fcopp/exec.mjs');

const FAM = { id: 'tsmom-1h', family: 'tsmom', tf: '1h', coins: ['BTC', 'ETH'] };
const NOW = Date.parse('2026-11-21T10:40:00Z');
const TS = NOW / 1000 - 3600;   // lab trade one hour old

test('judgeFamily dedupes the same event across variants and splits long and short', () => {
  const t = [];
  for (let i = 0; i < 40; i++) {
    const ev = { family: 'tsmom', tf: '1h', coin: i % 2 ? 'BTC' : 'ETH', ts_in: 1000 + i, side: i % 3 ? -1 : 1, bps: 50 + (i % 5) * 10 };
    t.push({ ...ev, vid: 'a' }, { ...ev, vid: 'b' });   // two variants, same event
  }
  t.push({ family: 'tsmom', tf: '4h', coin: 'BTC', ts_in: 1, side: 1, bps: -999, vid: 'x' });   // other tf ignored
  const f = judgeFamily(t, FAM, FAMILY_GATE, 1040_000);
  assert.equal(f.n, 40);
  assert.equal(f.long.n + f.short.n, 40);
  assert.equal(f.on, true);
  assert.equal(f.sides[-1].on, true);    // 26 short events
  assert.equal(f.sides[1].on, false);    // 14 long events < 15
  const few = judgeFamily(t.slice(0, 20), FAM, FAMILY_GATE, 1040_000);
  assert.equal(few.on, false);
  assert.ok(FAMILY_GATE.n === 30 && FAMILY_GATE.t === 2);
});

test('familySignals takes the champion (most closed trades) and its latest open trade', () => {
  const rows = [
    { vid: 'v1', family: 'tsmom', tf: '1h', coin: 'BTC', n: 10, t: 1 },
    { vid: 'v2', family: 'tsmom', tf: '1h', coin: 'BTC', n: 20, t: 0.5 },
    { vid: 'v3', family: 'tsmom', tf: '1h', coin: 'ETH', n: 5, t: 1 },
  ];
  const open = [{ vid: 'v2', ts_in: 100, side: -1, entry: 60000 }, { vid: 'v2', ts_in: 200, side: 1, entry: 61000 }, { vid: 'v1', ts_in: 300, side: -1, entry: 1 }];
  const s = familySignals(rows, open, FAM);
  assert.deepEqual(s.BTC, { vid: 'v2', n: 20, side: 1, ts_in: 200, entry: 61000 });
  assert.equal(s.ETH.side, 0);
});

const famOn = (sig = {}) => ({ ...FAM, on: true, signals: { BTC: { vid: 'v2', side: -1, ts_in: TS }, ETH: { side: 0 }, ...sig } });

test('planDir opens only when the gate is on, the lab trade is fresh and not already used', () => {
  const book = newDirBook();
  const mids = { BTC: 60000, ETH: 3000 };
  assert.deepEqual(planDir({ fam: famOn(), book, mids, now: NOW }).map((a) => [a.coin, a.kind, a.side]), [['BTC', 'open', -1]]);
  assert.equal(planDir({ fam: { ...famOn(), on: false }, book, mids, now: NOW }).length, 0);
  const old = planDir({ fam: famOn({ BTC: { vid: 'v2', side: -1, ts_in: NOW / 1000 - 13 * 3600 } }), book, mids, now: NOW });
  assert.equal(old[0].kind, 'skip');
  assert.equal(planDir({ fam: famOn(), book: { ...book, used: { BTC: TS } }, mids, now: NOW }).length, 0);
  assert.equal(planDir({ fam: famOn(), book, mids, now: NOW, dayLossHit: true })[0].why, 'day loss cap');
});

test('planDir closes on lab exit or flip even with the gate off, and on the hard stop', () => {
  const pos = { coin: 'BTC', venue: 'hyperliquid', side: -1, size: 0.0003, px: 60000, lab_ts: TS };
  const book = { ...newDirBook(), open: { BTC: pos } };
  assert.equal(planDir({ fam: { ...famOn({ BTC: { side: 0 } }), on: false }, book, mids: { BTC: 60000 }, now: NOW })[0].reason, 'lab_exit');
  assert.equal(planDir({ fam: famOn({ BTC: { vid: 'v2', side: 1, ts_in: TS + 3600 } }), book, mids: { BTC: 60000 }, now: NOW })[0].reason, 'lab_exit');
  assert.equal(planDir({ fam: famOn(), book, mids: { BTC: 60000 }, now: NOW }).length, 0);   // same trade, holding
  const stop = planDir({ fam: famOn(), book, mids: { BTC: 60000 * 1.041 }, now: NOW });
  assert.equal(stop[0].reason, 'stop');
});

test('dirSize: 1x, clamped share of equity, floored to step, refuses under min notional', () => {
  const mk = { size_step: 0.00001, min_notional: 10 };
  assert.deepEqual(dirSize({ equity: 80, px: 60000, market: mk }), { size: 0.00033, usd: 19.8 });
  assert.equal(dirSize({ equity: 1000, px: 60000, market: mk }).usd <= DIR_EXEC.max_usd, true);
  assert.equal(dirSize({ equity: 5, px: 60000, market: mk }).size, 0);
  assert.equal(dirSize({ equity: 80, px: 60000, market: { size_step: 0.001, min_notional: 10 } }).size, 0);
});

function fakeCall({ positions = {}, equity = 80, filled = null } = {}) {
  const calls = [];
  const fn = async (req, { live }) => {
    calls.push({ ...req, live });
    if (req.cmd === 'state') return { ok: true, result: { equity, available: equity, positions } };
    if (req.cmd === 'markets') return { ok: true, result: Object.fromEntries(req.syms.map((s) => [s, { size_step: 0.00001, px_step: 1, min_notional: 10 }])) };
    if (req.cmd === 'order') return { ok: true, result: req.orders.map((o) => ({ client_id: o.client_id, status: 'sent', filled: filled ?? (o.side === 'buy' ? 1 : -1) * Number(o.size), avg_px: Number(o.limit_px) })) };
    return { ok: false, error: 'unknown' };
  };
  fn.calls = calls;
  return fn;
}
const getMids = async () => ({ BTC: 60000, ETH: 3000 });
const FN = { venues: { hyperliquid: { functional_ok: true, nets: ['mainnet'] } } };

test('stepDir dry: simulated fill at mid, no live order call', async () => {
  const book = newDirBook();
  const call = fakeCall();
  const ev = await stepDir({ book, mode: 'dry', fam: famOn(), call, getMids, now: NOW });
  assert.equal(ev.opened.length, 1);
  assert.equal(book.open.BTC.side, -1);
  assert.equal(book.open.BTC.px, 60000);
  // fee kept to 6 decimals, not cents: a $20 order on a 2.5bp venue pays $0.005, which r2 stored as 0 (2026-11-24)
  const o = book.open.BTC, want = Math.round(o.size * o.px * 4.5e-4 * 1e6) / 1e6;
  assert.equal(o.fee_usd, want);
  assert.notEqual(o.fee_usd, Math.round(want * 100) / 100);
  assert.ok(call.calls.every((c) => c.cmd !== 'order'));
  const ev2 = await stepDir({ book, mode: 'dry', fam: famOn({ BTC: { side: 0 } }), call, getMids, now: NOW + 3600_000 });
  assert.equal(ev2.closed[0].reason, 'lab_exit');
  assert.equal(Object.keys(book.open).length, 0);
});

test('stepDir live: reconcile counts the pair book HL legs, sends an IOC sell, then a reduce only close', async () => {
  const book = newDirBook();
  const pairBook = { open: [{ long: { venue: 'hyperliquid', sym: 'SOL', size: 2 }, short: { venue: 'lighter', sym: 'SOL', size: 2 } }] };
  const call = fakeCall({ positions: { SOL: { size: 2 } } });
  const ev = await stepDir({ book, mode: 'live', fam: famOn(), call, getMids, now: NOW, functional: FN, pairBook });
  assert.deepEqual(ev.errors, []);
  const o = call.calls.find((c) => c.cmd === 'order');
  assert.equal(o.live, true);
  assert.equal(o.orders[0].side, 'sell');
  assert.equal(o.orders[0].reduce_only, false);
  assert.ok(Number(o.orders[0].limit_px) < 60000);
  const call2 = fakeCall({ positions: { SOL: { size: 2 }, BTC: { size: -book.open.BTC.size } } });
  const ev2 = await stepDir({ book, mode: 'live', fam: famOn({ BTC: { side: 0 } }), call: call2, getMids, now: NOW + 3600_000, functional: FN, pairBook });
  assert.equal(ev2.closed.length, 1);
  assert.equal(call2.calls.find((c) => c.cmd === 'order').orders[0].reduce_only, true);
});

test('stepDir live: an unexpected HL position stops the dir path; not functional blocks orders', async () => {
  const book = newDirBook();
  const ev = await stepDir({ book, mode: 'live', fam: famOn(), call: fakeCall({ positions: { ETH: { size: 1 } } }), getMids, now: NOW, functional: FN });
  assert.match(ev.errors[0].error, /reconcile/);
  assert.ok(fs.existsSync(path.join(D, 'dir_exec.STOP')));
  assert.equal(readDirMode().mode, 'off');
  fs.rmSync(path.join(D, 'dir_exec.STOP'));
  const call = fakeCall();
  const ev2 = await stepDir({ book, mode: 'live', fam: famOn(), call, getMids, now: NOW, functional: null });
  assert.match(ev2.errors[0].error, /functional_ok/);
  assert.ok(call.calls.every((c) => c.cmd !== 'order'));
});

test('mode: live needs owner approval; awareOk needs both engine markers fresh', () => {
  assert.throws(() => setDirMode('live', '', { approved_by_owner: '', approved_at: '2026-11-21T00:00:00Z' }));
  setDirMode('live', 't', { approved_by_owner: '묶음 게이트+실주문 연결', approved_at: '2026-11-20T00:00:00Z' });
  assert.equal(readDirMode().mode, 'live');
  setDirMode('off');
  assert.equal(awareOk(NOW, DIR_EXEC, {}).ok, false);
  assert.deepEqual(awareOk(NOW, DIR_EXEC, { 'run.mjs': { at: NOW - 3600_000 } }).missing, ['pulse.mjs']);
  assert.equal(awareOk(NOW, DIR_EXEC, { 'run.mjs': { at: NOW }, 'pulse.mjs': { at: NOW - 3600_000 } }).ok, true);
});

test('exec reconcile counts dir_book.json and writes the aware marker', async () => {
  const dirBook = { open: { BTC: { venue: 'hyperliquid', side: -1, size: 0.0003 } } };
  assert.deepEqual(dirWant(dirBook), { 'hyperliquid:BTC': -0.0003 });
  const call = async (req) => ({ ok: true, result: { equity: 80, positions: req.venue === 'hyperliquid' ? { BTC: { size: -0.0003 } } : {} } });
  const lim = { ...EXEC, venues: ['hyperliquid', 'lighter'] };
  assert.deepEqual(await reconcile({ open: [] }, call, lim, null, null, dirWant(dirBook)), []);
  assert.equal((await reconcile({ open: [] }, call, lim, null, null, {})).length, 1);
  const m = JSON.parse(fs.readFileSync(path.join(D, 'dir_aware.json'), 'utf8'));
  assert.ok(Object.values(m).some((x) => x.pid === process.pid));
});

test('stepDir: a mids failure (HL budget busy) is an error, not a crash', async () => {
  const book = newDirBook();
  const busy = async () => { const e = new Error('busy'); e.code = 'HL_BUDGET_BUSY'; throw e; };
  const ev = await stepDir({ book, mode: 'dry', fam: famOn(), call: fakeCall(), getMids: busy, now: NOW });
  assert.match(ev.errors[0].error, /HL_BUDGET_BUSY/);
  assert.equal(Object.keys(book.open).length, 0);
});

test('planDir watch mode: hard stop at 300bp, wide trail after +400bp gives back 200bp, never opens or lab exits', () => {
  const pos = { coin: 'BTC', venue: 'hyperliquid', side: 1, size: 0.0003, px: 60000, lab_ts: TS, peak_bps: 0 };
  const W = { now: NOW, fam: { coins: ['BTC'], signals: {}, on: false }, watchOnly: true };
  const bk = (p) => ({ ...newDirBook(), open: { BTC: { ...pos, ...p } } });
  assert.equal(planDir({ ...W, book: bk(), mids: { BTC: 60000 } }).length, 0);              // lab signal gone, watch ignores it
  assert.equal(planDir({ ...W, book: bk(), mids: { BTC: 60000 * 0.969 } })[0].reason, 'stop');   // -310bp
  assert.equal(planDir({ ...W, book: bk(), mids: { BTC: 60000 * 1.045 } }).length, 0);      // +450bp, running
  assert.equal(planDir({ ...W, book: bk({ peak_bps: 450 }), mids: { BTC: 60000 * 1.03 } }).length, 0);   // gave back 150
  const t = planDir({ ...W, book: bk({ peak_bps: 450 }), mids: { BTC: 60000 * 1.024 } });                // gave back 210
  assert.equal(t[0].reason, 'trail');
  assert.equal(planDir({ ...W, book: bk({ peak_bps: 350 }), mids: { BTC: 60000 * 1.01 } }).length, 0);   // never armed
  // short side mirrors
  assert.equal(planDir({ ...W, book: bk({ side: -1, peak_bps: 500 }), mids: { BTC: 60000 * 0.975 } })[0].reason, 'trail');
  assert.equal(planDir({ ...W, book: { ...newDirBook(), open: {} }, mids: {} }).length, 0);
});

test('stepDir watch: tracks the peak, closes on the trail, records every fill; no state call', async () => {
  const book = newDirBook();
  const call = fakeCall();
  const ev0 = await stepDir({ book, mode: 'dry', fam: famOn({ BTC: { vid: 'v2', side: 1, ts_in: TS } }), call, getMids, now: NOW });
  assert.equal(ev0.fills[0].kind, 'open');
  const c2 = fakeCall();
  await stepDir({ book, mode: 'dry', fam: null, call: c2, getMids: async () => ({ BTC: 60000 * 1.05 }), now: NOW + 60e3, watchOnly: true });
  assert.equal(book.open.BTC.peak_bps, 500);
  assert.ok(c2.calls.every((c) => c.cmd !== 'state'));
  const ev = await stepDir({ book, mode: 'dry', fam: null, call: c2, getMids: async () => ({ BTC: 60000 * 1.029 }), now: NOW + 120e3, watchOnly: true });
  assert.equal(ev.closed[0].reason, 'trail');
  assert.equal(ev.fills[0].kind, 'close');
  assert.equal(ev.fills[0].peak_bps, 500);
  assert.equal(Object.keys(book.open).length, 0);
  const empty = await stepDir({ book, mode: 'dry', fam: null, call: c2, getMids: async () => { throw new Error('no call expected'); }, now: NOW, watchOnly: true });
  assert.deepEqual(empty.errors, []);
});

test('ledgerStats and effectiveMode', () => {
  const rows = [{ kind: 'open', fee_usd: 0.01 }, { kind: 'close', pnl_usd: 1, bps: 100, reason: 'trail', fee_usd: 0.01 }, { kind: 'close', pnl_usd: -0.5, bps: -50, reason: 'stop', fee_usd: 0.01 }];
  const s = ledgerStats(rows);
  assert.equal(s.closes, 2); assert.equal(s.win_rate, 0.5); assert.equal(s.pnl_usd, 0.5); assert.equal(s.mean_bps, 25); assert.equal(s.by_reason.stop.n, 1);
  assert.deepEqual(readLedger('dry'), []);
  assert.match(ledgerFile('live'), /dir_trades\.jsonl$/);
  assert.equal(effectiveMode({ mode: 'live' }, { ok: false, missing: ['run.mjs'] }).mode, 'dry');
  assert.equal(effectiveMode({ mode: 'live' }, { ok: true }).mode, 'live');
});

test('closeNet: a Lighter close written with fee 0 is re-netted with the account taker on both legs', () => {
  const r = { kind: 'close', venue: 'lighter', size: 1, entry: 100, pnl_usd: 0.1, bps: 10, fee_usd: 0, reason: 'cell_trail' };
  const n = closeNet(r);
  assert.equal(n.refeed, true);
  assert.ok(Math.abs(n.pnl_usd - (0.1 - 2 * 2.8 / 1e4 * 100)) < 1e-9);
  assert.ok(Math.abs(n.net_bps - 4.4) < 1e-9);
  assert.equal(closeNet({ ...r, fee_usd: 0.05 }).refeed, false);
  const s = ledgerStats([r, { ...r, pnl_usd: -0.2, bps: -20, reason: 'cell_stop' }]);
  assert.equal(s.refeed, 2); assert.equal(s.mean_bps, -5); assert.equal(s.mean_net_bps, -10.6);
});

test('dir-4 judgeSide: recent window only, and a side whose last events lose is braked', () => {
  const now = 100 * 86400 * 1000;
  const mk = (day, bps, side = -1) => ({ coin: 'BTC', ts_in: day * 86400, side, bps });
  const good = Array.from({ length: 20 }, (_, i) => mk(90 + i * 0.4, i % 4 ? 200 : -100));
  assert.equal(judgeSide(good, -1, now).on, true);
  assert.equal(judgeSide(good, 1, now).on, false);
  const old = good.map((e) => ({ ...e, ts_in: e.ts_in - 30 * 86400 }));   // same events, a month older: out of the window
  assert.match(judgeSide(old, -1, now).why, /^n 0/);
  const turned = [...good, ...Array.from({ length: SIDE_GATE.recent }, (_, i) => mk(98 + i * 0.1, -150))];
  const s = judgeSide(turned, -1, now);
  assert.equal(s.on, false);
  assert.match(s.why, /last 8/);
});

test('dir-4 planDir opens only on the side whose gate is on', () => {
  const book = newDirBook();
  const mids = { BTC: 60000, ETH: 3000 };
  const shortOnly = { ...famOn(), on: true, sides: { 1: { on: false }, [-1]: { on: true } } };
  assert.equal(planDir({ fam: shortOnly, book, mids, now: NOW }).filter((a) => a.kind === 'open').length, 1);
  const longSig = { ...shortOnly, signals: { BTC: { vid: 'v2', side: 1, ts_in: TS }, ETH: { side: 0 } } };
  assert.equal(planDir({ fam: longSig, book, mids, now: NOW }).length, 0);
  assert.equal(sideOn({ on: true }, 1), true);   // verdict without sides falls back to the family flag
});

test('dir-5 entry window is 12h and the family covers XRP', async () => {
  const { DIR_FAMILIES } = await import('../lib/fcopp/dirgate.mjs');
  assert.equal(DIR_EXEC.max_age_h, 12);
  assert.deepEqual([...DIR_FAMILIES[0].coins], ['BTC', 'ETH', 'XRP']);
  const nine = planDir({ fam: famOn({ BTC: { vid: 'v2', side: -1, ts_in: NOW / 1000 - 9 * 3600 } }), book: newDirBook(), mids: { BTC: 60000, ETH: 3000 }, now: NOW });
  assert.equal(nine[0].kind, 'open');
});

test('planDir: cell stop and hold time close at once, noEntry skips new entries but not exits', () => {
  const pos = { coin: 'BTC', venue: 'hyperliquid', side: -1, size: 0.0003, px: 60000, lab_ts: TS, stop: 60600, exit_at: NOW + 3600_000 };
  const book = { ...newDirBook(), open: { BTC: pos } };
  assert.equal(planDir({ fam: famOn(), book, mids: { BTC: 60700 }, now: NOW })[0].reason, 'cell_stop');
  assert.equal(planDir({ fam: famOn(), book, mids: { BTC: 60000 }, now: NOW + 3600_000 })[0].reason, 'time');
  assert.equal(planDir({ fam: famOn(), book, mids: { BTC: 60000 }, now: NOW }).length, 0);
  assert.equal(planDir({ fam: famOn(), book, mids: { BTC: 60700 }, now: NOW, noEntry: 'crash' })[0].reason, 'cell_stop');
  const long = planDir({ fam: famOn({ BTC: { vid: 'v2', side: 1, ts_in: TS } }), book: newDirBook(), mids: { BTC: 60000 }, now: NOW, noEntry: 'crash guard' });
  assert.deepEqual(long.map((a) => [a.kind, a.why]), [['skip', 'crash guard']]);
  // a gate passed short of a dir family enters under the crash guard, a scalp short does not, the coin drop still blocks it
  const short = planDir({ fam: famOn(), book: newDirBook(), mids: { BTC: 60000 }, now: NOW, noEntry: 'crash guard' });
  assert.deepEqual(short.map((a) => [a.kind, a.side]), [['open', -1]]);
  const scalp = planDir({ fam: { ...famOn(), id: 'scalp' }, book: newDirBook(), mids: { BTC: 60000 }, now: NOW, noEntry: 'crash guard' });
  assert.deepEqual(scalp.map((a) => [a.kind, a.why]), [['skip', 'crash guard']]);
  const coin = planDir({ fam: famOn(), book: newDirBook(), mids: { BTC: 60000 }, now: NOW, noEntry: 'crash guard', coinBlock: { BTC: 'coin drop' } });
  assert.deepEqual(coin.map((a) => [a.kind, a.why]), [['skip', 'coin drop']]);
  const shortOff = planDir({ fam: { ...famOn(), sides: { 1: { on: true }, '-1': { on: false } } }, book: newDirBook(), mids: { BTC: 60000 }, now: NOW, noEntry: 'crash guard' });
  assert.equal(shortOff.length, 0);
});

test('planDir: coinBlock skips only that coin\'s new entry, exits on it stay', () => {
  const blocked = planDir({ fam: famOn(), book: newDirBook(), mids: { BTC: 60000 }, now: NOW, coinBlock: { BTC: 'coin drop: BTC 1h -3.5%' } });
  assert.deepEqual(blocked.map((a) => [a.kind, a.why]), [['skip', 'coin drop: BTC 1h -3.5%']]);
  assert.equal(planDir({ fam: famOn(), book: newDirBook(), mids: { BTC: 60000 }, now: NOW, coinBlock: { ETH: 'x' } })[0].kind, 'open');
  const pos = { coin: 'BTC', venue: 'hyperliquid', side: -1, size: 0.0003, px: 60000, lab_ts: TS, stop: 60600 };
  assert.equal(planDir({ fam: famOn(), book: { ...newDirBook(), open: { BTC: pos } }, mids: { BTC: 60700 }, now: NOW, coinBlock: { BTC: 'x' } })[0].reason, 'cell_stop');
});

test('stepDir dry: a signal entry keeps its stop, hold end and source on the position', async () => {
  const book = newDirBook();
  const fam = famOn({ BTC: { vid: 'v2', side: -1, ts_in: TS, stop: 61000, hold_h: 72, src: 'signal' } });
  const ev = await stepDir({ book, mode: 'dry', fam, call: fakeCall(), getMids, now: NOW });
  assert.equal(ev.opened.length, 1);
  assert.equal(book.open.BTC.stop, 61000);
  assert.equal(book.open.BTC.exit_at, TS * 1000 + 24 * 3600_000);   // a 72 h cell is cut at 24 h (owner 2026-11-21 단타만)
  assert.equal(book.open.BTC.src, 'signal');
  assert.equal(ev.fills[0].src, 'signal');
});

test('planDir: every entry carries a hold end within 24 h, a lab mirror signal without hold_h too', () => {
  const lab = planDir({ fam: famOn({ BTC: { vid: 'v1', side: 1, ts_in: TS } }), book: newDirBook(), mids: { BTC: 60000 }, now: NOW });
  assert.equal(lab[0].kind, 'open');
  assert.equal(lab[0].exit_at, TS * 1000 + 24 * 3600_000);
  const short = planDir({ fam: famOn({ BTC: { vid: 'v1', side: 1, ts_in: TS, hold_h: 6 } }), book: newDirBook(), mids: { BTC: 60000 }, now: NOW });
  assert.equal(short[0].exit_at, TS * 1000 + 6 * 3600_000);
});

test('stepDir live: a close IOC that finds no liquidity retries at once with 2x then 4x the cap; an open never retries', async () => {
  const book = newDirBook();
  await stepDir({ book, mode: 'live', fam: famOn(), call: fakeCall(), getMids, now: NOW, functional: FN });
  const size = book.open.BTC.size;
  let n = 0;
  const base = fakeCall({ positions: { BTC: { size: -size } } });
  const call = async (req, o) => {
    if (req.cmd === 'order' && n++ < 2) { base.calls.push({ ...req, ...o }); return { ok: true, result: req.orders.map((x) => ({ client_id: x.client_id, status: 'error', error: 'Order could not immediately match against any resting orders. asset=0', filled: 0 })) }; }
    return base(req, o);
  };
  const ev = await stepDir({ book, mode: 'live', fam: famOn({ BTC: { side: 0 } }), call, getMids, now: NOW + 3600_000, functional: FN });
  const px = base.calls.filter((c) => c.cmd === 'order').map((c) => Number(c.orders[0].limit_px));
  assert.equal(px.length, 3);
  assert.ok(px[0] < px[1] && px[1] < px[2]);   // a buy back: each retry allows a higher price
  assert.equal(ev.retries, 2);
  assert.equal(ev.closed.length, 1);
  assert.equal(Object.keys(book.open).length, 0);
  // an open that does not fill is not chased
  const b2 = newDirBook();
  let m = 0;
  const c2 = async (req, o) => (req.cmd === 'order' ? (m++, { ok: true, result: req.orders.map((x) => ({ client_id: x.client_id, status: 'error', error: 'Order could not immediately match' })) }) : fakeCall()(req, o));
  await stepDir({ book: b2, mode: 'live', fam: famOn(), call: c2, getMids, now: NOW, functional: FN });
  assert.equal(m, 1);
});

// ── a position the venue closed on its own (liquidation, ADL, by hand), owner 2026-11-22 ──
const { gonePositions, closingFills, absorbGone, checkGone, liqReason, pairWantOn } = await import('../lib/fcopp/direxec.mjs');
const LIM0 = { ...DIR_EXEC, venue: 'lighter', gone_recheck_ms: 0 };
const pos = (coin, side, size, px, extra = {}) => ({ coin, side, size, px, at: NOW - 3600_000, fee_usd: 0.01, vid: 'v1', ...extra });

test('liqReason maps every venue kind', () => {
  for (const k of ['liquidation', 'BustTrade', 'bust', 'Liquidate']) assert.equal(liqReason(k), 'liquidation', k);
  for (const k of ['deleverage', 'AdlTrade', 'adl', 'autodeleverage']) assert.equal(liqReason(k), 'adl', k);
  for (const k of ['trade', null, undefined, 'spot']) assert.equal(liqReason(k), null, String(k));
});

test('gonePositions: missing, smaller and flipped positions; pair legs are netted out', () => {
  const book = { open: { HYPE: pos('HYPE', -1, 2, 30), ENA: pos('ENA', 1, 120, 0.5), UNI: pos('UNI', 1, 2.6, 8), SOL: pos('SOL', 1, 1, 150) } };
  const have = { 'lighter:ENA': 60, 'lighter:UNI': 2.6, 'lighter:SOL': -1 + 0, 'lighter:BTC': 0.01 };
  const g = gonePositions({ book, have, V: 'lighter', lim: LIM0 });
  const by = Object.fromEntries(g.map((x) => [x.coin, x]));
  assert.equal(by.HYPE.gone, 2);           // gone entirely
  assert.equal(by.ENA.gone, 60);           // half gone
  assert.equal(by.UNI, undefined);         // still held
  assert.equal(by.SOL, undefined);         // opposite side on the venue: not this check's call
  // a carry leg of the same coin on the same venue: the dir position is still there
  const pw = pairWantOn({ open: [{ long: { venue: 'lighter', sym: 'UNI', size: 1 }, short: { venue: 'binance', sym: 'UNI', size: 1 } }] }, 'lighter');
  assert.equal(gonePositions({ book: { open: { UNI: pos('UNI', 1, 2.6, 8) } }, have: { 'lighter:UNI': 3.6 }, V: 'lighter', pairWant: pw, lim: LIM0 }).length, 0);
  assert.equal(gonePositions({ book: { open: { UNI: pos('UNI', 1, 2.6, 8) } }, have: { 'lighter:UNI': 1 }, V: 'lighter', pairWant: pw, lim: LIM0 })[0].gone, 2.6);
  // a dry pair leg never reaches the venue, so it is not a want (2026-11-23 extended stopped on dry XMR·ZRO legs)
  assert.deepEqual(pairWantOn({ open: [{ mode: 'dry', long: { venue: 'extended', sym: 'XMR-USD', size: 0.03 }, short: { venue: 'lighter', sym: 'XMR', size: 0.03 } }] }, 'extended'), {});
  assert.deepEqual(pairWantOn({ open: [{ mode: 'live', long: { venue: 'extended', sym: 'ZRO-USD', size: 14 } }] }, 'extended'), { 'extended:ZRO-USD': 14 });
});

test('closingFills: opposite side after entry, newest first, up to the gone size, liquidation kind kept', () => {
  const g = { pos: pos('HYPE', -1, 2, 30), gone: 2 };
  const fills = [
    { sym: 'HYPE', side: 'buy', size: 1.5, px: 31, at: NOW - 1000, fee_usd: 0.03, kind: 'liquidation' },
    { sym: 'HYPE', side: 'buy', size: 1, px: 30.5, at: NOW - 2000, fee_usd: 0.02, kind: 'trade' },
    { sym: 'HYPE', side: 'sell', size: 2, px: 30, at: NOW - 3600_000, fee_usd: 0.02, kind: 'trade' },   // the entry
    { sym: 'HYPE', side: 'buy', size: 5, px: 20, at: NOW - 9e6, kind: 'trade' },                        // before the entry
  ];
  const c = closingFills(g, fills, 'HYPE');
  assert.equal(c.q, 2);
  assert.ok(Math.abs(c.px - (1.5 * 31 + 0.5 * 30.5) / 2) < 1e-9);
  assert.equal(c.liq, 'liquidation');
  assert.equal(c.at, NOW - 1000);
  assert.equal(closingFills(g, null, 'HYPE').q, 0);
});

test('absorbGone: liquidation closes the book at the fill price, ledger row tagged, day pnl moves', async () => {
  const book = { ...newDirBook(), open: { HYPE: pos('HYPE', -1, 2, 30) } };
  const fills = [{ sym: 'HYPE', side: 'buy', size: 2, px: 31, at: NOW - 500, fee_usd: 0.04, kind: 'liquidation' }];
  const r = await absorbGone({ book, have: {}, V: 'lighter', now: NOW, lim: LIM0, fillsOf: async () => fills, reread: async () => ({}) });
  assert.equal(r.closed.length, 1);
  assert.equal(r.closed[0].reason, 'liquidation');
  assert.equal(r.closed[0].reason_ko, '강제 청산');
  assert.equal(r.closed[0].pnl_usd, -2.05);          // short 2 from 30 to 31 = -2, fees 0.04 + 0.01
  assert.equal(book.open.HYPE, undefined);
  assert.equal(book.closed.at(-1).external, true);
  assert.equal(r.fills[0].kind, 'close');
  assert.equal(r.fills[0].at, NOW - 500);
  assert.equal(r.fills[0].external, true);
  assert.equal(book.days[new Date(NOW).toISOString().slice(0, 10)].pnl_usd, -2.05);
});

test('absorbGone: no closing fill and the venue holds it again = left alone; no fill but gone twice = external at the mid', async () => {
  const b1 = { ...newDirBook(), open: { ENA: pos('ENA', 1, 120, 0.5) } };
  const r1 = await absorbGone({ book: b1, have: {}, V: 'lighter', now: NOW, lim: LIM0, fillsOf: async () => [], reread: async () => ({ 'lighter:ENA': 120 }) });
  assert.equal(r1.closed.length, 0);
  assert.equal(r1.skipped[0].why, 'venue holds it again');
  assert.ok(b1.open.ENA);
  const b2 = { ...newDirBook(), open: { ENA: pos('ENA', 1, 120, 0.5) } };
  const r2 = await absorbGone({ book: b2, have: { 'lighter:ENA': 40 }, V: 'lighter', now: NOW, lim: LIM0, fillsOf: async () => [], reread: async () => ({ 'lighter:ENA': 40 }), mids: { ENA: 0.55 } });
  assert.equal(r2.closed[0].reason, 'external');
  assert.equal(r2.closed[0].px_src, 'mid');
  assert.equal(r2.closed[0].left, 40);
  assert.equal(b2.open.ENA.size, 40);                // partly gone: the rest stays open
  const b3 = { ...newDirBook(), open: { ENA: pos('ENA', 1, 120, 0.5) } };
  const r3 = await absorbGone({ book: b3, have: {}, V: 'lighter', now: NOW, lim: LIM0, fillsOf: async () => [], reread: async () => null });
  assert.equal(r3.skipped[0].why, 'second read failed');
  assert.ok(b3.open.ENA);
});

test('checkGone: a state read error changes nothing; an empty venue closes the book', async () => {
  const book = { ...newDirBook(), open: { UNI: pos('UNI', 1, 2.6, 8) } };
  const bad = await checkGone({ book, call: async () => ({ ok: false, error: 'timeout' }), lim: LIM0, now: NOW, pairBook: null });
  assert.equal(bad.closed.length, 0);
  assert.match(bad.errors[0].error, /timeout/);
  assert.ok(book.open.UNI);
  const call = async (req) => req.cmd === 'state' ? { ok: true, result: { positions: {} } } : { ok: false };
  const ok = await checkGone({ book, call, lim: LIM0, now: NOW, pairBook: null, fillsOf: async () => [{ sym: 'UNI', side: 'sell', size: 2.6, px: 7.5, at: NOW - 100, fee_usd: 0.01, kind: 'trade', client_id: null }] });
  assert.equal(ok.closed[0].reason, 'external');
  assert.equal(ok.closed[0].px_src, 'venue_fills');
  assert.equal(book.open.UNI, undefined);
});

// fc-plan stage 1 item 4: an unreadable balance or position list blocks new entries (no order call at all)
test('item 4: stepDir live with an unknown state sends no order and says 미확인', async () => {
  for (const bad of [
    async (req) => (req.cmd === 'state' ? { ok: false, error: 'HL weight budget busy' } : { ok: true, result: {} }),
    async (req) => (req.cmd === 'state' ? { ok: true, result: { equity: 'NaN', positions: {} } } : { ok: true, result: {} }),
    async (req) => (req.cmd === 'state' ? { ok: true, result: { equity: 80 } } : { ok: true, result: {} }),
  ]) {
    const calls = [];
    const call = async (req, o) => { calls.push(req); return bad(req, o); };
    const book = newDirBook();
    const ev = await stepDir({ book, mode: 'live', fam: famOn(), call, getMids, now: NOW, functional: FN });
    assert.equal(ev.opened.length, 0);
    assert.equal(ev.state_unknown, true);
    assert.match(ev.errors[0].error, /미확인/);
    assert.ok(calls.every((c) => c.cmd !== 'order'));
    assert.equal(Object.keys(book.open).length, 0);
  }
});

// fc-plan stage 1 item 5: order safety on the dir path (fixtures only, no venue calls)
const { settlePending, loadDirBook } = await import('../lib/fcopp/direxec.mjs');
// state holds `positions` (mutable), orders answer with `answer(order)`; every request is kept
function venueFx({ positions = {}, answer }) {
  const calls = [];
  const fn = async (req, o) => {
    calls.push({ ...req, live: o?.live });
    if (req.cmd === 'state') return { ok: true, result: { equity: 80, available: 80, positions } };
    if (req.cmd === 'markets') return { ok: true, result: Object.fromEntries(req.syms.map((s) => [s, { size_step: 0.00001, px_step: 1, min_notional: 10 }])) };
    if (req.cmd === 'order') return answer(req.orders[0]);
    return { ok: false, error: 'unknown' };
  };
  fn.calls = calls; fn.positions = positions;
  return fn;
}

test('item 5: a timed out order is 결과 모름, the coin is held, and a hidden fill comes back as the real size', async () => {
  const book = newDirBook();
  const call = venueFx({ answer: () => ({ ok: false, error: 'exit null (timeout 25000ms)' }) });
  const ev = await stepDir({ book, mode: 'live', fam: famOn(), call, getMids, now: NOW, functional: FN });
  assert.equal(ev.opened.length, 0);
  assert.match(ev.errors.find((e) => e.coin === 'BTC').error, /결과 모름/);
  assert.equal(book.pending.BTC.kind, 'open');
  assert.equal(Object.keys(book.open).length, 0);
  const sent = book.pending.BTC.size;
  // the venue did fill 60% of it: the next step adopts exactly that, no new order, reconcile passes
  const part = -Math.round(sent * 0.6 * 1e6) / 1e6;
  const call2 = venueFx({ positions: { BTC: { size: part, entry_px: 59990 } }, answer: () => { throw new Error('no order expected'); } });
  const ev2 = await stepDir({ book, mode: 'live', fam: famOn(), call: call2, getMids, now: NOW + 60_000, functional: FN });
  assert.deepEqual(ev2.errors, []);
  assert.equal(book.open.BTC.size, Math.abs(part));
  assert.equal(book.open.BTC.px, 59990);
  assert.equal(book.open.BTC.adopted, true);
  assert.equal(book.pending, undefined);
  assert.ok(call2.calls.every((c) => c.cmd !== 'order'));
  assert.match(ev2.fills[0].cid, /^doBTC/);
});

test('item 5: a reply without a known fill is held too; the venue holding nothing clears it as no fill and nothing is resent', async () => {
  const book = newDirBook();
  const call = venueFx({ answer: (o) => ({ ok: true, result: [{ client_id: o.client_id, status: 'sent', filled: null, fill_src: 'unknown' }] }) });
  await stepDir({ book, mode: 'live', fam: famOn(), call, getMids, now: NOW, functional: FN });
  assert.ok(book.pending.BTC);
  // the minute watcher: the state read cannot be had -> still no order on BTC
  const bad = async (req) => (req.cmd === 'state' ? { ok: false, error: 'busy' } : { ok: true, result: [] });
  const evW = await stepDir({ book, mode: 'live', fam: famOn(), call: bad, getMids, now: NOW + 30_000, functional: FN, watchOnly: true });
  assert.match(evW.errors[0].error, /결과 모름 주문 확인 실패/);
  assert.ok(book.pending.BTC);
  const call2 = venueFx({ answer: () => { throw new Error('no order expected'); } });
  const ev2 = await stepDir({ book, mode: 'live', fam: famOn(), call: call2, getMids, now: NOW + 60_000, functional: FN, watchOnly: true });
  assert.equal(book.pending, undefined);
  assert.ok(ev2.skipped.some((s) => /venue holds nothing/.test(s.why)));
  assert.ok(call2.calls.every((c) => c.cmd !== 'order'));   // same lab trade is marked used: no blind resend
});

test('item 5: a venue rejection stays a plain error (no hold); a position larger than sent is left to the reconcile', () => {
  const book = newDirBook();
  book.pending = { BTC: { kind: 'open', cid: 'doBTCx', side: -1, size: 0.001, sym: 'BTC', mid: 60000, at: NOW } };
  const out = settlePending({ book, state: { positions: { BTC: { size: -0.005 } } }, V: 'hyperliquid', now: NOW });
  assert.deepEqual(out.left, ['BTC']);
  assert.equal(Object.keys(book.open).length, 0);
  book.pending = { BTC: { kind: 'open', cid: 'doBTCy', side: -1, size: 0.001, sym: 'BTC', mid: 60000, at: NOW } };
  assert.deepEqual(settlePending({ book, state: { positions: { BTC: { size: 0.001 } } }, V: 'hyperliquid', now: NOW }).left, ['BTC']);   // other side
});

test('item 5: a venue rejection is an error, not a hold', async () => {
  const book = newDirBook();
  const call = venueFx({ answer: (o) => ({ ok: true, result: [{ client_id: o.client_id, status: 'error', error: 'Insufficient margin', filled: 0 }] }) });
  const ev = await stepDir({ book, mode: 'live', fam: famOn(), call, getMids, now: NOW, functional: FN });
  assert.equal(book.pending, undefined);
  assert.match(ev.errors[0].error, /Insufficient margin/);
});

test('item 5: a dir book that does not parse is kept aside and blocks every new entry (미확인); a missing file is a new book', async () => {
  const f = path.join(D, 'dir_book_item5.json');
  assert.deepEqual(loadDirBook(f), newDirBook());
  fs.writeFileSync(f, '{"open": {"BTC": ');
  const b = loadDirBook(f);
  assert.ok(b.corrupt);
  assert.ok(fs.existsSync(path.join(D, b.corrupt.kept)));
  assert.equal(fs.readdirSync(D).filter((x) => x.startsWith('dir_book_item5.json.corrupt-')).length, 1);
  loadDirBook(f);
  assert.equal(fs.readdirSync(D).filter((x) => x.startsWith('dir_book_item5.json.corrupt-')).length, 1);   // copied once
  const call = venueFx({ answer: () => { throw new Error('no order expected'); } });
  const ev = await stepDir({ book: b, mode: 'live', fam: famOn(), call, getMids, now: NOW, functional: FN });
  assert.ok(call.calls.every((c) => c.cmd !== 'order'));
  assert.ok(ev.errors.some((e) => /장부 파일 깨짐 \(미확인\)/.test(e.error)));
  fs.writeFileSync(f, JSON.stringify({ ...newDirBook(), open: {} }));
  assert.equal(loadDirBook(f).corrupt, undefined);
});

test('close row carries the exit the position used (trail act, give, frac), so live vs replay can be audited', async () => {
  const book = newDirBook();
  await stepDir({ book, mode: 'dry', fam: famOn({ BTC: { vid: 'scalp E x', side: 1, ts_in: TS, trail_act: 50, trail_give: 8, trail_frac: 0.3 } }), call: fakeCall(), getMids, now: NOW });
  assert.equal(book.open.BTC.trail_frac, 0.3);
  const c2 = fakeCall();
  await stepDir({ book, mode: 'dry', fam: null, call: c2, getMids: async () => ({ BTC: 60000 * 1.006 }), now: NOW + 60e3, watchOnly: true });
  const ev = await stepDir({ book, mode: 'dry', fam: null, call: c2, getMids: async () => ({ BTC: 60000 * 1.004 }), now: NOW + 120e3, watchOnly: true });
  const close = ev.fills.find((x) => x.kind === 'close');
  assert.equal(close?.reason, 'cell_trail');
  assert.equal(close.trail_act, 50);
  assert.equal(close.trail_give, 8);
  assert.equal(close.trail_frac, 0.3);
});

// fc-plan stage 1 item 3: every trade carries the entry, exit and cost rule versions (fixtures only, no venue calls)
test('item 3: open and close fill rows carry the same rule versions; a hidden fill adopted later keeps them', async () => {
  const { dirRules } = await import('../lib/fcopp/direxec.mjs');
  const book = newDirBook();
  const fill = (o) => ({ ok: true, result: [{ client_id: o.client_id, status: 'filled', filled: Number(o.size), avg_px: 60000 }] });
  const call = venueFx({ answer: fill });
  const ev = await stepDir({ book, mode: 'live', fam: famOn(), call, getMids, now: NOW, functional: FN });
  const open = ev.fills.find((x) => x.kind === 'open');
  assert.ok(open?.rules, 'open row has rules');
  assert.deepEqual(Object.keys(open.rules).sort(), ['code', 'cost', 'entry', 'exit']);
  assert.match(open.rules.entry, /^[0-9a-f]{10}$/);
  assert.deepEqual(book.open.BTC.rules, open.rules);
  const call2 = venueFx({ positions: { BTC: { size: -book.open.BTC.size, entry_px: 60000 } }, answer: fill });
  const ev2 = await stepDir({ book, mode: 'live', fam: famOn({ BTC: { side: 0 } }), call: call2, getMids, now: NOW + 60_000, functional: FN });
  const close = ev2.fills.find((x) => x.kind === 'close');
  assert.ok(close, 'closed');
  assert.deepEqual(close.rules, open.rules);
  // unknown result, then adopted from the venue state: the adopted open keeps the versions the order was sent with
  const b2 = newDirBook();
  await stepDir({ book: b2, mode: 'live', fam: famOn(), call: venueFx({ answer: () => ({ ok: false, error: 'timeout' }) }), getMids, now: NOW, functional: FN });
  assert.deepEqual(b2.pending.BTC.rules, open.rules);
  await stepDir({ book: b2, mode: 'live', fam: famOn(), call: venueFx({ positions: { BTC: { size: -b2.pending.BTC.size, entry_px: 60000 } }, answer: () => { throw new Error('no order'); } }), getMids, now: NOW + 60_000, functional: FN });
  assert.deepEqual(b2.open.BTC.rules, open.rules);
  // the version moves only when its own rule moves
  const a = { fam: 'scalp', vid: 'scalp a', reason: 'scalp', trail_act: 40, trail_give: 20, lab_ts: TS, exit_at: TS * 1000 + 3600e3 };
  const r0 = dirRules(a, 'lighter');
  assert.deepEqual(dirRules({ ...a }, 'lighter'), r0);
  const rT = dirRules({ ...a, trail_give: 15 }, 'lighter');
  assert.notEqual(rT.exit, r0.exit); assert.equal(rT.entry, r0.entry); assert.equal(rT.cost, r0.cost);
  const rV = dirRules(a, 'hyperliquid');
  assert.notEqual(rV.cost, r0.cost); assert.equal(rV.exit, r0.exit);
  const rE = dirRules(a, 'lighter', { ...DIR_EXEC, max_day_loss_pct: 0.5 });
  assert.notEqual(rE.entry, r0.entry); assert.equal(rE.cost, r0.cost);
  // stop and tp are prices of one trade: a new price is not a new rule
  assert.deepEqual(dirRules({ ...a, stop: 1, tp: 2 }, 'lighter'), dirRules({ ...a, stop: 9, tp: 8 }, 'lighter'));
});

// fc-plan stage 1 item 6: the account wide loss guard stops live entries (every family, both sides), never dry ones
test('item 6: accountStop skips every live entry, the crash short exception included; dry is not blocked', async () => {
  const book = newDirBook();
  const mids = { BTC: 60000, ETH: 3000 };
  const why = 'account day loss $6 >= $5 (realized + funding + unrealized, KST day)';
  const a = planDir({ fam: famOn(), book, mids, now: NOW, accountStop: why });
  assert.deepEqual(a.map((x) => [x.coin, x.kind, x.why]), [['BTC', 'skip', why]]);
  assert.equal(planDir({ fam: famOn(), book, mids, now: NOW, noEntry: 'crash 1h', accountStop: why })[0].why, why);
  assert.equal(planDir({ fam: { ...famOn(), id: 'scalp' }, book, mids, now: NOW, accountStop: 'account loss 미확인: 1 open trip(s) without a mark' })[0].kind, 'skip');
  const call = fakeCall({ positions: { BTC: { size: 0 } } });
  const live = await stepDir({ book: newDirBook(), mode: 'live', fam: famOn(), call, getMids, now: NOW, functional: FN, accountStop: why });
  assert.equal(live.opened.length, 0);
  assert.ok(call.calls.every((c) => c.cmd !== 'order'));
  const dry = await stepDir({ book: newDirBook(), mode: 'dry', fam: famOn(), call: fakeCall(), getMids, now: NOW, accountStop: why });
  assert.equal(dry.opened.length, 1);
});

// K breakeven lock (owner 2026-11-23 "본전 잠금"): after the peak reached be_act, a fall back to be_bps closes as cell_be
test('cell_be: breakeven lock closes after a be_act peak, not before', () => {
  const pos = (peak) => ({ coin: 'BTC', side: 1, size: 0.001, px: 60000, at: NOW - 60_000, lab_ts: TS, peak_bps: peak, be_act: 100, be_bps: 13, exit_at: NOW + 3600e3 });
  const run = (peak, mid) => { const book = newDirBook(); book.open.BTC = pos(peak); return planDir({ fam: famOn(), book, mids: { BTC: mid }, now: NOW, watchOnly: true }).find((x) => x.coin === 'BTC'); };
  assert.equal(run(120, 60060)?.reason, 'cell_be');            // peak 120, now +10bp <= 13 -> lock
  assert.equal(run(120, 60300), undefined);                      // peak 120, now +50bp -> hold
  assert.equal(run(80, 60060), undefined);                       // peak 80 never armed the lock
});

test('dirSize: lim.lev_x lets margin mode go past 1x equity, default still refuses', () => {
  const mk = { szDecimals: 5, maxLeverage: 20 };
  assert.equal(dirSize({ equity: 50, px: 60000, market: mk, lim: { ...DIR_EXEC, frac: 0, min_usd: 120, max_usd: 120 } }).size, 0);
  const ok = dirSize({ equity: 50, px: 60000, market: mk, lim: { ...DIR_EXEC, frac: 0, min_usd: 120, max_usd: 120, lev_x: 3 } });
  assert.ok(ok.size > 0, JSON.stringify(ok)); assert.ok(Math.abs(ok.usd - 120) < 1);
  assert.equal(dirSize({ equity: 30, px: 60000, market: mk, lim: { ...DIR_EXEC, frac: 0, min_usd: 120, max_usd: 120, lev_x: 3 } }).size, 0);
});

test('planDir carries the BTC guard phase at entry onto the open action (guard_at), absent when not sent', () => {
  const mids = { BTC: 60000, ETH: 3000 };
  const a = planDir({ fam: famOn({ BTC: { vid: 'v2', side: -1, ts_in: TS, guard_at: 'cooling' } }), book: newDirBook(), mids, now: NOW });
  assert.equal(a[0].guard_at, 'cooling');
  assert.equal('guard_at' in planDir({ fam: famOn(), book: newDirBook(), mids, now: NOW })[0], false);
});

test('time ext: losers close at expiry, a winner >= 20bp gets a trailing extension that ends on giveback, floor or deadline', async () => {
  const { timeExt, extDirty, extCopy } = await import('../lib/fcopp/direxec.mjs');
  const T = NOW + 3600_000;   // expiry; lab trade started 2h before it
  const mk = () => ({ coin: 'BTC', venue: 'hyperliquid', side: -1, size: 0.0003, px: 60000, lab_ts: TS, stop: 60600, exit_at: T });
  const at = (pos, mid, now) => planDir({ fam: famOn(), book: { ...newDirBook(), open: { BTC: pos } }, mids: { BTC: mid }, now });
  // under water and under 20bp: plain expiry close
  assert.equal(at(mk(), 60060, T)[0].reason, 'time');
  assert.equal(at(mk(), 59910, T)[0].reason, 'time');      // +15bp
  // +30bp: no close, extension set to 25% of the 2h hold = 30 min
  const p = mk();
  assert.equal(at(p, 59820, T).length, 0);
  assert.equal(p.ext_until, T + 30 * 60_000); assert.equal(p.ext_peak, 30);
  // runs to +40bp, then gives back 15 -> time_trail
  assert.equal(at(p, 59760, T + 60_000).length, 0); assert.equal(p.ext_peak, 40);
  const tr = at(p, 59910, T + 120_000)[0];
  assert.equal(tr.reason, 'time_trail'); assert.equal(tr.peak_bps, 40);
  // floor 11bp even when the peak is small
  const q = mk(); at(q, 59850, T);                            // +25
  assert.equal(at(q, 59940, T + 60_000)[0].reason, 'time_trail');   // +10 < 11
  // deadline
  const r = mk(); at(r, 59820, T);
  assert.equal(at(r, 59820, T + 30 * 60_000)[0].reason, 'time_ext');
  // without a mid during the extension: wait until the deadline
  assert.equal(timeExt(r, 0, 0, T + 60_000), null);
  // capped by MAX_HOLD_H: a trade at 24h already cannot extend
  const old = { ...mk(), lab_ts: (T - 24 * 3600_000) / 1000 };
  assert.deepEqual(timeExt(old, 30, 59820, T), { reason: 'time' });
  assert.equal(old.ext_until, undefined);
  // write back from the 1s copy: dirty only for the same position, copy keeps the higher peak
  const open = { BTC: mk() }, seen = { BTC: { ...mk(), ext_until: T + 1, ext_peak: 30 } };
  assert.equal(extDirty(open, seen), true);
  extCopy(open, seen);
  assert.equal(open.BTC.ext_until, T + 1); assert.equal(open.BTC.ext_peak, 30);
  assert.equal(extDirty(open, seen), false);
  assert.equal(extDirty({ BTC: { ...mk(), px: 61000 } }, seen), false);   // a new position on the coin is not touched
});
