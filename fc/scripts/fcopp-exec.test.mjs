// Real gap trading (lib/fcopp/exec.mjs): mode, gate, entry and exit plans, one leg unwind, kill file. No network:
// the sidecar is a fake that records every request.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.FCOPP_KEYCHAIN = '0';
process.env.FCOPP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fcopp-exec-test-'));
process.env.FC_VENUECHECK_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fcopp-venuecheck-test-'));
fs.writeFileSync(path.join(process.env.FC_VENUECHECK_DIR, 'functional.json'), JSON.stringify({ venues: { lighter: { functional_ok: true, nets: ['testnet', 'mainnet'] }, extended: { functional_ok: true, nets: ['testnet', 'mainnet'] } } }));
const X = await import('../lib/fcopp/exec.mjs');
const { fp } = await import('../lib/fcopp/store.mjs');
const { MIN_SIZE } = await import('../lib/fcopp/minorder.mjs');
const { EXEC, readMode, setMode, stopNow, newExecBook, execGate, planEntries, planExits, liveReview, legSize, sizeFor, balancesOf, dayLossCap, stepExec, readTradeEnv, execText, liveApproved } = X;

const now = Date.parse('2026-11-19T09:20:00Z');
const PAIR = ['lighter', 'extended']; // the pair every fixture trades (EXEC.venues also lists hyperliquid)
const opp = (c, long, short, net, extra = {}) => ({ type: 'price_gap', key: `${c}:${long}>${short}`, c, net_bps: net, gap_bps: net + 5, quality: { flags: [] },
  instruments: [{ venue: long, sym: long === 'extended' ? `${c}-USD` : c, side: 'long', px: 2.0 }, { venue: short, sym: short === 'extended' ? `${c}-USD` : c, side: 'short', px: 2.004 }], ...extra });
// paper trades on the lighter|extended pair: `days` UTC days, `per` trades a day, pnl from f(day, k); exit at noon
const D0 = Date.parse('2026-10-01T12:00:00Z');
const trades = (days, per, f, extra = {}) => Array.from({ length: days * per }, (_, i) => {
  const d = Math.floor(i / per), k = i % per;
  return { type: 'price_gap', key: `ZRO:${i % 2 ? 'extended>lighter' : 'lighter>extended'}`, exit_T: D0 + d * 86_400_000, pnl_bps: f(d, k), reason: 'max_hold', ...extra };
});
const wobble = (d, k) => 8 + ((d * 7 + k * 3) % 5) - 2;          // 6..10bp, steady: passes every t rule
const GOOD = trades(12, 2, wobble);                               // mean 7.88bp
const REPLAY = trades(12, 2, () => 10);                           // predicted 10bp -> ratio 0.79
const APPROVAL = { approved_by_owner: '실거래 승인한다 (test)', approved_at: '2026-11-19T00:00:00Z' };
const setLive = () => setMode('live', 't', APPROVAL);
const MK = { lighter: { size_step: '0.1', px_step: '0.00001', min_size: '5.5', min_notional: '10' }, extended: { size_step: '1', px_step: '0.0001', min_size: '5', min_notional: null } };

// fake venues: fills move a position map (pos, shareable), state reports it per venue
function fake({ fill = {}, pos = {} } = {}) {
  const calls = [];
  const call = async (req, o = {}) => {
    calls.push({ ...req, live: !!o.live });
    if (req.cmd === 'markets') return { ok: true, result: Object.fromEntries(req.syms.map((s) => [s, MK[req.venue]])) };
    if (req.cmd === 'state') return { ok: true, result: { equity: 100, available: 100, positions: Object.fromEntries(Object.entries(pos).filter(([k, v]) => k.startsWith(`${req.venue}:`) && v).map(([k, v]) => [k.split(':')[1], { size: v }])) } };
    if (req.cmd === 'order') return { ok: true, result: req.orders.map((x) => {
      const f = fill[req.venue] ?? Number(x.size);
      if (o.live) pos[`${req.venue}:${x.sym}`] = (pos[`${req.venue}:${x.sym}`] || 0) + (x.side === 'buy' ? f : -f);
      return { client_id: x.client_id, status: o.live ? 'sent' : 'signed', filled: f };
    }) };
    return { ok: false, error: 'unknown' };
  };
  return { call, calls, pos };
}

test('mode: off by default, set and journaled, kill file wins', () => {
  assert.equal(readMode().mode, 'off');
  setMode('dry', 't');
  assert.equal(readMode().mode, 'dry');
  stopNow('t');
  assert.equal(readMode().mode, 'off');
  assert.equal(readMode().stopped, true);
  setMode('dry', 't'); // arming removes the kill file
  assert.equal(readMode().stopped, false);
  assert.throws(() => setMode('yolo'));
  setMode('off');
});

test('gate: fcgrid PASS_RULE on the pair, steady positive days with a replay to compare pass', () => {
  const g = execGate(GOOD, PAIR, { replay: REPLAY });
  assert.equal(g.on, true, g.why);
  assert.equal(g.n, 24);
  assert.equal(g.days, 12);
  assert.equal(g.realized_bps, 7.88);
  assert.equal(g.predicted_bps, 10);
  // other pairs are not counted
  assert.equal(execGate([...GOOD, { type: 'price_gap', key: 'ZRO:paradex>lighter', exit_T: D0, pnl_bps: 9 }], PAIR, { replay: REPLAY }).n, 24);
});

