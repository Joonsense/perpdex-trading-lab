// fcresearch synthetic tests: no network, no real data. Every series here is generated in a temp store.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fcresearch-test-'));
process.env.FCRESEARCH_DIR = TMP;
const store = await import('../lib/fcresearch/store.mjs');
const { KIND_RULES } = await import('../lib/fcresearch/adapters.mjs');
const panel = await import('../lib/fcresearch/panel.mjs');
const { simulate, metrics } = await import('../lib/fcresearch/backtest.mjs');
const { feeBps, slipBps } = await import('../lib/fcresearch/costs.mjs');
const { STRATEGIES, T } = await import('../lib/fcresearch/strategies.mjs');
const { classify } = await import('../lib/fcresearch/lab.mjs');
const { assertPublic, postInfo } = await import('../lib/fcresearch/http.mjs');
const { decompose } = await import('./fcresearch/diagnose.mjs').catch(() => ({ decompose: null }));

test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const HOUR = 3_600_000;

// deterministic random walk with fat tailed jumps so meanrev / momentum actually fire
function walk(n, seed, p0 = 100) {
  let a = seed >>> 0; const r = () => { a = (a * 1664525 + 1013904223) >>> 0; return a / 4294967296; };
  const rows = []; let px = p0;
  for (let i = 0; i < n; i++) {
    const jump = r() < 0.02 ? (r() - 0.5) * 0.08 : 0;
    const o = px; const c = Math.max(1, o * (1 + (r() - 0.5) * 0.01 + jump));
    const h = Math.max(o, c) * (1 + r() * 0.003), l = Math.min(o, c) * (1 - r() * 0.003);
    const qv = 1e6 * (0.5 + r() * (jump ? 5 : 1));
    rows.push([T.h1_from + i * HOUR, o, h, l, c, qv, qv * (0.3 + r() * 0.4)]);
    px = c;
  }
  return rows;
}
const N1H = Math.floor((T.end - T.h1_from) / HOUR);
store.writeSeries({ venue: 'binance', symbol: 'BTC', kind: 'kline', res: '1h', cols: KIND_RULES.kline.cols, step_ms: HOUR }, walk(N1H, 7));
store.writeSeries({ venue: 'binance', symbol: 'BTC', kind: 'funding', res: 'event', cols: KIND_RULES.funding.cols, step_ms: null },
  Array.from({ length: Math.floor(N1H / 8) }, (_, k) => [T.h1_from + k * 8 * HOUR, 0.0001 * Math.sin(k / 9)]));

// hand made bars for the executor
function mk(rows, t0 = Date.UTC(2026, 0, 1), step = HOUR) {
  const n = rows.length;
  const B = { n, step, t0, ts: new Float64Array(n), o: new Float64Array(n), h: new Float64Array(n), l: new Float64Array(n), c: new Float64Array(n) };
  rows.forEach(([o, h, l, c], i) => { B.ts[i] = t0 + i * step; B.o[i] = o; B.h[i] = h; B.l[i] = l; B.c[i] = c; });
  return B;
}
const flat = (n, px = 100) => Array.from({ length: n }, () => [px, px, px, px]);
const legOf = (B, side, funding = null, venue = 'binance') => ({ bars: B, venue, sym: 'BTC', side, funding });

test('look ahead: entries decided on a prefix equal entries on the full history (meanrev, momentum)', () => {
  for (const id of ['meanrev', 'momentum']) {
    const S = STRATEGIES.find((s) => s.id === id);
    const it = S.items(['BTC']).find((x) => x.res === '1h');
    const cut = T.h1_from + Math.floor(N1H * 0.6) * HOUR;
    for (const P of S.grid.slice(0, 6)) {
      panel.clearCache();
      const full = S.entries(it, P);
      panel.clearCache();
      const pre = S.entries({ ...it, to: cut }, P);
      const nPre = Math.floor((cut - T.h1_from) / HOUR);
      const key = (e) => JSON.stringify([e.i, e.legs.map((L) => L.side), e.hold, e.tp_bps ?? null, e.sl_bps ?? null]);
      const a = full.filter((e) => e.i < nPre - 2).map(key), b = pre.filter((e) => e.i < nPre - 2).map(key);
      assert.ok(a.length > 0, `${id} produced no entries on synthetic data`);
      assert.deepEqual(b, a, `${id} ${JSON.stringify(P)} changed when future bars were removed`);
    }
  }
});

