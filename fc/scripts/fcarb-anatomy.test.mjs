// F02 fcarb 실적 해부: 수수료 재계산이 엔진 기록과 맞는지, 시나리오 순서가 말이 되는지.
import test from 'node:test';
import assert from 'node:assert/strict';
import { feeUsd, legEvents, analyze } from './fcarb/anatomy.mjs';

// 실제 trades.jsonl 에서 가져온 세 줄 (TT 양다리, TT orphan, MT stop)
const TT = { mode: 'TT', coin: 'GRAM', cls: 'crypto', L: 'lighter', S: 'hyperliquid', maker: null, t_decide: 1, t_open: 2, t_close: 3, hold_s: 1, reason: 'revert', entry: { z: 10.6, ev: 5.49 },
  px: { L_in: 0.93616, L_out: 0.93599, S_in: 0.9361008058078026, S_out: 0.9359194603491411 }, pnl_usd: -0.12846, gross_usd: 0.00121, fee_usd: 0.12967, fund_usd: 0 };
const ORPH = { mode: 'TT', coin: 'MON', cls: 'crypto', L: 'hyperliquid', S: 'bybit', maker: null, t_decide: 1, t_open: 2, t_close: 3, hold_s: 0, reason: 'orphan', entry: { z: 9.8, ev: 6.8 },
  px: { L_in: null, L_out: null, S_in: 0.00941, S_out: 0.00942 }, pnl_usd: -0.2167, gross_usd: -0.10645, fee_usd: 0.11025, fund_usd: 0 };
const MT = { mode: 'MT', coin: 'LIT', cls: 'crypto', L: 'hyperliquid', S: 'bybit', maker: 'bybit', t_decide: 1, t_open: 2, t_close: 3, hold_s: 0, reason: 'stop', entry: { z: 4.1, ev: 2 },
  px: { L_in: 2.3778286651400458, L_out: 2.3773, S_in: 2.380099999994453, S_out: 2.380507197614693 }, pnl_usd: -0.18805, gross_usd: -0.03932, fee_usd: 0.14873, fund_usd: 0 };

test('기본 수수료 재계산 = 엔진 기록 (0.5% 이내, orphan 수량 반올림)', () => {
  for (const t of [TT, ORPH, MT]) assert.ok(Math.abs(feeUsd(t, 'base') - t.fee_usd) / t.fee_usd < 5e-3, `${t.coin} ${feeUsd(t, 'base')} vs ${t.fee_usd}`);
});

test('orphan 은 한 다리 두 번, MT stop 은 메이커 진입·테이커 청산', () => {
  assert.equal(legEvents(ORPH).length, 2);
  const ev = legEvents(MT);
  assert.deepEqual(ev.filter((e) => e.venue === 'bybit').map((e) => e.kind), ['maker', 'taker']);
});

test('시나리오 순서: 0 ≤ 양쪽 메이커 ≤ 한쪽 메이커 ≤ 기본, vip50 ≤ vip30 ≤ 기본', () => {
  for (const t of [TT, ORPH, MT]) {
    const b = feeUsd(t, 'base');
    assert.equal(feeUsd(t, 'zero'), 0);
    assert.ok(feeUsd(t, 'both_maker') <= feeUsd(t, 'one_maker') + 1e-12);
    assert.ok(feeUsd(t, 'one_maker') <= b + 1e-12 || t.mode === 'MT');
    assert.ok(feeUsd(t, 'vip50') < feeUsd(t, 'vip30') && feeUsd(t, 'vip30') < b);
  }
});

test('보고서 생성', () => {
  const md = analyze([TT, ORPH, MT], 'fixture');
  assert.match(md, /## 2\. 수수료만 바꾸면 이기는가/);
  assert.match(md, /orphan/);
  assert.doesNotMatch(md, /NaN|undefined/);
});
