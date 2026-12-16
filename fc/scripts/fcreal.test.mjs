import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { strategyTrades, testOrders, runEquity, cadenceOf, rawOf, realLedger } from '../lib/fcreal/real.mjs';

test('strategyTrades keeps live positions and steps only, keeps the entry basis', () => {
  const basis = { strategy: 'price_gap', signal: { net_bps: 14 } };
  const book = {
    open: [{ id: 'a', key: 'X:extended>lighter', c: 'X', mode: 'live', opened_at: Date.now() - 3_600_000, basis, long: { venue: 'extended', sym: 'X-USD', size0: 1, px: 10 } },
      { id: 'b', key: 'Y:extended>lighter', c: 'Y', mode: 'dry', opened_at: Date.now() }],
    closed: [{ id: 'c', key: 'Z:extended>lighter', c: 'Z', mode: 'live', opened_at: 0, closed_at: 1_800_000, realized_usd: 0.4, reason: 'gap_closed' },
      { id: 'd', key: 'W:extended>lighter', c: 'W', mode: 'dry', opened_at: 0, closed_at: 1, realized_usd: 9 }],
  };
  const ev = [{ kind: 'step', mode: 'dry', at: 1, entered: [{}] }, { kind: 'step', mode: 'live', at: 2, entered: [{}], errors: [{ error: 'e1' }], rejected: [{ key: 'k', why: 'w' }] }, { kind: 'mode', at: 3, from: 'off', to: 'dry' }];
  const s = strategyTrades(book, ev);
  assert.equal(s.open.length, 1); assert.deepEqual(s.open[0].basis, basis); assert.equal(s.open[0].long.size, 1);
  assert.equal(s.closed.length, 1); assert.equal(s.totals.realized_usd, 0.4); assert.equal(s.totals.wins, 1); assert.equal(s.totals.median_held_h, 0.5);
  assert.equal(s.steps.length, 1); assert.deepEqual(s.steps[0].errors, ['e1']); assert.deepEqual(s.steps[0].rejected, ['k: w']);
  assert.equal(s.modes.length, 1);
});

test('testOrders reads raw given as JSON text, counts a nested order once, skips open_after reads', () => {
  const raw = { in: { size: '0.012', px: '1792.8', cid: 1, order: { ok: true, id: 9, size: '0.012', px: '1792.8', cid: 1 } },
    open_after_place: [{ size: '0.012', px: '1653.4', id: 5 }], out: { size: '0.012', px: '1688.3', cid: 2, ok: false } };
  const run = { venue: 'extended', at: 't', sym: 'ETH-USD', checks: [{ id: 'market_roundtrip', raw: JSON.stringify(raw) }, { id: 'x', raw: 'not json' }] };
  const o = testOrders(run);
  assert.equal(o.length, 2);
  assert.deepEqual(o.map((x) => x.step), ['in', 'out']);
  assert.equal(o[0].ok, true); assert.equal(o[1].ok, false); assert.equal(o[0].sym, 'ETH-USD'); assert.equal(o[0].usd, 21.51);
  assert.equal(rawOf({ raw: 'not json' }), null);
});

test('runEquity takes a passing balance check only', () => {
  assert.deepEqual(runEquity({ at: 't', checks: [{ id: 'balance_positions', status: 'PASS', raw: '{"balance":{"equity":"100.987"}}' }] }), { equity: 100.99, at: 't' });
  assert.equal(runEquity({ at: 't', checks: [{ id: 'balance_positions', status: 'FAIL', raw: { balance: { equity: 5 } } }] }), null);
});

test('cadenceOf formats launchd schedules', () => {
  assert.equal(cadenceOf({ StartInterval: 60 }), '1분마다');
  assert.equal(cadenceOf({ StartInterval: 10800 }), '3시간마다');
  assert.equal(cadenceOf({ StartCalendarInterval: { Minute: 25 } }), '매시 :25');
  assert.equal(cadenceOf({ StartCalendarInterval: { Hour: 5, Minute: 40 } }), '매일 05:40');
  assert.equal(cadenceOf({ StartCalendarInterval: { Weekday: 0, Hour: 9, Minute: 0 } }), '매주 일 09:00');
  assert.equal(cadenceOf({ KeepAlive: true, Label: 'x' }, { x: '10초마다' }), '10초마다');
});

test('realLedger on empty dirs reports blockers and no entries', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fcreal-'));
  for (const s of ['fcopp', 'vc', 'agents']) fs.mkdirSync(path.join(d, s));
  fs.writeFileSync(path.join(d, 'fcopp', 'exec.STOP'), '');
  const r = realLedger({ dirs: { fcopp: path.join(d, 'fcopp'), venuecheck: path.join(d, 'vc'), agents: path.join(d, 'agents') } });
  assert.equal(r.strategy.totals.entries, 0);
  assert.equal(r.exec.stopped, true);
  assert.ok(r.exec.blockers.length >= 2);
  fs.rmSync(d, { recursive: true, force: true });
});

