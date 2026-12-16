// todo-1: owner todo list is built from loop files only, money moves stay with owner, entries stay automatic
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTodo, todoLines } from '../lib/fcopp/todo.mjs';

const points = { at: '2026-11-21T00:00:00Z', live: { ok: false, why: ['no RH account keys (fcvenue-lighter_rh-mainnet)', 'RH account unfunded (USDG on Robinhood Chain, $0 < $20)'], idle_programs: ['lighter:none'] } };
const vaults = { t: 1795212909423, mark: { value_usd: 78.1, pnl_usd: 0.1 }, choice: { extended: { venue: 'extended', idle_usd: 39, pick: { vault: 'xvs', apr_eff: 0.028 } }, lighter: { venue: 'lighter', idle_usd: 0, pick: { vault: 'llp_h', apr_eff: 0.11 } } } };
const exec = { mode: 'live', approved_by_owner: 'ok', approved_at: '2026-11-20T04:25:00Z' };
const gates = { at: '2026-11-21T00:00:00Z', rows: [{ pair: 'extended|lighter', basis: 'forward_only', n: 52, days: 2, realized_bps: 1.6, on: false }] };

test('blocked farm and idle cash become owner items; gate stays automatic', () => {
  const t = buildTodo({ points, vaults, gates, exec });
  assert.deepEqual(t.owner.map((k) => k.key), ['farm_keys', 'farm_fund', 'vault_park']);
  assert.match(t.owner[0].what, /fcvenue-lighter_rh-mainnet/);
  assert.match(t.owner[1].what, /\$20 이상 \(지금 \$0\)/);
  assert.match(t.owner[2].what, /extended 유휴 \$39\.00 → xvs/);
  assert.doesNotMatch(t.owner[2].what, /lighter 유휴/); // no idle cash, nothing to decide
  const g = t.auto.find((a) => a.key === 'exec_gate');
  assert.equal(g.state, 'on');
  assert.match(g.what, /자동 진입/);
  assert.match(g.detail, /52\/30건 2\/5일/);
});

test('live mode without approval asks owner; passing pair is named', () => {
  const t = buildTodo({ exec: { mode: 'dry' }, gates: { rows: [{ pair: 'hyperliquid|lighter', on: true, n: 30, days: 5 }] } });
  assert.equal(t.owner[0].key, 'exec_live');
  const g = t.auto.find((a) => a.key === 'exec_gate');
  assert.equal(g.state, 'blocked');
  assert.match(g.what, /hyperliquid·lighter/);
});

test('ready farm and empty inputs give no owner items', () => {
  const t = buildTodo({ points: { live: { ok: true, why: [] } }, exec });
  assert.equal(t.owner.length, 0);
  assert.deepEqual(todoLines(t), ['운영자 할 일 없음']);
  assert.equal(t.auto.find((a) => a.key === 'vault_paper').state, 'missing');
});

test('directional gate: forward n, positive mean and t decide; pass becomes a owner item', async () => {
  const { judgeDir, dirLine } = await import('../lib/fcopp/dirgate.mjs');
  const variants = [{ id: 'a', family: 'tsmom', coin: 'BTC', tf: '1h', exits: '{"tp_atr":0}' }, { id: 'b', family: 'squeeze', coin: 'XRP', tf: '1h', exits: '{"tp_atr":2}' }];
  const trades = [...Array(25)].map((_, i) => ({ vid: 'a', bps: i % 2 ? 150 : -50 })).concat([...Array(40)].map((_, i) => ({ vid: 'b', bps: i % 3 ? 60 : -20 })));
  const rows = judgeDir(trades, variants);
  assert.equal(rows[0].vid, 'b'); assert.equal(rows[0].on, true);
  assert.equal(rows[1].on, false); // 25 < 30 trades
  assert.match(dirLine({ rows, passing: 1 }), /통과 1개: squeeze XRP 1h 익절 2ATR 40건/);
  const t = buildTodo({ exec, dir: { at: 'x', rows } });
  assert.equal(t.owner.at(-1).key, 'dir_live');
  assert.match(t.auto.find((a) => a.key === 'dir_gate').detail, /tsmom BTC 1h 25\/30건/);
  const none = buildTodo({ exec, dir: { rows: [rows[1]] } });
  assert.ok(!none.owner.some((k) => k.key === 'dir_live'));
});
