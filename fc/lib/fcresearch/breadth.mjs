// Cross section studies on the whole Binance USDT-M perpetual universe (delisted contracts included).
// Daily bars + settled funding from scripts/fcresearch/breadth_acquire.mjs. Read only on the research store, no network.
//
// Every family, its grid, the universe filter, the cost model and the verdict bar are fixed here BEFORE any result was
// seen (2026-11-18). The config chosen for a family is the one with the best IN SAMPLE t; its out of sample numbers are
// then reported as they are. Changing a rule is a new BREADTH.version.
//
// Timing: a signal uses closes up to day d (known at d+1 00:00 UTC) and the position earns day d+1 close to close.
// Funding settled in (d, d+1] is paid by longs and received by shorts. lag1 = the same trade entered one day later.

import fs from 'node:fs';
import { p, readJson, DAY } from './store.mjs';

export const BREADTH = Object.freeze({
  version: 'br-1',
  data_from: Date.UTC(2023, 2, 1),    // 90 day look back before the study start
  // exclusive end = start of the current UTC month (monthly archives only cover full months). The out of sample
  // window therefore grows by a month each time the weekly refresh runs in a new month.
  data_to: (() => { const n = new Date(); return Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), 1); })(),
  study_from: Date.UTC(2023, 5, 1),
  split: Date.UTC(2025, 10, 1),       // IS 2023-06-01..2025-10-31, OOS 2025-11-01..end of last month (same split as the 1h tier)
  min_qv_usd: 20e6,                   // 30 day median daily quote volume to be tradable
  min_age_d: 30,                      // days since first bar (listing family excepted)
  min_names: 8,                       // names per side, else no basket that day
  quantile: 0.2,
  taker_bps: 5,                       // Binance USDT-M base tier taker
  slip_bps: [[200e6, 2], [50e6, 5], [0, 10]], // by 30d median quote volume, ASSUMED
  exclude: /^(USDC|BUSD|TUSD|FDUSD|USDP|DAI|USDE|BTCDOM|DEFI|FOOTBALL|BLUEBIRD)USDT$/,
  ret_cap: 3,                         // |daily return| above 300 % = bad print, treated as missing
  // verdict bar (pre registered)
  t_min: 2,                           // IS and OOS Newey-West t
  min_events: 30,                     // event families: OOS events
});

const finite = Number.isFinite;
const r = (v, d = 2) => (v == null || !finite(v) ? null : +v.toFixed(d));
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const median = (a) => { const s = a.filter(finite).sort((x, y) => x - y); return s.length ? s[s.length >> 1] : null; };
const sd = (a) => { const m = mean(a); return a.length > 1 ? Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / (a.length - 1)) : null; };

// ---------------- panel ----------------
// panel = { days[], syms[], c[s][d], qv[s][d], f[s][d] (funding paid by a long over day d), first[s], liq[s][d] (30d median qv) }
export function buildPanel(series, { from = BREADTH.data_from, to = BREADTH.data_to, R = BREADTH } = {}) {
  const nd = Math.round((to - from) / DAY);
  const days = Array.from({ length: nd }, (_, i) => from + i * DAY);
  const syms = [], c = [], qv = [], f = [], first = [];
  for (const s of series) {
    if (R.exclude.test(s.sym) || !s.k?.length) continue;
    const C = new Float64Array(nd).fill(NaN), Q = new Float64Array(nd).fill(NaN), F = new Float64Array(nd).fill(0);
    let firstIdx = null;
    for (const [t, , , , cl, q] of s.k) {
      const i = Math.round((t - from) / DAY);
      if (i < 0 || i >= nd || !(cl > 0)) continue;
      C[i] = cl; Q[i] = q;
      if (firstIdx == null || i < firstIdx) firstIdx = i;
    }
    for (const [t, rate] of s.f || []) {
      const i = Math.floor((t - 1000 - from) / DAY); // settlement at d+1 00:00 belongs to day d
      if (i >= 0 && i < nd && finite(rate)) F[i] += rate;
    }
    // a contract whose first archived month is before data_from may have been listed earlier: age unknown = old
    const knownListing = s.first_archived_month && s.first_archived_month >= new Date(from).toISOString().slice(0, 7);
    syms.push(s.sym); c.push(C); qv.push(Q); f.push(F); first.push(knownListing ? firstIdx : -1e9);
  }
  // daily return of day d (close d-1 -> close d), NaN if either missing or a bad print
  const ret = c.map((C) => {
    const out = new Float64Array(nd).fill(NaN);
    for (let d = 1; d < nd; d++) {
      const x = C[d] / C[d - 1] - 1;
      if (finite(x) && Math.abs(x) <= R.ret_cap) out[d] = x;
    }
    return out;
  });
  const liq = qv.map((Q) => {
    const out = new Float64Array(nd).fill(NaN);
    for (let d = 29; d < nd; d++) {
      const w = [];
      for (let k = d - 29; k <= d; k++) if (finite(Q[k])) w.push(Q[k]);
      if (w.length >= 20) out[d] = median(w);
    }
    return out;
  });
  return { days, syms, c, qv, f, ret, liq, first, nd, R };
}

