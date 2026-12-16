// Scalp family (owner 2026-11-21 "짧게 보유하고 빠르게 이익을 취하고 나오는것 ... 짧게는 몇초 ... 길게는 24시간 이하",
// "데이터들은 몇시간이든 몇일이든 계속해서 보도록하는데, 실제 진입은 단타로써").
//
// PRE REGISTERED 2026-11-21, written before any scalp result existed (no 10 s data had been collected yet). The grid, the
// features, the exits, the cost and the gate below are fixed; a later change is a new grid with a new date, never a
// retune of this one on its own results.
//
// Features on 10 s bars of one coin (lib/fcscalp/bars.mjs series):
//   r    = 1e4 * ln(c_now / c_{now-L})                 move over the lookback, bp
//   vol  = stdev of 10 s log returns over the last hour (360 bars), bp; needs >= MIN_VOL_BARS
//   z    = r / (vol * sqrt(L))                         the move in its own noise units
//   imb  = (buy - sell) / (buy + sell) over the lookback (taker notional)
//   spread filter: current spread <= 2 x the hour's median spread + 0.5bp (a blown out book is not traded)
// Families:
//   mom  |z| >= Z and imb agrees with the move (imb * sign(r) >= IMB_MIN): go with the move
//   rev  |z| >= Z: fade the move
// Context (the longer data, owner "몇시간이든 몇일이든 계속해서 보도록"): R = none | btc24 (only the side of BTC's 24 h move,
// from the hourly bars and the live mid). The crash guard (direxec DIR_EXEC crash windows, same values) blocks live
// entries. Paper keeps trading under it (2026-11-21, collection only, no grid, exit or gate value changed): those trades
// carry guard = reason and guard_kind = slow (only the 168h BTC window hit) | fast (a 15m/1h/4h/24h window or the cooldown)
// | coin (that coin's 1h drop).
// Regimes (owner 2026-11-21 "C로 진행 ... A와 B는 모두 다 계속해서 그 데이터를 그기준으로도 쌓을수있도록"), judgeRegimes:
//   A  trades taken with no guard, the gate above. Live while no guard is on.
//   C  trades taken under the slow guard only, the same gate. Live while only the slow guard is on (a cell must have
//      proven itself inside the crash regime to trade in it). Fast and coin guards still block every live entry.
//   B  C plus the events spanning at least SPAN_B_D days. Recorded and shown, never decides live.
// Exits, scaled to the coin's own noise over the hold: sigma_h = vol * sqrt(hold_s / 10)
//   X60s  hold 60 s,    tp 1.0 sigma, stop 1.0 sigma
//   X5m   hold 300 s,   tp 1.0 sigma, stop 1.0 sigma
//   X30m  hold 1800 s,  tp 1.0 sigma, stop 1.0 sigma
//   X2h   hold 7200 s,  tp 1.5 sigma, stop 1.0 sigma
//   T hold (evolved cells, owner 2026-11-22 "실제 보유수익이 중요함"): same stop and time, no take profit. A replay of 10,105
//   paper trades over 10 s bars (11-21 07:51 to 11-22 00:20, reference only) had hold to time ahead of the tp cap on X2h
//   (-4.1 vs -6.6 bp) and the K cells (+37.1 vs +32.2 bp), and every give back trail behind (K +0.8 to +20.5 bp).
// Paper fills: entry at the ask (long) or bid (short) of the signal bar, exit at the bid (long) or ask (short) the moment a
// level is touched on the bbo stream; net bp = gross - 2 x HL taker fee - 2 x SLIP_BPS. One position per cell and coin;
// after a close the same cell and coin wait L bars.
// Gate (values from DIR2_GATE / the lab side gate, not lowered): on the cell's forward paper trades closed in the last
// 14 days, entries in the same minute across coins merged into one event (mean bp) so one market move is not counted 15
// times: events >= 30, mean > 0, t >= 2, still positive without the best 3, last 8 events summed > 0. Pass = live (new
// entries go through the existing directional executor with all its locks); fail = paper only.
import { promoOk, stats } from '../fcdir2/strategy.mjs';
import { takerOf } from '../fcopp/config.mjs';
import { DIR_EXEC } from '../fcopp/direxec.mjs';

