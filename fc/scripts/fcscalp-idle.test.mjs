import test from 'node:test';
import assert from 'node:assert/strict';
import { liveIntervals, idleByVenue, marginByKstHour } from '../lib/fcscalp/idle.mjs';

const H = 3600e3;
const now = Date.UTC(2026, 10, 27, 12, 0, 0);

test('idle: pairs live open and close, keeps open trades to now, ignores paper', () => {
  const rows = [
    { mode: 'live', kind: 'open', venue: 'lighter', coin: 'BTC', side: 1, at: now - 10 * H, margin_usd: 50, usd: 100, lev_pick: 2 },
    { mode: 'live', kind: 'close', venue: 'lighter', coin: 'BTC', side: 1, at: now - 8 * H, pnl_usd: 1.5 },
    { mode: 'live', kind: 'open', venue: 'bybit', coin: 'ETH', side: -1, at: now - 2 * H, usd: 40, lev_pick: 2 },
    { mode: 'paper', kind: 'open', venue: 'ondo', coin: 'SOL', side: 1, at: now - 5 * H, margin_usd: 50 },
  ];
  const iv = liveIntervals(rows, now);
  assert.equal(iv.length, 2);
  const by = iv.find((i) => i.venue === 'bybit');
  assert.equal(by.margin, 20);
  assert.equal(by.end, now);
  assert.equal(by.open, true);
});

test('idle: margin share over the window and idle dollars', () => {
  const iv = [
    { venue: 'lighter', start: now - 12 * H, end: now - 6 * H, margin: 50, notional: 100, pnl: 1 },
    { venue: 'lighter', start: now - 8 * H, end: now - 4 * H, margin: 50, notional: 100, pnl: -0.5 },
    { venue: 'lighter', start: now - 30 * H, end: now - 25 * H, margin: 50, notional: 100, pnl: 9 },
  ];
  const [l, o] = idleByVenue(iv, { lighter: 100, ondo: 112 }, { now, days: 1 });
  assert.equal(l.venue, 'lighter');
  assert.equal(l.trades, 2);
  assert.ok(Math.abs(l.busy_pct - (8 / 24) * 100) < 1e-9);
  assert.ok(Math.abs(l.margin_usd - (50 * 10) / 24) < 1e-9);
  assert.ok(Math.abs(l.margin_pct - (50 * 10) / 24) < 1e-9);
  assert.equal(l.pnl_usd, 0.5);
  assert.equal(o.venue, 'ondo');
  assert.equal(o.margin_pct, 0);
  assert.equal(o.idle_usd, 112);
});

test('idle: KST hour buckets split a trade across hours', () => {
  // 15:30Z..16:30Z = 00:30..01:30 KST
  const iv = [{ venue: 'hl', start: Date.UTC(2026, 10, 26, 15, 30), end: Date.UTC(2026, 10, 26, 16, 30), margin: 24 }];
  const by = marginByKstHour(iv, { now, days: 1 });
  assert.equal(by.hl[0], 12);
  assert.equal(by.hl[1], 12);
  assert.equal(by.hl.reduce((s, x) => s + x, 0), 24);
});
