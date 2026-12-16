import test from 'node:test';
import assert from 'node:assert/strict';
import { boardRows, STATUS } from '../lib/fcopp/board.mjs';

const ov = {
  at: '2026-11-19T00:00:00Z', validated_strategies: 0, live_go: [],
  labels: { type: { price_gap: { ko: '가격차' } } },
  verdicts: { a: { status: 'validated', title: { ko: 'A' }, oos_n: 200, oos_bps: 5 }, b: { status: 'rejected', oos_n: 10, oos_bps: -3 }, c: { status: 'pending' } },
  paper: {
    price_gap: { n: 500, mean: 2, ci: [-1, 5], by_mode: { forward: { n: 40, mean: 1.9 }, replay: { n: 460, mean: 2.1 } } },
    lossy: { n: 300, mean: -8, ci: [-10, -6], by_mode: { forward: { n: 3, mean: -2 }, replay: { n: 297, mean: -8 } } },
    fwdneg: { n: 100, mean: 1, ci: [-2, 4], by_mode: { forward: { n: 35, mean: -0.5 } } },
    thin: { n: 50, mean: 1, ci: [-3, 5], by_mode: { forward: { n: 5, mean: 3 } } },
  },
  ev: { rows: [
    { type: 'price_gap', tier: 'clean', band: 'ge100', verdict: 'watch', why: ['few'], replay: { n: 16, excess_bps: 94.4, excess_lo5_bps: 7.6 }, forward: { n: 0 } },
    { type: 'price_gap', tier: 'all', band: 'lt50', verdict: 'watch', replay: { n: 16, excess_bps: -4 } },
    { type: 'price_gap', tier: 'all', band: 'x', verdict: 'go', replay: { n: 300, excess_bps: 20 } },
    { type: 'price_gap', tier: 'all', band: 'y', verdict: 'no', replay: { n: 300, excess_bps: -20 } },
  ] },
};
const disc = { items: [{ key: 'k1', status: 'candidate' }, { key: 'k2', status: 'retired' }, { key: 'k3', status: 'found', conf: { n: 9, excess_bps: 30 } }] };
const fol = {
  ready: true, rule: { tp_bps: 30, sl_bps: 40, hold_min: 240 }, verdict: 'loses', summary: { n: 2371, mean: -11.3, ci: [-12.7, -9.9] },
  by_regime: [{ regime: 'bull', n: 0 }, { regime: 'notbull', n: 2371, mean: -11.3, verdict: 'loses' }],
  forward: { rule: { tp_bps: 30, sl_bps: 40, hold_min: 240 }, filters: { regime: 'bull' }, locked_at: '2026-11-19T01:00:00Z', summary: { n: 0 }, verdict: 'insufficient' },
};
const lab = {
  rigor: { ts: 1763510400, line: 'real 0', top: [{ vid: 'v1', verdict: 'maybe', n: 120, avg_bps: 12 }, { vid: 'v2', verdict: 'noise', n: 1 }] },
  micro: { fams: [{ fam: 'vol', cfgs: 1212, real: 0, maybe: 36, best: { avg_bps: 62.9 } }, { fam: 'dead', cfgs: 10, real: 0, maybe: 0, best: {} }] },
  freq: { fams: [{ fam: 'win', cfgs: 4, real: 1, maybe: 0, best: { bp_trade: 3 } }] },
  bots: [{ id: 'b1', status: 'active', n: 40, pnl_pct: 0.8, win: 0.55 }, { id: 'b2', status: 'active', n: 5, pnl_pct: -0.1 }, { id: 'b3', status: 'stopped', n: 99, pnl_pct: 5 }, { id: 'b4', status: 'active', n: 31, pnl_pct: -0.3 }],
};

const by = (rows, name) => rows.find((r) => r.name === name);