export const SCALP_GRID = Object.freeze({
  fam: ['mom', 'rev'],
  L: [6, 30],          // bars: 60 s, 5 m
  Z: [2.5, 4],
  X: ['X60s', 'X5m', 'X30m', 'X2h'],
  R: ['none', 'btc24'],
});
// T trail levels, fixed bp from mid at entry (owner 2026-11-22 "이익이 조금이라도 발생되면 적절하게 보고 이익실현").
// Replay of 10,115 paper trades (11-21 07:51 to 11-22 00:24 UTC, reference only): a small fixed take profit (net +3..+20bp)
// lifts the win rate to 84..91% on X2h but lowers the mean on every group (X2h at 2bp cost -0.3 vs hold +5.2); act 40 give 20
// was the best exit on X30m (2bp cost -1.1 vs tp -3.0 vs hold -5.9) and near the best on X2h (+5.2) and short cells.
// So trail is one more T choice the evolver tries per cell, not a global rule.
// 2026-11-22 owner "플러스가 나는것으로 ... 승률과 익절이 계속해서 이뤄져야한다": a grid over act 20..60 x give 10..20 on the same
// trades split at 11-21 15:05 UTC (reference only) put act 25 give 15 ahead of 40 / 20 in both halves on X2h at 2bp cost
// (+8.45 / +1.36 vs +8.38 / +0.17) with a higher win rate (84% / 77% vs 78% / 67%), and ahead on X30m (-0.92 vs -1.09).
// Hold still won the second half on X2h (+8.8, 54% win) and wins K, which is why tp / hold / trail stay a per cell choice.
export const TRAIL = Object.freeze({ act_bps: 25, give_bps: 15 });
export const EXITS = Object.freeze({
  X60s: { hold_s: 60, tp: 1.0, sl: 1.0 },
  X5m: { hold_s: 300, tp: 1.0, sl: 1.0 },
  X30m: { hold_s: 1800, tp: 1.0, sl: 1.0 },
  X2h: { hold_s: 7200, tp: 1.5, sl: 1.0 },
  X4h: { hold_s: 14400, tp: 1.5, sl: 1.0 },   // crash grid K only
});
export const VOL_BARS = 360;
export const MIN_VOL_BARS = 120;
export const IMB_MIN = 0.2;
export const SLIP_BPS = 1;
export const FEE_BPS = takerOf('hyperliquid').bps;
export const SCALP_GATE = Object.freeze({ window_d: 14, n: 30, t: 2, ex_top: 3, recent: 8 });
export const LIVE_MAX_AGE_S = 20;
export const SPAN_K_D = 3;          // crash grid K: its events must span this many days (owner 2026-11-21 "추천대로 적용": one crash episode alone never passes)
export const SPAN_B_D = 3;          // regime B: C's events must span this many days   // a live entry later than this after the signal bar is not chased

export const cellId = (c) => `scalp ${c.fam} L${c.L} z${c.Z} ${c.X} ${c.R}`;
export function cells() {
  const out = [];
  for (const fam of SCALP_GRID.fam) for (const L of SCALP_GRID.L) for (const Z of SCALP_GRID.Z) for (const X of SCALP_GRID.X) for (const R of SCALP_GRID.R) {
    const c = { fam, L, Z, X, R };
    out.push({ ...c, id: cellId(c) });
  }
  return out;
}

