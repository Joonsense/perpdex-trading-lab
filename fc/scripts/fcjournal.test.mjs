import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newEntry, closeEntry, fromDeskEvents, fromBook, merge, stats } from '../lib/fcjournal/journal.mjs';
import { railCost, verdictOf, transferPlan, observeAll, XFER } from '../lib/fcopp/transfer.mjs';

const T0 = Date.UTC(2026, 10, 19, 12);

test('journal: manual entry needs why and exit; discretionary labelled; long and short pnl', () => {
  assert.throws(() => newEntry({ source: 'manual', sym: 'BTC', venue: 'lighter', side: 'long', usd: 20 }), /why required[\s\S]*exit_plan/);
  const e = newEntry({ source: 'manual', sym: 'btc', venue: 'lighter', side: 'long', usd: 20, why: '청산 몰림 뒤 되돌림', exit_plan: '+30bp 또는 1시간' },
    { now: T0, quote: { bid: 99.9, ask: 100.1 }, costBps: 0 });
  assert.equal(e.sym, 'BTC');
  assert.equal(e.entry_px, 100.1, 'long buys the ask');
  assert.equal(e.validated, false);
  assert.match(e.label, /재량/);
  const c = closeEntry(e, { now: T0 + 3_600_000, px: 101.1 });
  assert.ok(Math.abs(c.pnl_bps - 99.9) < 0.1);
  assert.equal(c.held_h, 1);
  assert.throws(() => closeEntry(c, { px: 1 }), /closed/);
  const s = newEntry({ source: 'agent', sym: 'ETH', venue: 'extended', side: 'short', usd: 10, why: '펀딩 극단 역추세', exit_plan: '4시간', strategy: 's1' },
    { now: T0, quote: { bid: 99.9, ask: 100.1 }, validated: ['s1'], costBps: 5 });
  assert.equal(s.entry_px, 99.9);
  assert.equal(s.validated, true);
  assert.ok(Math.abs(closeEntry(s, { now: T0, px: 98.9 }).pnl_bps - (99.9 / 98.9 - 1) * 1e4 + 5) < 0.01);
});

test('journal: imports dedup by id, keep hand notes, stats split', () => {
  const ev = [
    { at: '2026-11-19T00:00:00Z', kind: 'reset', to_trade_usd: 14 },
    { at: '2026-11-19T01:00:00Z', kind: 'open', id: 'g1', c: 'BTC', type: 'price_gap', key: 'BTC:a>b', src: 'discover:x', edge_bps: 16, legs: [{ venue: 'extended', notional: 14 }, { venue: 'lighter', notional: 14 }] },
    { at: '2026-11-19T02:00:00Z', kind: 'close', id: 'g1', reason: 'gap_closed', held_h: 1, pnl_bps: 12, pnl_usd: 0.02 },
    { at: '2026-11-19T02:00:00Z', kind: 'skip', id: 'g2' },
  ];
  const d = fromDeskEvents(ev);
  assert.equal(d.length, 1);
  assert.equal(d[0].venue, 'extended>lighter');
  assert.equal(d[0].status, 'closed');
  assert.equal(d[0].usd, 14);
  const book = { trades: [{ id: 'p1', key: 'ZRO:extended>variational', type: 'price_gap', c: 'ZRO', entry_T: T0, exit_T: T0 + 3_600_000, pnl_bps: -18.7, pnl_usd: -1.87, edge_bps: 8, tier: 'flagged' }],
    open: [{ id: 'p2', key: 'PEPE:paradex>lighter', c: 'PEPE', long: 'paradex', short: 'lighter', entry_T: T0, edge_bps: 9 }] };
  const b = fromBook(book, 'paper_live');
  assert.equal(b[0].venue, 'extended>variational');
  assert.equal(b[0].usd, 1000);
  assert.equal(b[1].venue, 'paradex>lighter');
  let m = merge([], [...d, ...b]);
  assert.equal(m.added, 3);
  m.entries[0].note = '메모';
  m = merge(m.entries, [...d, ...b]);
  assert.equal(m.added, 0);
  assert.equal(m.entries.find((e) => e.id === 'desk:g1').note, '메모');
  const st = stats(m.entries, 'source');
  assert.equal(st.find((r) => r.key === 'paper_live').closed, 1);
  assert.equal(st.find((r) => r.key === 'desk').win_pct, 100);
});

