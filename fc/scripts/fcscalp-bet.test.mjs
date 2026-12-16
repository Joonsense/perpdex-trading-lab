import test from 'node:test';
import assert from 'node:assert/strict';
import { BET, levRank, betTier, betState, betSize, betVenues, betDayUsd, shortProof, betLine, betReview, reviewAllows, reviewLine, isShortCell, longProof } from '../lib/fcscalp/bet.mjs';
import { ddState } from '../lib/fcscalp/ddstop.mjs';
import { exploreRoom, measureRoom } from '../lib/fcscalp/explore.mjs';

const L = BET.cells[0], S = BET.short_cells[0];
const T0 = BET.start_at + 3600e3;

test('betTier: K rev L30 long only in a fast or coin guard; shorts only with their own paper proof', () => {
  assert.equal(betTier({ cell: L, side: 1, guard: 'x', guard_kind: 'fast' }, { [L]: { ok: true } }), 'long');
  assert.equal(betTier({ cell: L, side: 1, guard: 'x', guard_kind: 'coin' }, { [L]: { ok: true } }), 'long');
  assert.equal(betTier({ cell: L, side: 1, guard: 'x', guard_kind: 'slow' }), null);
  assert.equal(betTier({ cell: L, side: 1 }), null);
  assert.equal(betTier({ cell: 'scalp K mom L6 z2.5 X4h long', side: 1, guard: 'x', guard_kind: 'fast' }), null);
  const sp = { cell: S, side: -1, guard: 'x', guard_kind: 'fast' };
  assert.equal(betTier(sp, {}), null);
  assert.equal(betTier(sp, { [S]: { ok: true } }), 'short');
});

test('shortProof needs n, mean and t, dedupes coin x hour, only bet regimes', () => {
  const rows = [];
  for (let i = 0; i < 40; i++) rows.push({ cell: S, coin: `c${i}`, ts_in: i * 3600, bps: 40 + (i % 5) * 5, guard_kind: 'fast' });
  rows.push({ cell: S, coin: 'c0', ts_in: 10, bps: -999, guard_kind: 'fast' });         // same coin hour: dropped
  rows.push({ cell: S, coin: 'z', ts_in: 10, bps: -999, guard_kind: 'slow' });          // other regime: dropped
  const p = shortProof(rows);
  assert.equal(p[S].n, 40);
  assert.equal(p[S].ok, true);
  const bad = shortProof(rows.slice(0, 40).map((r, i) => ({ ...r, bps: i % 2 ? -50 : 10 })));
  assert.equal(bad[S].ok, false);
});

const ON = { ...BET, on: true }; // 2026-12-06 BET.on false (paused); the rules below are tested as if on
test('betState: pot from bet closes only, kill line, window, room', () => {
  const rows = [
    { kind: 'close', bet: true, at: T0, pnl_usd: 30, fee_usd: 0 },
    { kind: 'close', at: T0, pnl_usd: -500, fee_usd: 0 },                               // not a bet row
    { kind: 'close', bet: true, at: BET.start_at - 1, pnl_usd: -500, fee_usd: 0 },     // before start
    { kind: 'close', bet: true, mode: 'dry', at: T0, pnl_usd: -500, fee_usd: 0 },
  ];
  const s = betState(rows, [{ open: { BTC: { bet: true, coin: 'BTC' }, ETH: { coin: 'ETH' } } }], T0, ON);
  assert.equal(s.realized_usd, 30);
  assert.equal(s.pot_usd, 180);
  assert.equal(s.open_n, 1);
  assert.equal(s.room, true);
  assert.equal(betState(rows, [{ open: { A: { bet: true }, B: { bet: true } } }], T0, ON).room, true);
  assert.equal(betState(rows, [{ open: { A: { bet: true }, B: { bet: true }, C: { bet: true } } }], T0, ON).room, false);
  const dead = betState([{ kind: 'close', bet: true, at: T0, pnl_usd: -145, fee_usd: 0 }], [], T0, ON);
  assert.match(dead.why, /kill/);
  assert.equal(dead.room, false);
  assert.match(betState([], [], BET.end_at, ON).why, /ended/);
  assert.equal(betState([], [], T0).why, 'bet off', 'paused 2026-12-06');
});

test('betSize: margin = pot / max_open, leverage from the stop distance, capped by venue setting and tier', () => {
  const a = betSize(150, 265, 'long');
  assert.equal(a.margin_usd, 50);                  // bt-2: 3 slots
  assert.equal(a.lev, 10);                         // 0.4 / 0.0265 = 15 -> cap 10
  assert.ok(a.risk_usd <= 0.4 * 150 / 3 + 1e-9);
  const b = betSize(150, 588, 'long');
  assert.equal(b.lev, 6);
  assert.ok(b.risk_usd <= 0.4 * 150 / 3 + 1e-9);
  assert.equal(betSize(150, 100, 'long', null, { ...BET, lev_cap: 5 }).lev, 5);   // review lev step
  assert.equal(betSize(150, 100, 'long', 5).lev, 5);
  assert.equal(betSize(150, 100, 'short').lev, BET.short_lev_cap);
  assert.equal(betSize(150, 5000, 'long').lev, 1);
});