test('executor: entry fills at the next open, never at the signal close', () => {
  const rows = flat(10); rows[3] = [100, 100, 100, 100]; rows[4] = [105, 106, 104, 105];
  const B = mk(rows);
  const { trades } = simulate([{ i: 3, slot: 'a', hold: 2, legs: [legOf(B, 1)] }], { notional: 1000 });
  assert.equal(trades[0].legs[0].entry_px, 105);
  assert.equal(trades[0].t_signal, B.ts[3] + HOUR);
  assert.equal(trades[0].t_entry, B.ts[4]);
  const lat = simulate([{ i: 3, slot: 'a', hold: 2, legs: [legOf(B, 1)] }], { notional: 1000, latency: 1 }).trades[0];
  assert.equal(lat.t_entry, B.ts[5]);
});

test('executor: accounting identity net = gross + funding - fees - slip, with fee bps from the table', () => {
  const rows = flat(12); for (let i = 5; i < 12; i++) rows[i] = [110, 110, 110, 110];
  const A = mk(rows), Bb = mk(flat(12));
  const fund = { n: 3, ts: Float64Array.from([A.ts[2], A.ts[3], A.ts[9]]), rate: Float64Array.from([0.001, 0.002, 0.004]), first: A.ts[0], last: A.ts[11] };
  const { trades } = simulate([{ i: 1, slot: 'p', hold: 4, legs: [legOf(A, 1, fund), legOf(Bb, -1, null, 'bybit')] }], { notional: 1000 });
  const t = trades[0];
  assert.ok(Math.abs(t.net - (t.gross + t.funding - t.fees - t.slip)) < 1e-9);
  const expFees = (2 * feeBps('binance') + 2 * feeBps('bybit')) / 1e4 * 1000;
  assert.ok(Math.abs(t.fees - expFees) < 1e-9);
  const expSlip = 2 * (slipBps('binance', 'BTC', 1000).bps + slipBps('bybit', 'BTC', 1000).bps) / 1e4 * 1000;
  assert.ok(Math.abs(t.slip - expSlip) < 1e-9);
  // long leg entered at ts[2] open (100), exited at ts[6] open (110): +10 % on 1000
  assert.ok(Math.abs(t.legs[0].gross - 100) < 1e-9);
  // only the settlement at ts[3] is strictly inside (ts[2], ts[6]); long pays positive funding
  assert.equal(t.legs[0].settlements, 1);
  assert.ok(Math.abs(t.legs[0].funding - (-0.002 * 1000)) < 1e-9);
});

test('funding counts only settlements strictly inside (entry, exit)', () => {
  const f = { n: 3, ts: Float64Array.from([10, 20, 30]), rate: Float64Array.from([1, 2, 4]), first: 0, last: 30 };
  assert.deepEqual([panel.fundingBetween(f, 10, 30).sum, panel.fundingBetween(f, 10, 30).n], [2, 1]);
  assert.equal(panel.fundingBetween(f, 9, 31).sum, 7);
  assert.equal(panel.fundingBetween(f, 20, 20).n, 0);
  assert.equal(panel.fundingBetween(null, 0, 1).covered, false);
});