test('gate: each PASS_RULE check can fail on its own', () => {
  const why = (t, replay = REPLAY) => execGate(t, PAIR, { replay });
  // the old gate (n >= 20, mean > 0) would pass this: 20 trades on one day. Day clustered t has no days to stand on.
  const oneDay = trades(1, 20, () => 5);
  assert.equal(why(oneDay).on, false);
  assert.match(why(oneDay).why, /is_t=- oos_t=-/);
  // good first 60 %, flat noise after: out of sample t fails
  const decay = trades(12, 2, (d, k) => (d < 8 ? wobble(d, k) : (k ? 6 : -6)));
  assert.match(why(decay).why, /oos_t/);
  assert.doesNotMatch(why(decay).why, /is_t/);
  // three huge days carry a losing rest: ex top 3 fails even though the t values are not the issue being tested
  const lucky = trades(12, 2, (d) => ([2, 6, 10].includes(d) ? 200 : -1));
  assert.match(why(lucky).why, /ex_top3_positive/);
  // realized well under the replay's claim
  assert.match(why(GOOD, trades(12, 2, () => 20)).why, /realized_over_predicted=0.39/);
  // no replay to compare against: the ratio is never assumed; the forward only bar applies instead (24 < 30 trades)
  assert.match(why(GOOD, []).why, /forward_only=n24\/30 d12\/5/);
});

test('gate: replay predicting no edge no longer locks the pair; forward only bar n>=30, days>=5, no early path', () => {
  const NEG = trades(12, 2, () => -9);
  const many = trades(12, 3, wobble);                              // 36 trades over 12 days
  const g = execGate(many, PAIR, { replay: NEG });
  assert.equal(g.basis, 'forward_only');
  assert.equal(g.on, true, g.why);
  assert.equal(g.stage, 'pass');
  assert.ok(g.checks.some((c) => c.k === 'forward_only' && c.ok));
  assert.ok(!g.checks.some((c) => c.k === 'realized_over_predicted'));
  // too few trades or too few days: refused, and the early small size path is closed under forward only
  const few = execGate(GOOD, PAIR, { replay: NEG });
  assert.equal(few.on, false);
  assert.equal(few.stage, 'wait');
  assert.match(few.why, /forward_only=n24\/30/);
  assert.equal(execGate(trades(4, 10, wobble), PAIR, { replay: NEG }).on, false); // 40 trades but 4 days
  // losing forward record still refused even with the counts met
  assert.equal(execGate(trades(12, 3, () => -3), PAIR, { replay: NEG }).on, false);
  // a positive replay keeps the ratio rule (unchanged behaviour)
  assert.equal(execGate(GOOD, PAIR, { replay: REPLAY }).basis, 'replay');
});

test('gate: gap_closed exits on quotes not read at one moment are dropped, synchronous ones count', () => {
  // the hourly book's gap_closed wins carry the result; without them only losing max_hold trades are left
  const fakeWins = trades(12, 2, (d, k) => 12 + k, { reason: 'gap_closed' });
  const rest = trades(12, 1, (d) => -3 - (d % 3));
  const g = execGate([...fakeWins, ...rest], PAIR, { replay: REPLAY });
  assert.equal(g.dropped_async_close, 24);
  assert.equal(g.n, 12);
  assert.equal(g.on, false);
  // the same closes from the one moment live book (sync) are real closes and count
  const s = execGate([...fakeWins.map((t) => ({ ...t, sync: true })), ...rest], PAIR, { replay: REPLAY });
  assert.equal(s.dropped_async_close, 0);
  assert.equal(s.n, 36);
  // and the replay's own non synchronous gap_closed trades are dropped from the prediction the same way
  const g2 = execGate(GOOD, PAIR, { replay: [...REPLAY, ...trades(12, 2, () => 100, { reason: 'gap_closed' })] });
  assert.equal(g2.predicted_bps, 10);
});

test('approval: live needs approved_by_owner and approved_at, any other mode change drops it', () => {
  assert.throws(() => setMode('live', 't'), /live refused/);
  assert.throws(() => setMode('live', 't', { approved_by_owner: '', approved_at: '2026-11-19' }), /live refused/);
  assert.throws(() => setMode('live', 't', { approved_by_owner: 'ok', approved_at: 'someday' }), /live refused/);
  assert.throws(() => setMode('live', 't', { approved_by_owner: 'ok', approved_at: '2099-01-01' }), /live refused/); // future date
  assert.equal(liveApproved(APPROVAL), true);
  setLive();
  assert.equal(readMode().mode, 'live');
  assert.equal(readMode().approved_by_owner, APPROVAL.approved_by_owner);
  // somebody edits exec.json to live by hand without the fields: read as off, refused
  fs.writeFileSync(fp('exec.json'), JSON.stringify({ mode: 'live' }));
  assert.equal(readMode().mode, 'off');
  assert.match(readMode().refused, /approved_by_owner/);
  // going dry and back to live needs a new approval
  setLive(); setMode('dry', 't');
  assert.equal(JSON.parse(fs.readFileSync(fp('exec.json'), 'utf8')).approved_by_owner, undefined);
  fs.writeFileSync(fp('exec.json'), JSON.stringify({ ...JSON.parse(fs.readFileSync(fp('exec.json'), 'utf8')), mode: 'live' }));
  assert.equal(readMode().mode, 'off');
  setMode('off');
});

test('approval: stepExec itself refuses live without approval on file, no request sent', async () => {
  setMode('off');
  const f = fake();
  const ev = await stepExec({ book: newExecBook(), mode: 'live', opps: [opp('ZRO', 'extended', 'lighter', 20)], quotes: [], trades: GOOD, replay: REPLAY, now, call: f.call });
  assert.match(ev.errors[0].error, /live refused/);
  assert.equal(f.calls.length, 0);
});