test('board maps both systems into four statuses', () => {
  const b = boardRows({ ov, disc, fol, lab, reasons: { few: { ko: '표본 적음' } } });
  const r = b.rows;
  assert.equal(by(r, 'A').status, 'real');
  assert.equal(by(r, 'b').status, 'rejected');
  assert.equal(by(r, 'c').status, 'watching');
  assert.equal(by(r, '가격차').status, 'promising');
  assert.equal(by(r, 'lossy').status, 'rejected');
  assert.equal(by(r, 'fwdneg').status, 'rejected');
  assert.equal(by(r, 'thin').status, 'watching');
  const gb = by(r, '가격차 · clean · ge100');
  assert.equal(gb.status, 'promising');
  assert.equal(gb.why, '표본 적음');
  assert.equal(by(r, '가격차 · all · lt50').status, 'watching');
  assert.equal(by(r, '가격차 · all · x').status, 'real');
  assert.equal(by(r, '가격차 · all · y').status, 'rejected');
  assert.deepEqual(['k1', 'k2', 'k3'].map((k) => by(r, k).status), ['real', 'rejected', 'promising']);
  assert.equal(by(r, '장세 상승장').status, 'watching');
  assert.equal(by(r, '장세 상승장 아님').status, 'rejected');
  assert.equal(by(r, '잠근 규칙 tp 30 sl 40 240분 bull').status, 'watching');
  assert.equal(by(r, 'v1').status, 'promising');
  assert.equal(by(r, 'v2'), undefined, 'noise rigor rows are not shown');
  assert.equal(by(r, 'vol').status, 'promising');
  assert.equal(by(r, 'dead').status, 'rejected');
  assert.equal(by(r, 'win').status, 'real');
  assert.equal(by(r, 'b1').status, 'promising');
  assert.equal(by(r, 'b1').fwd_bps, 2);
  assert.equal(by(r, 'b2').status, 'watching');
  assert.equal(by(r, 'b3'), undefined, 'stopped bots are not shown');
  assert.equal(by(r, 'b4').status, 'rejected');
});

test('board sorts by status then forward or past bps, and counts per source', () => {
  const b = boardRows({ ov, disc, fol, lab });
  const ord = b.rows.map((x) => STATUS.indexOf(x.status));
  assert.deepEqual(ord, [...ord].sort((a, c) => a - c));
  const prom = b.rows.filter((x) => x.status === 'promising').map((x) => x.fwd_bps ?? x.net_bps ?? -1e9);
  assert.deepEqual(prom, [...prom].sort((a, c) => c - a));
  for (const s of STATUS) assert.equal(b.counts.all[s], b.counts['8749'][s] + b.counts['8077'][s]);
  assert.equal(Object.values(b.counts.all).reduce((a, c) => a + c, 0), b.rows.length);
  assert.equal(b.sources['8749'].line, '검증 전략 0 · 실주문 통과 0');
  assert.equal(b.sources['8077'].ok, true);
});

test('board survives a missing 8077 and empty 8749 inputs', () => {
  const b = boardRows({ ov, disc, fol, lab: null, labErr: 'timeout' });
  assert.equal(b.rows.filter((x) => x.src === '8077').length, 0);
  assert.equal(b.sources['8077'].ok, false);
  assert.match(b.sources['8077'].line, /응답 없음 \(timeout\)/);
  const e = boardRows({});
  assert.equal(e.rows.length, 0);
  assert.equal(e.sources['8749'].line, '읽기 실패');
});

test('tries: moving lab is not stalled, old daily jobs are', async () => {
  const { triesOf } = await import('../lib/fcopp/board.mjs');
  const h = 3600, t0 = 1795000000;
  const ev = Array.from({ length: 30 }, (_, i) => ({ ts: t0 + i * h, evaluated: 3000 + i * 80 }));
  const now = (t0 + 29 * h) * 1000;
  const x = triesOf({ lab: { evolution: ev, micro: { ts: t0 - 20 * h, fams: [{ cfgs: 10 }] }, freq: { ts: t0 + 20 * h, trials: 266 } },
    disc: { ran_at: new Date(now - 2 * 3.6e6).toISOString(), search: { tested: 65, passing: 1 } }, now });
  const by = (p) => x.find((r) => r.name.startsWith(p));
  assert.equal(by('연구소').stalled, false);
  assert.equal(by('연구소').d24, 24 * 80);
  assert.equal(by('미시').stalled, true);           // 49 hours old
  assert.equal(by('고빈도').total, 266);
  assert.equal(by('고빈도').stalled, false);
  assert.equal(by('계속').line, '묶음 65개 시험 · 통과 1');
  const old = triesOf({ lab: { freq: { ts: t0 - 240 * h, trials: 266, line: 'real 0' } }, now }); // one shot study, 10 days old
  assert.equal(old[0].stalled, false);
  assert.ok(old[0].line.includes('한 번'));
  const flat = ev.map((e, i) => ({ ...e, evaluated: i < 20 ? e.evaluated : ev[19].evaluated }));
  const y = triesOf({ lab: { evolution: flat }, now });
  assert.equal(y[0].stalled, true);
  assert.equal(y[0].line, '10주기 연속 새 변형 0개');
});