test('single leg stop fills at the stop, or at the open when the bar gaps through it', () => {
  const rows = flat(10); rows[4] = [100, 100, 98, 99]; // touches 98.5 intrabar
  let t = simulate([{ i: 1, slot: 's', hold: 6, sl_bps: 150, legs: [legOf(mk(rows), 1)] }]).trades[0];
  assert.equal(t.reason, 'stop_loss'); assert.ok(Math.abs(t.legs[0].exit_px - 98.5) < 1e-9);
  const gap = flat(10); gap[4] = [95, 96, 94, 95];
  t = simulate([{ i: 1, slot: 's', hold: 6, sl_bps: 150, legs: [legOf(mk(gap), 1)] }]).trades[0];
  assert.equal(t.legs[0].exit_px, 95);
  const both = flat(10); both[4] = [100, 103, 97, 100]; // touches stop and target in one bar: stop first
  t = simulate([{ i: 1, slot: 's', hold: 6, sl_bps: 150, tp_bps: 150, legs: [legOf(mk(both), 1)] }]).trades[0];
  assert.equal(t.reason, 'stop_loss');
});

test('maker entry fills only when a later bar trades strictly through the limit', () => {
  const touch = flat(10); // never below 100: a resting buy at 100 is not proven filled
  let r = simulate([{ i: 1, slot: 'm', hold: 3, legs: [legOf(mk(touch), 1)] }], { mode: 'maker' });
  assert.equal(r.trades.length, 0); assert.equal(r.stats.maker_missed, 1);
  const through = flat(10); through[3] = [100, 100, 99.9, 100];
  r = simulate([{ i: 1, slot: 'm', hold: 3, legs: [legOf(mk(through), 1)] }], { mode: 'maker' });
  assert.equal(r.trades.length, 1); assert.equal(r.trades[0].entry_mode, 'maker'); assert.equal(r.trades[0].legs[0].entry_px, 100);
});

test('one position per slot: overlapping signals are skipped, not stacked', () => {
  const B = mk(flat(20));
  const r = simulate([1, 2, 3, 9].map((i) => ({ i, slot: 'x', hold: 4, legs: [legOf(B, 1)] })));
  assert.equal(r.trades.length, 2); assert.equal(r.stats.skipped_busy, 2);
});

test('network allowlist blocks order, account and non public endpoints', async () => {
  assert.doesNotThrow(() => assertPublic('https://fapi.binance.com/fapi/v1/fundingRate?symbol=BTCUSDT'));
  assert.doesNotThrow(() => assertPublic('https://fapi.binance.com/fapi/v1/premiumIndex'));
  for (const u of ['https://fapi.binance.com/fapi/v1/order', 'https://api.bybit.com/v5/order/create', 'https://api.hyperliquid.xyz/exchange', 'https://fapi.binance.com/fapi/v2/account', 'http://fapi.binance.com/fapi/v1/klines'])
    assert.throws(() => assertPublic(u), /blocked/);
  for (const type of ['clearinghouseState', 'userFills', 'order'])
    await assert.rejects(postInfo({ type }), /blocked/);
});

test('classify: candidate needs every check; failures are named; empty sides are unverifiable', () => {
  const good = { is: { n: 80, mean: 2 }, oos: { n: 40, mean: 1.5, ci95: [0.2, 2.8] }, scenarios: { latency1: { oos: { mean: 0.5 } } }, dsr: { dsr: 0.8 } };
  assert.equal(classify(good).cls, 'candidate');
  assert.equal(classify({ ...good, dsr: { dsr: 0.3 } }).cls, 'watch');
  assert.equal(classify({ ...good, oos: { ...good.oos, n: 12 } }).cls, 'watch');
  const lat = classify({ ...good, scenarios: { latency1: { oos: { mean: -0.1 } } } });
  assert.equal(lat.cls, 'watch'); assert.ok(lat.why.includes('latency1 OOS mean <= 0'));
  assert.equal(classify({ ...good, oos: { ...good.oos, mean: -1 } }).cls, 'reject');
  assert.equal(classify({ ...good, oos: { n: 0 } }).cls, 'unverifiable');
});