test('entries: venues, edge, flags, unit multiplier, one per coin, max open, day loss, live gate', () => {
  const book = newExecBook();
  const opps = [opp('ZRO', 'extended', 'lighter', 20), opp('ZRO', 'lighter', 'extended', 30), opp('ETH', 'paradex', 'lighter', 50), opp('SOL', 'extended', 'lighter', 5),
    opp('ARB', 'lighter', 'extended', 15, { quality: { flags: ['mixed_quote_source'] } }), opp('OP', 'lighter', 'extended', 12), opp('TIA', 'lighter', 'extended', 12)];
  let p = planEntries({ opps, book, mode: 'dry', trades: [], now });
  assert.deepEqual(p.enter.map((o) => o.key), ['ZRO:extended>lighter', 'OP:lighter>extended']);
  const why = Object.fromEntries(p.skipped.map((s) => [s.key, s.why]));
  assert.match(why['ZRO:lighter>extended'], /coin already open/);
  assert.match(why['SOL:extended>lighter'], /net 5bp/);
  assert.match(why['ARB:lighter>extended'], /flag/);
  assert.match(why['TIA:lighter>extended'], /max_open/);
  assert.equal(why['ETH:paradex>lighter'], undefined); // paradex is not a signing venue: not even considered
  assert.equal(planEntries({ opps, book, mode: 'live', trades: trades(1, 20, () => 9), replay: REPLAY, now }).enter.length, 0);
  assert.match(planEntries({ opps, book, mode: 'live', trades: trades(1, 20, () => 9), replay: REPLAY, now }).skipped[0].why, /pass rule n=20/);
  assert.equal(planEntries({ opps, book, mode: 'live', trades: GOOD, replay: REPLAY, now }).enter.length, 2);
  book.days['2026-11-19'] = { pnl_usd: -7.5 }; // 2.5% of 3 paper venues x $100
  assert.equal(planEntries({ opps, book, mode: 'dry', trades: [], now }).enter.length, 0);
  assert.equal(planEntries({ opps, book: newExecBook(), mode: 'off', trades: [], now }).enter.length, 0);
});

test('size guard (minsize-4): floor max(minimum x 1.5, $15) rounded down, recheck x1.2, no fixed cap, only the balance cap', () => {
  // min = max(5.5 units, $10 / 2, 5 units) = 5.5 units = $11; floor max($16.5, $15); target $25 -> 12 units ($24) holds it
  assert.deepEqual(legSize(2.0, MK.lighter, MK.extended, 25), { size: 12, dec: 0, why: null });
  // a $4 target is lifted to the floor $16.5 -> 8 units after rounding down ($16 >= $11 x 1.2)
  assert.deepEqual(legSize(2.0, MK.lighter, MK.extended, 4), { size: 8, dec: 0, why: null, bumped_from_usd: 4, usd: 16 });
  // no fixed cap any more: extended 11 units = $22 minimum -> floor $33 is taken
  assert.equal(legSize(2.0, MK.lighter, { ...MK.extended, min_size: '11' }, 4).why, null);
  // the balance cap rejects: floor $33 > balance cap $30
  assert.match(legSize(2.0, MK.lighter, { ...MK.extended, min_size: '11' }, 4, { ...MIN_SIZE, risk_cap_usd: 30, cap_label: '잔고 한도' }).why, /^REJECT_SIZE: 하한 \$33 \(최소 \$22 x1.5\) > 잔고 한도 \$30/);
  assert.equal(legSize(7, { ...MK.lighter, size_step: '2', min_size: '1', min_notional: '11' }, { ...MK.extended, min_size: '1' }, 4).size, 2);
  assert.match(legSize(1, { ...MK.lighter, size_step: '10', min_size: '1', min_notional: '13' }, { ...MK.extended, min_size: '1' }, 4).why, /^REJECT_SIZE: 스텝 내림 뒤 \$10 < 최소 \$13 x1.2/);
});

test('compound-1: leg = 0.25 x smaller venue equity, grows with realized profit, shrinks with loss, balance is the only ceiling', () => {
  const o = opp('ZRO', 'extended', 'lighter', 20);
  const book = newExecBook();
  let bal = balancesOf(book);
  assert.deepEqual(bal.lighter, { equity: 100, available: 100, src: 'paper' });
  let sz = sizeFor({ o, px: 2.0, mL: MK.extended, mS: MK.lighter, bal });
  assert.equal(sz.why, null); assert.equal(sz.size, 12); assert.equal(sz.lev, 1); assert.equal(sz.basis.target_usd, 25); assert.equal(sz.basis.rule, 'compound-1');
  // +$40 realized on the pair -> $20 a venue -> equity 120 -> target $30 -> 15 units
  book.closed.push({ long: { venue: 'extended' }, short: { venue: 'lighter' }, realized_usd: 40 });
  bal = balancesOf(book);
  assert.equal(bal.extended.equity, 120);
  sz = sizeFor({ o, px: 2.0, mL: MK.extended, mS: MK.lighter, bal });
  assert.equal(sz.basis.target_usd, 30); assert.equal(sz.size, 15);
  // loss shrinks it: -$120 -> equity 60 -> target $15 lifted to the floor $16.5 -> 8 units
  book.closed.push({ long: { venue: 'extended' }, short: { venue: 'lighter' }, realized_usd: -160 });
  sz = sizeFor({ o, px: 2.0, mL: MK.extended, mS: MK.lighter, bal: balancesOf(book) });
  assert.equal(sz.size, 8);
  // large equity: no fixed cap, $10,000 a venue -> $2,500 leg
  const big = { lighter: { equity: 10_000, available: 10_000 }, extended: { equity: 10_000, available: 10_000 } };
  assert.equal(sizeFor({ o, px: 2.0, mL: MK.extended, mS: MK.lighter, bal: big }).size, 1250);
  // no balance -> no entry
  assert.match(sizeFor({ o, px: 2.0, mL: MK.extended, mS: MK.lighter, bal: { lighter: { equity: 0, available: 0 }, extended: { equity: 100, available: 100 } } }).why, /^no_balance/);
  // live venue without a state counts as 0
  assert.equal(balancesOf(book, EXEC, { lighter: { equity: 50, available: 40, positions: {} } }).extended.src, 'unknown');   // fc-plan item 4 (was 'missing' = 0)
  assert.equal(balancesOf(book, EXEC, { lighter: { equity: 50, available: 40, positions: {} } }).lighter.available, 40);
  // day loss cap scales with equity: 2.5% of 200 = 5, of 2000 = 50
  assert.equal(dayLossCap({ a: { equity: 100 }, b: { equity: 100 } }), 5);
  assert.equal(dayLossCap({ a: { equity: 1000 }, b: { equity: 1000 } }), 50);
});