export function loadPanel() {
  const dir = p('breadth', 'sym');
  if (!fs.existsSync(dir)) return null;
  const series = fs.readdirSync(dir).filter((x) => x.endsWith('.json')).map((x) => readJson(`${dir}/${x}`)).filter(Boolean);
  return series.length ? buildPanel(series) : null;
}

export function sideCostBps(P, i, d) {
  const l = P.liq[i][d];
  const slip = P.R.slip_bps.find(([min]) => (finite(l) ? l : 0) >= min)[1];
  return P.R.taker_bps + slip;
}
const tradable = (P, i, d, { minAge = P.R.min_age_d } = {}) =>
  finite(P.c[i][d]) && finite(P.liq[i][d]) && P.liq[i][d] >= P.R.min_qv_usd && d - P.first[i] >= minAge;

// ---------------- stats ----------------
// Newey-West t of a daily series (lag L), annualised Sharpe, drawdown.
export function nwT(x, L) {
  const n = x.length;
  if (n < 10) return null;
  const m = mean(x);
  const e = x.map((v) => v - m);
  let s = e.reduce((a, v) => a + v * v, 0) / n;
  for (let l = 1; l <= L; l++) {
    let g = 0;
    for (let t = l; t < n; t++) g += e[t] * e[t - l];
    s += 2 * (1 - l / (L + 1)) * (g / n);
  }
  return s > 0 ? m / Math.sqrt(s / n) : null;
}
function seriesStats(x, L) {
  if (x.length < 10) return { n: x.length };
  let eq = 0, peak = 0, mdd = 0;
  for (const v of x) { eq += v; peak = Math.max(peak, eq); mdd = Math.min(mdd, eq - peak); }
  const m = mean(x), s = sd(x);
  return {
    n: x.length, mean_bps: r(m * 1e4), ann_pct: r(m * 365 * 100), vol_ann_pct: r(s * Math.sqrt(365) * 100),
    sharpe: s > 0 ? r((m / s) * Math.sqrt(365)) : null, t: r(nwT(x, L)), hit: r(x.filter((v) => v > 0).length / x.length, 3),
    max_dd_pct: r(mdd * 100),
  };
}

