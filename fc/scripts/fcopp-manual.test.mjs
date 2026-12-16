import test from 'node:test';
import assert from 'node:assert/strict';
import { MANUAL, dirOf, dirGates, manualStep, manualAlertText, manualOfScan } from '../lib/fcopp/manual.mjs';

const api = (v) => v !== 'variational';
const H = 3_600_000;
const tr = (key, pnl, exitH, extra = {}) => ({ type: 'price_gap', key, c: key.split(':')[0], pnl_bps: pnl, exit_T: exitH * H, reason: 'gap_closed', ...extra });
const sig = (c, long, short, net = 15) => ({ key: `${c}:${long}>${short}`, c, long: { venue: long, side: 'long', px: 100 }, short: { venue: short, side: 'short', px: 101 }, gap_bps: net + 8, net_bps: net });
const many = (key, n, pnl, start = 0) => Array.from({ length: n }, (_, i) => tr(key, pnl, start + i));

test('dirOf picks the no-API leg and its side', () => {
  assert.equal(dirOf('BTC:variational>lighter', api), 'variational:long');
  assert.equal(dirOf('BTC:lighter>variational', api), 'variational:short');
  assert.equal(dirOf('BTC:lighter>extended', api), null);
});

test('dirGates turns on only the direction with its own positive record', () => {
  const g = dirGates([...many('A:variational>lighter', 25, 20), ...many('B:lighter>variational', 25, -2)], api);
  assert.equal(g['variational:long'].on, true);
  assert.equal(g['variational:short'].on, false);
  assert.equal(dirGates(many('A:variational>lighter', MANUAL.min_n - 1, 20), api)['variational:long'].on, false);
});

test('a fading direction (recent mean <= 0) turns itself off', () => {
  const g = dirGates([...many('A:variational>lighter', 40, 30), ...many('A:variational>lighter', MANUAL.recent_n, -5, 100)], api);
  assert.ok(g['variational:long'].mean_bps > 0);
  assert.equal(g['variational:long'].on, false);
});

test('manualStep alerts only gated direction, then exit frees the pair', () => {
  const trades = [...many('X:variational>lighter', 25, 20), ...many('Y:lighter>variational', 25, -3)];
  const s1 = manualStep(null, [sig('ETH', 'variational', 'lighter'), sig('SOL', 'lighter', 'variational')], trades, 200 * H, api, 1000);
  assert.deepEqual(s1.fresh.map((x) => x.key), ['ETH:variational>lighter']);
  assert.ok(s1.watching['ETH:variational>lighter']);
  // same signal next hour, still open: no repeat
  const s2 = manualStep(s1, [sig('ETH', 'variational', 'lighter')], trades, 201 * H, api, 2000);
  assert.equal(s2.fresh.length, 0);
  // paper closes the pair: exit alert, then a new signal re-alerts at once
  const closed = [...trades, tr('ETH:variational>lighter', 18, 203)];
  const s3 = manualStep(s2, [], closed, 203 * H, api, 3000);
  assert.equal(s3.exits.length, 1);
  assert.equal(s3.exits[0].pnl_bps, 18);
  assert.equal(s3.watching['ETH:variational>lighter'], undefined);
  const s4 = manualStep(s3, [sig('ETH', 'variational', 'lighter')], closed, 204 * H, api, 4000);
  assert.equal(s4.fresh.length, 1);
});

test('watch expires after watch_max_h without a paper close', () => {
  const trades = many('X:variational>lighter', 25, 20);
  const s1 = manualStep(null, [sig('ETH', 'variational', 'lighter')], trades, 200 * H, api, 1);
  const s2 = manualStep(s1, [], trades, (200 + MANUAL.watch_max_h) * H, api, 2);
  assert.equal(s2.expired.length, 1);
  assert.deepEqual(s2.watching, {});
});

test('manualAlertText covers entry, exit, expiry and empty', () => {
  assert.equal(manualAlertText(null), null);
  assert.equal(manualAlertText({ fresh: [], exits: [], expired: [] }), null);
  const trades = many('X:variational>lighter', 25, 20);
  const s1 = manualStep(null, [sig('ETH', 'variational', 'lighter')], trades, 200 * H, api, 1);
  const t1 = manualAlertText(s1);
  assert.match(t1, /수동 진입 1건/);
  assert.match(t1, /variational 롱 100/);
  assert.match(t1, /이 방향 25건 평균 \+20bp/);
  const s2 = manualStep(s1, [], [...trades, tr('ETH:variational>lighter', 12, 202)], 202 * H, api, 2);
  assert.match(manualAlertText(s2), /수동 청산 1건 .*\nETH: variational 롱 \/ lighter 숏 닫기 · 갭 닫힘 · 페이퍼 \+12bp · 2시간/);
});

test('manualOfScan maps the scan live_gap fields so a fresh signal makes alert text', () => {
  const x = { c: 'GRASS', key: 'GRASS:variational>bybit', long: { venue: 'variational', side: 'long', px: 1 }, short: { venue: 'bybit', side: 'short', px: 1.002 },
    gap_bps: 30, net_bps: 23.7, rec: { n: 82, mean_bps: 20.9, recent_mean_bps: 16.2, win: 0.71 } };
  const ev = { signals: 9, manual: 9, manual_fresh: [x], manual_exits: [], manual_expired: [] };
  assert.equal(manualAlertText(ev), null); // the old call: raw live_gap has no fresh field
  assert.match(manualAlertText(manualOfScan(ev)), /GRASS/);
  assert.equal(manualAlertText(manualOfScan(null)), null);
  assert.equal(manualAlertText(manualOfScan({ error: 'x' })), null);
});
