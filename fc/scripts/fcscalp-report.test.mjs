import assert from 'node:assert/strict';
import { reportText, due, REPORT } from '../lib/fcscalp/report.mjs';

const capital = { flows: [
  { venue: 'lighter', dir: 'in', usd: 100, at: 'a', estimate: true },
  { venue: 'binance', dir: 'in', usd: 50, at: 'a' }, { venue: 'binance', dir: 'out', usd: 10, at: 'b' },
] };
const t = reportText({ equities: { lighter: 105, binance: 38, pacifica: 41.5 }, capital,
  closes: [{ venue: 'lighter', pnl_usd: 0.5 }, { venue: 'lighter', pnl_usd: -0.2 }], open: [{ venue: 'lighter', coin: 'BTC', side: 'long' }],
  since: 0, now: 4 * 3600_000 });
assert.match(t, /실거래만/);
assert.match(t, /합계 \$140\.00 → \$143\.00 \(\+\$3\.00, \+2\.1%\)/);
assert.match(t, /lighter \$100\.00 → \$105\.00 \(\+\$5\.00, \+5\.0%\)/);
assert.match(t, /binance \$40\.00 → \$38\.00 \(−\$2\.00, −5\.0%\)/);
assert.match(t, /pacifica 시작 · → \$41\.50/);
assert.match(t, /지난 4시간 청산 2건 \+\$0\.30 · 이긴 1\/2/);
assert.match(t, /보유 중 1개: lighter BTC long/);
assert.match(t, /추정/);
assert.doesNotMatch(t, /paper|페이퍼/i);
const e = reportText({ equities: { lighter: null }, capital, closes: [], open: [] });
assert.match(e, /잔고 못 읽음/);
assert.match(e, /청산 0건/);
assert.match(e, /보유 중 없음/);
assert.equal(due(null, 1), true);
assert.equal(due({ at: 1000 }, 1000 + REPORT.every_ms - 1), false);
assert.equal(due({ at: 1000 }, 1000 + REPORT.every_ms), true);
console.log('report.test ok');

{ // a balance of 0 reads as not read yet, side shows as 롱/숏
  const t = reportText({ equities: { lighter: 0 }, capital: { flows: [{ venue: 'lighter', dir: 'in', usd: 90 }] }, open: [{ venue: 'lighter', coin: 'BTC', side: -1 }], now: 1 });
  assert.match(t, /lighter 시작 \$90\.00 → 잔고 못 읽음/);
  assert.doesNotMatch(t, /−100/);
  assert.match(t, /lighter BTC 숏/);
}

{
  const t2 = reportText({ equities: { binance: 40 }, capital, closes: [], open: [],
    ladder: { day_loss_usd: 10.8, goal: { path_usd: 612.3, total_usd: 540.1, ratio: 0.88, day_rate_pct: 13.99, days_left: 16 },
      by: { lighter: { stage: 1, usd: 54, n: 31, avg_bps: 3.2, down: null }, binance: { stage: 0, usd: 22, n: 4, avg_bps: null, down: 'x' } } } });
  assert.match(t2, /목표 \$5,000 \(12\/10\) 경로 \$612\.30 · 지금 \$540\.10 \(88%\) · 하루 필요 \+13\.99% · 16일 남음/);
  assert.match(t2, /lighter 1단 \$54 \(31건 3\.2bp\)/);
  assert.match(t2, /binance 0단 \$22 \(4건\) 강등/);
  assert.match(t2, /하루 손실 한도 \$10\.80/);
  assert.doesNotMatch(reportText({ equities: {}, capital, closes: [], open: [] }), /목표/);
}

// cumulative loss stop: cap 3% of equity floor $15, peak drop, resume, one notice per episode, report line
{
  const { ddCap, ddState, ddWhy, ddNotices } = await import('../lib/fcscalp/ddstop.mjs');
  assert.equal(ddCap(543.68), 16.31);
  assert.equal(ddCap(300), 15);
  assert.equal(ddCap(null), 15);
  const c = (at, pnl) => ({ at, kind: 'close', mode: 'live', pnl_usd: pnl, fee_usd: 0.01, size: 1, px: 10, venue: 'lighter' });
  const rows = [c(1, 5), c(2, 3), { ...c(3, -50), mode: 'dry' }, c(4, -6), c(5, -4)];
  const s = ddState(rows, { equity: 500 });
  assert.equal(s.peak, 8); assert.equal(s.cum, -2); assert.equal(s.dd, 10); assert.equal(s.cap, 15);
  assert.equal(s.hit, false); assert.equal(s.warn, true); assert.equal(ddWhy(s), null);
  const h = ddState([...rows, c(6, -6)], { equity: 500 });
  assert.equal(h.hit, true); assert.match(ddWhy(h), /cumulative loss stop: \$16 below the peak >= \$15/);
  const r = ddState([...rows, c(6, -6)], { equity: 500, resetAt: 5 });
  assert.equal(r.hit, false); assert.equal(r.dd, 6); assert.equal(r.n, 1);
  const n1 = ddNotices(s, { usd: -2.6, cap: 5, key: '2026-11-24' }, {});
  assert.equal(n1.lines.length, 2); assert.match(n1.lines[0], /정지선의 67%/); assert.match(n1.lines[1], /하루 한도의 52%/);
  assert.equal(ddNotices(s, { usd: -2.6, cap: 5, key: '2026-11-24' }, n1.notified).lines.length, 0);
  const n2 = ddNotices(h, null, n1.notified);
  assert.equal(n2.lines.length, 1); assert.match(n2.lines[0], /실거래 정지/);
  assert.equal(ddNotices(h, null, n2.notified).lines.length, 0);
  assert.equal(ddNotices(ddState([c(1, 1)], { equity: 500 }), { usd: -1, cap: 5, key: 'd' }, {}).lines.length, 0);
  
  const t = reportText({ equities: { lighter: 100 }, ladder: { day_loss_usd: 14.13, by: {} }, limits: { on: true, day_usd: -1.2, day_cap: 5, dd: 2.5, cap: 16.31, hit: false } });
  assert.match(t, /손실 한도: 오늘 −\$1\.20 \/ \$5\.00 · 누적 고점 대비 −\$2\.50 \/ 정지선 \$16\.31/);
}
console.log('ddstop.test ok');

// entry status (owner 2026-11-24 "신호가 없는거 맞나")
{
  const { entryStatus, reportText: rt } = await import('../lib/fcscalp/report.mjs');
  const now = Date.UTC(2026, 10, 23, 15, 50);
  const g = entryStatus({ guard: 'crash guard: cooling down until 17:46Z after a fast drop', regime: 'blocked', lastRealAt: now - 75 * 60_000, paper10: 23, now });
  assert.equal(g.code, 'guard');
  assert.ok(g.line.includes('02:46 KST까지') && g.line.includes('최근 10분 신호 23건') && g.line.includes('23:35 (75분 전)'), g.line);
  assert.equal(entryStatus({ guard: 'crash guard: BTC 15m -1.9%', regime: 'blocked', now }).why.includes('급락 진행 중'), true);
  assert.equal(entryStatus({ dd: { hit: true }, guard: 'x', regime: 'blocked', now }).code, 'dd');
  assert.equal(entryStatus({ dayHit: true, now }).code, 'day');
  assert.equal(entryStatus({ now }).code, 'open');
  assert.ok(rt({ entry: g }).includes('진입 상태: BTC 급락 가드'));
  console.log('entry status test ok');
}