// ---------------- basket engine ----------------
// score(P, i, d) -> number | null (null = not ranked). dir 'long_high' or 'short_high'.
// tranche formed with information through day d (Map i -> signed weight, each leg sums to 0.5 gross)
export function formTranches(P, { score, dir, q = P.R.quantile, weight = 'equal' }) {
  const nS = P.syms.length, nd = P.nd;
  const start = P.days.findIndex((t) => t >= P.R.study_from);
  const tranches = new Array(nd).fill(null);
  for (let d = Math.max(0, start - 1); d < nd; d++) {
    const xs = [];
    for (let i = 0; i < nS; i++) {
      if (!tradable(P, i, d)) continue;
      const s = score(P, i, d);
      if (finite(s)) xs.push([i, s]);
    }
    const k = Math.floor(xs.length * q);
    if (k < P.R.min_names) continue;
    xs.sort((a, b) => b[1] - a[1]);
    const hi = xs.slice(0, k), lo = xs.slice(-k);
    const [L, S] = dir === 'long_high' ? [hi, lo] : [lo, hi];
    const w = new Map();
    const leg = (list, sign) => {
      let ws = list.map(([i]) => {
        if (weight !== 'invvol') return 1;
        const v = volOf(P, i, d, 30);
        return v > 0 ? 1 / v : 0;
      });
      const tot = ws.reduce((a, b) => a + b, 0) || 1;
      list.forEach(([i], j) => w.set(i, (w.get(i) || 0) + sign * 0.5 * ws[j] / tot));
    };
    leg(L, 1); leg(S, -1);
    tranches[d] = w;
  }
  return tranches;
}

// book held over day nd (the day after the last complete bar): what a paper or live account trades at 00:00 UTC
export function targetBook(P, spec) {
  const tr = formTranches(P, spec), H = spec.H || 1, w = new Map();
  for (let k = 0; k < H; k++) for (const [i, x] of tr[P.nd - 1 - k] || []) w.set(i, (w.get(i) || 0) + x / H);
  const rows = [...w.entries()].filter(([, x]) => Math.abs(x) > 1e-9).map(([i, x]) => [P.syms[i], +x.toFixed(5)]).sort((a, b) => b[1] - a[1]);
  return { long: rows.filter((x) => x[1] > 0), short: rows.filter((x) => x[1] < 0).reverse() };
}

export function basket(P, spec) {
  const { H = 1, lag = 0 } = spec;
  const nd = P.nd;
  const start = P.days.findIndex((t) => t >= P.R.study_from);
  const tranches = formTranches(P, spec);
  const out = []; // {t, net, gross, fund, cost, turn}
  let prev = new Map();
  for (let t = start; t < nd; t++) {
    const w = new Map();
    let live = 0;
    for (let k = 1 + lag; k <= H + lag; k++) {
      const tr = tranches[t - k];
      if (!tr) continue;
      live++;
      for (const [i, x] of tr) w.set(i, (w.get(i) || 0) + x / H);
    }
    if (!live) { prev = w; continue; }
    let gross = 0, fund = 0, cost = 0, turn = 0;
    for (const [i, x] of w) {
      const rt = P.ret[i][t];
      gross += x * (finite(rt) ? rt : 0); // missing bar (delisting): flat for the day
      fund -= x * P.f[i][t];
    }
    const keys = new Set([...w.keys(), ...prev.keys()]);
    for (const i of keys) {
      const dw = Math.abs((w.get(i) || 0) - (prev.get(i) || 0));
      turn += dw; cost += dw * sideCostBps(P, i, Math.max(0, t - 1)) / 1e4;
    }
    prev = w;
    out.push({ t: P.days[t], net: gross + fund - cost, gross, fund, cost, turn });
  }
  return out;
}

function volOf(P, i, d, n) {
  const a = [];
  for (let k = d - n + 1; k <= d; k++) if (k > 0 && finite(P.ret[i][k])) a.push(P.ret[i][k]);
  return a.length >= n * 0.7 ? sd(a) : null;
}