test('metrics: drawdown and CI on a known series', () => {
  const tr = [5, -3, -4, 6, 1].map((net, k) => ({ net, t_exit: k, capital: 2000, hours: 1, t_entry: k, reason: 'max_hold', gross: net, funding: 0, fees: 0, slip: 0 }));
  const m = metrics(tr, { boot: 500 });
  assert.equal(m.n, 5); assert.ok(Math.abs(m.mean - 1) < 1e-9); assert.ok(Math.abs(m.mdd - (-7)) < 1e-9);
  assert.ok(m.ci95[0] <= m.mean && m.ci95[1] >= m.mean);
});

test('diagnose: decomposition identity matches the fcpaper ledger', { skip: !decompose }, () => {
  const R = { net_usd: 0.922, price_usd: 0.63, mid_move_usd: 0.837, slip_usd: 0.207, fees_usd: 0.199, funding_usd: 0.491, trim_usd: 0 };
  const d = decompose(R);
  assert.ok(Math.abs(d.residual) < 1e-9); assert.ok(Math.abs(d.price_residual) < 1e-9);
});

test('tradesPath: partial batch run resolves merged strategies to the run that wrote them', () => {
  const mk = (exp, files, results) => {
    fs.mkdirSync(store.p('runs', exp), { recursive: true });
    for (const f of files) fs.writeFileSync(store.p('runs', exp, f), '[]');
    if (results) fs.writeFileSync(store.p('runs', exp, 'result.json'), JSON.stringify({ results }));
  };
  mk('exp-a-full', ['meanrev.trades.json'], null);
  mk('exp-b-x1', ['depeg.trades.json'], [
    { id: 'meanrev', trades_file: 'exp-a-full/meanrev.trades.json' },
    { id: 'depeg', trades_file: 'exp-b-x1/depeg.trades.json' },
    { id: 'evil', trades_file: '../../etc/evil.trades.json' },
    { id: 'none', trades_file: null },
  ]);
  assert.equal(store.tradesPath('exp-b-x1', 'depeg'), store.p('runs', 'exp-b-x1', 'depeg.trades.json'));
  assert.equal(store.tradesPath('exp-b-x1', 'meanrev'), store.p('runs', 'exp-a-full', 'meanrev.trades.json'));
  assert.equal(store.tradesPath('exp-b-x1', 'evil'), null);
  assert.equal(store.tradesPath('exp-b-x1', 'none'), null);
  assert.equal(store.tradesPath('../x', 'meanrev'), null);
});

// ---------------- breadth (whole universe cross section) ----------------
const breadth = await import('../lib/fcresearch/breadth.mjs');
const DAYMS = 86_400_000;
// n coins, flat qv 300M. ret(i, d) chooses the daily return; funding per day f(i, d) paid at d+1 00:00.
function synthSeries(n, nd, ret, fund = () => 0, from = breadth.BREADTH.data_from) {
  return Array.from({ length: n }, (_, i) => {
    const k = [], f = []; let px = 100;
    for (let d = 0; d < nd; d++) {
      if (d > 0) px *= 1 + ret(i, d);
      k.push([from + d * DAYMS, px, px, px, px, 300e6]);
      f.push([from + (d + 1) * DAYMS + 5, fund(i, d)]);
    }
    return { sym: `C${i}USDT`, first_archived_month: '2020-01', k, f };
  });
}

// integer hash -> [0, 1), no linear structure across i or d (a plain multiplicative hash is linear and autocorrelated)
const hashU = (x) => { x = Math.imul(x ^ (x >>> 16), 0x7feb352d); x = Math.imul(x ^ (x >>> 15), 0x846ca68b); return ((x ^ (x >>> 16)) >>> 0) / 4294967296; };

test('assertPublic allows the Binance archive bucket listing only', () => {
  assert.doesNotThrow(() => assertPublic('https://s3-ap-northeast-1.amazonaws.com/data.binance.vision?delimiter=/&prefix=data/futures/um/monthly/klines/'));
  assert.doesNotThrow(() => assertPublic('https://s3-ap-northeast-1.amazonaws.com/data.binance.vision?delimiter=/&prefix=data/futures/um/monthly/fundingRate/SOLUSDT/'));
  assert.throws(() => assertPublic('https://s3-ap-northeast-1.amazonaws.com/other-bucket?delimiter=/&prefix=x'), /blocked/);
});