test('lev-1 in sizing: 1x when free balance carries the leg, 2..3x only with a safe liquidation distance, else no entry', () => {
  const o = opp('ZRO', 'extended', 'lighter', 20, { vol_24h_bp: 300 });
  // floor $16.5 -> 8 units = $16 notional; free $10 -> needs 2x
  const tight = { lighter: { equity: 60, available: 10 }, extended: { equity: 60, available: 10 } };
  const sz = sizeFor({ o, px: 2.0, mL: MK.extended, mS: MK.lighter, bal: tight });
  assert.equal(sz.why, null); assert.equal(sz.lev, 2); assert.ok(sz.basis.liq_pct > 0);
  // a violent coin (24h move 40%) has no safe lev -> no entry rather than a risky lev
  const wild = sizeFor({ o: { ...o, vol_24h_bp: 4000 }, px: 2.0, mL: MK.extended, mS: MK.lighter, bal: tight });
  assert.match(wild.why, /^no_balance lev/);
});

test('dry step: signed only (never live), opens on both legs, closes when the gap closes, pnl counted', async () => {
  const book = newExecBook();
  const f = fake();
  const ev = await stepExec({ book, mode: 'dry', opps: [opp('ZRO', 'extended', 'lighter', 20)], quotes: [], trades: [], now, call: f.call });
  assert.equal(ev.entered.length, 1);
  assert.ok(f.calls.every((c) => c.live === false));
  const o = f.calls.filter((c) => c.cmd === 'order').flatMap((c) => c.orders);
  assert.deepEqual(o.map((x) => [x.sym, x.side, x.size, x.reduce_only]), [['ZRO-USD', 'buy', '12', false], ['ZRO', 'sell', '12', false]]);
  assert.ok(Number(o[0].limit_px) > 2.0 && Number(o[1].limit_px) < 2.004); // capped IOC on the taking side
  assert.equal(book.open.length, 1);
  // every entry carries its basis: strategy, signal, quotes, orders, venue checks (gate only in live)
  const b = book.open[0].basis;
  assert.equal(b.strategy, 'price_gap'); assert.equal(b.mode, 'dry'); assert.equal(b.gate, null);
  assert.equal(b.signal.net_bps, ev.entered[0].net_bps);
  assert.deepEqual(b.quotes.map((x) => x.side), ['long', 'short']);
  assert.deepEqual(b.orders.map((x) => x.side), ['buy', 'sell']);
  assert.deepEqual(Object.keys(b.venues).sort(), ['extended', 'lighter']);
  assert.deepEqual(ev.entered[0].basis, b);
  // still a gap: no exit
  let q = [{ venue: 'extended', sym: 'ZRO-USD', bid: 1.999, ask: 2.0 }, { venue: 'lighter', sym: 'ZRO', bid: 2.003, ask: 2.004 }];
  assert.equal(planExits({ book, quotes: q, now: now + 3600e3 }).length, 0);
  q = [{ venue: 'extended', sym: 'ZRO-USD', bid: 2.010, ask: 2.011 }, { venue: 'lighter', sym: 'ZRO', bid: 2.008, ask: 2.009 }];
  const ev2 = await stepExec({ book, mode: 'dry', opps: [], quotes: q, trades: [], now: now + 3600e3, call: f.call });
  assert.equal(ev2.closed[0].reason, 'gap_closed');
  assert.equal(book.open.length, 0);
  // long 12 @2.0 -> 2.010 = +0.12, short 12 @2.004 -> 2.009 = -0.06, extended taker 2.5bp both ways
  assert.ok(Math.abs(ev2.closed[0].pnl_usd - (0.06 - 0.0025e-1 * 12 * 2.0 - 0.00025 * 12 * 2.01)) < 0.02);
  assert.equal(execText({ mode: 'dry', ...ev2, unwound: [], errors: [] }), null); // dry fills are not telegram news
});

