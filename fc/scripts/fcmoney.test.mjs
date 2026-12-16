import { test } from 'node:test';
import assert from 'node:assert/strict';
import { moneyView, capitalOf, stageOf, BOTS, withScanBalances, pairStats } from '../lib/fcopp/money.mjs';
import { hlFlows, mergeFlows } from './fcmoney-sync.mjs';

const capital = { flows: [
  { venue: 'lighter', dir: 'in', usd: 100, at: '2026-11-20T01:00:00Z', estimate: true },
  { venue: 'hyperliquid', dir: 'in', usd: 80, at: '2026-11-20T05:40:02Z', id: 'hl:a' },
  { venue: 'hyperliquid', dir: 'out', usd: 10, at: '2026-11-20T06:00:00Z', id: 'hl:b' },
] };

test('capitalOf nets deposits and withdrawals per venue and flags estimates', () => {
  const c = capitalOf(capital);
  assert.equal(c.net_usd, 170);
  assert.equal(c.by.hyperliquid.net_usd, 70);
  assert.equal(c.by.lighter.estimate, true);
  assert.equal(c.estimate, true);
});

test('moneyView: principal + real bot pnl + unexplained = equity, paper $ never counted', () => {
  const real = { venues: { lighter: { equity: 104 }, hyperliquid: { equity: 69 } }, exec: { mode: 'live' },
    strategy: { totals: { entries: 2, closed: 2, realized_usd: 5, win_pct: 50 }, open: [] } };
  const books = { paper_live: { trades: [{ type: 'price_gap', pnl_bps: 10, pnl_usd: 1000 }] } };
  const m = moneyView({ capital, real, books, ev: { rows: [] } });
  assert.equal(m.summary.principal_usd, 170);
  assert.equal(m.summary.equity_usd, 173);
  assert.equal(m.summary.bot_pnl_usd, 5);
  assert.equal(m.summary.unexplained_usd, -2);
  assert.equal(m.summary.principal_usd + m.summary.bot_pnl_usd + m.summary.unexplained_usd, m.summary.equity_usd);
  assert.equal(m.waterfall.at(-1).usd, 173);
  assert.equal(m.bots.find((b) => b.id === 2).paper_usd, 1000);
  assert.deepEqual(m.bots.map((b) => b.id), BOTS.map((b) => b.id));
});

test('stageOf: real bot blocked unless live, ev watch is a candidate, long losing book is rejected', () => {
  const real = BOTS[0], paper = BOTS.find((b) => b.key === 'shock');
  assert.equal(stageOf(real, { live: { mode: 'dry' } }).stage, '막힘');
  assert.equal(stageOf(real, { live: { mode: 'live', entries: 0 } }).stage, '실거래');
  assert.equal(stageOf(paper, { ev: { verdict: 'watch', replay_n: 1, forward_n: 0, need: { replay_n: 100, forward_n: 30 } } }).stage, '후보');
  assert.equal(stageOf(paper, { ev: { verdict: 'go', key: 'k' } }).stage, '채택');
  assert.equal(stageOf(paper, { stats: { n: 300, mean_bps: -3 } }).stage, '기각');
  assert.equal(stageOf(paper, { stats: { n: 30, mean_bps: -3 } }).stage, '페이퍼');
  assert.equal(stageOf(BOTS.find((b) => b.points), { points: { blocked: 'no keys' } }).stage, '막힘');
});

test('withScanBalances fills only venues the ledger has no equity for', () => {
  const r = withScanBalances({ venues: { lighter: { equity: 1 }, hyperliquid: { equity: null } } },
    { at: 'T', exec: { balances: { lighter: { equity: 9 }, hyperliquid: { equity: 80.3 } } } });
  assert.equal(r.venues.lighter.equity, 1);
  assert.equal(r.venues.hyperliquid.equity, 80.3);
  assert.equal(r.venues.hyperliquid.equity_src, 'scan');
});

test('hlFlows keeps deposits and withdrawals after the start, mergeFlows skips duplicates', () => {
  const t = Date.parse('2026-11-20T05:40:30Z');
  const rows = [
    { time: t, hash: '0x1', delta: { type: 'deposit', usdc: '80.0' } },
    { time: t + 1000, hash: '0x2', delta: { type: 'accountClassTransfer', usdc: '5' } },
    { time: t + 2000, hash: '0x3', delta: { type: 'withdraw', usdc: '9', fee: '1' } },
    { time: Date.parse('2026-11-19T00:00:00Z'), hash: '0x0', delta: { type: 'deposit', usdc: '3' } },
  ];
  const f = hlFlows(rows);
  assert.equal(f.length, 2);
  assert.equal(f[1].usd, 10);
  const { added, cap } = mergeFlows(capital, f);
  assert.equal(added.length, 1, 'deposit matches the 05:40:02 row by amount and time');
  assert.equal(added[0].dir, 'out');
  assert.equal(mergeFlows(cap, f).added.length, 0);
});

test('pairStats splits by venue pair and marks pairs bot 1 can trade itself', () => {
  const p = pairStats([
    { key: 'SOL:extended>lighter', c: 'SOL', pnl_bps: -10, cost_bps: 5 },
    { key: 'BTC:extended>lighter', c: 'BTC', pnl_bps: -8, cost_bps: 5 },
    { key: 'ENA:variational>lighter', c: 'ENA', pnl_bps: 20, cost_bps: 0 },
  ]);
  const el = p.find((x) => x.pair === 'extended>lighter'), vl = p.find((x) => x.pair === 'variational>lighter');
  assert.equal(el.n, 2); assert.equal(el.mean_bps, -9); assert.equal(el.auto, true); assert.equal(el.coins, 2);
  assert.equal(vl.auto, false); assert.equal(vl.ex_top_bps, null);
});