function summarizeSeries(rows, H, split) {
  const is = rows.filter((x) => x.t < split), oos = rows.filter((x) => x.t >= split);
  const years = {};
  for (const x of is) (years[new Date(x.t).getUTCFullYear()] ??= []).push(x.net);
  return {
    is: seriesStats(is.map((x) => x.net), H), oos: seriesStats(oos.map((x) => x.net), H),
    is_years: Object.fromEntries(Object.entries(years).map(([y, v]) => [y, r(mean(v) * 365 * 100)])),
    parts_oos: oos.length ? { gross_ann_pct: r(mean(oos.map((x) => x.gross)) * 36500), fund_ann_pct: r(mean(oos.map((x) => x.fund)) * 36500), cost_ann_pct: r(mean(oos.map((x) => x.cost)) * 36500), turnover_day: r(mean(oos.map((x) => x.turn)), 3) } : null,
    curve: rows.filter((_, k) => k % 7 === 0).map((x, k, a) => [x.t, r(a.slice(0, k + 1).reduce((s, y) => s + y.net, 0) * 100, 2)]),
  };
}

// ---------------- event engine ----------------
// events: [{ i, d, side: +1 long / -1 short }], entry at close of day d (+lag). BTC hedge = opposite side same notional.
export function eventStudy(P, events, { H, lag = 0, hedge = true }) {
  const btc = P.syms.indexOf('BTCUSDT');
  const out = [];
  for (const e of events) {
    const d0 = e.d + lag;
    if (d0 + H >= P.nd) continue;
    let pnl = 0;
    for (let t = d0 + 1; t <= d0 + H; t++) {
      const rt = P.ret[e.i][t];
      pnl += e.side * ((finite(rt) ? rt : 0) - P.f[e.i][t]);
      if (hedge && btc >= 0 && e.i !== btc) pnl -= e.side * ((P.ret[btc][t] || 0) - P.f[btc][t]);
    }
    const cost = 2 * sideCostBps(P, e.i, d0) / 1e4 + (hedge ? 2 * sideCostBps(P, btc, d0) / 1e4 : 0);
    out.push({ t: P.days[d0], sym: P.syms[e.i], net: pnl - cost, cost });
  }
  return out;
}
function summarizeEvents(rows, split) {
  const part = (a) => {
    if (!a.length) return { n: 0 };
    const weeks = new Map();
    for (const x of a) { const w = Math.floor(x.t / (7 * DAY)); (weeks.get(w) || weeks.set(w, []).get(w)).push(x.net); }
    const wk = [...weeks.values()].map(mean);
    const s = sd(wk);
    return { n: a.length, weeks: wk.length, mean_bps: r(mean(a.map((x) => x.net)) * 1e4), median_bps: r(median(a.map((x) => x.net)) * 1e4),
      t: wk.length > 2 && s > 0 ? r(mean(wk) / (s / Math.sqrt(wk.length))) : null, hit: r(a.filter((x) => x.net > 0).length / a.length, 3),
      worst_bps: r(Math.min(...a.map((x) => x.net)) * 1e4) };
  };
  return { is: part(rows.filter((x) => x.t < split)), oos: part(rows.filter((x) => x.t >= split)) };
}

// ---------------- families ----------------
const back = (P, i, d, L) => (d - L >= 0 && P.c[i][d - L] > 0 && finite(P.c[i][d]) ? P.c[i][d] / P.c[i][d - L] - 1 : null);
const win = (P, arr, i, d, n, fn) => { const a = []; for (let k = d - n + 1; k <= d; k++) if (k >= 0 && finite(arr[i][k])) a.push(arr[i][k]); return a.length >= n * 0.7 ? fn(a) : null; };