test('betVenues: no HL, equity must cover the margin, cheapest first', () => {
  const xs = [{ v: 'pacifica', eq: 152, cost: 13.7 }, { v: 'extended', eq: 96, cost: 9.1 }, { v: 'binance', eq: 0, cost: 8.5 }, { v: 'hyperliquid', eq: 300, cost: 1 }, { v: 'ondo', eq: 60, cost: 23 }];
  assert.deepEqual(betVenues(xs, 75).map((x) => x.v), ['extended', 'pacifica']);
});

test('bet rows stay out of the dd stop; bet positions keep the explore / measure rooms free', () => {
  const rows = [{ kind: 'close', bet: true, at: 10, pnl_usd: -100, fee_usd: 0 }, { kind: 'close', at: 11, pnl_usd: 1, fee_usd: 0 }];
  const d = ddState(rows, { equity: 600 });
  assert.equal(d.n, 1);
  assert.equal(d.hit, false);
  const books = [{ open: { BTC: { fam: 'scalp', bet: true } } }];
  assert.equal(exploreRoom(books), true);
  assert.equal(measureRoom(books, books[0], { venue_open: 1 }), true);
});

test('betDayUsd: today realized bet closes plus unrealized open bets at marks', () => {
  const now = Date.parse('2026-12-06T03:00:00Z');
  const rows = [{ kind: 'close', bet: true, at: now - 3600e3, pnl_usd: -4, fee_usd: 0 }, { kind: 'close', bet: true, at: now - 30 * 3600e3, pnl_usd: -50, fee_usd: 0 }, { kind: 'close', at: now, pnl_usd: -9, fee_usd: 0 }];
  const books = [{ open: { BTC: { bet: true, venue: 'extended', coin: 'BTC', side: 1, px: 100, size: 2 } } }];
  assert.equal(betDayUsd(rows, books, { 'extended:BTC': 99 }, now), -6);
});

test('betLine sv-1: pot line and the closest short cell against the proof bar, or the passing cells', () => {
  const st = { pot_usd: 147.49, realized_usd: -2.51, closes: 5, wins: 3, open_n: 2, why: null };
  const t = betLine(st, { [S]: { n: 10, mean_bps: 80, t: 2.4, ok: false }, [BET.short_cells[1]]: { n: 3, mean_bps: 5, t: 0.1, ok: false } });
  assert.match(t, /베팅 포트 \$147\.49 \(−\$2\.51, 5건 이긴 3\) · 보유 2\/3/);
  assert.match(t, /숏 실거래 0: 증명 전 · 가장 가까운 mom L6 z2\.5 X4h 10\/12건 평균 80bp t 2\.4\/2\.5/);
  const ok = betLine(st, { [S]: { n: 31, mean_bps: 20, t: 2.2, ok: true } });
  assert.match(ok, /숏 실거래 가능 1칸 \(mom L6 z2\.5 X4h, 최대 5배\)/);
  assert.equal(betLine(null, {}), null);
  assert.match(betLine(st, {}), /증명 계산 전/);
});

test('bt-2 shortProof: any K 2h / 4h short cell, n 12 mean t and the last 8 still positive', () => {
  assert.equal(isShortCell('scalp K rev L30 z2.5 X4h short'), true);
  assert.equal(isShortCell('scalp K mom L6 z2.5 X2h short'), true);
  assert.equal(isShortCell('scalp K mom L6 z2.5 X30m short'), true, 'bt-6: 30m shorts join');
  assert.equal(isShortCell('scalp K rev L30 z2.5 X4h long'), false);
  const C = 'scalp K rev L30 z2.5 X4h short';
  const rows = [];
  for (let i = 0; i < 14; i++) rows.push({ cell: C, coin: `c${i}`, ts_in: i * 3600, bps: 200 + (i % 3) * 20, guard_kind: 'coin' });
  const p = shortProof(rows);
  assert.equal(p[C].ok, true);
  assert.equal(betTier({ cell: C, side: -1, guard: 'x', guard_kind: 'coin' }, p), 'short');
  // the move reverses: the last 8 lose, the whole record still averages up -> off
  const rev = rows.map((r, i) => (i >= 6 ? { ...r, bps: -60 } : { ...r, bps: 900 }));
  const q = shortProof(rev);
  assert.ok(q[C].mean_bps > 0);
  assert.equal(q[C].ok, false);
});

