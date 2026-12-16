// Real outcome learning (lib/fcscalp/reallearn.mjs): every real close feeds cooldowns and the explore pick. No network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REAL, closeBps, realCloses, learn, realBlocked, blendAvg } from '../lib/fcscalp/reallearn.mjs';
import { pickExplore } from '../lib/fcscalp/explore.mjs';

const H = 3600e3, T0 = Date.parse('2026-11-21T00:00:00Z');
const row = (at, vid, venue, reason, pnl, extra = {}) => ({ kind: 'close', mode: 'live', at, vid, venue, reason, pnl_usd: pnl, size: 1, entry: 100, ...extra });

test('closeBps: net_bps first, else pnl over notional', () => {
  assert.equal(closeBps({ net_bps: -12 }), -12);
  assert.equal(closeBps({ pnl_usd: -0.1, size: 1, entry: 100 }), -10);
  assert.equal(closeBps({ pnl_usd: null, size: 1, entry: 100 }), null);
});

test('realCloses: live closes with a cell and venue since REAL.since, oldest first', () => {
  const rows = [row(T0 + 2, 'a', 'lighter', 'trail', 0.1), row(T0 + 1, 'a', 'lighter', 'stop', -0.1), { kind: 'open', at: T0, vid: 'a', venue: 'lighter' },
    row(T0, 'a', 'lighter', 'stop', -1, { mode: 'dry' }), row(REAL.since - 1, 'a', 'lighter', 'stop', -1), row(T0, null, 'lighter', 'stop', -1)];
  const c = realCloses(rows);
  assert.deepEqual(c.map((x) => x.at), [T0 + 1, T0 + 2]);
});

test('learn: two stops in a row block the pair 24h, then counting restarts', () => {
  const c = realCloses([row(T0, 'a', 'hyperliquid', 'cell_stop', -1), row(T0 + H, 'a', 'hyperliquid', 'cell_stop', -1)]);
  const s = learn(c, T0 + 2 * H);
  assert.equal(s.pairs['a|hyperliquid'].blocked, true);
  assert.match(s.events[1].action, /손절 2번 연속/);
  assert.equal(s.events[0].action, '유지');
  assert.match(realBlocked(s, 'a', 'hyperliquid', T0 + 2 * H), /hyperliquid 쉼/);
  assert.equal(realBlocked(s, 'a', 'lighter', T0 + 2 * H), null);
  assert.equal(realBlocked(s, 'a', 'hyperliquid', T0 + 26 * H), null);
  // after the cooldown a win starts a fresh sample, no block
  const s2 = learn(realCloses([row(T0, 'a', 'hyperliquid', 'cell_stop', -1), row(T0 + H, 'a', 'hyperliquid', 'cell_stop', -1), row(T0 + 30 * H, 'a', 'hyperliquid', 'trail', 0.2)]), T0 + 31 * H);
  assert.equal(s2.pairs['a|hyperliquid'].n, 1);
  assert.equal(s2.pairs['a|hyperliquid'].all_n, 3);
  assert.equal(s2.pairs['a|hyperliquid'].blocked, false);
});

test('learn: mean below 0 over 3 pair closes blocks, 5 cell closes across venues blocks everywhere 48h', () => {
  const p = learn(realCloses([row(T0, 'b', 'lighter', 'trail', 0.05), row(T0 + 1, 'b', 'lighter', 'stop', -0.2), row(T0 + 2, 'b', 'lighter', 'trail', 0.05)]), T0 + 3);
  assert.equal(p.pairs['b|lighter'].blocked, true);
  const vs = ['lighter', 'extended', 'binance', 'bybit', 'hyperliquid'];
  const c = learn(realCloses(vs.map((v, i) => row(T0 + i, 'c', v, 'time', -0.01))), T0 + 10);
  assert.equal(c.cells.c.blocked, true);
  assert.match(realBlocked(c, 'c', 'okx', T0 + 10), /칸 쉼/);
  assert.equal(realBlocked(c, 'c', 'okx', T0 + 4 + 48 * H), null);
  assert.equal(realBlocked(null, 'c', 'okx', T0), null);
});

test('blendAvg and pickExplore: real closes weigh 5 paper events, blocked cells are skipped', () => {
  assert.equal(blendAvg(10, 5, null), 10);
  assert.equal(blendAvg(10, 5, { all_n: 1, all_mean_bps: -20 }), -5);
  const cells = [{ id: 'scalp a' }, { id: 'scalp b' }];
  const v = { 'scalp a': { n_ev: 40, avg_bps: 5, c: { n_ev: 0 }, k: {} }, 'scalp b': { n_ev: 40, avg_bps: 3, c: { n_ev: 0 }, k: {} } };
  assert.deepEqual(pickExplore(cells, v, 'none').map((r) => r.id), ['scalp a', 'scalp b']);
  const real = learn(realCloses([row(T0, 'scalp a', 'lighter', 'trail', -0.5)]), T0 + 1);
  const r1 = pickExplore(cells, v, 'none', undefined, real, T0 + 1);
  assert.deepEqual(r1.map((r) => r.id), ['scalp b']);
  const real2 = learn(realCloses(['lighter', 'extended', 'bybit', 'binance', 'hyperliquid'].map((x, i) => row(T0 + i, 'scalp b', x, 'trail', -0.001))), T0 + 9);
  assert.deepEqual(pickExplore(cells, v, 'none', undefined, real2, T0 + 9).map((r) => r.id), ['scalp a']);
});

test('learn rl-2: 8 closes on one venue with mean below 0 block every cell there 48h, other venues stay open', () => {
  const rows = Array.from({ length: 8 }, (_, i) => row(T0 + i * H, `c${i}`, 'hyperliquid', i % 2 ? 'trail' : 'time', i % 2 ? 0.02 : -0.05));
  const s = learn(realCloses(rows), T0 + 8 * H);
  assert.equal(REAL.version, 'rl-2');
  assert.equal(s.venues.hyperliquid.blocked, true);
  assert.equal(s.venues.hyperliquid.n, 8);
  assert.match(s.events[7].action, /hyperliquid 실거래 전체 48시간 쉼/);
  assert.equal(s.events[6].action, '유지');
  assert.match(realBlocked(s, 'new-cell', 'hyperliquid', T0 + 8 * H), /hyperliquid 전체 쉼/);
  assert.equal(realBlocked(s, 'new-cell', 'lighter', T0 + 8 * H), null);
  assert.equal(realBlocked(s, 'new-cell', 'hyperliquid', T0 + 56 * H), null);
  // 7 closes, or 8 with a positive mean: no venue block
  assert.equal(learn(realCloses(rows.slice(0, 7)), T0 + 8 * H).venues.hyperliquid.blocked, false);
  const good = rows.map((r, i) => ({ ...r, pnl_usd: i % 2 ? 0.05 : -0.02 }));
  assert.equal(learn(realCloses(good), T0 + 8 * H).venues.hyperliquid.blocked, false);
});