test('transfer: keep vs send, slow rails miss the fill window, swap for USDT', () => {
  assert.equal(railCost('bybit').swap, true);
  assert.equal(railCost('variational').swap, false);
  // many trades, small balance -> keep
  const busy = verdictOf({ venue: 'variational', trades_day: 5, need_usd: 50, excess_usd_day: 0.1 }, 14);
  assert.equal(busy.verdict, '상주');
  // rare trades, big balance -> send when needed
  const rare = verdictOf({ venue: 'variational', trades_day: 0.1, need_usd: 50_000, excess_usd_day: 1 }, 1000);
  assert.equal(rare.verdict, '필요할 때 보냄');
  assert.equal(rare.slow, false);
  // slow rail: missed trades count in the send cost
  const slow = verdictOf({ venue: 'zzz', trades_day: 1, need_usd: 1000, excess_usd_day: 5 }, 100);
  assert.equal(slow.slow, false, 'unknown rail 30 min sits inside the 1h fill window');
  assert.equal(slow.basis, 'assumed');
  const tp = transferPlan([{ venue: 'lighter', trades_day: 4.86, need_usd: 49, excess_usd_day: 0.03 }], 14);
  assert.ok(tp.rows.find((r) => r.venue === 'hyperliquid').verdict === '관찰');
  assert.ok(tp.assumed.includes('lighter'));
});

test('observe mode: floor on every venue, from idle first', () => {
  const plan = { venues: [{ venue: 'lighter', target_usd: 49 }, { venue: 'extended', target_usd: 10 }], idle_usd: 2 };
  const o = observeAll(plan, 20, ['lighter', 'extended', 'bybit']);
  assert.deepEqual(o.venues, { lighter: 49, extended: 20, bybit: 20 });
  assert.equal(o.extra_usd, 30);
  assert.equal(o.over_budget, true);
});