export const FAMILIES = [
  { id: 'xs_mom', kind: 'basket', area: 'cross_section',
    title: { ko: '교차 단면 모멘텀 (많이 오른 코인 롱, 많이 내린 코인 숏)', en: 'Cross sectional momentum' },
    mechanism: { ko: '관심과 자금이 이미 오른 코인으로 몰리는 추세가 며칠 이어진다.', en: 'Attention and flows chase recent winners for days.' },
    grid: [{ L: 7, H: 1 }, { L: 7, H: 7 }, { L: 30, H: 1 }, { L: 30, H: 7 }],
    spec: (g) => ({ dir: 'long_high', H: g.H, score: (P, i, d) => back(P, i, d, g.L) }) },
  { id: 'xs_rev', kind: 'basket', area: 'cross_section',
    title: { ko: '교차 단면 단기 역행 (어제 오른 코인 숏, 내린 코인 롱)', en: 'Cross sectional 1 day reversal' },
    mechanism: { ko: '하루 과잉 반응이 유동성 공급자에게 되돌려진다.', en: 'One day overreaction is reverted by liquidity providers.' },
    grid: [{ H: 1 }, { H: 3 }],
    spec: (g) => ({ dir: 'short_high', H: g.H, score: (P, i, d) => P.ret[i][d] }) },
  { id: 'xs_carry', kind: 'basket', area: 'cross_section',
    title: { ko: '펀딩 캐리 바스켓 (펀딩 높은 코인 숏, 낮은 코인 롱)', en: 'Funding carry basket' },
    mechanism: { ko: '레버리지 롱이 몰린 코인은 펀딩을 내고, 그 쏠림이 가격에서도 풀린다.', en: 'Crowded leveraged longs pay funding and unwind in price.' },
    grid: [{ H: 1 }, { H: 7 }],
    spec: (g) => ({ dir: 'short_high', H: g.H, score: (P, i, d) => (d >= 2 ? P.f[i][d] + P.f[i][d - 1] + P.f[i][d - 2] : null) }) },
  { id: 'xs_lowvol', kind: 'basket', area: 'cross_section',
    title: { ko: '저변동성 (변동성 낮은 코인 롱, 높은 코인 숏)', en: 'Low volatility' },
    mechanism: { ko: '복권형 고변동 코인은 과대평가된다. 위험 동일 가중은 베타 차이를 줄인다.', en: 'Lottery like high vol coins are overpriced; inverse vol weights narrow the beta gap.' },
    grid: [{ H: 7, weight: 'equal' }, { H: 7, weight: 'invvol' }],
    spec: (g) => ({ dir: 'short_high', H: g.H, weight: g.weight, score: (P, i, d) => volOf(P, i, d, 30) }) },
  { id: 'xs_max', kind: 'basket', area: 'cross_section',
    title: { ko: '복권 효과 (30일 최대 일간 상승이 큰 코인 숏)', en: 'Lottery (MAX) effect' },
    mechanism: { ko: '하루 폭등 이력이 있는 코인에 복권 수요가 몰려 이후 수익이 낮다.', en: 'Coins with a recent huge up day attract lottery demand and underperform.' },
    grid: [{ H: 7 }],
    spec: (g) => ({ dir: 'short_high', H: g.H, score: (P, i, d) => win(P, P.ret, i, d, 30, (a) => Math.max(...a)) }) },
  { id: 'xs_high', kind: 'basket', area: 'cross_section',
    title: { ko: '고점 근접 (90일 고점 가까운 코인 롱)', en: '90 day high proximity' },
    mechanism: { ko: '고점 근처에서 차익 매물을 의식한 저평가가 돌파 뒤 풀린다.', en: 'Anchoring near highs delays the move until breakout.' },
    grid: [{ H: 7 }],
    spec: (g) => ({ dir: 'long_high', H: g.H, score: (P, i, d) => { const m = win(P, P.c, i, d, 90, (a) => Math.max(...a)); return m ? P.c[i][d] / m : null; } }) },
  { id: 'xs_volume', kind: 'basket', area: 'cross_section',
    title: { ko: '거래량 급증 (평소 대비 거래량 큰 코인 롱)', en: 'Abnormal volume' },
    mechanism: { ko: '거래량 급증은 새 관심의 신호이고 관심이 며칠 더 들어온다.', en: 'A volume spike marks new attention that keeps arriving.' },
    grid: [{ H: 1 }, { H: 7 }],
    spec: (g) => ({ dir: 'long_high', H: g.H, score: (P, i, d) => { const m = P.liq[i][d]; return m > 0 && finite(P.qv[i][d]) ? P.qv[i][d] / m : null; } }) },
  { id: 'listing_short', kind: 'event', area: 'events',
    title: { ko: '신규 상장 숏 (Binance 무기한 상장 뒤, BTC 헤지)', en: 'New listing short (BTC hedged)' },
    mechanism: { ko: '상장 직후 언락·에어드롭 매도와 과열된 기대가 몇 주에 걸쳐 빠진다.', en: 'Unlock and airdrop selling plus hype decay after a listing.' },
    grid: [{ k: 1, H: 7 }, { k: 1, H: 30 }, { k: 3, H: 7 }, { k: 3, H: 30 }],
    events: (P, g) => {
      const ev = [];
      for (let i = 0; i < P.syms.length; i++) {
        const L = P.first[i];
        if (L < 0 || P.days[L] < P.R.study_from) continue;
        const d = L + g.k;
        if (d < P.nd && finite(P.c[i][d]) && (P.qv[i][d] || 0) >= 5e6) ev.push({ i, d, side: -1 });
      }
      return ev;
    } },
  { id: 'funding_extreme', kind: 'event', area: 'single',
    title: { ko: '펀딩 극단 역행 (하루 펀딩 ±0.15% 넘으면 반대 방향, BTC 헤지)', en: 'Funding extreme fade (BTC hedged)' },
    mechanism: { ko: '펀딩이 극단이면 한쪽 레버리지가 과밀하고, 반대편은 펀딩도 받는다.', en: 'Extreme funding marks a crowded side; the fade also collects funding.' },
    grid: [{ sign: 1, H: 1 }, { sign: 1, H: 3 }, { sign: -1, H: 1 }, { sign: -1, H: 3 }],
    events: (P, g) => {
      const ev = [];
      const start = P.days.findIndex((t) => t >= P.R.study_from);
      for (let i = 0; i < P.syms.length; i++) {
        let last = -1e9;
        for (let d = start; d < P.nd; d++) {
          if (!tradable(P, i, d) || d - last < g.H) continue;
          const fd = P.f[i][d];
          if (g.sign > 0 ? fd >= 0.0015 : fd <= -0.0015) { ev.push({ i, d, side: -g.sign }); last = d; }
        }
      }
      return ev;
    } },
  { id: 'alt_catchup', kind: 'event', area: 'cross_section',
    title: { ko: 'BTC 급변 뒤 알트 따라잡기 (BTC ±4% 날 다음 알트 바스켓, BTC 헤지)', en: 'Alt catch up after a big BTC day' },
    mechanism: { ko: '알트는 BTC 충격을 하루 늦게 반영한다.', en: 'Alts absorb a BTC shock with a lag.' },
    grid: [{ H: 1 }, { H: 3 }],
    events: (P, g) => {
      const btc = P.syms.indexOf('BTCUSDT');
      const ev = [];
      const start = P.days.findIndex((t) => t >= P.R.study_from);
      for (let d = start; d < P.nd; d++) {
        const b = P.ret[btc]?.[d];
        if (!(Math.abs(b) >= 0.04)) continue;
        const alts = [];
        for (let i = 0; i < P.syms.length; i++) if (i !== btc && tradable(P, i, d)) alts.push([i, P.liq[i][d]]);
        alts.sort((a, c) => c[1] - a[1]);
        for (const [i] of alts.slice(0, 30)) ev.push({ i, d, side: Math.sign(b), w: 1 / 30 });
      }
      return ev;
    },
    // 30 names a day are one decision: the event unit is the day
    collapse: true },
];