// CRASH GRID K, PRE REGISTERED 2026-11-21 (owner step 2 "폭락 전용 새 칸"). Written AFTER the history replay of 34 days
// (lib/fcscalp/hist.mjs, reference only) showed long entries under the fast guard holding up (rev X2h long +50 bp/event,
// 28 days) while every grid cell lost in C. Because the shape was read off that replay, the replay never counts for it:
// these cells, like the grid, go live only on their own forward paper trades through the same SCALP_GATE.
//   cells   fam rev | mom, L 6 | 30, Z 2.5 | 4, X X30m | X2h | X4h, R none, LONG ONLY (S = 1): 24 cells
//   regime  K = trades taken while a fast BTC guard or that coin's 1h drop guard is on. A crash cell's gate counts only
//           its K trades, and it may go live only on a K entry (the fast and coin guards are lifted for it alone;
//           the day loss cap, size, stop, trail and the 24 h hold cap of direxec still apply).
export const CRASH_GRID = Object.freeze({ fam: ['rev', 'mom'], L: [6, 30], Z: [2.5, 4], X: ['X30m', 'X2h', 'X4h'], S: 1 });
export const crashId = (c) => `scalp K ${c.fam} L${c.L} z${c.Z} ${c.X} long`;
export function crashCells() {
  const out = [];
  for (const fam of CRASH_GRID.fam) for (const L of CRASH_GRID.L) for (const Z of CRASH_GRID.Z) for (const X of CRASH_GRID.X) {
    const c = { fam, L, Z, X, R: 'none', S: CRASH_GRID.S, K: true };
    out.push({ ...c, id: crashId(c) });
  }
  return out;
}
export const isCrashCell = (id) => String(id).startsWith('scalp K ');
// CRASH GRID K SHORT, PRE REGISTERED 2026-12-05 ks-1 (owner "신호오면 트레이딩. 숏진입신호가 조금더 잦았으면 함"). The K grid
// was long only, so in a crash guard (regime blocked, the only regime with live entries then) no short could ever be
// traded live: sg-2 keeps every non K short paper and no K short existed. This adds the mirror 24 cells (same fam, L, Z,
// X, S = -1) as paper cells with their own ids. Nothing is relaxed: like the long K they go live only on their own K
// trades through SCALP_GATE (n 30, t 2, top 3 out, span SPAN_K_D days), then fp-2 holds them at 1x until the short
// forward record (n 120, t 3) passes, and familyLevCap keeps a K short at 1x always. Written while the 12-05 crash was
// running (BTC 168h -25%); no backfill, the record starts at 0. Revert: CRASH_GRID_SHORT.on = false.
export const CRASH_GRID_SHORT = Object.freeze({ on: true, fam: CRASH_GRID.fam, L: CRASH_GRID.L, Z: CRASH_GRID.Z, X: CRASH_GRID.X, S: -1, version: 'ks-1' });
export const crashShortId = (c) => `scalp K ${c.fam} L${c.L} z${c.Z} ${c.X} short`;
export function crashShortCells(G = CRASH_GRID_SHORT) {
  if (!G.on) return [];
  const out = [];
  for (const fam of G.fam) for (const L of G.L) for (const Z of G.Z) for (const X of G.X) {
    const c = { fam, L, Z, X, R: 'none', S: G.S, K: true };
    out.push({ ...c, id: crashShortId(c) });
  }
  return out;
}
export const isCrashShortCell = (id) => /^scalp K .* short$/.test(String(id));
// LOW VOL GRID V, PRE REGISTERED 2026-11-29 (owner "C 저변동 전용 칸(tp/sl 을 레인지 비례로 축소) 페이퍼 측정"). On 11-28/29
// the 2 h BTC range fell to a third of its 7 day median and the sigma based exits of the grid sat too far apart: 54% of
// closes were time exits. These cells trade only while the vg-1 ratio (lib/fcscalp/volgate.mjs) is below max_ratio, the
// band where vg-1 pauses live entries, and scale tp / sl to the coin's own 2 h close range (features rng):
//   cells   fam mom | rev, L 6 | 30, Z 2.5 | 4, X V15m | V45m, R none: 16 cells, both sides
//   exits   V15m hold 15 m, tp 0.25 x range, sl 0.35 x range; V45m hold 45 m, tp 0.4 x range, sl 0.5 x range;
//           tp at least 6bp, sl at least 8bp
// At a 30..50bp range the tp is 8..20bp, about the taker round trip, so the taker paper of these cells is expected to be
// near zero or negative; their maker twin (makerpaper.mjs, same entries) is the route they are measured for. Paper only:
// vg-1 pauses live in exactly their band, and the evolver neither retires nor mutates them.
export const LOWV_GRID = Object.freeze({ fam: ['mom', 'rev'], L: [6, 30], Z: [2.5, 4], X: ['V15m', 'V45m'], max_ratio: 0.75 });
export const LOWV_EXITS = Object.freeze({
  V15m: { hold_s: 900, tp: 0.25, sl: 0.35 },
  V45m: { hold_s: 2700, tp: 0.4, sl: 0.5 },
  tp_min_bps: 6, sl_min_bps: 8,
});
export const lowVolId = (c) => `scalp V ${c.fam} L${c.L} z${c.Z} ${c.X}`;
export function lowVolCells() {
  const out = [];
  for (const fam of LOWV_GRID.fam) for (const L of LOWV_GRID.L) for (const Z of LOWV_GRID.Z) for (const X of LOWV_GRID.X) {
    const c = { fam, L, Z, X, R: 'none', V: true };
    out.push({ ...c, id: lowVolId(c) });
  }
  return out;
}
export const isLowVolCell = (id) => String(id).startsWith('scalp V ');
// a V cell may open only in the low vol band (vg = vg-1 verdict, null ratio = no reference = no entry)
export const lowVolOk = (vg) => vg?.ratio != null && vg.ratio < LOWV_GRID.max_ratio;

