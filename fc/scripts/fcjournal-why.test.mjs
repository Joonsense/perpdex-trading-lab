import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WHY_RULES, legsOf, seriesFrom, ctxAt, split, analyse, inferSide, rejectsFromDesk, rejectsFromExec } from '../lib/fcjournal/why.mjs';
import { proposals, mergeProposals, breakdown, weeklyText, judge } from '../lib/fcjournal/weekly.mjs';

const H = 3_600_000, T = Date.UTC(2026, 10, 18, 0), iso = (t) => new Date(t).toISOString();
// hourly rows: price path per venue|coin
function rows(venue, coin, path, { f = 0.0001, spread = 2, oi = 1e6 } = {}) {
  return path.map((px, i) => ({ venue, canonical: coin, ts: T + i * H, mark_px: px, index_px: px, funding_1h: f, spread_bps: spread, oi_usd: oi }));
}
const flat = (n, px = 100) => Array.from({ length: n }, () => px);

test('why: legs from the journal venue string', () => {
  assert.deepEqual(legsOf({ venue: 'extended>lighter', coin: 'ETH' }), { kind: 'pair', a: 'extended', b: 'lighter', venue: 'extended', coin: 'ETH', side: 1 });
  assert.equal(legsOf({ venue: 'bybit:short_perp', coin: 'X' }).side, -1);
  assert.equal(legsOf({ venue: 'mexc', coin: 'X', side: 'pair' }).side_inferred, true);
  assert.equal(legsOf({ venue: 'lighter', coin: 'X', ledger: 'fcvault' }), null);
});

test('why: context at entry, nothing when data is older than 2h', () => {
  const S = seriesFrom([...rows('hyperliquid', 'SOL', [...flat(30), 101]), ...rows('hyperliquid', 'BTC', [...flat(30), 100.5])]);
  const c = ctxAt(S, legsOf({ venue: 'hyperliquid', coin: 'SOL', side: 'long' }), T + 30 * H);
  assert.equal(c.coin_1h_bp, 100);
  assert.equal(c.btc_1h_bp, 50);
  assert.equal(c.funding_1h_bp, 1);
  assert.equal(c.depth_proxy, 'spread');
  assert.equal(ctxAt(S, legsOf({ venue: 'hyperliquid', coin: 'SOL', side: 'long' }), T + 33 * H), null);
});

test('why: split sums to realized for every book shape', () => {
  const legs = legsOf({ venue: 'extended>lighter', coin: 'ETH' });
  const S = new Map();
  for (const parts of [{ mark_bps: 30, funding_bps: -2, cost_bps: 12 }, { perp_bps: 40, spot_bps: -10, funding_bps: 3, borrow_bps: 1, cost_bps: 20 }, { gross_bp: 9, cost_bp: 3 }, {}]) {
    const sp = split({ realized_bp: 16, parts, exp_cost_bp: 4 }, legs, S);
    const sum = sp.signal_bp + sp.fee_bp + sp.slip_bp + sp.funding_bp + sp.timing_bp;
    assert.ok(Math.abs(sum - 16) < 0.02, JSON.stringify(sp));
  }
  assert.equal(split({ realized_bp: 16, parts: {} }, legs, S).estimated, true);
  const sp = split({ realized_bp: 16, parts: { mark_bps: 30, funding_bps: -2, cost_bps: 12 } }, legs, S);
  assert.equal(sp.signal_bp, 30);
  assert.ok(sp.fee_bp <= 0 && sp.slip_bp <= 0);
});