// ---------------- runner ----------------
function runFamily(P, fam) {
  const configs = fam.grid.map((g) => {
    const key = Object.entries(g).map(([k, v]) => `${k}=${v}`).join(',');
    if (fam.kind === 'basket') {
      const spec = fam.spec(g);
      const rows = basket(P, spec), rows1 = basket(P, { ...spec, lag: 1 });
      const s = summarizeSeries(rows, spec.H, P.R.split), s1 = summarizeSeries(rows1, spec.H, P.R.split);
      return { key, g, ...s, lag1: { is: s1.is, oos: s1.oos } };
    }
    let ev = fam.events(P, g);
    let rows = eventStudy(P, ev, { H: g.H }), rows1 = eventStudy(P, ev, { H: g.H, lag: 1 });
    if (fam.collapse) {
      const byDay = (rs) => { const m = new Map(); for (const x of rs) (m.get(x.t) || m.set(x.t, []).get(x.t)).push(x); return [...m.entries()].map(([t, a]) => ({ t, sym: 'basket', net: mean(a.map((x) => x.net)), cost: mean(a.map((x) => x.cost)) })); };
      rows = byDay(rows); rows1 = byDay(rows1);
    }
    const s = summarizeEvents(rows, P.R.split), s1 = summarizeEvents(rows1, P.R.split);
    const recent = rows.filter((x) => x.t >= P.R.split).slice(-8).map((x) => [x.t, x.sym, r(x.net * 1e4)]);
    return { key, g, ...s, lag1: s1, recent };
  });
  // selection on IN SAMPLE t only
  const best = [...configs].sort((a, b) => (b.is?.t ?? -99) - (a.is?.t ?? -99))[0];
  return { id: fam.id, kind: fam.kind, configs, chosen: best?.key ?? null, verdict: breadthVerdict(fam, best, configs, P.R) };
}