test('live: one leg fills, the other does not -> filled leg closed at once, no open pair', async () => {
  setLive();
  const book = newExecBook();
  const f = fake({ fill: { lighter: 0 } });
  const ev = await stepExec({ book, mode: 'live', opps: [opp('ZRO', 'extended', 'lighter', 20)], quotes: [], trades: GOOD, replay: REPLAY, now, call: f.call });
  assert.equal(book.open.length, 0);
  assert.equal(ev.unwound.length, 1);
  const u = f.calls.filter((c) => c.cmd === 'order').at(-1);
  assert.equal(u.live, true);
  assert.deepEqual([u.venue, u.orders[0].side, u.orders[0].size, u.orders[0].reduce_only], ['extended', 'sell', '12', true]);
  assert.match(execText({ mode: 'live', ...ev }), /한쪽 정리/);
  setMode('off');
});

test('live: unwind that does not fill writes the kill file', async () => {
  setLive();
  const book = newExecBook();
  let n = 0;
  const call = async (req, o) => {
    if (req.cmd === 'markets') return { ok: true, result: Object.fromEntries(req.syms.map((s) => [s, MK[req.venue]])) };
    if (req.cmd === 'state') return { ok: true, result: { equity: 100, available: 100, positions: {} } };
    n++;
    return { ok: true, result: req.orders.map((x) => ({ client_id: x.client_id, status: 'sent', filled: req.venue === 'extended' && n <= 2 ? Number(x.size) : 0 })) };
  };
  const ev = await stepExec({ book, mode: 'live', opps: [opp('ZRO', 'extended', 'lighter', 20)], quotes: [], trades: GOOD, replay: REPLAY, now, call });
  assert.match(ev.errors[0].error, /exec stopped/);
  assert.equal(readMode().mode, 'off');
  assert.ok(fs.existsSync(fp('exec.STOP')));
  setMode('off');
});

test('max hold exits even without a closed gap; partial exit keeps the rest open', async () => {
  const book = newExecBook();
  await stepExec({ book, mode: 'dry', opps: [opp('ZRO', 'extended', 'lighter', 20)], quotes: [], trades: [], now, call: fake().call });
  const q = [{ venue: 'extended', sym: 'ZRO-USD', bid: 1.999, ask: 2.0 }, { venue: 'lighter', sym: 'ZRO', bid: 2.003, ask: 2.004 }];
  const later = now + EXEC.max_hold_h * 3600e3;
  const pos = { 'extended:ZRO-USD': 12, 'lighter:ZRO': -12 }; // what the venues hold for the open pair
  setLive();
  const ev = await stepExec({ book, mode: 'live', opps: [], quotes: q, trades: [], now: later, call: fake({ fill: { lighter: 0 }, pos }).call });
  assert.equal(ev.closed[0].reason, 'max_hold');
  assert.deepEqual(ev.closed[0].left, { long: 0, short: 12 });
  assert.equal(book.open.length, 1);
  const f = fake({ pos });
  await stepExec({ book, mode: 'live', opps: [], quotes: q, trades: [], now: later + 3600e3, call: f.call });
  assert.deepEqual(f.calls.filter((c) => c.cmd === 'order').map((c) => c.venue), ['lighter']); // the closed leg is not sent again
  assert.equal(book.open.length, 0);
  setMode('off');
});

test('trade env: only LIGHTER_ and EXTENDED_ names are read', () => {
  const f = path.join(process.env.FCOPP_DIR, 't.env');
  fs.writeFileSync(f, 'LIGHTER_ACCOUNT_INDEX=7\nexport EXTENDED_VAULT="12"\nHL_PRIVATE_KEY=nope\n# x\n');
  assert.deepEqual(readTradeEnv(f), { LIGHTER_ACCOUNT_INDEX: '7', EXTENDED_VAULT: '12' });
});

test('live reconcile: a venue position the book does not know stops trading before any order', async () => {
  setLive();
  const book = newExecBook();
  const f = fake({ pos: { 'lighter:ZRO': -12 } }); // e.g. a lost reply or a manual trade
  const ev = await stepExec({ book, mode: 'live', opps: [opp('ZRO', 'extended', 'lighter', 20)], quotes: [], trades: GOOD, replay: REPLAY, now, call: f.call });
  assert.match(ev.errors[0].error, /lighter:ZRO book 0 venue -12/);
  assert.equal(f.calls.filter((c) => c.cmd === 'order').length, 0);
  assert.equal(readMode().mode, 'off');
  // matching positions pass
  setLive();
  const g = fake();
  const b2 = newExecBook();
  const e2 = await stepExec({ book: b2, mode: 'live', opps: [opp('ZRO', 'extended', 'lighter', 20)], quotes: [], trades: GOOD, replay: REPLAY, now, call: g.call });
  assert.equal(e2.entered.length, 1);
  assert.deepEqual(g.pos, { 'extended:ZRO-USD': 12, 'lighter:ZRO': -12 });
  assert.deepEqual(await X.reconcile(b2, g.call), []);
  setMode('off');
});

test('functional gate (venuecheck): live entry skipped without functional_ok on both legs, no order sent', async () => {
  setLive();
  const f = fake();
  const ev = await stepExec({ book: newExecBook(), mode: 'live', opps: [opp('ZRO', 'extended', 'lighter', 20)], quotes: [], trades: GOOD, replay: REPLAY, now, call: f.call,
    functional: { venues: { lighter: { functional_ok: true }, extended: { functional_ok: false } } } });
  assert.equal(ev.entered.length, 0);
  assert.match(ev.skipped.map((s) => s.why).join('|'), /not functional_ok.*extended/);
  assert.equal(f.calls.filter((c) => c.cmd === 'order').length, 0);
  const e2 = await stepExec({ book: newExecBook(), mode: 'live', opps: [opp('ZRO', 'extended', 'lighter', 20)], quotes: [], trades: GOOD, replay: REPLAY, now, call: fake().call, functional: null });
  assert.equal(e2.entered.length, 0);
  setMode('off');
});