test('rigor picks follow the lab variant status, micro rows say whether a recorder exists', () => {
  const lab2 = { rigor: { top: [
    { vid: 'act', verdict: 'maybe', status: 'active', n: 50, avg_bps: 5 },
    { vid: 'rej', verdict: 'maybe', status: 'rejected', n: 50, avg_bps: 5 },
    { vid: 'ret', verdict: 'real', status: 'retired', n: 50, avg_bps: 5 },
    { vid: 'cand', verdict: 'maybe', status: 'candidate', n: 50, avg_bps: 5 },
  ] }, micro: { fams: [{ fam: 'g_vol', cfgs: 5, real: 0, maybe: 2, best: {} }, { fam: 'h_dvol_level', cfgs: 5, real: 0, maybe: 1, best: {} }] } };
  const r = boardRows({ lab: lab2 }).rows;
  assert.equal(by(r, 'act'), undefined, 'active picks are shown as bots, not twice');
  assert.equal(by(r, 'rej').status, 'rejected');
  assert.match(by(r, 'rej').why, /^연구소 과거 관문 탈락/);
  assert.equal(by(r, 'ret').status, 'rejected');
  assert.match(by(r, 'ret').why, /^전진 기록에서 탈락/);
  assert.equal(by(r, 'cand').status, 'promising');
  assert.match(by(r, 'cand').why, /^실시간 자리 대기/);
  assert.match(by(r, 'g_vol').why, /구제 봇/);
  assert.match(by(r, 'h_dvol_level').why, /구제 봇 \(같은 DVOL 칸 필터\)/);
  assert.deepEqual(by(r, 'h_dvol_level').eta, { line: '구제 봇 줄에서 기록' });
});

test('micro families without a recorder stay stuck, micro forward recorder rows count toward 20', () => {
  const now = 1795063439000;
  const lab3 = { micro: { fams: [{ fam: 'a_imb', cfgs: 5, real: 0, maybe: 1, best: {} }, { fam: 'b_lead', cfgs: 5, real: 0, maybe: 2, best: {} }] } };
  const mfwd = { rows: [
    { fam: 'b_lead', cfg: 'hyperliquid>lighter|ETH|k3|H30', status: 'active', n: 4, avg_bps: 2.9, pf: 1.7, psr: 0.6, note: '앞으로 4건, 기록 중', since: now / 1000 - 2 * 86400, cursor: now / 1000 - 600 },
    { fam: 'd_liq', cfg: 'lighter|ETH|p90|follow|H900', status: 'retired', n: 12, avg_bps: -3, note: '앞으로 12건 평균 -3.0bp, 탈락', since: now / 1000 - 86400, cursor: now / 1000 - 5 * 3600 },
  ] };
  const r = boardRows({ lab: lab3, mfwd, now }).rows;
  assert.deepEqual(by(r, 'a_imb').eta, { line: '실시간 기록 없음', stuck: true });
  assert.deepEqual(by(r, 'b_lead').eta, { line: '미시 전진 줄에서 기록' });
  const live = r.find((x) => x.area === '미시 전진 (1초)' && x.name.startsWith('b_lead'));
  assert.equal(live.status, 'watching');
  assert.equal(live.fwd_n, 4);
  assert.equal(live.eta.line, '4/20건 · 약 8일 (추정)');
  const dead = r.find((x) => x.area === '미시 전진 (1초)' && x.name.startsWith('d_liq'));
  assert.equal(dead.status, 'rejected');
  assert.match(dead.why, /1초 데이터 5시간째 안 들어옴/);
});