export const allCells = () => [...cells(), ...crashCells(), ...crashShortCells()];
// trade tagged with the K regime (fast BTC guard or coin drop)
export const inK = (t) => !!t.guard && guardKind(t) !== 'slow';

const median = (xs) => { if (!xs.length) return null; const a = [...xs].sort((x, y) => x - y); const m = a.length >> 1; return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; };

// features of the last bar of a series for each lookback in Ls. null when the series is too short.
export function features(series, Ls = SCALP_GRID.L) {
  const n = series.length;
  if (n < MIN_VOL_BARS + 1) return null;
  const from = Math.max(1, n - VOL_BARS);
  const rets = [];
  for (let i = from; i < n; i++) rets.push(Math.log(series[i].c / series[i - 1].c) * 1e4);
  const mean = rets.reduce((a, x) => a + x, 0) / rets.length;
  const vol = Math.sqrt(rets.reduce((a, x) => a + (x - mean) ** 2, 0) / Math.max(1, rets.length - 1));
  if (!(vol > 0)) return null;
  const sprs = series.slice(from).map((x) => x.spr).filter((x) => x != null);
  const sprMed = median(sprs);
  const spr = series[n - 1].spr;
  // no quotes in the hour = not tradable; a bar with no bbo change keeps the book it had (spr null = unchanged)
  const sprOk = sprMed == null ? false : spr == null ? true : spr <= 2 * sprMed + 0.5;
  const by = {};
  for (const L of Ls) {
    if (n <= L) continue;
    const r = Math.log(series[n - 1].c / series[n - 1 - L].c) * 1e4;
    let buy = 0, sell = 0;
    for (let i = n - L; i < n; i++) { buy += series[i].buy || 0; sell += series[i].sell || 0; }
    by[L] = { r, z: r / (vol * Math.sqrt(L)), imb: buy + sell > 0 ? (buy - sell) / (buy + sell) : null };
  }
  // close range over the bars in memory (up to KEEP_BARS = 2 h), bp of the low; used by the V grid exits
  let hi = -Infinity, lo = Infinity;
  for (let i = 0; i < n; i++) { const c = series[i].c; if (c > hi) hi = c; if (c < lo) lo = c; }
  const rng = lo > 0 && hi >= lo ? (hi - lo) / lo * 1e4 : null;
  return { t: series[n - 1].t, c: series[n - 1].c, vol, spr, sprMed, sprOk, by, rng };
}