test('rfq market: IOC would be accepted and never fill, so the entry is skipped', async () => {
  const keep = MK.extended.is_rfq;
  MK.extended.is_rfq = true;
  try {
    const f = fake();
    const ev = await stepExec({ book: newExecBook(), mode: 'dry', opps: [opp('ZRO', 'extended', 'lighter', 20)], quotes: [], trades: [], now, call: f.call });
    assert.equal(ev.entered.length, 0);
    assert.match(ev.skipped.map((s) => s.why).join('|'), /rfq market/);
  } finally { if (keep === undefined) delete MK.extended.is_rfq; else MK.extended.is_rfq = keep; }
});

test('legs carry venue, sym, side, asked and sidecar ms for the issues journal', async () => {
  setLive();
  const book = newExecBook();
  const ev = await stepExec({ book, mode: 'live', opps: [opp('ZRO', 'extended', 'lighter', 20)], quotes: [], trades: GOOD, replay: REPLAY, now, call: fake({ fill: { lighter: 0 } }).call });
  const u = ev.unwound[0];
  assert.ok(u.legs?.length >= 1);
  assert.equal(u.legs[0].venue, 'extended');
  assert.ok(u.legs[0].side && u.legs[0].sym);
  setMode('off');
});

test('live feedback: last 5 closed live trades of a pair averaging below 0bp block new live entries on it', () => {
  const lp = (usd, mode = 'live', sv = 'lighter') => ({ mode, c: 'X', realized_usd: usd, long: { venue: 'extended', size0: 10, px: 2 }, short: { venue: sv } });
  const book = newExecBook();
  book.closed = [lp(-0.02), lp(-0.02), lp(0.01), lp(-0.02)];
  assert.equal(liveReview(book, ['lighter', 'extended']).block, false, '4 trades: not enough to judge');
  book.closed.push(lp(-0.02), lp(5, 'dry'), lp(5, 'live', 'paradex'));
  const r = liveReview(book, ['extended', 'lighter']);
  assert.equal(r.n, 5); assert.equal(r.mean_bps, -7); assert.equal(r.block, true);
  const p = planEntries({ opps: [opp('ZRO', 'extended', 'lighter', 20)], book, mode: 'live', trades: GOOD, replay: REPLAY, now });
  assert.equal(p.enter.length, 0);
  assert.match(p.skipped[0].why, /live last 5 mean -7bp/);
  assert.equal(planEntries({ opps: [opp('ZRO', 'extended', 'lighter', 20)], book, mode: 'dry', trades: [], now }).enter.length, 1, 'dry keeps measuring');
  book.closed.push(lp(0.5));
  assert.equal(liveReview(book, ['extended', 'lighter']).block, false, 'a good recent trade lifts the mean');
});

test('live sizing: venue equity sizes the leg; lev > 1 needs venuecheck lev_ok, else skipped with no order', async () => {
  setLive();
  const f = fake();
  const tight = async (req, o) => (req.cmd === 'state' ? { ok: true, result: { equity: 60, available: 10, positions: {} } } : f.call(req, o));
  const o = opp('ZRO', 'extended', 'lighter', 20, { vol_24h_bp: 300 });
  const ev = await stepExec({ book: newExecBook(), mode: 'live', opps: [o], quotes: [], trades: GOOD, replay: REPLAY, now, call: tight });
  assert.match(ev.skipped.at(-1).why, /^lev 2x not verified/);
  assert.equal(f.calls.filter((c) => c.cmd === 'order').length, 0);
  assert.equal(ev.balances.lighter.equity, 60);
  // venue equity $200 a side -> $50 leg at mid 2.002 = 24 units (rounded down), 1x
  const rich = async (req, o2) => (req.cmd === 'state' ? { ok: true, result: { equity: 200, available: 200, positions: {} } } : f.call(req, o2));
  const book = newExecBook();
  await stepExec({ book, mode: 'live', opps: [o], quotes: [], trades: GOOD, replay: REPLAY, now, call: rich });
  assert.equal(book.open[0].long.size, 24); assert.equal(book.open[0].lev, 1);
  assert.equal(book.open[0].basis.size.target_usd, 50);
  setMode('off');
});

test('keychain keys: fcvenue-<venue>-mainnet blobs map to the sidecar env names, missing entries skipped', () => {
  const blobs = { 'fcvenue-lighter-mainnet': JSON.stringify({ account_index: 7, api_key_index: 2, api_private: 'p', api_public: 'x', maker_only: false }) };
  const env = X.keychainEnv((svc) => { if (!blobs[svc]) throw new Error('not found'); return blobs[svc]; });
  assert.deepEqual(env, { LIGHTER_ACCOUNT_INDEX: '7', LIGHTER_API_KEY_INDEX: '2', LIGHTER_API_PRIVATE_KEY: 'p' });
});

test('keychain keys: the pacifica agent blob maps wallet, agent wallet and agent key (no wallet private key needed)', () => {
  const blobs = { 'fcvenue-pacifica-mainnet': JSON.stringify({ kind: 'pacifica', wallet: 'W', agent_wallet: 'A', agent_private: 'k' }) };
  const env = X.keychainEnv((svc) => { if (!blobs[svc]) throw new Error('not found'); return blobs[svc]; });
  assert.deepEqual(env, { PACIFICA_WALLET: 'W', PACIFICA_AGENT_WALLET: 'A', PACIFICA_AGENT_PRIVATE: 'k' });
});