test('why: tags SIGNAL_RIGHT + FEE_ATE_EDGE, SL_THEN_REVERSED, BTC_DOMINATED, EVENT_SHOCK, TIME_EXIT_FLAT, defer', () => {
  // long SOL entered at hour 30, stopped at hour 32 down 300bp, then back up 400bp
  const sol = [...flat(31), 99, 97, 98, 99, 100, 101, 101, 101, 101];
  const btc = [...flat(31), 99.5, 98.5, ...flat(7, 99)];
  const S = seriesFrom([...rows('hyperliquid', 'SOL', sol), ...rows('hyperliquid', 'BTC', btc)]);
  const sl = { trade_id: 'x', ledger: 'fcgrid', strategy: 's', status: 'closed', venue: 'hyperliquid', coin: 'SOL', side: 'long', entry_at: iso(T + 30 * H), exit_at: iso(T + 32 * H),
    exit_reason: 'SL', realized_bp: -310, parts: { mark_bps: -300, funding_bps: 0, cost_bps: 10 } };
  const a = analyse(sl, S, {}, T + 50 * H);
  assert.ok(a.attribution.tags.includes('SIGNAL_WRONG'));
  assert.ok(a.attribution.tags.includes('SL_THEN_REVERSED'), a.attribution.tags.join());
  assert.ok(a.attribution.tags.includes('BTC_DOMINATED'), a.attribution.tags.join());
  assert.ok(a.attribution.tags.includes('EVENT_SHOCK'), a.attribution.tags.join());
  assert.ok(a.exit.mae_bp <= -300 && a.exit.mfe_bp >= 0, 'exit point bounds MFE/MAE');
  const fee = { ...sl, exit_reason: 'TIME', exit_at: iso(T + 31 * H), entry_at: iso(T + 30 * H), realized_bp: -4, parts: { mark_bps: 6, funding_bps: 0, cost_bps: 10 } };
  const b = analyse(fee, seriesFrom(rows('hyperliquid', 'SOL', flat(40))), {}, T + 50 * H).attribution.tags;
  assert.deepEqual(b, ['SIGNAL_RIGHT', 'FEE_ATE_EDGE', 'TIME_EXIT_FLAT']);
  // why-2: a positive signal that lost for another reason (timing, funding) is not "fees ate the edge"
  const big = { ...fee, realized_bp: -50, parts: { mark_bps: 30, funding_bps: -70, cost_bps: 10 } };
  const c = analyse(big, seriesFrom(rows('hyperliquid', 'SOL', flat(40))), {}, T + 50 * H).attribution.tags;
  assert.ok(c.includes('SIGNAL_RIGHT') && !c.includes('FEE_ATE_EDGE'), c.join());
  // no market data and young: no rows yet; old: rows with NO_CONTEXT
  const young = analyse({ ...fee, entry_at: iso(T + 90 * H), exit_at: iso(T + 91 * H) }, new Map(), {}, T + 92 * H);
  assert.equal(young.entry, null);
  assert.equal(young.attribution, null);
  const old = analyse({ ...fee, entry_at: iso(T + 90 * H), exit_at: iso(T + 91 * H) }, new Map(), {}, T + 200 * H);
  assert.ok(old.attribution.tags.includes('NO_CONTEXT'));
  assert.equal(WHY_RULES.version, 'why-2');
});

test('why: shock side inferred from the mark part', () => {
  const S = seriesFrom(rows('mexc', 'X', [...flat(5), 90]));
  const l = inferSide(legsOf({ venue: 'mexc', coin: 'X', side: 'pair' }), { entry_at: iso(T + 4 * H), exit_at: iso(T + 5 * H), parts: { mark_bps: 1000 } }, S);
  assert.equal(l.side, -1);
  assert.equal(l.side_inferred, true);
});

test('why: REJECT rows from the desk size guard and exec rejections', () => {
  const d = rejectsFromDesk([{ at: iso(T), kind: 'skip', id: 'g', c: 'DOGE', key: 'DOGE:extended>lighter', why: 'REJECT_SIZE', reject: 'floor_over_cap', notional: 14, floor_usd: 27 }, { kind: 'open' }]);
  assert.equal(d.length, 1);
  assert.equal(d[0].exit.reason, 'REJECT');
  assert.equal(d[0].exit.reject_code, 'REJECT_SIZE:floor_over_cap');
  assert.equal(d[0].actual_usd, 0);
  const e = rejectsFromExec([{ kind: 'step', at: T, mode: 'dry', rejected: [{ key: 'BTC:extended>lighter', why: 'REJECT_SIZE: 하한 $30' }, { key: 'ETH:extended>lighter', why: 'no fill code=21706' }] }]);
  assert.deepEqual(e.map((x) => x.exit.reject_code), ['REJECT_SIZE', 'ORDER_REJECT:code=21706']);
});