// side (1, -1) or 0 for one cell on one coin's features; btcSide = sign of BTC's 24 h move (0 unknown), btc1h = sign of BTC's
// last hour (R btc1h, used only by evolved cells, lib/fcscalp/evolve.mjs 2026-11-22)
export function signal(cell, f, btcSide = 0, btc1h = 0) {
  if (!f || !f.sprOk) return 0;
  const x = f.by[cell.L];
  if (!x || !(Math.abs(x.z) >= cell.Z) || x.r === 0) return 0;
  const dir = Math.sign(x.r);
  let side;
  if (cell.fam === 'mom') { if (x.imb == null || x.imb * dir < IMB_MIN) return 0; side = dir; }
  else side = -dir;
  if (cell.R === 'btc24' && side !== btcSide) return 0;
  if (cell.R === 'btc1h' && side !== btc1h) return 0;
  if (cell.S && side !== cell.S) return 0;
  return side;
}

// exit levels in bp from the coin's 10 s vol
export function exitBps(cell, vol, rng = null) {
  if (cell.V) {   // V grid: fractions of the coin's 2 h range, null without a range (no entry)
    const v = LOWV_EXITS[cell.X];
    if (!v || !(rng > 0)) return null;
    return { tp_bps: Math.max(v.tp * rng, LOWV_EXITS.tp_min_bps), sl_bps: Math.max(v.sl * rng, LOWV_EXITS.sl_min_bps), hold_s: v.hold_s };
  }
  const e = EXITS[cell.X];
  const sigma = vol * Math.sqrt(e.hold_s / 10);
  // T hold (evolved cells only): no take profit, the trade runs to its stop or its time exit
  // T trail (evolved cells only): no take profit, once TRAIL.act_bps in profit it closes TRAIL.give_bps below its peak
  const out = { tp_bps: cell.T === 'hold' || cell.T === 'trail' ? null : e.tp * sigma, sl_bps: e.sl * sigma, hold_s: e.hold_s };
  if (cell.T === 'trail') out.trail = { act_bps: TRAIL.act_bps, give_bps: TRAIL.give_bps };
  return out;
}

// trades {cell, ts_in, ts_out, bps} -> events per cell: entries in the same minute merged (mean bp), ordered by exit
export function events(trades) {
  const g = new Map();
  for (const t of trades) {
    const k = `${t.cell}|${Math.floor(t.ts_in / 60)}`;
    const e = g.get(k) || { cell: t.cell, ts_in: Math.floor(t.ts_in / 60) * 60, ts_out: 0, sum: 0, n: 0 };
    e.sum += t.bps; e.n++; e.ts_out = Math.max(e.ts_out, t.ts_out);
    g.set(k, e);
  }
  return [...g.values()].map((e) => ({ cell: e.cell, ts_in: e.ts_in, ts_out: e.ts_out, bps: e.sum / e.n, n: e.n })).sort((a, b) => a.ts_out - b.ts_out);
}

const r1 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10) / 10);
const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);

// verdict of one cell on its closed trades (any age; the window is applied here)
export function judgeScalp(trades, nowS, g = SCALP_GATE) {
  const ev = events(trades.filter((t) => t.ts_out >= nowS - g.window_d * 86400));
  const b = ev.map((e) => e.bps);
  const s = stats(b);
  const ex = stats([...b].sort((x, y) => y - x).slice(g.ex_top));
  const rc = b.slice(-g.recent).reduce((a, x) => a + x, 0);
  const why = [];
  if (ev.length < g.n) why.push(`이벤트 ${ev.length}/${g.n}`);
  if (!(s.avg > 0)) why.push(`평균 ${r1(s.avg) ?? '·'}bp`);
  if (!(s.t >= g.t)) why.push(`t ${r2(s.t) ?? '·'} < ${g.t}`);
  if (!(ex.avg > 0)) why.push(`상위${g.ex_top} 빼면 ${r1(ex.avg) ?? '·'}bp`);
  if (ev.length && !(rc > 0)) why.push(`최근 ${Math.min(g.recent, ev.length)}건 합 ${r1(rc)}bp`);
  const span = ev.length ? (ev.at(-1).ts_in - ev[0].ts_in) / 86400 : 0;
  const spanOk = !g.min_span_d || span >= g.min_span_d;
  if (!spanOk) why.push(`기간 ${r1(span)}/${g.min_span_d}일`);
  const live = promoOk(ev, g) && spanOk;
  return { n_trades: trades.length, n_ev: ev.length, avg_bps: r1(s.avg), t: r2(s.t), win_pct: s.win == null ? null : Math.round(100 * s.win), ex_top_avg_bps: r1(ex.avg), recent_sum_bps: r1(rc),
    span_d: r1(span), live, why: live ? null : why.join(', ') || '게이트 미달' };
}