export function breadthVerdict(fam, best, configs, R = BREADTH) {
  const out = (status, why, why_ko) => ({ status, why, why_ko });
  if (!best || !(best.is?.n >= 10)) return out('data_insufficient', 'no sample', '표본 없음');
  const isT = best.is.t, oosT = best.oos?.t, oosM = best.oos?.mean_bps, lagM = best.lag1?.oos?.mean_bps;
  const evOk = fam.kind !== 'event' || (best.oos?.n ?? 0) >= R.min_events;
  const years = Object.values(best.is_years || {});
  const yearsOk = fam.kind !== 'basket' || years.filter((v) => v > 0).length >= Math.min(2, years.length);
  if (isT >= R.t_min && oosT >= R.t_min && lagM > 0 && evOk && yearsOk) return out('validated', 'IS and OOS t >= 2, survives a 1 day delay', 'IS·OOS t 2 이상, 1일 지연에도 양수');
  if (best.is.mean_bps > 0 && oosM > 0) {
    const [en, ko] = oosT < R.t_min ? ['OOS t < 2', 'OOS t 2 미만'] : isT < R.t_min ? ['IS t < 2', 'IS t 2 미만'] : !evOk ? ['few OOS events', 'OOS 사건 부족'] : !(lagM > 0) ? ['fails 1 day delay', '1일 지연 시 손실'] : ['IS years mixed', 'IS 연도별 부호 섞임'];
    return out('promising_unverified', `positive IS and OOS but ${en}`, `IS·OOS 모두 양수지만 ${ko}`);
  }
  if (!configs.some((c) => c.is?.mean_bps > 0 && c.oos?.mean_bps > 0)) return out('rejected', 'no config positive in both IS and OOS after costs', '비용 차감 후 IS·OOS 모두 양수인 설정이 없음');
  return out('rejected', 'IS selected config not positive out of sample', 'IS 로 고른 설정이 OOS 에서 손실');
}

export function runBreadth(P = loadPanel()) {
  if (!P) return { status: 'no_data', version: BREADTH.version };
  const live = (d) => P.syms.filter((_, i) => tradable(P, i, d)).length;
  const mid = P.days.findIndex((t) => t >= BREADTH.split);
  return {
    status: 'done', version: BREADTH.version, at: new Date().toISOString(),
    universe: { contracts: P.syms.length, tradable_at_start: live(P.days.findIndex((t) => t >= BREADTH.study_from)), tradable_at_split: live(mid), tradable_at_end: live(P.nd - 2),
      listings_known: P.first.filter((x) => x >= 0).length },
    rules: { ...BREADTH, exclude: String(BREADTH.exclude) },
    families: FAMILIES.map((f) => {
      try { return { ...runFamily(P, f), title: f.title, mechanism: f.mechanism, area: f.area }; } catch (e) { return { id: f.id, error: String(e.message || e) }; }
    }),
  };
}