test('breadth basket: a persistent cross sectional drift is found, no look ahead, costs and funding signed right', () => {
  const nd = 400;
  // coins with higher index drift up; the 7 day momentum score therefore ranks them first. Plus serially uncorrelated hash noise.
  const S = synthSeries(40, nd, (i, d) => (i - 20) * 0.0002 + 0.02 * (hashU(i * 100003 + d) - 0.5));
  const R = { ...breadth.BREADTH, data_from: breadth.BREADTH.data_from, data_to: breadth.BREADTH.data_from + nd * DAYMS,
    study_from: breadth.BREADTH.data_from + 60 * DAYMS, split: breadth.BREADTH.data_from + 250 * DAYMS };
  const P = breadth.buildPanel(S, { from: R.data_from, to: R.data_to, R });
  assert.equal(P.syms.length, 40);
  const rows = breadth.basket(P, { dir: 'long_high', H: 1, score: (Q, i, d) => (Q.c[i][d] / Q.c[i][d - 7] - 1) });
  assert.ok(rows.length > 300);
  const gross = rows.reduce((a, x) => a + x.gross, 0) / rows.length;
  assert.ok(gross > 0, 'momentum basket should earn the planted drift');
  assert.ok(rows.every((x) => x.cost >= 0));
  // a score that peeks at tomorrow would be enormous; the engine only lets day d information trade on day d+1
  const peek = breadth.basket(P, { dir: 'long_high', H: 1, score: (Q, i, d) => Q.ret[i][d] });
  const g2 = peek.reduce((a, x) => a + x.gross, 0) / peek.length;
  const cheat = breadth.basket(P, { dir: 'long_high', H: 1, score: (Q, i, d) => Q.ret[i][d + 1] });
  const g3 = cheat.reduce((a, x) => a + x.gross, 0) / cheat.length;
  assert.ok(g3 > 0.005 && g3 > 3 * Math.abs(g2), `a score that knows tomorrow earns it (${g3}); today's return does not (${g2})`);
  // funding: longs pay positive funding
  const SF = synthSeries(40, nd, () => 0, (i) => (i < 20 ? 0.001 : -0.001));
  const PF = breadth.buildPanel(SF, { from: R.data_from, to: R.data_to, R });
  const carry = breadth.basket(PF, { dir: 'short_high', H: 1, score: (Q, i, d) => Q.f[i][d] });
  const fm = carry.reduce((a, x) => a + x.fund, 0) / carry.length;
  assert.ok(Math.abs(fm - 0.001) < 1e-9, `short high funding, long low funding receives 0.1 %/day, got ${fm}`);
});

test('breadth event study and verdict bar', () => {
  const nd = 200;
  const S = synthSeries(3, nd, (i, d) => (i === 1 && d > 100 && d <= 103 ? -0.05 : 0));
  S[0].sym = 'BTCUSDT';
  const P = breadth.buildPanel(S, { from: breadth.BREADTH.data_from, to: breadth.BREADTH.data_from + nd * DAYMS });
  const rows = breadth.eventStudy(P, [{ i: 1, d: 100, side: -1 }], { H: 3 });
  assert.equal(rows.length, 1);
  assert.ok(rows[0].net > 0.13 && rows[0].net < 0.15, `short earns ~14.3 % minus costs, got ${rows[0].net}`);
  const lag = breadth.eventStudy(P, [{ i: 1, d: 100, side: -1 }], { H: 3, lag: 1 });
  assert.ok(lag[0].net < rows[0].net);
  const fam = { kind: 'basket' };
  const good = { is: { n: 500, t: 3, mean_bps: 10 }, oos: { n: 300, t: 2.5, mean_bps: 8 }, lag1: { oos: { mean_bps: 5 } }, is_years: { 2023: 5, 2024: 4, 2025: 2 } };
  assert.equal(breadth.breadthVerdict(fam, good, [good]).status, 'validated');
  const weak = { ...good, oos: { n: 300, t: 1.1, mean_bps: 3 } };
  assert.equal(breadth.breadthVerdict(fam, weak, [weak]).status, 'promising_unverified');
  const bad = { ...good, oos: { n: 300, t: -1, mean_bps: -3 } };
  assert.equal(breadth.breadthVerdict(fam, bad, [bad]).status, 'rejected');
  assert.equal(breadth.nwT([1, -1, 1, -1, 1, -1, 1, -1, 1, -1, 1], 1) != null, true);
});

