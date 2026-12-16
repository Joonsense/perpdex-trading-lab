import test from 'node:test';
import assert from 'node:assert/strict';
import { tgSends, tgMode, summaryLine, safeSummary, briefText, scalpTotals, freshEquity, alertBody } from '../lib/fcopp/notify.mjs';
import { dirText, errFresh } from '../lib/fcopp/direxec.mjs';

test('tg-1 classes: real and brief always, sys only while live, paper never unless FCOPP_TG=all', () => {
  const env = {};
  assert.equal(tgMode(env), 'real');
  assert.equal(tgSends('real', { env }), true);
  assert.equal(tgSends('brief', { env }), true);
  assert.equal(tgSends('sys', { env }), false);
  assert.equal(tgSends('sys', { live: true, env }), true);
  assert.equal(tgSends('paper', { live: true, env }), false);
  assert.equal(tgSends('paper', { env: { FCOPP_TG: 'all' } }), true);
});

test('summary line: pair strategy plus the live engine ledger, fresh balance, today in KST', () => {
  const r = { equity_usd: 458.19, strategy: { totals: { entries: 3, closed: 2, win_pct: 50, realized_usd: -0.41 } } };
  assert.equal(summaryLine(r), '누적 진입 3회 · 청산 2건 · 승률 50% · 실현 −$0.41\n총잔액 $458.19');
  assert.match(summaryLine({ equity_usd: 10, strategy: { totals: {} } }), /진입 0회 · 청산 0건 · 승률 아직 없음 · 실현 \+\$0\.00/);
  assert.equal(summaryLine(null), null);
  const now = Date.parse('2026-11-23T14:00:00Z'); // KST 23:00 on 11-23
  const rows = [
    { at: Date.parse('2026-11-22T10:00:00Z'), kind: 'open', mode: 'live' },
    { at: Date.parse('2026-11-22T11:00:00Z'), kind: 'close', mode: 'live', pnl_usd: 2, fee_usd: 0.01, size: 1, px: 10 },
    { at: Date.parse('2026-11-23T01:00:00Z'), kind: 'open', mode: 'live' },
    { at: Date.parse('2026-11-23T02:00:00Z'), kind: 'close', mode: 'live', pnl_usd: -0.5, fee_usd: 0.01, size: 1, px: 10 },
    { at: Date.parse('2026-11-23T03:00:00Z'), kind: 'close', mode: 'dry', pnl_usd: 9, fee_usd: 0.01, size: 1, px: 10 },
  ];
  const s = scalpTotals(rows, now);
  assert.deepEqual(s, { entries: 2, closed: 2, wins: 1, realized_usd: 1.5, today_closed: 1, today_usd: -0.5 });
  assert.equal(summaryLine(r, { scalp: s, equity: 538.95 }), '누적 진입 5회 · 청산 4건 · 승률 50% · 실현 +$1.09\n오늘(KST) 청산 1건 −$0.50 · 총잔액 $538.95 · 다음 담보 $53.89'); // margin-7 $60 floor
  const st = { at: now - 60_000, venues: { a: { equity: 100 }, b: { equity: 38.95 } } };
  assert.equal(freshEquity(st, now), 138.95);
  assert.equal(freshEquity({ ...st, at: now - 3600e3 }, now), null);
  assert.equal(freshEquity({ at: now, venues: { a: { equity: 100 }, b: { equity: null } } }, now), null);
  assert.equal(safeSummary(() => { throw new Error('x'); }, { rows: () => rows, state: () => st, now }),
    '누적 진입 2회 · 청산 2건 · 승률 50% · 실현 +$1.50\n오늘(KST) 청산 1건 −$0.50 · 총잔액 $138.95 · 다음 담보 $13.89');
  assert.match(safeSummary(() => r, { rows: () => { throw new Error('x'); }, state: () => null, now }), /총잔액 \$458\.19$/);
});