test('brake-1: leg shrinks in a drawdown from the equity peak and on a bad day, comes back as equity recovers', () => {
  const o = opp('ZRO', 'extended', 'lighter', 20);
  const bal = (e) => ({ lighter: { equity: e, available: e }, extended: { equity: e, available: e } });
  const book = newExecBook();
  book.peak_equity = 400;
  assert.equal(X.brakeOf(bal(200), EXEC, book, now).mult, 1);      // peak updates to 400 = no drawdown
  assert.equal(X.brakeOf(bal(190), EXEC, book, now).mult, 0.5);    // -5%
  assert.equal(X.brakeOf(bal(170), EXEC, book, now).mult, 0.25);   // -15%
  const sz = sizeFor({ o, px: 2.0, mL: MK.extended, mS: MK.lighter, bal: bal(170), book, now });
  assert.equal(sz.basis.target_usd, 10.63); assert.equal(sz.basis.brake.mult, 0.25);
  book.peak_equity = 0;
  book.days['2026-11-19'] = { pnl_usd: -3 };                        // cap 2.5% of 200 = 5, half = 2.5
  assert.equal(X.brakeOf(bal(100), EXEC, book, now).mult, 0.5);
});

test('safeLimits: exec.json day loss override within guard rails, venues stay in code', async () => {
  const { safeLimits, EXEC } = await import('../lib/fcopp/exec.mjs');
  assert.equal(safeLimits({ max_day_loss_pct: 0.05 }).max_day_loss_pct, 0.05);
  assert.equal(safeLimits({ max_day_loss_pct: 5 }).max_day_loss_pct, EXEC.max_day_loss_pct);
  assert.equal(safeLimits({ max_day_loss_pct: -1 }).max_day_loss_pct, EXEC.max_day_loss_pct);
  assert.deepEqual(safeLimits({ venues: ['binance'] }).venues, EXEC.venues);
  assert.equal(safeLimits(null).max_open, EXEC.max_open);
});

test('state reads: reconcile reads reused by entries, a failed venue read once more and reported (2026-11-20)', async () => {
  setLive();
  const f = fake();
  let hlTries = 0;
  const call = async (req, o) => {
    if (req.cmd === 'state' && req.venue === 'hyperliquid') { hlTries++; f.calls.push({ ...req }); return { ok: false, error: 'HL weight budget busy for collector' }; }
    return f.call(req, o);
  };
  const lim = { ...EXEC, venues: ['lighter', 'extended', 'hyperliquid'] };
  const ev = await stepExec({ book: newExecBook(), mode: 'live', opps: [], quotes: [], trades: GOOD, replay: REPLAY, now, call, lim });
  assert.equal(f.calls.filter((c) => c.cmd === 'state' && c.venue === 'lighter').length, 1);
  assert.equal(f.calls.filter((c) => c.cmd === 'state' && c.venue === 'extended').length, 1);
  assert.equal(hlTries, 2);
  assert.deepEqual(ev.state_missing.map((m) => m.venue), ['hyperliquid']);
  assert.match(ev.state_missing[0].error, /budget busy/);
  assert.equal(ev.balances.hyperliquid.src, 'unknown');   // fc-plan item 4: unknown, not 0
  assert.equal(ev.balances.hyperliquid.equity, null);
  assert.equal(ev.balances.lighter.equity, 100);
  setMode('off');
});

test('planExits: strategy target and stop on the position, base rule without strat', () => {
  const qq = (venue, sym, bid, ask) => ({ venue, sym, bid, ask, cat: null });
  const pos = (strat) => ({ id: 'p1', key: 'ETH:lighter>extended', c: 'ETH', opened_at: now, long: { venue: 'lighter', sym: 'ETH', px: 3000 }, short: { venue: 'extended', sym: 'ETH-USD', px: 3018 }, ...(strat ? { strat } : {}) });
  const tp = { variant: 'tp10_sl150', ver: 1, params: { tp_bps: 10, sl_bps: 150, max_hold_h: 24 } };
  const narrow = [qq('lighter', 'ETH', 3006, 3006.3), qq('extended', 'ETH-USD', 3012, 3012.3)];   // about +34bp gross
  const wide = [qq('lighter', 'ETH', 2960, 2960.3), qq('extended', 'ETH-USD', 3030, 3030.3)];     // about -170bp
  const e1 = planExits({ book: { open: [pos(tp)] }, quotes: narrow, now: now + 60e3 });
  assert.equal(e1.length, 1); assert.equal(e1[0].reason, 'take_profit'); assert.ok(e1[0].pnl_bps >= 10);
  const e2 = planExits({ book: { open: [pos(tp)] }, quotes: wide, now: now + 60e3 });
  assert.equal(e2[0].reason, 'stop_loss');
  // base (no strat): neither target nor stop, gap still open -> hold
  assert.equal(planExits({ book: { open: [pos(null)] }, quotes: narrow, now: now + 60e3 }).length, 0);
  assert.equal(planExits({ book: { open: [pos(null)] }, quotes: wide, now: now + 60e3 }).length, 0);
});