test('autobook: only lighter/extended/hyperliquid pairs, one step per hour, resumes after last_T', async () => {
  const { stepAuto, newAutoBook, autoOpps, snapFromBbo } = await import('../lib/fcopp/autobook.mjs');
  const H = 3_600_000, T0 = Date.parse('2026-11-20T05:00:00Z');
  const rec = (T, ext, at = T + 60_000) => ({ T, at, venues: {}, rows: [
    ['extended', 'SOL', ext, ext + 0.01, ext, 0, null], ['lighter', 'SOL', 100.5, 100.51, 100.5, 0, null],
    ['variational', 'SOL', 90, 90.01, 90, 0, null], ['hyperliquid', 'SOL', 100.5, 100.51, 100.5, 0, null]] });
  const keys = autoOpps(snapFromBbo(rec(T0, 100))).map((o) => o.key);
  assert.ok(keys.includes('SOL:extended>lighter'));
  assert.ok(keys.every((k) => !k.includes('variational')));
  const book = newAutoBook();
  const ev = stepAuto(book, [rec(T0, 100), rec(T0, 50, T0 + 120_000), rec(T0 + H, 100.5)]);
  assert.equal(ev.hours, 2, 'second record of the same hour is ignored');
  assert.ok(book.open.some((p) => p.key === 'SOL:extended>lighter'), 'signal at T0 fills at T0+1h');
  assert.equal(stepAuto(book, [rec(T0, 100), rec(T0 + H, 100.5)]).hours, 0, 'already stepped hours are skipped');
});

test('bot 10 shows its own pair split from paper_auto', () => {
  const books = { paper_auto: { open: [{}], trades: [{ type: 'price_gap', key: 'SOL:extended>lighter', c: 'SOL', pnl_bps: -3, cost_bps: 5, pnl_usd: -1 }] } };
  const b10 = moneyView({ capital, real: {}, books, ev: { rows: [] } }).bots.find((b) => b.id === 10);
  assert.equal(b10.trades, 1);
  assert.equal(b10.open, 1);
  assert.equal(b10.pairs[0].pair, 'extended>lighter');
  assert.equal(b10.pairs[0].auto, true);
});

test('money view: engine balances replace older rows, paper scan rows are skipped', async () => {
  const { withScanBalances, withEngineBalances } = await import('../lib/fcopp/money.mjs');
  const r = withScanBalances(undefined, { at: '2026-11-27T04:00:00Z', exec: { balances: { lighter: { equity: 100.83, src: 'paper' }, ondo: { equity: 114 } } } });
  assert.equal(r.venues.lighter, undefined);
  const e = withEngineBalances(r, { at: '2026-11-27T05:00:00Z', venues: { lighter: { equity: 93.12 }, ondo: { equity: 114.69, at: '2026-11-27T05:00:00Z' }, binance: { equity: 0 } } });
  assert.equal(e.venues.lighter.equity, 93.12); assert.equal(e.venues.ondo.equity, 114.69); assert.equal(e.venues.binance.equity, 0);
});

// owner 2026-11-30: 손익은 거래 기록만, 장부에 없는 입금은 손익이 아니라 '장부에 없는 입출금' 으로 빠진다
test('moneyView with trades: total pnl = trade pnl, an unrecorded deposit is flagged, not profit', async () => {
  const { reconcile } = await import('../lib/fcopp/money.mjs');
  const real = { venues: { lighter: { equity: 105 }, hyperliquid: { equity: 168 } } };   // HL got +100 not in the ledger
  const trades = { n: 10, wins: 6, realized_usd: 3, fees_usd: 1, funding_usd: 0.5, unrealized_usd: 0, total_usd: 3.5,
    venues: { lighter: { n: 6, net_usd: 5 }, hyperliquid: { n: 4, net_usd: -1.5 } } };
  const m = moneyView({ capital, real, books: {}, ev: { rows: [] }, trades });
  assert.equal(m.summary.pnl_src, 'trades');
  assert.equal(m.summary.total_pnl_usd, 3.5);                    // not 273 − 170 = 103
  assert.equal(m.summary.principal_actual_usd, 269.5);
  assert.equal(m.summary.untracked_flow_usd, 99.5);
  const hl = m.venues.find((v) => v.venue === 'hyperliquid');
  assert.equal(hl.untracked, true); assert.equal(hl.trade_pnl_usd, -1.5);
  assert.equal(m.venues.find((v) => v.venue === 'lighter').untracked, false);
  // waterfall adds up to equity
  const w = m.waterfall, sum = w.filter((x) => x.kind !== 'total').reduce((s, x) => s + x.usd, 0);
  assert.ok(Math.abs(sum - w.at(-1).usd) < 0.02);
  // under $1 is clock noise, not a flow
  const r = reconcile(capitalOf(capital), { lighter: { equity: 105.4 } }, { venues: { lighter: { net_usd: 5 } } });
  assert.equal(r.rows[0].untracked, false); assert.equal(r.untracked_usd, 0);
  // no trade record -> old balance rule, marked
  assert.equal(moneyView({ capital, real, books: {}, ev: { rows: [] } }).summary.pnl_src, 'balance');
});