test('alert text: venue, margin x leverage, Korean exit reason, net bp after fees, hold time', () => {
  const t = dirText({ mode: 'live', opened: [{ coin: 'ETH', venue: 'lighter', side: 1, size: 0.0332, px: 1806.55, usd: 59.98, vid: 'scalp K rev L30 z2.5 X2h long', lev_pick: 3, margin_usd: 19.99 }],
    closed: [{ coin: 'HYPE', venue: 'extended', side: 1, size: 0.89, pnl_usd: 1.25, bps: 215.17, net_bps: 210.93, reason: 'trail', held_h: 0.38 },
      { coin: 'SOL', venue: 'hyperliquid', side: -1, size: 1, pnl_usd: -0.2, bps: -30, net_bps: -34.5, reason: 'cell_stop', held_h: 2.25 },
      { coin: 'BTC', venue: 'bybit', side: 1, size: 0.001, pnl_usd: null, bps: null, reason: 'external', reason_ko: '외부 청산' }], errors: [] });
  assert.equal(t, [
    '실거래 진입 · Lighter ETH 롱', '담보 $19.99 × 3배 = 포지션 $59.98 · 진입가 1806.55 · 급락 반등 칸', '',
    '실거래 청산 · Extended HYPE 롱 · 이익', '되돌림 익절 · 실현 +$1.25 (+210.9bp, 수수료 뒤) · 23분 보유', '',
    '실거래 청산 · HL SOL 숏 · 손실', '손절 · 실현 −$0.20 (-34.5bp, 수수료 뒤) · 2.3시간 보유', '',
    '실거래 청산 · Bybit BTC 롱', '외부 청산 (거래소가 닫음) · 실현 손익 미확인'].join('\n'));
  assert.equal(dirText({ mode: 'dry', opened: [{ coin: 'X', side: -1, usd: 12, px: 1806.5549999999998 }], closed: [], errors: [] }), '모의 진입 · X 숏\n포지션 $12.00 · 진입가 1806.55');
  // a skipped entry (account read failed, no money moved) sends nothing; a real error still does, in Korean where known
  const skip = 'state unknown (미확인), no entry: HL weight budget busy for collector (waited 145054ms)';
  assert.equal(dirText({ mode: 'live', opened: [], closed: [], errors: [{ coin: 'LIT', error: skip }] }), null);
  assert.equal(dirText({ mode: 'live', opened: [], closed: [], errors: [{ coin: 'SOL', error: 'order rejected' }] }), '실거래 오류 · SOL\norder rejected');
  // the same error again (numbers aside) within the hour: no second Telegram line
  assert.equal(dirText({ mode: 'live', opened: [], closed: [], errors: [{ coin: 'ACE', kind: 'close', error: 'notional 2.61 below min 10' }] }), '실거래 오류 · ACE\nnotional 2.61 below min 10');
  assert.equal(dirText({ mode: 'live', opened: [], closed: [], errors: [{ coin: 'ACE', kind: 'close', error: 'notional 2.59 below min 10' }] }), null);
  { const seen = new Map(), e = { coin: 'X', error: 'boom 1' };
    assert.equal(errFresh('live', e, 0, seen), true); assert.equal(errFresh('live', e, 1000, seen), false);
    assert.equal(errFresh('live', e, 3600e3 + 1, seen), true); }
  assert.equal(alertBody('A', 'real', () => 'S'), 'A\n\nS');
  assert.equal(alertBody('A', 'paper', () => 'S'), 'A');
});

test('brief shows gate progress per pair', () => {
  const r = { equity_usd: 100, strategy: { totals: { entries: 0, closed: 0 }, open: [] } };
  const t = briefText(r, [
    { pair: 'extended|lighter', basis: 'forward_only', n: 52, days: 2, realized_bps: 1.6, on: false },
    { pair: 'a|b', basis: 'replay', n: 40, days: 9, realized_bps: 4, on: true },
  ], { mode: 'live' });
  assert.match(t, /실거래 켜짐/);
  assert.match(t, /extended·lighter: 대기 52\/30건 2\/5일 실현 1\.6bp/);
  assert.match(t, /a·b: 진입 가능 \(40건 9일 4bp\)/);
});