// fc-plan stage 1 item 4: a venue whose balance or positions are unknown is 미확인, not 0, and gets no new leg
test('item 4: balancesOf marks unreadable states unknown, sizeFor refuses them, totals skip them', () => {
  const book = newExecBook();
  const bal = balancesOf(book, EXEC, { lighter: { equity: 'NaN', positions: {} }, extended: { equity: 100, available: 100, positions: {} } });
  assert.deepEqual(bal.lighter, { equity: null, available: null, src: 'unknown' });
  assert.equal(bal.extended.src, 'venue');
  assert.equal(balancesOf(book, EXEC, { lighter: { equity: 100 }, extended: { equity: 100, positions: {} } }).lighter.src, 'unknown');   // positions missing
  assert.equal(balancesOf(book, EXEC, { lighter: { equity: 0, positions: {} }, extended: { equity: 100, positions: {} } }).lighter.src, 'venue');   // a real empty account stays 0
  const o = { key: 'X:lighter>extended', c: 'X', instruments: [{ venue: 'lighter', sym: 'X' }, { venue: 'extended', sym: 'X-USD' }] };
  const sz = sizeFor({ o, px: 2.0, mL: { size_step: 1, min_notional: 10 }, mS: { size_step: 1, min_notional: 10 }, bal });
  assert.equal(sz.size, 0);
  assert.match(sz.why, /state unknown \(미확인\) lighter/);
  assert.equal(dayLossCap(bal), dayLossCap({ extended: bal.extended }));
});

// fc-plan stage 1 item 5: an order with no reply or no known fill is 결과 모름: no unwind, no more orders this step,
// the next step's reconcile reads the venue first (fixtures only)
test('item 5: an entry leg with no reply halts the step without unwinding the other leg or recording the pair', async () => {
  setLive();
  const book = newExecBook();
  const calls = [];
  const call = async (req, o) => {
    calls.push({ ...req, live: !!o?.live });
    if (req.cmd === 'markets') return { ok: true, result: Object.fromEntries(req.syms.map((s) => [s, MK[req.venue]])) };
    if (req.cmd === 'state') return { ok: true, result: { equity: 100, available: 100, positions: {} } };
    if (req.venue === 'lighter') return { ok: false, error: 'exit null (timeout)' };
    return { ok: true, result: req.orders.map((x) => ({ client_id: x.client_id, status: 'sent', filled: Number(x.size) })) };
  };
  const ev = await stepExec({ book, mode: 'live', opps: [opp('ZRO', 'extended', 'lighter', 20), opp('ARB', 'extended', 'lighter', 20)], quotes: [], trades: GOOD, replay: REPLAY, now, call });
  assert.equal(ev.unknown, true);
  assert.match(ev.errors[0].error, /결과 모름/);
  assert.equal(ev.unwound.length, 0);
  assert.equal(book.open.length, 0);
  assert.equal(calls.filter((c) => c.cmd === 'order').length, 2);   // the two legs of the first pair only, nothing after
  setMode('off');
});

test('item 5: a leg answered with filled null is unknown, a rejection with 0 filled is not', async () => {
  setLive();
  const mk = (filled) => async (req) => {
    if (req.cmd === 'markets') return { ok: true, result: Object.fromEntries(req.syms.map((s) => [s, MK[req.venue]])) };
    if (req.cmd === 'state') return { ok: true, result: { equity: 100, available: 100, positions: {} } };
    return { ok: true, result: req.orders.map((x) => (req.venue === 'lighter' ? { client_id: x.client_id, status: 'sent', ...filled } : { client_id: x.client_id, status: 'sent', filled: Number(x.size) })) };
  };
  const e1 = await stepExec({ book: newExecBook(), mode: 'live', opps: [opp('ZRO', 'extended', 'lighter', 20)], quotes: [], trades: GOOD, replay: REPLAY, now, call: mk({ filled: null, fill_src: 'unknown' }) });
  assert.equal(e1.unknown, true);
  assert.equal(e1.unwound.length, 0);
  setMode('off'); setLive();
  const e2 = await stepExec({ book: newExecBook(), mode: 'live', opps: [opp('ZRO', 'extended', 'lighter', 20)], quotes: [], trades: GOOD, replay: REPLAY, now, call: mk({ filled: 0 }) });
  assert.equal(e2.unknown, undefined);
  assert.equal(e2.unwound.length, 1);
  setMode('off');
});

test('item 5: runExec on an exec book that does not parse and has no backup sends nothing and says 미확인', async () => {
  fs.writeFileSync(fp('exec_book.json'), '{"open": [');
  setLive();
  const calls = [];
  const r = await X.runExec({ opps: [opp('ZRO', 'extended', 'lighter', 20)], quotes: [], trades: GOOD, call: async (req) => { calls.push(req); return { ok: true, result: {} }; } });
  assert.match(r.errors[0].error, /exec_book\.json 깨짐 \(미확인\)/);
  assert.equal(calls.length, 0);
  setMode('off');
  fs.rmSync(fp('exec_book.json'), { force: true });
});

// fc-plan stage 1 item 6: the pair planner refuses live entries while the account guard has a reason; dry keeps planning
test('item 6: planEntries live skips every pair with the account guard reason, dry ignores it', () => {
  const opps = [opp('ZRO', 'extended', 'lighter', 20), opp('OP', 'lighter', 'extended', 12)];
  const why = 'account loss 미확인: ledger read failed (boom)';
  const live = planEntries({ opps, book: newExecBook(), mode: 'live', trades: [], replay: [], now, accountStop: why });
  assert.equal(live.enter.length, 0);
  assert.ok(live.skipped.length === 2 && live.skipped.every((s) => s.why === why));
  assert.equal(planEntries({ opps, book: newExecBook(), mode: 'dry', trades: [], now, accountStop: why }).enter.length, 2);
});