test('bt-2 betReview: every 3 closes or 3 h, cell and venue pauses, lev steps, only changes flagged', () => {
  const L0 = BET.cells[0], H = 3600e3;
  const c = (i, usd, venue = 'pacifica', vid = L0) => ({ kind: 'close', bet: true, at: T0 + i * 60e3, pnl_usd: usd, fee_usd: 0, venue, vid });
  const r0 = betReview([], null, T0);
  assert.equal(r0.due, true);
  assert.equal(r0.changed, true);
  assert.equal(r0.lev_cap, BET.lev_cap);
  // 2 closes and 10 minutes later: not due
  assert.equal(betReview([c(1, -5), c(2, -5)], r0, T0 + 10 * 60e3).due, false);
  // 3 losing closes: due, the cell pauses, pacifica lost 2 in a row for $30 > 10 % of the budget -> pauses too
  const rows = [c(1, -5, 'ondo'), c(2, -15), c(3, -15)];
  const r1 = betReview(rows, r0, T0 + 11 * 60e3);
  assert.equal(r1.due, true);
  assert.ok(r1.pause_cells[L0] > T0);
  assert.ok(r1.pause_venues.pacifica > T0);
  assert.equal(r1.pause_venues.ondo, undefined);
  assert.equal(r1.changed, true);
  assert.equal(reviewAllows(r1, { cell: L0 }, T0 + 12 * 60e3), false);
  assert.equal(reviewAllows(r1, { venue: 'ondo' }, T0 + 12 * 60e3), true);
  assert.equal(reviewAllows(r1, { cell: L0 }, T0 + 4 * H), true);   // pause ends with the window
  // 3 h later with no new close: the same run does not pause again
  const r2 = betReview(rows, r1, T0 + 11 * 60e3 + 3 * H);
  assert.equal(r2.due, true);
  assert.deepEqual(r2.pause_cells, {});
  assert.equal(r2.changed, true);
  // pot falls under 60 % -> lev 5, under 35 % -> lev 3; back to the base once it recovers
  assert.equal(betReview([c(1, -70)], null, T0).lev_cap, 5);
  assert.equal(betReview([c(1, -100)], null, T0).lev_cap, 3);
  assert.equal(betReview([c(1, -100), c(2, 60)], null, T0).lev_cap, BET.lev_cap);
  assert.match(reviewLine(r1), /점검 .* 3건 이긴 0 · 배율 상한 10배 · 칸 쉼/);
  assert.match(reviewLine(r0), /바꾼 것 없음/);
});

test('bt-3 levRank: uncut venues first, cut ones after, cut under min_lev skipped', () => {
  assert.equal(levRank(265, 'long', null), 0);          // wants 10x, no setting
  assert.equal(levRank(265, 'long', 20), 0);
  assert.equal(levRank(265, 'long', 5), 1);             // 10x wanted, 5x allowed: fallback
  assert.equal(levRank(265, 'long', 1), null);          // 12-05 Ondo ETH 1x: skip
  assert.equal(levRank(5000, 'long', 1), 0);            // the stop itself wants 1x: nothing cut
  assert.equal(levRank(100, 'short', 2), null);         // short wants 3x, 2x < min_lev
  assert.equal(levRank(100, 'short', 3), 1);           // bt-5: short wants 5x, 3x is a fallback
  assert.equal(levRank(100, 'short', 5), 0);
});

test('bt-4 shorts first; bt-7 longs and shorts share the slots', async () => {
  const { betOrder, tierRoom } = await import('../lib/fcscalp/bet.mjs');
  const c = [{ tier: 'long', p: { z: 5 } }, { tier: 'short', p: { z: 2.6 } }, { tier: 'short', p: { z: 4 } }];
  assert.deepEqual(betOrder(c).map((x) => `${x.tier}${x.p.z}`), ['short4', 'short2.6', 'long5']);
  assert.equal(tierRoom('long', []), true);
  assert.equal(tierRoom('long', [{ side: 1 }]), true, 'bt-7: long_max_open 3');
  assert.equal(tierRoom('long', [{ side: 1 }, { side: 1 }, { side: -1 }]), false);
  assert.equal(tierRoom('short', [{ side: 1 }]), true);
  assert.equal(tierRoom('short', [{ side: 1 }, { side: -1 }]), true);
  assert.equal(tierRoom('short', [{ side: 1 }, { side: -1 }, { side: -1 }]), false);
});