test('breadth paper ledger: append only, never a day before the start, target is tomorrow\'s book', () => {
  const nd = 160, from = Date.UTC(2026, 0, 1);
  const R = { ...breadth.BREADTH, data_from: from, data_to: from + nd * DAYMS, study_from: from + 95 * DAYMS };
  const S = synthSeries(40, nd, (i, d) => (i - 20) * 0.0002 + 0.02 * (hashU(i * 100003 + d) - 0.5), () => 0, from);
  const P = breadth.buildPanel(S, { from, to: R.data_to, R });
  const fams = [{ id: 'xs_mom', key: 'L=30,H=7', g: { L: 30, H: 7 }, status: 'promising_unverified' }];
  const late = R.data_to + 5 * 3_600_000; // run at 05:00 UTC: today's open has passed, first counted day is tomorrow
  const L1 = breadth.paperMerge(null, P, fams, late);
  assert.equal(L1.start_t, R.data_to + DAYMS);
  assert.equal(L1.families.xs_mom.rows.length, 0);
  assert.equal(L1.families.xs_mom.target.for_day, new Date(R.data_to).toISOString().slice(0, 10));
  const gross = (b) => [...b.long, ...b.short].reduce((a, x) => a + Math.abs(x[1]), 0);
  assert.ok(Math.abs(gross(L1.families.xs_mom.target) - 1) < 1e-3, 'book is 0.5 long + 0.5 short');
  // two more days of data: exactly one counted row (the day after start is still in the future at this point)
  const S2 = synthSeries(40, nd + 2, (i, d) => (i - 20) * 0.0002 + 0.02 * (hashU(i * 100003 + d) - 0.5), () => 0, from);
  const R2 = { ...R, data_to: from + (nd + 2) * DAYMS };
  const P2 = breadth.buildPanel(S2, { from, to: R2.data_to, R: R2 });
  const L2 = breadth.paperMerge(structuredClone(L1), P2, fams, R2.data_to + 600_000);
  assert.deepEqual(L2.families.xs_mom.rows.map((x) => x.t), [R.data_to + DAYMS]);
  const L3 = breadth.paperMerge(structuredClone(L2), P2, fams, R2.data_to + 900_000);
  assert.equal(L3.families.xs_mom.rows.length, 1, 'rerun on the same data appends nothing');
});

test('assertPublic allows the DefiLlama emissions dataset and current prices only', () => {
  assert.doesNotThrow(() => assertPublic('https://defillama-datasets.llama.fi/emissionsProtocolsList'));
  assert.doesNotThrow(() => assertPublic('https://defillama-datasets.llama.fi/emissions/arbitrum'));
  assert.doesNotThrow(() => assertPublic('https://coins.llama.fi/prices/current/coingecko:arbitrum,coingecko:aptos'));
  assert.throws(() => assertPublic('https://defillama-datasets.llama.fi/other/x'), /blocked/);
  assert.throws(() => assertPublic('https://defillama-datasets.llama.fi/emissions/../x'), /blocked/);
  assert.throws(() => assertPublic('https://coins.llama.fi/chart/coingecko:arbitrum'), /blocked/);
});