// ---------------- forward paper book ----------------
// The families whose study verdict is validated or promising are tracked forward with their IS chosen config,
// on live public daily bars. Rows are only ever appended for days after the paper start: this is out of sample by
// construction. Paper only; no orders. The target book is what an account would hold over the next UTC day.
export const PAPER_STATUSES = ['validated', 'promising_unverified'];

export function paperFamilies(study) {
  return (study?.families || [])
    .filter((f) => PAPER_STATUSES.includes(f.verdict?.status) && f.kind === 'basket')
    .map((f) => ({ id: f.id, key: f.chosen, g: f.configs.find((c) => c.key === f.chosen)?.g, status: f.verdict.status }))
    .filter((x) => x.g);
}

export function paperMerge(ledger, P, fams, now = Date.now()) {
  // first counted day: today if the run is within an hour of 00:00 UTC (the book could still be traded at the open),
  // else tomorrow. Never a day whose open already passed.
  const today = P.days[P.nd - 1] + DAY;
  const firstDay = now - today <= 3_600_000 ? today : today + DAY;
  const L = ledger || { started_at: new Date(now).toISOString(), start_t: firstDay, families: {} };
  for (const pf of fams) {
    const fam = FAMILIES.find((f) => f.id === pf.id);
    if (!fam) continue;
    const spec = fam.spec(pf.g);
    const book = (L.families[pf.id] ??= { key: pf.key, start_t: Math.max(L.start_t, firstDay), rows: [] });
    if (book.key !== pf.key) continue; // config frozen at the start; a new config is a new ledger
    const last = book.rows.at(-1)?.t ?? -Infinity;
    for (const x of basket(P, spec)) {
      if (x.t >= book.start_t && x.t > last) book.rows.push({ t: x.t, net: r(x.net * 1e4, 2), gross: r(x.gross * 1e4, 2), fund: r(x.fund * 1e4, 2), cost: r(x.cost * 1e4, 2) });
    }
    book.status = pf.status;
    book.target = { for_day: new Date(P.days[P.nd - 1] + DAY).toISOString().slice(0, 10), ...targetBook(P, spec) };
    const n = book.rows.length, cum = book.rows.reduce((a, x) => a + x.net, 0);
    book.summary = { days: n, cum_bps: r(cum, 1), mean_bps: n ? r(cum / n, 2) : null };
  }
  L.updated_at = new Date(now).toISOString();
  return L;
}

// ---------------- untouched holdout ----------------
// The period before the study window was never used for any choice. Each family is run once with the config the
// study already chose (frozen), on bars from an earlier archive pull. Whole window reported as one sample + by year.
export function runHoldout(P, study) {
  return (study?.families || []).filter((f) => f.chosen).map((f) => {
    const fam = FAMILIES.find((x) => x.id === f.id);
    const g = f.configs.find((c) => c.key === f.chosen).g;
    if (fam.kind === 'basket') {
      const spec = fam.spec(g), rows = basket(P, spec);
      const s = summarizeSeries(rows, spec.H, Infinity);
      return { id: f.id, key: f.chosen, kind: 'basket', study_status: f.verdict.status, hold: s.is, years: s.is_years, from: rows[0]?.t ?? null };
    }
    let rows = eventStudy(P, fam.events(P, g), { H: g.H });
    if (fam.collapse) { const m = new Map(); for (const x of rows) (m.get(x.t) || m.set(x.t, []).get(x.t)).push(x.net); rows = [...m].map(([t, a]) => ({ t, net: mean(a) })); }
    return { id: f.id, key: f.chosen, kind: 'event', study_status: f.verdict.status, hold: summarizeEvents(rows, Infinity).is, from: rows[0]?.t ?? null };
  });
}