// gate verdict on the trades live could have taken (no guard), plus the guarded trades' count and mean shown apart
export function judgeSplit(trades, nowS, g = SCALP_GATE) {
  const v = judgeScalp(trades.filter((t) => !t.guard), nowS, g);
  const gv = judgeScalp(trades.filter((t) => t.guard), nowS, g);
  return { ...v, guard_ev: gv.n_ev, guard_avg_bps: gv.avg_bps };
}

// guard kind of a reason string (trades from before guard_kind existed are read from their reason)
const SLOW_WIN = `${DIR_EXEC.crash_win_h}h`;
export function guardKindOf(why) {
  if (!why) return null;
  const g = String(why);
  if (g.startsWith('coin drop')) return 'coin';
  const m = g.match(/^crash guard: BTC (.+)$/);
  return m && m[1].split(', ').every((x) => x.startsWith(`${SLOW_WIN} `)) ? 'slow' : 'fast';
}
export const guardKind = (t) => (t.guard ? t.guard_kind || guardKindOf(t.guard) : null);
// regime of a crashGuard() result for one coin: none | slow | blocked
export function regimeOf(guard, coin = null) {
  if (coin && guard?.coins?.[coin]) return 'blocked';
  if (!guard?.why) return 'none';
  return guard.hits?.length && guard.hits.every((h) => h.win === SLOW_WIN) ? 'slow' : 'blocked';
}