test('speedCheck asks for a faster exit only with enough take profit exits filled below tp', async () => {
  const { speedCheck } = await import('../lib/fcreal/real.mjs');
  const tp = (pnl) => ({ v: 'gaprec-1:tp2_4h', reason: 'take_profit', pnl_bps: pnl });
  assert.equal(speedCheck([]).need_faster, false);
  assert.equal(speedCheck(Array.from({ length: 10 }, () => tp(-1))).need_faster, false); // too few
  const many = [...Array.from({ length: 14 }, () => tp(3)), ...Array.from({ length: 6 }, () => tp(0))]; // 30% below 2bp
  const s = speedCheck([...many, { v: 'gaprec-1', reason: 'gap_closed', pnl_bps: -9 }]);
  assert.equal(s.n, 20); assert.equal(s.miss, 6); assert.equal(s.miss_pct, 30); assert.equal(s.need_faster, true); assert.equal(s.median_lost_bps, -1);
  assert.equal(speedCheck(Array.from({ length: 20 }, () => tp(3))).need_faster, false);
});

// fc-plan stage 1 item 4: a venue with an unknown balance is listed as 미확인, never summed as $0
test('item 4: realLedger lists venues with an unknown balance and the TUI shows 미확인', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fcreal-i4-'));
  for (const s of ['fcopp', 'vc', 'agents', 'vc/lighter', 'vc/extended']) fs.mkdirSync(path.join(d, s), { recursive: true });
  const at = new Date().toISOString();
  fs.writeFileSync(path.join(d, 'vc', 'lighter', 'watch.jsonl'), JSON.stringify({ at, status: 'pass', equity: 40, positions: {} }) + '\n');
  fs.writeFileSync(path.join(d, 'vc', 'extended', 'watch.jsonl'), JSON.stringify({ at, status: 'fail', equity: null }) + '\n');
  const r = realLedger({ dirs: { fcopp: path.join(d, 'fcopp'), venuecheck: path.join(d, 'vc'), agents: path.join(d, 'agents') } });
  assert.equal(r.equity_usd, 40);
  assert.deepEqual(r.equity_unknown, ['extended']);
  const { realTab } = await import('../lib/fctui/render.mjs');
  const strip = (s) => String(s).replace(/\x1b\[[0-9;]*m/g, '');
  const out = realTab({ real: r, trips: { pnl: {} }, now: Date.now() }, {}, 140);
  assert.match(strip(out.join?.('\n') ?? out), /미확인 extended/);
  fs.rmSync(d, { recursive: true, force: true });
});

test('scan balances tagged paper never enter the real total; engine reads win when newer', async () => {
  const { scanBalances, engineScan } = await import('../lib/fcreal/real.mjs');
  const scan = { at: '2026-11-27T04:00:00Z', exec: { balances: { lighter: { equity: 100.83, src: 'paper' }, bybit: { equity: 110.2 } } } };
  const v = scanBalances({ lighter: { equity: 93.12, equity_at: '2026-11-27T03:00:00Z' } }, scan);
  assert.equal(v.lighter.equity, 93.12);
  assert.equal(v.bybit.equity, 110.2);
  assert.equal(engineScan('/nonexistent/balances_now.json'), null);
  const e = scanBalances(v, { at: '2026-11-27T05:00:00Z', exec: { balances: { lighter: { equity: 94 } } } }, 'engine');
  assert.equal(e.lighter.equity, 94); assert.equal(e.lighter.equity_src, 'engine');
});

test('venueVolume: live opens (usd) and closes (size x px) per venue, KST day, 7 days, whole ledger; paper rows out', async () => {
  const { venueVolume } = await import('../lib/fcreal/real.mjs');
  const now = Date.UTC(2026, 10, 27, 10, 0, 0);   // 19:00 KST
  const h = 3600e3;
  const rows = [
    { mode: 'live', kind: 'open', venue: 'lighter', usd: 250, size: 10, px: 25, at: now - 1 * h },
    { mode: 'live', kind: 'close', venue: 'lighter', size: 10, px: 26, at: now - 0.5 * h },
    { mode: 'live', kind: 'open', venue: 'bybit', usd: 100, at: now - 12 * h },            // yesterday in KST (07:00 KST is today, 12 h back = 07:00 -> today)
    { mode: 'live', kind: 'open', venue: 'bybit', usd: 40, at: now - 30 * h },             // the day before
    { mode: 'live', kind: 'close', venue: 'bybit', size: 2, px: 20, at: now - 9 * 24 * h }, // older than 7 days
    { mode: 'paper', kind: 'open', venue: 'lighter', usd: 999, at: now - h },
    { mode: 'live', kind: 'fund', venue: 'lighter', usd: 5, at: now - h },
    { mode: 'live', kind: 'open', usd: 77, at: now - h },
  ];
  const v = venueVolume(rows, now);
  assert.deepEqual(v.by.lighter, { today_usd: 510, d7_usd: 510, all_usd: 510, n_today: 2, n_7d: 2, n_all: 2 });
  assert.deepEqual(v.by.bybit, { today_usd: 100, d7_usd: 140, all_usd: 180, n_today: 1, n_7d: 2, n_all: 3 });
  assert.deepEqual(v.total, { today_usd: 610, d7_usd: 650, all_usd: 690, n_today: 3, n_7d: 4, n_all: 5 });
  assert.deepEqual(venueVolume([], now), { by: {}, total: { today_usd: 0, d7_usd: 0, all_usd: 0, n_today: 0, n_7d: 0, n_all: 0 } });
});