test('journal.db: append-only, idempotent sync, every book adapter, realized over predicted', async () => {
  const os = await import('node:os'), fs = await import('node:fs'), path = await import('node:path');
  const D = await import('../lib/fcjournal/db.mjs');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jdb-')), 'j.db');
  const db = await D.openDb(file);
  const T = Date.UTC(2026, 10, 19, 10), H = 3_600_000;
  const paper = { mode: 'forward', trades: [{ id: 'price_gap:ZRO:a>b', key: 'ZRO:a>b', type: 'price_gap', c: 'ZRO', signal_T: T - H, entry_T: T, exit_T: T + H, cost_bps: 5, pnl_bps: 4, pnl_usd: 0.4, reason: 'gap_closed', edge_bps: 8, group: '대조군', flags: ['low_oi'] }],
    open: [{ id: 'shock:X:bybit', key: 'X:bybit', type: 'shock', c: 'X', venue: 'bybit', dir: -1, signal_T: T, entry_T: T + H, cost_bps: 10, e: { m: 2 } }] };
  const grid = { v: 1, bots: { 'f|hyperliquid|BTC': { strategy: 'f', venue: 'hyperliquid', coin: 'BTC', pos: null,
    trades: [{ side: 'long', entry_ts: T, exit_ts: T + H, entry_px: 100.05, exit_px: 101, entry_mid: 100, notional: 1000, reason: 'SL', entry_slip_bp: 5, exit_slip_bp: 3, net_bp: -20, net_usd: -2, signal: { z: 2.4, edge_bp: 10 } }] } } };
  const prem = { id: 'prem', version: 'ps-1', trades: [], coins: { XRP: { pos: { dir: 1, venue: 'extended', at: T, sig_ts: T - H, z: 2.0, entry_px: 1.001, entry_mid: 1, entry_fee_bp: 2.5 } } } };
  const unlock = { version: 'ub-1', open: {}, closed: [{ id: 'ZORAUSDT:2026-11-29', sym: 'ZORAUSDT', symbol: 'ZORA', entry_ts: T, exit_ts: T + 8 * 24 * H, cost_bp: 12, net_bp: 30, net_usd: 3 }] };
  const vault = { v: 1, positions: { lighter: { venue: 'lighter', vault: 'llp', opened: T, cost_usd: 39, move_paid: 0, entry_index: 1 } }, closed: [] };
  const desk = [{ at: iso(T), kind: 'open', id: 'g1', c: 'BTC', type: 'price_gap', edge_bps: 16, legs: [{ venue: 'extended', px: 1, notional: 14 }, { venue: 'lighter' }] }, { at: iso(T + H), kind: 'close', id: 'g1', reason: 'gap_closed', pnl_bps: 12, pnl_usd: 0.02 }];
  const rows = () => [...D.fromFcopp(paper, 'fcopp_paper'), ...D.fromDesk(desk), ...D.fromFcgrid(grid), ...D.fromObsPrem(prem), ...D.fromUnlock(unlock), ...D.fromVault(vault)];
  assert.equal(D.append(db, rows()), 11);
  assert.equal(D.append(db, rows()), 0, 're-sync adds nothing');
  assert.throws(() => db.exec("UPDATE events SET at = 'x'"), /append-only/);
  assert.throws(() => db.exec('DELETE FROM events'), /append-only/);
  const by = Object.fromEntries(db.prepare('SELECT * FROM trades').all().map((t) => [t.trade_id, t]));
  const pg = by[`fcopp_paper:price_gap:ZRO:a>b@${T}`];
  assert.equal(pg.exit_reason, 'TP');
  assert.equal(pg.realized_over_pred, 0.5);
  assert.equal(pg.grp, '대조군');
  assert.equal(JSON.parse(pg.inputs).flags[0], 'low_oi');
  assert.equal(by[`fcopp_paper:shock:X:bybit@${T + H}`].side, 'short');
  const g = by[`fcgrid:f|hyperliquid|BTC@${T}`];
  assert.equal(g.exit_reason, 'SL');
  assert.equal(g.entry_slip_bp, 5);
  assert.equal(g.realized_over_pred, -2);
  const x = Object.values(by).find((t) => t.ledger === 'obs_prem');
  assert.equal(x.entry_slip_bp, 10);
  assert.equal(x.status, 'open');
  assert.equal(Object.values(by).find((t) => t.ledger === 'fcunlock').exit_reason, 'TIME');
  assert.equal(Object.values(by).find((t) => t.ledger === 'fcvault').status, 'open');
  // closing a trade later adds the close row, the open row stays as first written
  const paper2 = { ...paper, open: [], trades: [...paper.trades, { ...paper.open[0], exit_T: T + 2 * H, pnl_bps: -55, pnl_usd: -5.5, reason: 'stop_loss' }] };
  assert.equal(D.append(db, D.fromFcopp(paper2, 'fcopp_paper')), 1);
  assert.equal(db.prepare("SELECT exit_reason r FROM trades WHERE trade_id = ?").get(`fcopp_paper:shock:X:bybit@${T + H}`).r, 'SL');
  D.memo(db, g.trade_id, '슬리피지 큼');
  D.memo(db, g.trade_id, '다시 봄');
  assert.equal(db.prepare('SELECT memo FROM trades WHERE trade_id = ?').get(g.trade_id).memo, '슬리피지 큼 | 다시 봄');
  assert.throws(() => D.memo(db, 'nope', 'x'), /no such trade/);
  assert.ok(D.summary(db).some((r) => r.ledger === 'fcgrid_forward' && r.closed === 1));
  db.close();
  const r = await D.readJournal(file, 5);
  assert.equal(r.recent.length, 5);
  assert.equal(D.reasonOf('max_hold'), 'TIME');
  assert.equal(D.reasonOf('manual'), 'MANUAL');
});

function iso(t) { return new Date(t).toISOString(); }