// A (decides live with no guard), C (decides live under the slow guard only), B (C + span, shown only),
// K (fast and coin guard trades + SPAN_K_D span, decides the crash grid K), fast/coin tally
// rg-1 regime library (owner 2026-11-29 "전략은 계속해서 쓸만한거 쌓이고 ... 계속 누적해야"): one 14 day verdict mixes
// regimes, so a cell that pays only in a falling market is washed out by the up days (11-28 paper, BTC -3.7%: rev long
// -34.9bp, mom long -49.6bp, rev short +9.9bp). Each no guard paper trade carries the BTC regime at its entry bar:
// 24 h side (up / dn, close vs 24 bars earlier) x volatility (hi / lo, 24 h range vs the median 24 h range of the prior
// 7 days). The rg verdict judges a cell only on trades of the current key, same gate plus min_span_d (the key must have
// come back over several days, one episode never passes). A pass goes live as its own source 'rg' (fp-2 1x until its own
// forward record, fs-1 stop at 30 / short 8 closes under 0). Revert: REGIME_LIB.on = false.
export const REGIME_LIB = Object.freeze({ on: true, vol_d: 7, min_span_d: 3, version: 'rg-1' });
// kc-1 (same day): a crash grid K cell went live only on its fast guard trades (k), so a K cell that also passes the full
// gate on its no guard trades (A verdict) stayed paper in calm hours. 11-29: Extended K rev L30 z4 X2h long, no guard
// n35 events +38.4bp t2.48, top 3 out +23.9bp, span 6.7 d, was the only cell of 140 passing anywhere and it sent nothing.
// Now such a cell goes live in the no guard regime on no guard entries as its own source 'kn' (fp-2 1x until its forward
// record passes, fs-1 stop). Revert: K_CALM.on = false.
export const K_CALM = Object.freeze({ on: true, version: 'kc-1' });
// hourly BTC bars [t ms, o, h, l, c] -> keyAt(tsS): the key of the last bar closed at tsS, null while unknown
export function regimeKeyer(bars = []) {
  const H = 3600e3, by = new Map(), rng = [];
  for (let i = 0; i < bars.length; i++) {
    if (i < 24) { rng.push(null); continue; }
    let hi = -Infinity, lo = Infinity;
    for (let j = i - 23; j <= i; j++) { hi = Math.max(hi, bars[j][2]); lo = Math.min(lo, bars[j][3]); }
    const c = bars[i][4], r = c > 0 ? (hi - lo) / c : null;
    rng.push(r);
    const prior = rng.slice(Math.max(0, i - REGIME_LIB.vol_d * 24), i).filter((x) => x != null).sort((a, b) => a - b);
    if (prior.length < 48 || r == null || !(bars[i - 24][4] > 0)) continue;
    const med = prior[Math.floor(prior.length / 2)];
    by.set(Math.floor(bars[i][0] / H), `${c >= bars[i - 24][4] ? 'up' : 'dn'}-${r >= med ? 'hi' : 'lo'}`);
  }
  return (tsS) => by.get(Math.floor((tsS * 1000) / H) - 1) ?? null;
}
// trades of no guard with the given regime key (rgk tag, else the keyer at entry)
export function judgeRegimeLib(trades, nowS, key, keyAt = null, g = SCALP_GATE, R = REGIME_LIB) {
  if (!R.on || !key) return { n_ev: 0, avg_bps: null, t: null, span_d: 0, live: false, why: 'rg off', key };
  const l = trades.filter((t) => !t.guard && (t.rgk ?? (keyAt ? keyAt(t.ts_in) : null)) === key);
  const v = judgeScalp(l, nowS, { ...g, min_span_d: R.min_span_d });
  return { n_ev: v.n_ev, avg_bps: v.avg_bps, t: v.t, span_d: v.span_d, live: v.live, why: v.why, key };
}
export function judgeRegimes(trades, nowS, g = SCALP_GATE, rg = null) {
  const a = judgeScalp(trades.filter((t) => !t.guard), nowS, g);
  const slow = trades.filter((t) => guardKind(t) === 'slow');
  const c = judgeScalp(slow, nowS, g);
  const b = judgeScalp(slow, nowS, { ...g, min_span_d: SPAN_B_D });
  const fastT = trades.filter((t) => t.guard && guardKind(t) !== 'slow');
  const f = judgeScalp(fastT, nowS, g);
  const k = judgeScalp(fastT, nowS, { ...g, min_span_d: SPAN_K_D });
  const pick = (v) => ({ n_ev: v.n_ev, avg_bps: v.avg_bps, t: v.t, span_d: v.span_d, live: v.live, why: v.why });
  return { ...a, c: pick(c), b: pick(b), k: pick(k), fast_ev: f.n_ev, fast_avg_bps: f.avg_bps, guard_ev: c.n_ev + f.n_ev, ...(rg ? { rg: judgeRegimeLib(trades, nowS, rg.key, rg.keyAt, g) } : {}) };
}