test('journal.db: why tables append-only and idempotent', async () => {
  const os = await import('node:os'), fs = await import('node:fs'), path = await import('node:path');
  const D = await import('../lib/fcjournal/db.mjs');
  const db = await D.openDb(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jwhy-')), 'j.db'));
  const paper = { mode: 'forward', open: [], trades: [{ id: 'price_gap:ZRO:a>b', key: 'ZRO:a>b', type: 'price_gap', c: 'ZRO', venue: 'a>b', signal_T: T - H, entry_T: T, exit_T: T + H, cost_bps: 5, pnl_bps: 4, pnl_usd: 0.4, reason: 'gap_closed', edge_bps: 8, parts: { mark_bps: 9, funding_bps: 0, cost_bps: 5 } }] };
  D.append(db, D.fromFcopp(paper, 'fcopp_paper'));
  const pend = D.whyPending(db, WHY_RULES.version);
  assert.equal(pend.length, 1);
  const rowsW = pend.map((t) => analyse(t, new Map(), {}, T + 100 * H));
  assert.deepEqual(D.appendWhy(db, rowsW), { entries: 1, exits: 1, attribution: 1 });
  assert.deepEqual(D.appendWhy(db, rowsW), { entries: 0, exits: 0, attribution: 0 });
  assert.equal(D.whyPending(db, WHY_RULES.version).length, 0);
  for (const t of ['entries', 'exits', 'attribution']) {
    assert.throws(() => db.exec(`UPDATE ${t} SET trade_id = 'x'`), /append-only/);
    assert.throws(() => db.exec(`DELETE FROM ${t}`), /append-only/);
  }
  const w = D.whyRows(db);
  assert.equal(w.length, 1);
  assert.ok(Array.isArray(w[0].tags));
  const rej = rejectsFromDesk([{ at: iso(T), kind: 'skip', id: 'g', c: 'DOGE', why: 'REJECT_SIZE', reject: 'floor_over_cap' }]);
  D.appendWhy(db, rej.map((r) => ({ entry: r, exit: r.exit })));
  assert.equal(D.rejectRows(db)[0].reject_code, 'REJECT_SIZE:floor_over_cap');
  db.close();
});

test('weekly: proposals wait for approval, never applied, merge keeps decisions', () => {
  const rs = [];
  for (let i = 0; i < 40; i++) {
    const bad = i % 4 === 0;
    rs.push({ trade_id: `t${i}`, ledger: 'fcopp_paper', strategy: 'shock', exit_at: iso(T + i * 12 * H), realized_bp: bad ? -80 : 15 + (i % 3), pred_edge_bp: 20,
      entry_ctx: { vol_1h_bp: bad ? 300 : 20 + i, flags: [] }, inputs: {}, tags: bad ? ['SIGNAL_WRONG', 'EVENT_SHOCK'] : ['SIGNAL_RIGHT'] });
  }
  const p = proposals(rs, iso(T));
  assert.ok(p.length >= 1);
  assert.ok(p.every((x) => x.status === '승인 대기' && x.applied === false));
  const best = p.find((x) => x.feature === 'vol_1h_bp');
  assert.ok(best.removed.mean_bp < 0);
  assert.ok(best.after.mean_bp > best.before.mean_bp);
  assert.ok('is_t' in best.after && 'oos_t' in best.after);
  const merged = mergeProposals({ items: [{ ...best, status: '기각', decided_at: 'x' }] }, p);
  assert.equal(merged.find((x) => x.id === best.id).status, '기각');
  assert.equal(merged.length, p.length);
  const br = breakdown(rs);
  assert.equal(br.loss_top3[0].tag, 'SIGNAL_WRONG');
  assert.match(weeklyText({ version: 'weekly-1', at: iso(T), n: rs.length, rules: 'why-1', breakdown: br, proposals: p, rejects: [] }), /모두 승인 대기, 자동 적용 없음/);
  assert.equal(judge(rs.slice(0, 1)).pass, false);
});
