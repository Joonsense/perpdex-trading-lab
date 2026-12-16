import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { followSignal, firstPerHour, newHours, hourSummary, chanceView, appendChance, loadChance, CHANCE } from '../lib/fcopp/chance.mjs';
import { takerOf } from '../lib/fcopp/config.mjs';
import { scanBalances } from '../lib/fcreal/real.mjs';

const H = 3_600_000, T0 = Date.parse('2026-11-20T00:00:00Z');
// extended cheap vs lighter at signal hour, then converges
const rec = (T, ext, lig = 100.5) => ({ T, at: T + 60_000, venues: {}, rows: [
  ['extended', 'SOL', ext, ext + 0.01, ext, 0, null], ['lighter', 'SOL', lig, lig + 0.01, lig, 0, null]] });
const fee = 2 * (takerOf('extended').bps + takerOf('lighter').bps);

test('followSignal enters at T+1h, exits at later bids/asks, subtracts round trip fee', () => {
  const recs = [rec(T0, 100), rec(T0 + H, 100), rec(T0 + 2 * H, 100.5)];
  const f = followSignal(firstPerHour(recs), T0, 'SOL:extended>lighter', { follow_h: 1 });
  const want = ((100.5 / 100.01 - 1) - (100.51 / 100.5 - 1)) * 1e4 - fee;
  assert.equal(f.state, 'final');
  assert.equal(f.fee_bps, Math.round(fee * 10) / 10);
  assert.equal(f.best_bps, Math.round(want * 10) / 10);
  assert.equal(f.ok, want >= CHANCE.min_profit_bps);
  assert.equal(followSignal(firstPerHour([rec(T0, 100)]), T0, 'SOL:extended>lighter').state, 'wait');
  assert.equal(followSignal(firstPerHour([rec(T0, 100), { T: T0 + H, rows: [] }]), T0, 'SOL:extended>lighter').state, 'no_quote');
});

test('hour verdict: yes / no / wait / none', () => {
  const h = (T, keys) => ({ T, n: keys.length, strong: 0, pairs: {}, sig: keys.map((key) => ({ key, net_bps: 5 })) });
  const follows = new Map([
    [`${T0}|A:x>y`, { state: 'final', ok: true, best_bps: 9 }],
    [`${T0 + H}|A:x>y`, { state: 'final', ok: false, best_bps: -3 }],
    [`${T0 + 2 * H}|A:x>y`, { state: 'open', ok: false, best_bps: -1 }],
  ]);
  const v = chanceView({ hours: [h(T0, ['A:x>y']), h(T0 + H, ['A:x>y']), h(T0 + 2 * H, ['A:x>y']), h(T0 + 3 * H, [])], follows, now: T0 + 4 * H });
  const by = Object.fromEntries(v.rows.map((r) => [r.T, r.verdict]));
  assert.deepEqual([by[T0], by[T0 + H], by[T0 + 2 * H], by[T0 + 3 * H]], ['yes', 'no', 'wait', 'none']);
  assert.equal(v.windows[0].yes, 1);
  assert.equal(v.windows[0].signal_hours, 3);
  assert.match(v.line, /기회 있었음 1시간/);
});

test('newHours keeps the first record of each hour and skips hours already stored', () => {
  const recs = [rec(T0, 100), rec(T0, 50), rec(T0 + H, 100)];
  assert.deepEqual(newHours(recs).map((x) => x.T), [T0, T0 + H]);
  assert.deepEqual(newHours(recs, new Set([T0])).map((x) => x.T), [T0 + H]);
});