test('journal.db: exec book live trades only, pair venue, realized bp over long leg notional', async () => {
  const os = await import('node:os'), fs = await import('node:fs'), path = await import('node:path');
  const D = await import('../lib/fcjournal/db.mjs');
  const db = await D.openDb(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jdbx-')), 'j.db'));
  const T = Date.UTC(2026, 10, 20, 10), H = 3_600_000;
  const leg = (venue) => ({ venue, sym: 'ZRO', size: 10, size0: 10, px: 2, src: 'fill' });
  const pos = (id, mode, extra = {}) => ({ id, key: 'ZRO:extended>lighter', c: 'ZRO', mode, opened_at: T, entry_net_bps: 12, entry_gap_bps: 18, realized_usd: 0,
    basis: { strategy: 'price_gap', rule: 'pass-1', signal: { seen_at: T - 10_000 } }, long: leg('extended'), short: leg('lighter'), ...extra });
  const book = { closed: [pos('a', 'live', { closed_at: T + H, reason: 'gap_closed', realized_usd: 0.1 }), pos('b', 'dry', { closed_at: T + H, reason: 'gap_closed' })], open: [pos('c', 'live')] };
  const rows = D.fromExec(book);
  assert.equal(D.append(db, rows), 3, 'live closed = open + close row, live open = open row, dry skipped');
  const t = db.prepare("SELECT * FROM trades WHERE trade_id = ?").get(`fcopp_exec:a@${T}`);
  assert.equal(t.ledger, 'fcopp_exec');
  assert.equal(t.venue, 'extended>lighter');
  assert.equal(t.realized_bp, 50); // $0.1 on $20
  assert.equal(t.exit_reason, 'TP');
  assert.equal(db.prepare("SELECT status FROM trades WHERE trade_id = ?").get(`fcopp_exec:c@${T}`).status, 'open');
  assert.deepEqual(D.fromExec(null), []);
  db.close();
});

test('desk: a position still open at a reset is closed there, not open forever', async () => {
  const D = await import('../lib/fcjournal/db.mjs');
  const ev = [
    { at: '2026-11-19T03:00:00Z', kind: 'open', id: 'pg@1', c: 'BTC', type: 'price_gap', key: 'BTC:a>b', edge_bps: 20, legs: [{ venue: 'a', px: 1, notional: 1000 }, { venue: 'b', px: 1, notional: 1000 }] },
    { at: '2026-11-19T07:30:00Z', kind: 'reset', from_trade_usd: 1000, to_trade_usd: 14 },
    { at: '2026-11-19T08:00:00Z', kind: 'open', id: 'pg@2', c: 'BTC', type: 'price_gap', key: 'BTC:a>b', edge_bps: 20, legs: [{ venue: 'a', px: 1, notional: 14 }] },
    { at: '2026-11-19T09:00:00Z', kind: 'close', id: 'pg@2', reason: 'gap_closed', pnl_bps: 10, pnl_usd: 0.01, held_h: 1 },
  ];
  const rows = D.fromDesk(ev);
  const c1 = rows.find((r) => r.trade_id === 'fcopp_desk:pg@1' && r.kind === 'close');
  assert.ok(c1);
  assert.equal(c1.payload.reason, 'MANUAL');
  assert.equal(c1.payload.realized_bp, undefined);
  assert.equal(rows.filter((r) => r.kind === 'close').length, 2);
  const { fromDeskEvents } = await import('../lib/fcjournal/journal.mjs');
  const j = fromDeskEvents(ev);
  assert.equal(j.find((e) => e.id === 'desk:pg@1').status, 'closed');
  assert.equal(j.filter((e) => e.status === 'open').length, 0);
});

test('journal.db: an open paper row the book no longer knows is closed MANUAL after 48h, kept trades untouched', async () => {
  const os = await import('node:os'), fs = await import('node:fs'), path = await import('node:path');
  const D = await import('../lib/fcjournal/db.mjs');
  const db = await D.openDb(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jdbo-')), 'j.db'));
  const H = 3_600_000, now = Date.parse('2026-11-28T12:00:00Z');
  const p = (id, T) => ({ id, key: id, type: 'price_gap', c: 'X', long: 'a', short: 'b', entry_T: T, signal_T: T - H, edge_bps: 10, cost_bps: 5 });
  const old = p('price_gap:OLD:a>b', now - 72 * H), fresh = p('price_gap:NEW:a>b', now - 10 * H), kept = p('price_gap:KEPT:a>b', now - 90 * H);
  D.append(db, D.fromFcopp({ open: [old, fresh, kept], trades: [] }, 'fcopp_paper'));
  const book = { open: [kept], trades: [] }; // the book dropped OLD and NEW without a trade record
  const rows = D.fromFcopp(book, 'fcopp_paper');
  const gone = D.orphanCloses(db, 'fcopp_paper', rows, now);
  assert.deepEqual(gone.map((r) => r.trade_id), [`fcopp_paper:${old.id}@${old.entry_T}`]);
  assert.equal(gone[0].payload.reason, 'MANUAL');
  assert.equal(gone[0].payload.realized_bp, undefined);
  assert.equal(D.append(db, gone), 1);
  assert.equal(D.orphanCloses(db, 'fcopp_paper', rows, now).length, 0, 'closed once, idempotent');
});