test('forward demotion: 20 live trades below zero reject EV and discover rows', () => {
  const ov2 = { ev: { rows: [
    { type: 't', tier: 'a', band: 'b', verdict: 'watch', replay: { n: 30, excess_bps: 50 }, forward: { n: 20, excess_bps: -1 } },
    { type: 't', tier: 'a', band: 'c', verdict: 'watch', replay: { n: 30, excess_bps: 50 }, forward: { n: 19, excess_bps: -50 } },
  ] } };
  const disc2 = { items: [{ key: 'd1', status: 'found', forward: { n: 25, excess_bps: -3 } }, { key: 'd2', status: 'found', forward: { n: 25, excess_bps: 3 } }] };
  const r = boardRows({ ov: ov2, disc: disc2 }).rows;
  assert.equal(by(r, 't · a · b').status, 'rejected');
  assert.match(by(r, 't · a · b').why, /강등/);
  assert.equal(by(r, 't · a · c').status, 'promising');
  assert.equal(by(r, 'd1').status, 'rejected');
  assert.equal(by(r, 'd2').status, 'promising');
});

test('etaOf: bot speed from start time, other rows from hourly history', async () => {
  const { etaOf, rowKey } = await import('../lib/fcopp/board.mjs');
  const D = 86_400_000, now = 1795000000000;
  assert.equal(etaOf({ status: 'real', fwd_n: 3 }), null);
  assert.equal(etaOf({ status: 'rejected', fwd_n: 3 }), null);
  assert.equal(etaOf({ status: 'watching', fwd_n: null }), null);
  assert.deepEqual(etaOf({ status: 'watching', fwd_n: 30 }, [], now), { line: '기준 건수 도달, 판정 대기', days: 0 });
  assert.match(etaOf({ src: '8077', status: 'watching', fwd_n: 23, target: 20 }, [], now).line, /^23건 · 승격 기준/);
  assert.equal(etaOf({ status: 'promising', fwd_n: null, wait: true }).line, '실시간 자리 대기 (매시 :20)');
  assert.equal(etaOf({ status: 'promising', fwd_n: null, nofwd: false }).line, '구제 봇 줄에서 기록');
  // bot: 4 trades in 2 days, 16 to go at 2 a day = 8 days
  assert.deepEqual(etaOf({ status: 'watching', fwd_n: 4, target: 20, since: now - 2 * D }, [], now), { line: '4/20건 · 약 8일 (추정)', days: 8 });
  assert.equal(etaOf({ status: 'watching', fwd_n: 0, target: 20, since: now - 2 * D }, [], now).stuck, true);
  const row = { src: '8749', area: 'x', name: 'y', status: 'promising', fwd_n: 10 };
  assert.equal(etaOf(row, [], now).line, '10/30건 · 속도 재는 중');
  const hist = [{ t: now - 2 * D, n: { [rowKey(row)]: 6 } }];
  assert.deepEqual(etaOf(row, hist, now), { line: '10/30건 · 약 10일 (추정)', days: 10 });
  assert.equal(etaOf(row, [{ t: now - 2 * D, n: { [rowKey(row)]: 10 } }], now).stuck, true);
  assert.equal(etaOf(row, [{ t: now - 9 * D, n: { [rowKey(row)]: 1 } }], now).line, '10/30건 · 속도 재는 중', 'history older than 7 days is ignored');
});

test('board merges discover cells that hold the same trades', async () => {
  const { boardRows } = await import('../lib/fcopp/board.mjs');
  const it = (key) => ({ key, status: 'promising', disc: { n: 38, t: 4.21 }, conf: { n: 33, excess_bps: 388.8 }, forward: { n: 6, excess_bps: 415.5 } });
  const disc = { items: [it('a|ge100|venue=bybit|side=long'), it('a|ge100|side=long'), { ...it('b'), conf: { n: 9, excess_bps: 1 } }] };
  const rows = boardRows({ disc }).rows.filter((r) => r.area === '계속 찾기');
  assert.equal(rows.length, 2);
  const a = rows.find((r) => r.name === 'a|ge100|side=long');
  assert.ok(a.why.includes('같은 표본 1칸 합침'));
  assert.equal(boardRows({ disc }).rows.filter((r) => r.area === '계속 찾기').length, 2); // input not mutated
});