test('appendChance writes hours once and final follows once, loadChance reads them back', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fcchance-'));
  try {
    const recs = Array.from({ length: CHANCE.follow_h + 3 }, (_, i) => rec(T0 + i * H, i === 0 ? 100 : 100.5));
    const a = appendChance(dir, recs);
    assert.equal(a.hours, recs.length);
    assert.ok(a.follows >= 1, 'signal at T0 is final after follow_h hours');
    const b = appendChance(dir, recs);
    assert.deepEqual(b, { hours: 0, follows: 0 });
    const v = loadChance(dir, T0 + recs.length * H);
    assert.ok(v.rows.find((r) => r.T === T0).verdict !== 'none');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('scanBalances fills HL equity from the hourly scan and keeps a newer ledger value', () => {
  const v = scanBalances({ lighter: { equity: 1, equity_at: '2026-11-20T08:00:00Z' }, hyperliquid: { equity: null } },
    { at: '2026-11-20T07:00:00Z', exec: { balances: { lighter: { equity: 9 }, hyperliquid: { equity: 80.31 } } } });
  assert.equal(v.lighter.equity, 1);
  assert.equal(v.hyperliquid.equity, 80.31);
  assert.equal(v.hyperliquid.equity_src, 'scan');
  assert.equal(scanBalances({}, { at: 'x', exec: { balances: { hyperliquid: { equity: 'n/a' } } } }).hyperliquid, undefined);
});

test('manual group: only pairs with a non auto venue, same follow, own book is bot 2', () => {
  const r = { T: T0, at: T0 + 60_000, venues: {}, rows: [
    ['extended', 'SOL', 100, 100.01, 100, 0, null], ['lighter', 'SOL', 100.5, 100.51, 100.5, 0, null],
    ['variational', 'SOL', 100.5, 100.51, 100.5, 0, null]] };
  const auto = hourSummary(r, 'auto').sig.map((x) => x.key), man = hourSummary(r, 'manual').sig.map((x) => x.key);
  assert.ok(auto.length && auto.every((k) => !k.includes('variational')));
  assert.ok(man.length && man.every((k) => k.includes('variational')));
  const live = { trades: [{ type: 'price_gap', key: 'SOL:extended>variational', signal_T: T0, pnl_bps: 7, pnl_usd: 1 }] };
  const follows = new Map([[`${T0}|SOL:extended>variational`, { state: 'final', ok: true, best_bps: 5, end_bps: -1 }]]);
  const v = chanceView({ hours: [hourSummary(r, 'manual')], follows, live, group: 'manual', now: T0 + H });
  assert.equal(v.group, 'manual'); assert.equal(v.bot, '봇 2');
  assert.match(v.line, /수동 쌍/);
  assert.equal(v.windows[0].book.n, 1);
  assert.equal(v.rows[0].book.mean_bps, 7);
  const bp = v.windows[0].by_pair.find((x) => x.pair === 'extended>variational');
  assert.equal(bp.ok, 1); assert.equal(bp.book.n, 1);
});

test('appendChance keeps groups in separate files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fcchance-g-'));
  try {
    const r = [{ T: T0, at: T0, venues: {}, rows: [['extended', 'SOL', 100, 100.01, 100, 0, null], ['variational', 'SOL', 100.5, 100.51, 100.5, 0, null]] }];
    appendChance(dir, r, 'manual');
    assert.ok(fs.existsSync(path.join(dir, 'chance', 'manual_hours.jsonl')));
    assert.ok(!fs.existsSync(path.join(dir, 'chance', 'auto_hours.jsonl')));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('quickbook: recheck at the fill, take profit at +tp, one position per coin, open marks kept', async () => {
  const { runVariant } = await import('../lib/fcopp/quickbook.mjs');
  const H = 3_600_000, T0 = Date.parse('2026-11-20T00:00:00Z');
  // variational long (fee 0) vs lighter short (fee 0): the short side's bid above the long side's ask = gap
  const rec = (T, vAsk, lBid) => ({ T, rows: [['variational', 'SOL', vAsk - 0.01, vAsk, vAsk, 0, null], ['lighter', 'SOL', lBid, lBid + 0.01, lBid, 0, null]] });
  const first = new Map([[T0, rec(T0, 100, 100.5)], [T0 + H, rec(T0 + H, 100, 100.3)], [T0 + 2 * H, rec(T0 + 2 * H, 100.2, 100.2)], [T0 + 3 * H, rec(T0 + 3 * H, 100, 100.1)]]);
  const sig = new Map([[T0, [{ key: 'SOL:variational>lighter', net_bps: 50 }]], [T0 + H, [{ key: 'SOL:variational>lighter', net_bps: 30 }]]]);
  const r = runVariant(first, sig, { tp: 5, max_h: 24, recheck: true });
  assert.equal(r.trades.length, 1, 'filled at T0+1h, closed at T0+2h, second signal skipped while open');
  assert.equal(r.trades[0].reason, 'tp');
  assert.ok(r.trades[0].pnl_bps >= 5);
  // gap gone at the fill hour: recheck drops it, blind fills it
  const gone = new Map([[T0, rec(T0, 100, 100.5)], [T0 + H, rec(T0 + H, 100.5, 100)], [T0 + 2 * H, rec(T0 + 2 * H, 100.5, 100)]]);
  const one = new Map([[T0, [{ key: 'SOL:variational>lighter', net_bps: 50 }]]]);
  const a = runVariant(gone, one, { tp: 5, max_h: 24, recheck: true }), b = runVariant(gone, one, { tp: 5, max_h: 24, recheck: false });
  assert.equal(a.skipped, 1); assert.equal(a.open.length, 0);
  assert.equal(b.open.length, 1); assert.ok(b.open[0].mark_bps < 0, 'blind entry is underwater and stays visible as open');
});

test('money: bot 11 reads paper_quick and shows the with-open mean', async () => {
  const { moneyView } = await import('../lib/fcopp/money.mjs');
  const books = { paper_quick: { main: 'tp5_h24', hours: 3, variants: [{ id: 'tp5_h24', with_open_mean_bps: -2, open_mark_bps: -30 }], open: [{}], trades: [{ type: 'price_gap', key: 'SOL:variational>lighter', c: 'SOL', pnl_bps: 6, cost_bps: 0 }] } };
  const b = moneyView({ capital: { flows: [] }, real: {}, books, ev: { rows: [] } }).bots.find((x) => x.id === 11);
  assert.equal(b.trades, 1); assert.equal(b.open, 1); assert.equal(b.quick.with_open_mean_bps, -2);
});

test('quickbook capitalRate: day bp is per unit of capital, not per trade', async () => {
  const { capitalRate } = await import('../lib/fcopp/quickbook.mjs');
  // 24h book, 2 trades of 12h each at +10bp: 1 position on average, +20bp per day on capital
  const r = capitalRate({ trades: [{ pnl_bps: 10, hold_h: 12 }, { pnl_bps: 10, hold_h: 12 }], open: [], hours: 24 });
  assert.equal(r.avg_conc, 1); assert.equal(r.day_bps, 20); assert.equal(r.trades_day, 2);
  // doubling trades in parallel doubles concurrency, day bp stays the same
  const r2 = capitalRate({ trades: Array(4).fill({ pnl_bps: 10, hold_h: 12 }), open: [], hours: 24 });
  assert.equal(r2.avg_conc, 2); assert.equal(r2.day_bps, 20);
  // open marks count, missing mark ignored
  const r3 = capitalRate({ trades: [], open: [{ held_h: 24, mark_bps: -5 }, { held_h: 0, mark_bps: NaN }], hours: 24 });
  assert.equal(r3.day_bps, -5);
  assert.equal(capitalRate({ hours: 0 }).day_bps, null);
});

test('quickbook quick-2: max_pos keeps the widest gaps, sl closes losers, wf drops losing pairs, slots and worstDraw', async () => {
  const { runVariant, capitalRate, worstDraw, QUICK } = await import('../lib/fcopp/quickbook.mjs');
  const H = 3_600_000, T0 = Date.parse('2026-11-20T00:00:00Z');
  const leg = (c, vAsk, lBid) => [['variational', c, vAsk - 0.01, vAsk, vAsk, 0, null], ['lighter', c, lBid, lBid + 0.01, lBid, 0, null]];
  const book = (T, ...rows) => ({ T, rows: rows.flat() });
  // two coins signal; SOL gap 50bp, ETH gap 20bp at the fill. max_pos 1 takes SOL only
  const first = new Map([[T0, book(T0, leg('SOL', 100, 100.5), leg('ETH', 100, 100.2))], [T0 + H, book(T0 + H, leg('SOL', 100, 100.5), leg('ETH', 100, 100.2))]]);
  const sig = new Map([[T0, [{ key: 'ETH:variational>lighter', net_bps: 20 }, { key: 'SOL:variational>lighter', net_bps: 50 }]]]);
  const top = runVariant(first, sig, { tp: 500, max_h: 24, recheck: true, max_pos: 1 });
  assert.deepEqual(top.open.map((p) => p.c), ['SOL']); assert.equal(top.skipped, 1);
  // stop loss: the gap blows out against us, sl 30 closes it, no sl keeps it open
  const blow = new Map([[T0, book(T0, leg('SOL', 100, 100.5))], [T0 + H, book(T0 + H, leg('SOL', 100, 100.5))], [T0 + 2 * H, book(T0 + 2 * H, leg('SOL', 99.5, 101))]]);
  const one = new Map([[T0, [{ key: 'SOL:variational>lighter', net_bps: 50 }]]]);
  assert.equal(runVariant(blow, one, { tp: 5, max_h: 24, recheck: true, sl: 30 }).trades[0].reason, 'sl');
  assert.equal(runVariant(blow, one, { tp: 5, max_h: 24, recheck: true }).open.length, 1);
  // wf: three losing exits on a pair, the fourth signal on that pair is filtered (max_h 1 forces time exits at a loss)
  const lose = new Map(), sigs = new Map();
  for (let i = 0; i < 10; i++) { const T = T0 + i * H; lose.set(T, book(T, leg('SOL', i % 2 ? 100.3 : 100, i % 2 ? 100 : 100.5))); if (i % 2 === 0) sigs.set(T, [{ key: 'SOL:variational>lighter', net_bps: 50 }]); }
  const w = runVariant(lose, sigs, { tp: 500, max_h: 1, recheck: false, wf: true });
  assert.ok(w.filtered >= 1, 'losing pair stops getting entries'); assert.ok(w.trades.slice(0, 3).every((t) => t.pnl_bps < 0));
  // fixed slots divide by slots, not by the average concurrency
  const tr = [{ hold_h: 24, pnl_bps: 40 }];
  assert.equal(capitalRate({ trades: tr, hours: 24 }).day_bps, 40);
  assert.equal(capitalRate({ trades: tr, hours: 24, slots: 4 }).day_bps, 10);
  // worst drawdown counts open marks, not only exits
  assert.equal(worstDraw([{ pnl_bps: 10, exit_T: 1 }], 1, [{ mark_bps: -50 }]), -50, 'peak +10 then open -50 = 50bp below the peak');
  assert.ok(QUICK.variants.some((v) => v.id === QUICK.aggr_main && v.aggr), 'aggr_main is an aggressive variant');
  assert.ok(QUICK.variants.filter((v) => v.sl && v.sl < 100).every((v) => v.control), 'tight stop loss (sl60 lost) stays a control');
});

test('quickbook quick-3: every aggressive variant has a tier, mixes sum to 100 and mixRun adds weighted per-slot paths', async () => {
  const { QUICK, TIERS, mixRun } = await import('../lib/fcopp/quickbook.mjs');
  const ids = new Set(QUICK.variants.map((v) => v.id));
  assert.ok(QUICK.variants.filter((v) => v.aggr).every((v) => TIERS.includes(v.tier)), 'tier on every added variant');
  assert.ok(QUICK.variants.filter((v) => v.tier === 'wide').some((v) => v.sl >= 100) && QUICK.variants.some((v) => v.tier === 'wide' && v.tp >= 20), 'wide covers tp and sl');
  assert.equal(QUICK.tier_of[QUICK.main], 'stable');
  for (const m of QUICK.mixes) {
    assert.equal(Object.values(m.w).reduce((a, b) => a + b, 0), 100, m.id);
    assert.ok(Object.keys(m.w).every((id) => ids.has(id) && !QUICK.variants.find((v) => v.id === id).control), `${m.id} uses known non control variants`);
  }
  assert.ok(QUICK.mixes.some((m) => m.id === QUICK.mix_main));
  // a: 2 slots, +20 then -40 closed; b: avg_conc 1, +10 closed and open -10
  const a = { id: 'a', slots: 2, day_bps: 10, trades: [{ exit_T: 1, pnl_bps: 20 }, { exit_T: 3, pnl_bps: -40 }], open_pos: [], fwd: { sum_bps: 20 } };
  const b = { id: 'b', avg_conc: 1, day_bps: 30, trades: [{ exit_T: 2, pnl_bps: 10 }], open_pos: [{ mark_bps: -10 }], fwd: { sum_bps: 0 } };
  const r = mixRun({ id: 'm', name: 'm', w: { a: 50, b: 50, gone: 0 } }, [a, b], 0);
  assert.equal(r.day_bps, 20, 'day = weighted sum');
  // path: +5 (a/2*0.5), +5 (b*0.5) = 10 peak, -10 (a) = 0, open b -5 => -5; worst = -15 from peak 10
  assert.equal(r.worst_bps, -15);
  assert.equal(r.fwd_bps, 5); assert.deepEqual(r.missing, ['gone']);
});

test('quickbook quick-4: points tier keeps only pairs with a leg on a points venue (need)', async () => {
  const { QUICK, TIERS, runVariant } = await import('../lib/fcopp/quickbook.mjs');
  const { PROGRAMS } = await import('../lib/fcopp/points.mjs');
  assert.ok(TIERS.includes('points'));
  const pts = QUICK.variants.filter((v) => v.tier === 'points');
  assert.ok(pts.length >= 1 && pts.every((v) => v.need && !v.control));
  // every need venue runs an active points program
  for (const v of pts) assert.ok(Object.values(PROGRAMS).some((p) => p.venue === v.need && p.status === 'active'), v.id);
  assert.ok(QUICK.mixes.some((m) => Object.keys(m.w).every((id) => pts.some((v) => v.id === id))), 'a points only mix');
  const H = 3_600_000, T0 = Date.parse('2026-11-20T00:00:00Z');
  const rec = (T) => ({ T, rows: [['variational', 'SOL', 99.99, 100, 100, 0, null], ['lighter', 'SOL', 100.5, 100.51, 100.5, 0, null], ['extended', 'ETH', 99.99, 100, 100, 0, null], ['lighter', 'ETH', 100.5, 100.51, 100.5, 0, null]] });
  const first = new Map([[T0, rec(T0)], [T0 + H, rec(T0 + H)]]);
  const sig = new Map([[T0, [{ key: 'SOL:variational>lighter', net_bps: 50 }, { key: 'ETH:extended>lighter', net_bps: 50 }]]]);
  const all = runVariant(first, sig, { tp: 500, max_h: 24, recheck: true });
  const only = runVariant(first, sig, { tp: 500, max_h: 24, recheck: true, need: 'variational' });
  assert.equal(all.open.length, 2);
  assert.deepEqual(only.open.map((p) => p.c), ['SOL']);
});

test('quickbook quick-5: api tier keeps only pairs where both legs have an order path (only)', async () => {
  const { QUICK, TIERS, API_VENUES, runVariant } = await import('../lib/fcopp/quickbook.mjs');
  assert.ok(TIERS.includes('api'));
  assert.ok(!API_VENUES.includes('variational'), 'variational has no order API');
  const api = QUICK.variants.filter((v) => v.tier === 'api');
  assert.ok(api.length >= 1 && api.every((v) => v.only === API_VENUES && !v.control));
  assert.ok(QUICK.mixes.some((m) => Object.keys(m.w).every((id) => api.some((v) => v.id === id))), 'an api only mix');
  const H = 3_600_000, T0 = Date.parse('2026-11-20T00:00:00Z');
  const rec = (T) => ({ T, rows: [['variational', 'SOL', 99.99, 100, 100, 0, null], ['lighter', 'SOL', 100.5, 100.51, 100.5, 0, null], ['extended', 'ETH', 99.99, 100, 100, 0, null], ['lighter', 'ETH', 100.5, 100.51, 100.5, 0, null]] });
  const first = new Map([[T0, rec(T0)], [T0 + H, rec(T0 + H)]]);
  const sig = new Map([[T0, [{ key: 'SOL:variational>lighter', net_bps: 50 }, { key: 'ETH:extended>lighter', net_bps: 50 }]]]);
  const only = runVariant(first, sig, { tp: 500, max_h: 24, recheck: true, only: API_VENUES });
  assert.deepEqual(only.open.map((p) => p.c), ['ETH']);
});