test('bt-6 long bet needs its own last day of paper, 30 minute shorts count as short cells', () => {
  const now = Date.parse('2026-12-05T20:00:00Z'), L = BET.cells[0];
  const row = (h, bps, coin = 'BTC') => ({ cell: L, coin, guard_kind: 'fast', ts_in: (now - h * 3600e3) / 1000, bps });
  const bad = Array.from({ length: 10 }, (_, i) => row(i + 1, -150));
  const good = Array.from({ length: 10 }, (_, i) => row(i + 1, 90));
  const old = Array.from({ length: 10 }, (_, i) => row(30 + i, 300));
  assert.equal(longProof(bad, now)[L].ok, false);
  assert.equal(longProof(good, now)[L].ok, true);
  assert.equal(longProof(old, now)[L].n, 0, 'rows older than the window do not count');
  assert.equal(longProof([...old, ...bad], now)[L].ok, false);
  const p = { cell: L, side: 1, guard: true, guard_kind: 'fast', z: 3 };
  assert.equal(betTier(p, longProof(bad, now)), null);
  assert.equal(betTier(p, longProof(good, now)), 'long');
  assert.equal(betTier(p, {}), null, 'no proof yet = no long');
  assert.equal(isShortCell('scalp K rev L30 z4 X30m short'), true);
  assert.equal(isShortCell('scalp K rev L30 z4 X30m long'), false);
  const line = betLine({ pot_usd: 124, realized_usd: -26, closes: 8, wins: 4, open_n: 1 }, longProof(bad, now));
  assert.match(line, /롱 rev L30 z2\.5 X4h long: 꺼짐/);
  assert.doesNotMatch(line, /숏 실거래 가능/);
});

test('bt-7 gatedProof: a cell bets only after its forward record (entries made while the proof held) passes, long and short alike', async () => {
  const { gatedProof } = await import('../lib/fcscalp/bet.mjs');
  const t0 = 1764900000;
  const mk = (cell, bpsAt) => Array.from({ length: 30 }, (_, i) => ({ cell, coin: 'BTC', guard_kind: 'fast', ts_in: t0 + i * 3600, ts_out: t0 + i * 3600 + 1800, bps: bpsAt(i) }));
  const good = (i) => (i % 2 ? 80 : 120);
  for (const side of ['short', 'long']) {
    const C = `scalp K rev L30 z4 X2h ${side}`;
    const g = gatedProof(mk(C, good))[C];
    assert.equal(g.gated, true);
    assert.equal(g.proof_ok, true);
    assert.equal(g.fwd_n, 18, 'only entries after the 12th close count forward');
    assert.equal(g.ok, true);
    const late = gatedProof(mk(C, (i) => (i < 15 ? good(i) : -200)))[C];
    assert.equal(late.ok, false, 'the proof passed, then forward entries lost');
    assert.ok(late.fwd_n > 0 && late.fwd_mean_bps < 0);
    const few = gatedProof(mk(C, good).slice(0, 20))[C];
    assert.equal(few.fwd_n, 8);
    assert.equal(few.ok, false, 'forward n under 12');
    const p = { cell: C, side: side === 'long' ? 1 : -1, guard: true, guard_kind: 'fast', z: 3 };
    assert.equal(betTier(p, { [C]: g }), side);
    assert.equal(betTier(p, { [C]: late }), null);
    assert.equal(betTier({ ...p, side: -p.side }, { [C]: g }), null, 'signal side must match the cell');
  }
  const S30 = 'scalp K rev L30 z4 X30m short';
  const dup = mk(S30, good).flatMap((r) => [r, { ...r, ts_in: r.ts_in + 60 }]);
  assert.equal(gatedProof(dup)[S30].n, 30, 'cell x coin x hour dedupe');
  assert.equal(gatedProof(mk(S30, good).map((r) => ({ ...r, guard_kind: 'slow' })))[S30], undefined);
  assert.match(betLine({ pot_usd: 120, realized_usd: -30, closes: 25, wins: 13, open_n: 0 }, gatedProof(mk(S30, good).slice(0, 20))), /실거래 0: 전진 기록 통과 칸 없음/);
});

test('bt-8 betExit: stop capped at 200, breakeven 40->20, trail from 80, never wider or later', async () => {
  const { betExit, BET } = await import('../lib/fcscalp/bet.mjs');
  const a = betExit({ sl_bps: 320, tp_bps: 150, trail_act: 150, trail_give: 8, trail_frac: 0.3 });
  assert.equal(a.sl_bps, 200); assert.equal(a.tp_bps, null);
  assert.equal(a.be_act, 40); assert.equal(a.be_bps, 20);
  assert.equal(a.trail_act, 80); assert.equal(a.trail_give, 8); assert.equal(a.trail_frac, 0.3);
  const b = betExit({ sl_bps: 120, trail_act: 60 });
  assert.equal(b.sl_bps, 120); assert.equal(b.trail_act, 60); assert.equal(b.trail_frac, 0.3);
  assert.equal(BET.version, 'bt-8');
});