// one line of the daily brief from the collector's state.json: live cells, the cell closest to the gate, the guarded tally
export function scalpLine(st, g = SCALP_GATE) {
  if (!st?.cells?.length) return null;
  const c = st.cells;
  const live = (st.live || []).length ? c.filter((x) => st.live.includes(x.id)) : c.filter((x) => x.live);
  const gev = c.reduce((a, x) => a + (x.guard_ev || 0), 0);
  const cnt = (k) => c.filter((x) => x[k]?.live && !x.id.startsWith('scalp K ')).length;
  const best = [...c].sort((a, b) => (b.n_ev - a.n_ev) || ((b.avg_bps ?? -1e9) - (a.avg_bps ?? -1e9)))[0];
  const head = live.length ? `단타 실거래 칸 ${live.length}개 (${live.map((x) => x.id.replace(/^scalp /, '')).slice(0, 3).join(', ')})` : '단타 통과 칸 없음';
  const near = best?.n_ev ? ` · 최다 ${best.id.replace(/^scalp /, '')} ${best.n_ev}/${g.n}건 평균 ${best.avg_bps ?? '·'}bp` : '';
  const guard = st.guard?.why ? ` · 가드 ${st.regime === 'slow' ? '7일만 (C 기준 진입)' : '급락 (K 칸만 진입 가능)'}` : '';
  const kc = c.filter((x) => x.id.startsWith('scalp K '));
  const reg = ` · 통과 A ${c.filter((x) => x.live && !x.id.startsWith('scalp K ')).length} C ${cnt('c')} B ${cnt('b')} K ${kc.filter((x) => x.k?.live).length}/${kc.length} · 가드 중 ${gev}건`;
  // daily K forward check (owner 2026-11-21): the K cell closest to the gate, its events and span against n and SPAN_K_D
  const kb = [...kc].sort((a, b) => ((b.k?.n_ev ?? 0) - (a.k?.n_ev ?? 0)) || ((b.k?.avg_bps ?? -1e9) - (a.k?.avg_bps ?? -1e9)))[0];
  const kn = kb?.k?.n_ev ? ` · K 최다 ${kb.id.replace(/^scalp K /, '').replace(/ (long|short)$/, '')} ${kb.k.n_ev}/${g.n}건 ${kb.k.span_d ?? 0}/${SPAN_K_D}일 평균 ${kb.k.avg_bps ?? '·'}bp` : '';
  // exploration live (owner 2026-11-21): on or off, realized profit, closes and wins, the next grown size
  const e = st.explore;
  const sg = (x) => `${(x ?? 0) < 0 ? '−' : '+'}$${Math.abs(x ?? 0).toFixed(2)}`;
  const pf = e?.proof;
  // fc-plan stage 1 item 1: the pick proof gates real explore orders again; without it only the measure mode may send
  const pr = pf ? `선택 규칙 기록 ${pf.n_ev}건${pf.avg_bps != null ? ` ${pf.avg_bps > 0 ? '+' : ''}${pf.avg_bps}bp` : ''}` : '';
  const mm = e?.measure?.on ? ` · 체결 측정 켜짐 $${e.measure.caps?.usd ?? '·'} 하루 ${e.measure.caps?.day_n ?? '·'}건` : '';
  const shadow = e?.on && pf ? (pf.proven ? ` (${pr}, 증명 통과)` : ` (${pr}, 증명 미통과 실주문 멈춤${mm})`) : '';
  const ex = e ? ` · 탐색 ${e.on ? '켜짐' : `꺼짐 (${e.why || ''})`}${shadow} 실현 ${sg(e.pnl?.total_usd)} 오늘 ${sg(e.pnl?.day_usd)} ${e.pnl?.closes ?? 0}건 비용 뒤 이익 ${e.pnl?.wins ?? 0}${e.on && e.next_usd ? ` 다음 $${e.next_usd}` : ''}` : '';
  // Lighter paper (same cells, Lighter book, 2bp cost) and the evolver (owner 2026-11-22)
  const L = st.lighter;
  const lb = L?.best?.n_ev ? ` 최다 ${L.best.id.replace(/^scalp /, '')} ${L.best.n_ev}건 ${L.best.avg_bps ?? '·'}bp` : '';
  const lt = L ? ` · Lighter 페이퍼 ${L.trades_window ?? 0}건 보유 ${L.paper_open ?? 0} 통과 ${(L.live || []).length}${lb}` : '';
  const v = st.evolve;
  const ev = v ? ` · 규칙 진화 ${v.gen}세대 칸 ${v.active} (새 ${v.born} 은퇴 ${v.retired})` : '';
  return `${head} · 페이퍼 누적 ${st.counts?.trades ?? 0}건 보유 ${st.paper_open ?? 0}${near}${reg}${kn}${guard}${ex}${lt}${ev}`;
}
