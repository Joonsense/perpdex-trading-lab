import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fromPaper, fromReal, fromUnlock, fromComp, finish, groups } from '../lib/fcpos/positions.mjs';
import { RULES } from '../lib/fcopp/config.mjs';

const H = 3_600_000;
const NOW = Date.UTC(2026, 10, 19, 12);

test('fromPaper: shock stop distance and net = mark + funding - fee', () => {
  const book = { open: [{ type: 'shock', key: 'X', rule: 'shock_stop50', entry_T: NOW - H, fee: 10, accrued_bps: 2, last: { mark: -30, T: NOW } }] };
  const [r] = fromPaper(book, 'paper', NOW);
  assert.equal(r.net_bp, -38);
  assert.equal(r.trigger_dist_bp, -30 + RULES.shock_stop_bps);
  assert.equal(r.due_at, NOW - H + RULES.shock_follow_h * H);
});

test('fromPaper: stable peg distance to the repeg band', () => {
  const book = { open: [{ type: 'stable_peg', c: 'USDX', side: 1, entry_T: NOW, e: { px: 0.99 }, last: { mark: 50, T: NOW } }] };
  const [r] = fromPaper(book, 'paper', NOW);
  // price now 0.995 -> 50bp from 1, band = threshold / 4
  assert.ok(Math.abs(r.trigger_dist_bp - (50 - RULES.st_threshold_bps / 4)) < 1e-6);
});

test('fromReal: perp and spot legs offset (short perp, long spot)', () => {
  const book = { open: [{ key: 'A', side: -1, entry_at: NOW - H, e: { perp: 100, spot: 100 }, last: { perp: 101, spot: 101 }, fee: 5, borrow_bps: 1 }] };
  const [r] = fromReal(book, NOW);
  assert.ok(Math.abs(r.price_bp) < 1e-9, 'hedged legs cancel');
  assert.equal(r.net_bp, -6);
});

test('fromUnlock: basket minus token return less 40bp cost', () => {
  const book = { open: { Z: { sym: 'Z', entry_at: NOW - H, exit_ts: NOW + H, funding_bp: 3, last: { t: NOW, token_ret: -0.02, basket_ret: 0.01 } } } };
  const [r] = fromUnlock(book, NOW);
  assert.equal(r.price_bp, 300);
  assert.equal(r.net_bp, 263);
});

test('finish: states and sort by time left', () => {
  const base = { ledger: 'paper', type: 't', entry_at: NOW - 2 * H, mark_at: NOW };
  const rows = finish([
    { ...base, name: 'hold', due_at: NOW + 5 * H, late_after: NOW + 11 * H, trigger_dist_bp: 40 },
    { ...base, name: 'near', due_at: NOW + 3 * H, late_after: NOW + 9 * H, trigger_dist_bp: 10 },
    { ...base, name: 'hit', due_at: NOW + 4 * H, late_after: NOW + 10 * H, trigger_dist_bp: -1 },
    { ...base, name: 'due', due_at: NOW - H, late_after: NOW + 5 * H, trigger_dist_bp: null },
    { ...base, name: 'late', due_at: NOW - 7 * H, late_after: NOW - H, trigger_dist_bp: null },
    { ...base, name: 'open', due_at: null, late_after: null, trigger_dist_bp: null },
  ], NOW);
  assert.deepEqual(rows.map((r) => r.name), ['late', 'due', 'near', 'hit', 'hold', 'open']);
  const st = Object.fromEntries(rows.map((r) => [r.name, r.state]));
  assert.equal(st.hold, '보유');
  assert.equal(st.near, '조건 근접');
  assert.match(st.hit, /조건 닿음/);
  assert.match(st.due, /청산 대기/);
  assert.equal(st.late, '청산 늦음');
  assert.equal(rows[0].held_h, 2);
  const g = groups(rows);
  assert.equal(g.length, 1);
  assert.equal(g[0].flagged, 4);
});

test('fromComp: open contest cycle closes after hold_min, naked leg flagged now', () => {
  const bots = [{ comp_id: 'c1', sym: 'BTC', mode: 'paper', limits: { hold_min: 5 }, last_tick: NOW, open: [
    { opened_at: NOW - 60_000, comp: { venue: 'lighter', side: 'buy' }, hedge: { venue: 'extended', side: 'sell' } },
    { opened_at: NOW - 60_000, naked: true, comp: { venue: 'lighter', side: 'sell' }, hedge: { venue: 'extended', side: 'buy' } }] }];
  const rows = finish(fromComp(bots, NOW), NOW);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].due_at, NOW + 4 * 60_000);
  assert.match(rows.find((r) => r.trigger).state, /조건 닿음/);
});
