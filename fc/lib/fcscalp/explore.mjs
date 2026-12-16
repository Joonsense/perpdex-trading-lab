// Bounded exploration live (owner 2026-11-21 "실거래 지금 데이터 기준으로 실거래 바로진입하자 ... 청산도 너가 알아서",
// then chose "상한 둔 탐색 실거래"). An EXCEPTION to the no entry without a gate pass rule, approved by owner with these caps.
// It never touches SCALP_GATE: a gate pass still decides the real promotion, and once any cell passes, exploration stops.
//   pick   the cells whose forward paper in the CURRENT regime is positive net of cost, at least min_ev events, ranked by
//          avg_bps x sqrt(n_ev) (a t like score), top max_cells. Recomputed every minute from the same verdicts.
//   size   usd notional per trade at 1x, at most max_open explore positions at once (one per coin, the book's rule).
//   stop   realized explore loss today <= -day_loss_usd or since armed <= -total_loss_usd -> off (explore.json), stays off
//          until a person turns it back on. Exits: the position's own tp / stop / time plus the DIR_EXEC 300bp stop and trail.
//   grow   (owner 2026-11-21 "익절이 누적되어서 그 돈이 점진적으로 계속 늘어나는것을 원한다") the next trade's notional =
//          usd + realized explore profit since armed (only profit, a loss never shrinks it under usd), at most max_usd.
//          The loss cap counts from the best point: off when realized pnl falls total_loss_usd under its peak (peak starts
//          at 0, so before any profit this is the same -$15 rule), so grown profit is never all given back.
//   proof  (2026-11-22 upgrade round) a picked cell's past paper being positive did not predict its next trades: replaying
//          this pick rule over the 11-21 paper (8 h) gave the picked entries -24bp avg, 40% win in the fast regime (20 events)
//          and -36bp, 13% win in slow (8), worse than all entries. So the pick rule itself has to prove itself forward first:
//          every paper entry that matches a picked cell is tagged pick (the pick twin, whether or not live filled), and live
//          explore orders went out only when the pick twins in the gate window had at least proof_ev events with avg_bps > 0
//          after the 11bp paper cost. 2026-11-22 owner "실주문과 실거래는 계속해서 해야할것같은데": the proof is no longer a gate,
//          it is reported only (state.json explore.proof, the brief). Live explore orders go out under the caps above, and
//          the -24bp replay means losses are the likely outcome, bounded by day_loss_usd and total_loss_usd.
//   exit   (2026-11-22 owner "플러스가 나는것으로 진행 ... 더 합리적인곳으로 ... 승률과 익절이 계속해서") an explore order of a
//          non K cell drops its take profit and carries the TRAIL exit (act 25, give 15): on the 11-21 replay it beat the cell's
//          own tp exit on every non K group at both costs (X2h at 2bp +5.4 vs +3.5, win 81% vs 49%; at 11bp -3.6 vs -5.5).
//          K cells keep their tp and stop and add a breakeven lock after a 100bp peak, owner 2026-11-23 (see K_LOCK).
//          Stop, time and the DIR_EXEC 300bp stop are unchanged.
//   venue  an explore order goes to Lighter first (about 2bp round trip vs 11bp on HL, the only cost where the replay is
//          positive), to HL only when the Lighter quote is stale or Lighter cannot run live. Caps count both books.
import { isCrashCell, isCrashShortCell, events, TRAIL } from './rules.mjs';
import { blendAvg } from './reallearn.mjs';

export const EXPLORE = Object.freeze({
  usd: 12,
  max_open: 2,
  max_cells: 8,         // 2 -> 8 owner 2026-12-15 "소액 트레이딩 진행하면서 매우 다양하고 많은전략들을 체킹" (ek-3)
  min_ev: 5,
  day_loss_usd: 5,
  total_loss_usd: 15,
  max_usd: 40,          // grow ceiling, about half the HL account (agent number 2026-11-21, changing it = owner)
  proof_ev: 20,         // pick twin events needed before a live explore order (agent number 2026-11-22, tightening only)
});

const r2 = (x) => Math.round(x * 100) / 100;

// the stats a cell's entry is judged on in a regime: none -> A (top level), slow -> c, blocked -> fast tally (grid) or k (K)
export function regimeStats(cell, v, regime) {
  if (!v) return null;
  if (isCrashCell(cell.id ?? cell)) return regime === 'blocked' ? { n_ev: v.k?.n_ev ?? 0, avg_bps: v.k?.avg_bps ?? null } : null;
  if (regime === 'none') return { n_ev: v.n_ev ?? 0, avg_bps: v.avg_bps ?? null };
  if (regime === 'slow') return { n_ev: v.c?.n_ev ?? 0, avg_bps: v.c?.avg_bps ?? null };
  return { n_ev: v.fast_ev ?? 0, avg_bps: v.fast_avg_bps ?? null };
}

// real: reallearn state (2026-11-22): a cell in a real cooldown is not picked, and real closes weigh REAL.w paper events
// each in the average the score is built on (paper_avg_bps keeps the paper only figure)
export function pickExplore(cells, verdicts, regime, x = EXPLORE, real = null, now = Date.now()) {
  return cells.map((c) => ({ id: c.id, ...(regimeStats(c, verdicts[c.id], regime) || { n_ev: 0, avg_bps: null }) }))
    .filter((r) => r.n_ev >= x.min_ev && !(real?.cells?.[r.id]?.until > now))
    .map((r) => { const rc = real?.cells?.[r.id]; return rc?.all_n ? { ...r, paper_avg_bps: r.avg_bps, avg_bps: blendAvg(r.avg_bps, r.n_ev, rc), real_n: rc.all_n, real_bps: rc.all_mean_bps } : r; })
    .filter((r) => r.avg_bps > 0)
    .map((r) => ({ ...r, score: r2(r.avg_bps * Math.sqrt(r.n_ev)) }))
    .sort((a, b) => (b.score - a.score) || (b.n_ev - a.n_ev) || (a.id < b.id ? -1 : 1))
    .slice(0, x.max_cells);
}

// does a paper entry match the regime its cell was picked on (the same tag the stats were built from)
export function entryMatches(p, regime) {
  if (isCrashCell(p.cell)) return !!p.guard && p.guard_kind !== 'slow';
  if (regime === 'none') return !p.guard;
  if (regime === 'slow') return p.guard_kind === 'slow';
  return !!p.guard && p.guard_kind !== 'slow';
}

// forward record of the pick rule: closed paper trades tagged pick, merged to events like the gate does
export function pickProof(trades, x = EXPLORE) {
  const ev = events(trades.filter((t) => t.pick));
  const n = ev.length;
  const avg = n ? ev.reduce((s, e) => s + e.bps, 0) / n : null;
  const wins = ev.filter((e) => e.bps > 0).length;
  return { n_ev: n, avg_bps: avg == null ? null : r2(avg), win_pct: n ? Math.round(100 * wins / n) : null, need: x.proof_ev, proven: n >= x.proof_ev && avg > 0 };
}

// pick record per family (owner 2026-11-23 "막는것이 없도록"): K picks and non K picks are proven apart. A non K live order
// whose family is not proven goes in at 1x instead of being skipped (paper 11-21..23: K +40.9bp n26, non K -25.2bp n134).
export function familyProof(trades, x = EXPLORE) {
  return { k: pickProof(trades.filter((t) => isCrashCell(t.cell)), x), nonk: pickProof(trades.filter((t) => !isCrashCell(t.cell)), x) };
}
// owner 2026-11-23 "순이익이 점점 더 자주 커질수있도록": the paper pick record (HL cost, the cell's own exit) is not what a live
// non K order trades (trail exit, 2..5bp venues). Live non K closes 11-21..23: n 42, +7.7bp, last 20 +24.7bp, +$0.55,
// while the paper record said -29bp. So the live record steps the non K cap up: under 20 closes 1x, 20+ 2x, 40+ 3x,
// 60+ 5x, 100+ no family cap (the venue ladder and the stop risk cap decide). avg <= 0 or last 10 < 0 -> back to 1x.
// Every step is still capped by marginLev (venue evidence, 1% equity at the stop, venue room) and the with trend 1x.
export const FAM_LIVE = Object.freeze({ steps: [[20, 2], [40, 3], [60, 5], [100, null]], recent_n: 10 });
// k = true: the K family's live closes. Same rule for K (owner 2026-11-23 continued): live K 11 closes -3.2bp while the paper
// K record is +29bp, so K under 20 live closes gets at most K_NEW_LEV with a positive live average and 1x otherwise, then
// the same steps. 11-23 14:06 K longs went in at 7x on Extended during a crash cluster (four correlated longs at once).
export const K_NEW_LEV = 3;
export function familyLive(rows = [], F = FAM_LIVE, k = false) {
  const c = rows.filter((r) => r?.kind === 'close' && (r.explore || r.measure) && String(r.vid || '').startsWith('scalp ') && isCrashCell(r.vid) === k && Number.isFinite(Number(r.net_bps ?? r.bps)))
    .sort((a, b) => a.at - b.at).map((r) => Number(r.net_bps ?? r.bps));
  const avg = (xs) => (xs.length ? r2(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
  return { n: c.length, avg_bps: avg(c), recent_bps: avg(c.slice(-F.recent_n)) };
}
export function familyLevCap(cell, fam, live = null, F = FAM_LIVE) {
  if (isCrashCell(cell)) {
    if (isCrashShortCell(cell)) return 1;                     // ks-1: a K short stays 1x, the K long record never lifts it
    if (!live) return null;                                   // no K live record passed: picked leverage (old callers)
    if (!fam?.k?.proven || !(live.avg_bps > 0) || (live.recent_bps != null && live.recent_bps < 0)) return 1;
    // 2026-11-24 fix: the K cap never steps down while the record holds. The steps start at 2x for 20 closes, so K went
    // 3x (19 closes) -> 2x (20..39 closes) on a winning record (live K 19 closes +80bp, last 10 +157bp). Now max(3x, step).
    let cap = K_NEW_LEV;
    for (const [n, c] of F.steps) if (live.n >= n) cap = c == null ? null : Math.max(K_NEW_LEV, c);
    return cap;
  }
  if (fam?.nonk?.proven) return null;
  if (!live || !(live.avg_bps > 0) || (live.recent_bps != null && live.recent_bps < 0)) return 1;
  let cap = 1;
  for (const [n, c] of F.steps) if (live.n >= n) cap = c;
  return cap;
}

// realized explore pnl from the dir ledger close rows tagged explore
export function explorePnl(rows, { now = Date.now(), since = 0 } = {}) {
  const day = new Date(now).toISOString().slice(0, 10);
  let dayUsd = 0, totUsd = 0, n = 0, wins = 0, peak = 0;
  const sel = rows.filter((r) => r.kind === 'close' && r.explore && !r.measure && r.at >= since).sort((a, b) => a.at - b.at);
  for (const r of sel) {
    totUsd += r.pnl_usd || 0; n++; if ((r.pnl_usd || 0) > 0) wins++;
    peak = Math.max(peak, totUsd);
    if (new Date(r.at).toISOString().slice(0, 10) === day) dayUsd += r.pnl_usd || 0;
  }
  return { day_usd: r2(dayUsd), total_usd: r2(totUsd), peak_usd: r2(peak), closes: n, wins };
}

// next explore state: off stays off; a cap hit turns it off with the reason
export function exploreGate(state, pnl, x = EXPLORE) {
  if (!state?.on) return { ...state, on: false };
  if (pnl.day_usd <= -x.day_loss_usd) return { ...state, on: false, off_at: Date.now(), why: `day loss $${pnl.day_usd} <= -$${x.day_loss_usd}` };
  const peak = Math.max(0, pnl.peak_usd ?? 0);
  if (pnl.total_usd <= peak - x.total_loss_usd) return { ...state, on: false, off_at: Date.now(), why: `total $${pnl.total_usd} <= peak $${peak} - $${x.total_loss_usd}` };
  return state;
}

// next explore notional: base + realized profit, never under base, at most max_usd
export const exploreUsd = (pnl, x = EXPLORE) => r2(Math.min(x.max_usd, x.usd + Math.max(0, pnl?.total_usd ?? 0)));

// DIR_EXEC limits for an explore order: a fixed notional (grown by exploreUsd when given)
// lev_x: how far past venue equity the order may go (margin mode, owner 2026-11-23); dirSize refuses past lev_x x equity
export const exploreLim = (lim, x = EXPLORE, usd = x.usd, lev_x = 1) => ({ ...lim, frac: 0, min_usd: usd, max_usd: usd, ...(lev_x > 1 ? { lev_x } : {}) });

// trail per venue (2026-11-22 owner "수수료도 감안하고 적용한 실제"): a trail exit closes at least act - give in gross profit.
// With TRAIL 25 / 15 that is 10bp, under the HL round trip (2 x 4.5 taker + 2 x 1 slip = 11bp), so an HL "trail win" lost
// money after fees (live 11-20..22: HL 12 trips -$0.13, Lighter 8 trips +$0.01). So act rises until act - give clears the
// venue's round trip cost by TRAIL_MARGIN_BPS: Lighter 7.6 / Extended 7 keep 25, HL 11 -> 28, Binance 12 -> 29, Bybit 13 -> 30.
// give is unchanged (a wider give hands back more). Tightening only: a trail still needs a bigger move before it locks.
export const TRAIL_MARGIN_BPS = 2;
export const trailActFor = (cost) => (cost > 0 ? Math.max(TRAIL.act_bps, Math.ceil(TRAIL.give_bps + cost + TRAIL_MARGIN_BPS)) : TRAIL.act_bps);

// explore exit v2 (2026-11-22 owner "손절의 폭을 줄이면 괜찮은가 ... 성적 나쁜원인을 모두 다 해결"): the 25/15 trail handed back
// big peaks (live HYPE peak 122 -> -8.7, LIT 181 -> -41.7) and a stop alone barely moves the result. Replay of every paper
// trade on the 10 s bars (adverse side first, calibrated to the actual mean within 0.23bp; HL 14.7k trades 11-21..22,
// Lighter 4.1k), net bp per trade, all / first half / second half:
//   current trail (HL 28/15, Lighter 25/15)       HL -12.46 / -9.22 / -15.70   Lighter -11.30 / -16.02 / -6.63
//   stop x0.7 only                                HL -11.88                    Lighter -11.03
//   fixed stop cap 50 / 80                        HL -13.67 / -13.72 (worse)
//   give 8, act max(15, 8 + cost + 2), stop x0.7  HL -11.09 / -8.99 / -13.18   Lighter -7.40 / -9.77 / -5.04
//   same plus a stop floor 10 / 20 / 30bp         each floor worse on both venues (HL -11.16 / -11.27 / -11.50)
// So a tighter stop is only a small gain on its own; with a give of 8 (lock earlier, hand back less) it is better in both
// halves on both venues (HL +1.4bp, Lighter +3.9bp per trade). act - give still clears the venue round trip by 2bp:
// HL 21, Lighter 18, Extended 17, Binance 22, Bybit 23. Still negative on average: the edge lives in the cells the pick
// chooses, this only cuts the loss per trade. Only non K cells without their own trail; tightening only.
// 2026-11-24 (owner "익절에 초점 ... 익절과 승률의 여유로운 합리적인 조합"): the give 8 trail won often but small (live E since
// 11-21: 45 trail wins avg +21.5bp vs 7 stops avg -137.9bp, payoff about 0.27) and cut the big runs. Replay of the 611
// paper long trades of the live E cells (L3/L6 z3/z4 X2h/X4h) on the 10 s bars, adverse side first, split at 11-23 16:37,
// mean net bp per trade all / first half / second half, win, avg win, avg loss:
//   cost 8: now (act 18 give 8)            5.2 / 11.7 / -0.4   win 88%  +21 / -112
//           act 50 give max(8, 0.3 x peak) 26.2 / 48.8 /  6.6   win 79%  +61 / -106
//           act 40 give 20 (fixed)         18.2 / 32.1 /  6.1   win 81%  +47 / -105
//           hold to time, no trail          6.4 / 82.1 / -59.2  win 42%  +236 / -163
//   cost 3: now 9.0 / 16.0 / 2.9 win 89%   act 50 give 0.3 x peak 31.2 / 53.8 / 11.6 win 79%
// The proportional give beats now in both halves at both costs and keeps about 4 of 5 trades winning while a winner keeps
// 70% of its peak. Stop x1.0 was higher on the mean but lower in the second half, so the stop stays x0.7.
// Revert: { act_min: 15, give_bps: 8, give_frac: 0, sl_k: 0.7 }.
// 2026-11-30 tw-1 (owner "A로 진행해 ... 순차적으로 모두 다"): scripts/fcscalp/trailtwin.mjs replays the live exit and its
// variants on the 18,676 HL paper trades (11-21..30) of the E cells that traded live, delta vs act 50 / 0.3 per trade,
// all / first half / second half, cost 3 and 8 alike:
//   tight give 0.2 x peak        +0.27 / +0.19 / +0.35  win 62% (same)
//   long act 80 give 0.4 x peak  +0.31 / +0.20 / +0.41  win 54% (from 62%)   <- picked, best delta, both halves
//   stop x0.5                    -0.02 / -0.09 / +0.05   stop x1.0  -0.69 / -0.33 / -1.06
// Small gain (mean at cost 8 -3.68 -> -3.38bp): the stop is still where E loses (live 11-24..30: 26 stops -$26.31 vs
// 29 trail wins +$6.12), and neither a tighter nor a wider stop helped. Revert: act_min 50, give_frac 0.3.
export const EXPLORE_TRAIL = Object.freeze({ act_min: 80, give_bps: 8, give_frac: 0.4, sl_k: 0.7 });
// unknown cost (no venue given) keeps TRAIL.act_bps, the conservative old act
export const exploreTrailAct = (cost, x = EXPLORE_TRAIL) => (cost > 0 ? Math.max(x.act_min, Math.ceil(x.give_bps + cost + TRAIL_MARGIN_BPS)) : Math.max(x.act_min, TRAIL.act_bps));

// K exit (owner 2026-11-23 "K칸 되돌림 익절 추가해서 반영", then "본전 잠금으로 바꿔서 적용"): K cells keep their tp and stop and add
// a breakeven lock: once the move has peaked at be_act (100bp) in profit, the position closes if it falls back to the
// venue round trip cost + TRAIL_MARGIN_BPS (net about +2bp) instead of riding back into a loss. Replay of 3,971 paper K
// trades on the 10 s bars, mean net bp per trade at cost 3 / 11:
//   hold (no lock) +16.60 / +8.60   tp + lock after peak 100 +13.09 / +4.55   tp + trail act150 give60 +13.00 / +5.00
//   tp + trail act120 give60 +10.69 / +2.69 (the first version, 52941124)   act60 give30 +5.07 / -2.93
// Every variant is below hold; the lock is the cheapest at cost 3 (about -3.5bp per trade on the replay).
// Revert: K_LOCK.on = false.
// 2026-11-24 (owner "그렇게 하도록하고 ... 전체평균과 승률 합리적으로"): the lock is off and K cells ride a proportional trail
// with no tp. Replay of 6,410 paper K trades (both sides) on the 10 s bars, split at 11-22 14:45, mean net bp per trade
// all / first half / second half, win, avg win / avg loss:
//   cost 3: lock 100 (was live)           9.5 / 19.4 / -0.4   win 55%  +78 / -75
//           hold (tp + stop, no lock)     6.8 / 23.8 / -10.1  win 51%  +100 / -90
//           no tp, trail act 150 give max(8, 0.4 x peak)  15.4 / 17.2 / 13.5  win 51%  +101 / -74
//           no tp, trail act 100 give max(8, 0.4 x peak)  12.4 / 13.2 / 11.5  win 53%  +87 / -73
//           tp kept + trail act 150 give 0.3 x peak       10.1 / 18.6 / 1.6
//   cost 8: no tp act 150 give 0.4 x peak 10.4 / 12.2 / 8.5 (the lock was 4.5 at cost 11 on the 11-23 replay)
// With more data (6.4k trades vs 4k on 11-23) hold no longer beats the lock; the tp itself cut the big runs. Dropping the
// tp and trailing from a 150bp peak is the only variant positive in both halves by a wide margin at both costs.
// Revert: K_TRAIL.on = false, K_LOCK.on = true.
export const K_LOCK = Object.freeze({ on: false, act_bps: 100 });
// 2026-11-30 tw-1: 4,601 HL paper trades of the K cells that traded live, delta vs give 0.4 x peak per trade, all / first
// half / second half, cost 3 and 8 alike: give 0.3 x peak +0.34 / +0.48 / +0.20 (picked, both halves); act 200 give 0.5
// +0.62 / -0.58 / +1.82 (fails the first half). Revert: give_frac 0.4.
export const K_TRAIL = Object.freeze({ on: true, act_bps: 150, give_bps: 8, give_frac: 0.3 });
// kt-1 (owner 2026-12-16 "K손절축소 ㅇㅇ 진행"): q65 on 69 big move days (Binance second tape, 2023-02 to 2026-11) put the K
// long hold family negative on every cell; per cell average at stop 60 / 100 / 250bp, hold -7.6 / -10.4 / -17.9bp,
// trail act 40 give 20 -1.8 / -1.5 / -5.5bp, be -4.8 / -6.0 / -12.8, tp 40 -11.2 / -11.8 / -15.8. The live K long
// losses since the 12-15 epoch came from stops near -250bp. So the cell below gets stop min(own, 100bp), no tp, and a
// fixed trail act 40 give 20 (no frac), on every route (measure, bet, proven), after the stop adapt k (which may widen).
// Tightening only: a stop already under 100 stays. Revert: K_TIGHT.on = false.
export const K_TIGHT = Object.freeze({ on: true, version: 'kt-1', cells: Object.freeze(['scalp K rev L6 z4 X4h long']), sl_bps: 100, trail_act: 40, trail_give: 20 });
export function kTight(p, K = K_TIGHT) {
  if (!K.on || !p || !K.cells.includes(p.cell)) return p;
  const sl = Number.isFinite(p.sl_bps) ? Math.min(p.sl_bps, K.sl_bps) : K.sl_bps;
  return { ...p, sl_bps: sl, tp_bps: null, trail_act: K.trail_act, trail_give: K.trail_give, trail_frac: 0, be_act: null, be_bps: null, k_tight: K.version };
}
// cf-1 (owner 2026-12-16 "진행해라 ... 지금 잔액을 보유하고있는 거래소기준들로 모두 다"): among the funded venues that passed every
// filter, the measured round trip cost (scalp/cost_measured.json, applied to x.cost) is the first sort key: Lighter 6.9,
// Extended 9.7, ... HL 20.1bp. Venues within band_bps of each other keep the earlier order (stage, live record, leverage).
// No venue is dropped. Revert: COST_FIRST.on = false (leverage first again).
export const COST_FIRST = Object.freeze({ on: true, version: 'cf-1', band_bps: 2 });
export function costFirstOrder(route, costOf, C = COST_FIRST) {
  if (!C.on || !Array.isArray(route) || route.length < 2) return route;
  const key = (x) => { const c = costOf(x); return Number.isFinite(c) ? Math.floor(c / C.band_bps) : 1e9; };
  return route.map((x, i) => ({ x, i, k: key(x) })).sort((a, b) => a.k - b.k || a.i - b.i).map((r) => r.x);
}
export const kLockBps = (cost) => Math.ceil((cost > 0 ? cost : 0) + TRAIL_MARGIN_BPS);

// the exit an explore order carries: non K cells without their own trail -> no tp, EXPLORE_TRAIL (act scaled to the venue's
// round trip cost) and the stop x sl_k; own trail cells keep their trail with act raised for cost; K cells keep tp and stop
// and ride K_TRAIL (no tp)
export function exploreExit(p, cost = null) {
  if (isCrashCell(p.cell)) {
    if (p.be_act > 0 || p.trail_act > 0) return p;
    if (K_TRAIL.on) return { ...p, tp_bps: null, trail_act: K_TRAIL.act_bps, trail_give: K_TRAIL.give_bps, trail_frac: K_TRAIL.give_frac, explore_exit: 'k_trail' };
    if (!K_LOCK.on) return p;
    return { ...p, be_act: K_LOCK.act_bps, be_bps: kLockBps(cost), explore_exit: 'k_lock' };
  }
  if (p.trail_act > 0) return trailActFor(cost) > p.trail_act ? { ...p, trail_act: trailActFor(cost) } : p;   // own trail, raised for cost
  const sl = Number.isFinite(p.sl_bps) ? Math.round(p.sl_bps * EXPLORE_TRAIL.sl_k * 100) / 100 : p.sl_bps;
  return { ...p, tp_bps: null, sl_bps: sl, trail_act: exploreTrailAct(cost), trail_give: EXPLORE_TRAIL.give_bps, ...(EXPLORE_TRAIL.give_frac > 0 ? { trail_frac: EXPLORE_TRAIL.give_frac } : {}), explore_exit: 'trail' };
}

// real side gate. 2026-11-22 (f5be1f65) a real short needed BTC's last hour down, from an HL replay (-13.1bp vs -22.7).
// owner 2026-11-23 "롱만 진입하는데 이게 맞는것인지 파악판별하고 진행": the forward paper book says the opposite. Paper
// trades of the last 24h by side x BTC 1h (close vs close 60 min earlier), K cells out, all six venues:
//   short with BTC 1h down -41 to -48bp (win 17-26%), short with BTC 1h up -6 to -28bp
//   long with BTC 1h up -1 to -37bp, long with BTC 1h down +14 to -11bp
// and per cell (30+ trades each way) trading against BTC's hour wins in 37/44 long cells and 27/35 short cells.
// So the gate is counter trend for both sides: no real order in BTC's 1h direction. 0 (unknown) passes.
// K cells (crash grid) are exempt. Paper signals are unchanged, so the evidence keeps coming.
export function realSideOk(p, btc1h) {
  if (isCrashCell(p.cell) || !btc1h || p.side !== btc1h) return null;
  return `방향 문턱: BTC 1시간 ${btc1h === 1 ? '상승' : '하락'}과 같은 쪽 ${p.side === 1 ? '롱' : '숏'}이라 실거래 안 함 (역추세만)`;
}

// owner 2026-11-24 "손실대비 수익 ... 전략적으로 파악해서 해결": a non K short goes live only during the fast crash guard
// (regime 'blocked'). Elsewhere it stays paper. Evidence at 2026-11-24: live shorts 29 closes -$1.33 (E -27bp, mom -25bp,
// rev -64bp) vs live longs +$4.01; paper 7 days non K shorts outside the guard -30.3bp win 27% (6,959, both halves
// negative -14.7 / -45.8), E shorts -62.6bp (1,725), while E shorts during the fast guard +21.9bp (655). Measure and
// explore picks obey it too (they skip the BTC 1h gate). Revert: SHORT_GATE.on false.
// owner 2026-11-24 evening (sg-2): the guard exception goes too. Paper 7 days during the fast guard, Lighter cost: E shorts
// -18.7bp (1,463), mom -20.9bp, rev -6.2bp; per day E shorts 11-22 -53.5, 11-23 +83.4, 11-24 -132.7, and inside one guard
// shorts and longs mirror each other (bounce or no bounce), with no split by BTC 1h at entry (11-23 +57, 11-24 -109).
// Live 3 days: non K shorts 30 closes -22.1bp -$1.35 (t -1.37) vs longs 80 closes +30.1bp +$3.93 win 73% (t 2.34).
// So a non K short stays paper in every regime. Revert: guard true (sg-1 rule) or on false (no gate).
export const SHORT_GATE = Object.freeze({ on: true, guard: false, version: 'sg-2' });
// Venue quote sanity (qg-1, 2026-11-24): a venue top of book whose mid is more than dev_bps away from the fresh HL mid of the
// same coin is not a price we can trade at. Evidence (paper exits vs HL 10 s bars, 11-22..11-24): Lighter, Extended, Binance
// never past 150bp (max bucket 50..150, 13..60 trades); Ondo 753 of 2,998 exits past 150bp (XMR, XRP, ENA, LIT, NEAR, PUMP;
// XMR printed 448..548 while HL sat at 494..499), those trades averaged −715bp and made the whole Ondo paper −193bp;
// Pacifica kPEPE and VVV 106 exits at −2,521bp; Bybit ACE 695 (a 2..4% basis). Such a quote is dropped (no paper fill, no
// live stop on it) and that venue x coin leaves the live route for hold_ms. Tightening only, revert = on:false.
export const QUOTE_GUARD = Object.freeze({ on: true, dev_bps: 150, ref_age_ms: 5_000, hold_ms: 24 * 3600_000, version: 'qg-1' });
export function quoteDevBps(bid, ask, ref, now, G = QUOTE_GUARD) {
  if (!G.on || !(bid > 0) || !(ask > 0) || !ref || !(ref.bid > 0) || !(ref.ask > 0) || now - ref.t > G.ref_age_ms) return null;
  const m = (bid + ask) / 2, r = (ref.bid + ref.ask) / 2;
  return Math.abs(m / r - 1) * 1e4;
}
export function quoteBad(bid, ask, ref, now, G = QUOTE_GUARD) {
  if (G.on && bid > 0 && ask > 0 && ask < bid) return 'crossed book';
  const d = quoteDevBps(bid, ask, ref, now, G);
  return d != null && d > G.dev_bps ? `mid ${Math.round(d)}bp off HL` : null;
}
export function quoteHeld(badAt, now, G = QUOTE_GUARD) {
  return G.on && badAt != null && now - badAt < G.hold_ms;
}
// Venue x coin book penalty (vp-1, owner 2026-11-25 "ondo는 다 마이너스인 이유"): the same paper signal (cell, coin, entry
// second) closes on every venue's own book, so gross(venue) - gross(Lighter) on matched trades is that book's cost on that
// coin. Ondo since the 11-24 12:53Z restart, 3,737 matched trades: gross -68.7bp vs Lighter -3.0bp; per coin 3 days ENA
// -214.5, XMR -219.2, XRP -169.7, PUMP -151.1, LIT -95.9, NEAR -65.4, ZEC -26.5 (wide entry 10..22bp off HL plus jumpy
// quotes that hit the stop where Lighter times out), BTC -5.8, ETH -6.6, HYPE -9.6. Extended, Bybit, Pacifica, Binance
// have no coin past -15bp. A venue x coin with at least min_n matched trades in the paper window and a mean below
// pen_bps leaves the live route (paper goes on, so it comes back when the book improves). Tightening only, revert on:false.
export const BOOK_PENALTY = Object.freeze({ on: true, ref: 'lighter', min_n: 30, pen_bps: -15, window_d: 3, version: 'vp-1' });
export function bookPenalty(rows = [], refRows = [], nowS = Date.now() / 1000, G = BOOK_PENALTY) {
  const from = nowS - G.window_d * 86400, ref = new Map();
  for (const r of refRows) if (r.ts_out >= from) ref.set(`${r.cell}|${r.coin}|${r.ts_in}`, Number(r.gross_bps));
  const acc = {};
  for (const r of rows) {
    if (!(r.ts_out >= from)) continue;
    const g = ref.get(`${r.cell}|${r.coin}|${r.ts_in}`), b = Number(r.gross_bps);
    if (!Number.isFinite(g) || !Number.isFinite(b)) continue;
    const a = acc[r.coin] ??= { n: 0, sum: 0 }; a.n++; a.sum += b - g;
  }
  const out = {};
  for (const [c, a] of Object.entries(acc)) out[c] = { n: a.n, pen_bps: Math.round(a.sum / a.n * 10) / 10 };
  return out;
}
export function bookPenaltyStop(pen, venue, coin, G = BOOK_PENALTY) {
  if (!G.on || venue === G.ref || venue === 'hyperliquid') return null;
  const p = pen?.[coin];
  if (!p || p.n < G.min_n || !(p.pen_bps < G.pen_bps)) return null;
  return `${venue} ${coin} book ${p.pen_bps}bp vs ${G.ref} on ${p.n} matched paper trades, paper only`;
}
// Entry gap gate (eg-1, same day): the executable entry (ask for a long, bid for a short) more than max_bps worse than the
// fresh HL mid. Paper 11-22..11-25 by entry gap bucket, gross: Ondo <3bp -31.2, 6..10 -89.1, 10..15 -199.1; Pacifica <3
// -8.8, 6..10 -40.7, 10..15 -94.7; Bybit 6..10 -13.7, 10..15 -93.5; Lighter 6..10 -72.4 (67); Extended 6..10 -33.0 (26),
// while every venue's 3..6 bucket stays within a few bp of its <3 bucket (Bybit +28.9). Tightening only, revert on:false.
export const ENTRY_GAP = Object.freeze({ on: true, max_bps: 6, ref_age_ms: 5_000, version: 'eg-1' });
export function entryGapBps(side, q, ref, now, G = ENTRY_GAP) {
  if (!q || !(q.bid > 0) || !(q.ask > 0) || !ref || !(ref.bid > 0) || !(ref.ask > 0) || now - ref.t > G.ref_age_ms) return null;
  const m = (ref.bid + ref.ask) / 2;
  return side > 0 ? (q.ask / m - 1) * 1e4 : (1 - q.bid / m) * 1e4;
}
export function entryGapStop(side, q, ref, now, G = ENTRY_GAP) {
  if (!G.on) return null;
  const d = entryGapBps(side, q, ref, now, G);
  return d != null && d > G.max_bps ? `entry ${Math.round(d * 10) / 10}bp worse than HL mid (max ${G.max_bps})` : null;
}
export function shortRegimeOk(p, regime, G = SHORT_GATE) {
  if (!G.on || !p || p.side !== -1 || isCrashCell(p.cell)) return null;
  if (G.guard && regime === 'blocked') return null;
  return G.guard ? '숏은 BTC 급락 가드 중에만 실거래 (그 밖 숏은 실거래·페이퍼 모두 손실, 페이퍼만)'
    : '숏은 실거래 안 함 (가드 안팎 모두 실거래·페이퍼 손실, 페이퍼만)';
}

// K (crash grid) long while BTC's last hour is up goes in at 1x, never skipped (owner 2026-11-23 "승률도 함께 오르면서").
// Paper K trades 11-21..23, all six venues, BTC 1h close vs 60 min earlier at entry: BTC down +10.9bp win 52% (8,626),
// BTC up -9.5bp win 44% (10,758). Down beats up in both halves (+12.3/+9.9 vs +2.0/-24.9), on 5 of 6 venues (Lighter the
// exception) and per distinct coin minute (+4.0 vs -7.0). Live K: BTC down 15 closes +99bp, BTC up 3 closes -54.7bp.
// The dip buy pays when the whole market is falling, not when one coin drops while BTC rises.
export function kSideSize(p, btc1h) {
  if (!isCrashCell(p.cell) || p.side !== 1 || btc1h !== 1) return null;
  return 'K long with BTC 1h up 1x';
}

// HL in the explore route (2026-11-22 owner "승리할수있는것은 계속 진행"): live 11-20..22 HL 12 trips -$0.13 vs Lighter 8
// +$0.01, and the 11-21 replay at HL's 11bp round trip is negative on every group but the crash grid K. So a non K explore
// order never falls back to HL; it waits for a fresh quote on a cheaper venue. K cells keep HL in its cost place.
export const exploreHlOk = (cell) => isCrashCell(cell?.id ?? cell);

// explore positions open across books, and whether one more may open (no gate scalp position, under max_open).
// A fill measurement position counts as an explore position here (same capped slot, never a gate position).
export function exploreRoom(books, x = EXPLORE) {
  const sc = books.flatMap((b) => Object.values(b?.open || {}).filter((o) => o.fam === 'scalp' && !o.bet));   // bt-1 bet positions keep their own room
  return !sc.some((o) => !o.explore && !o.measure) && sc.length < x.max_open;
}

// owner 2026-11-23 "몇시간동안 아무것도 없었는데": two 4h measurement positions on one venue (Pacifica) filled the global
// max_open 2, so every other venue was skipped for hours without a log line. The measurement mode rotates venues, so its
// room is per venue: venue_open (default 1) measurement positions on that venue's own book, still no gate scalp open
// anywhere. The daily open count (day_n) and the daily loss stop stay the overall limits.
// slots: this venue's own slot count from ladderPlan (venueSlots); without it the base venue_open
export function measureRoom(books, venueBook, caps = {}, slots = null) {
  const sc = books.flatMap((b) => Object.values(b?.open || {}).filter((o) => o.fam === 'scalp' && !o.bet));   // bt-1 bet positions keep their own room
  if (sc.some((o) => !o.explore && !o.measure)) return false;
  const n = Object.values(venueBook?.open || {}).filter((o) => o.fam === 'scalp' && !o.bet).length;
  return n < (Number(slots) > 0 ? Number(slots) : Number(caps?.venue_open) > 0 ? Number(caps.venue_open) : 1);
}
// owner 2026-11-23 "잘되는 Extended 쪽으로 더 보내기": a venue whose own real closes prove it (n >= min_n, net avg > 0, no
// step down) gets extra more measurement slots than venue_open. The size per trade is unchanged (marginLev still divides
// the venue room by venue_open), so on a proven venue all slots together may reach (venue_open + extra) / venue_open x
// venue_x x venue equity (3x -> 4.5x); the daily loss stop stays the overall limit. Dividing by 3 instead would cut every
// trade (Lighter $140 -> $80) and earn less whenever the slots are not full. Revert: extra 0.
export const EVIDENCE_SLOT = Object.freeze({ extra: 1, min_n: 10 });
export function venueSlots(caps = {}, st = {}, down = null, E = EVIDENCE_SLOT) {
  const base = Number(caps?.venue_open) > 0 ? Number(caps.venue_open) : 1;
  const proven = (Number(st.n) || 0) >= E.min_n && st.avg_bps != null && st.avg_bps > 0 && !down;
  return base + (proven ? E.extra : 0);
}

// ── proof gate and fill measurement mode (fc-plan stage 1 item 1, 2026-11-22) ─────────────────────────────────
// An explore cell sends a real order only after its pick proof passes (pickProof proven: n >= proof_ev and avg > 0).
// What only a real order can teach (venue fee, slippage, fill delay) goes through a separate measurement mode:
// fixed small size, a daily count cap, its pnl never feeds promotion (explorePnl growth, reallearn blocks/picks).
// MEASURE_PROPOSED holds proposed numbers only. The mode stays off until owner approves (scalp/measure.json on: true).
export const MEASURE_PROPOSED = Object.freeze({
  usd: 11,              // proposed: the smallest size every live venue fills (HL min $10, DIR_EXEC min_usd 11)
  day_n: 4,             // proposed: 4 opens a day, about 28 a week, enough for a per venue cost table in 2 weeks
  day_loss_usd: 2,      // proposed: worst day about 4 x $11 x 45bp
  proposed: true,
});
export const measureCaps = (m) => ({ ...MEASURE_PROPOSED, ...(m?.caps || {}) });

// today's measurement opens and realized usd from ledger rows tagged measure
export function measureDay(rows, now = Date.now()) {
  const day = new Date(now).toISOString().slice(0, 10);
  const today = rows.filter((r) => r.measure && new Date(r.at).toISOString().slice(0, 10) === day);
  return { opens: today.filter((r) => r.kind === 'open').length, usd: r2(today.filter((r) => r.kind === 'close').reduce((s, r) => s + (r.pnl_usd || 0), 0)) };
}

// which real order kind an explore entry may send: 'explore' (proof passed), 'measure' (mode approved, under caps), or none
// exploreOn (fc-plan 04, owner 2026-11-22): explore.json on:false turns off the explore kind only; the measure mode has
// its own switch (scalp/measure.json) and its own orders.json family (scalp_measure)
export function exploreLiveKind({ proof, measure = null, rows = [], now = Date.now(), exploreOn = true }) {
  if (proof?.proven && exploreOn) return { kind: 'explore', why: null };
  const pw = `proof not passed (${proof?.n_ev ?? 0}/${proof?.need ?? EXPLORE.proof_ev} ev, avg ${proof?.avg_bps ?? '-'}bp)`;
  if (!measure?.on) return { kind: null, why: pw };
  const c = measureCaps(measure), d = measureDay(rows, now);
  // owner 2026-11-23 "하루 4건 제한도 ... 한도횟수없이": day_n 0 or null = no daily count cap; the daily loss stop stays
  if (Number(c.day_n) > 0 && d.opens >= c.day_n) return { kind: null, why: `${pw}; measure day cap ${d.opens}/${c.day_n}` };
  if (d.usd <= -c.day_loss_usd) return { kind: null, why: `${pw}; measure day loss $${d.usd}` };
  return { kind: 'measure', why: pw };
}

// owner 2026-11-22 "각각 보유금액에 따라서 ... 보유금액이 올라가면 점진적으로": the measurement size follows each venue's
// own equity. usd = clamp(frac x equity, floor, max_usd), whole dollars. floor = caps.usd (the approved $22) or the
// venue minimum x 1.1, whichever is higher. A venue whose floor is above max_share of its equity is skipped (too thin
// for the size). Unknown equity keeps the floor (the size before this change). Equity down = size down by itself.
export const MEASURE_SIZE = Object.freeze({ frac: 0.25, max_usd: 100, max_share: 0.6 });
export function measureUsdFor(caps, equity, venueMin = 0) {
  const c = { ...MEASURE_SIZE, ...(caps || {}) };
  const floor = Math.max(Number(c.usd) || MEASURE_PROPOSED.usd, Math.ceil((Number(venueMin) || 0) * 1.1));
  const eq = Number(equity);
  if (equity == null || !Number.isFinite(eq)) return { usd: floor, why: 'equity unknown, floor' };
  if (floor > c.max_share * eq) return { usd: null, why: `floor $${floor} > ${c.max_share} x equity $${r2(eq)}` };
  return { usd: Math.floor(Math.min(c.max_usd, Math.max(floor, c.frac * eq))), why: null };
}

// fc-plan 04 (owner 2026-11-22 승인 7): the measurement mode rotates venues so each one reaches MEASURE_TARGET real
// round trips. Fewest measured closes first; a venue at the target drops out of the measurement route.
export const MEASURE_TARGET = 20;
// owner 2026-11-23 ladder: a venue on stage 1 or above (stages = { venue: stage }) stays in the route past the target and
// goes first (higher stage first, then cheaper); the rest keep the fewest measured closes first rotation.
// owner 2026-11-24 "진행" (directions 2 and 4): perf = { venue: net bps } from venuePerf below. Given, the stage 0 venues go
// best live record first (a venue with no record counts as 0, between winners and losers), fewest measured closes only
// breaks ties. Order only: nothing is dropped, so a venue with a poor record still gets a signal when the better ones
// have no quote or no room.
export function measureVenueOrder(venues, rows = [], target = MEASURE_TARGET, stages = {}, perf = null) {
  const n = {};
  for (const r of rows) if (r.kind === 'close') { const v = r.venue || 'hyperliquid'; n[v] = (n[v] || 0) + 1; }
  const sg = (x) => Number(stages?.[x.v]) || 0;
  const pf = (x) => { const b = Number(perf?.[x.v]); return Number.isFinite(b) ? b : 0; };
  return venues.filter((x) => sg(x) > 0 || (n[x.v] || 0) < target)
    .map((x, i) => ({ x, i, n: n[x.v] || 0, s: sg(x), p: pf(x) }))
    .sort((a, b) => b.s - a.s || (a.s > 0 ? a.i - b.i : (perf ? b.p - a.p : 0) || a.n - b.n || a.i - b.i)).map((r) => r.x);
}

// Family of a cell for the per venue record: K (crash), E, or the cell's second word (mom, rev ...).
export const cellFamily = (cell = '') => (/ K /.test(cell) ? 'K' : / E /.test(cell) ? 'E' : String(cell).split(' ')[1] || '');
// Live net bps per venue for this cell's family (direction 4: E on HL -73.8bp n6, on Pacifica -30.5bp n8 while the
// fees were alike, 9.1..9.5bp vs 7.5..10.3bp elsewhere, so the order follows the family's own record, not the fee).
// The family record counts once it has minN closes on that venue (reallearn REAL.pair_n, the same count a cell x venue
// rest uses); before that the venue's all closes mean (reallearn venues[v].all_mean_bps); else no entry.
// owner 2026-11-24 "전체적인 거 파악해서 그것이 달성될수있도록 전략을 진행": a venue x side with an established losing live
// record leaves the real route (paper goes on). Live 11-20..11-24: hyperliquid short n11 -72.1bp (win 3 of 11), pacifica
// long n7 -39.6bp, every other venue x side positive. Replay over the 109 live closes: cumulative n>=5 & mean<0 blocks 8
// closes, +$0.83; a rolling last N window made it worse (N3..5 -$0.77..-$0.99), so the record is cumulative over
// days days (it ages out, so a venue gets measured again). Tightens only.
export const SIDE_STOP = Object.freeze({ n: 5, mean_bps: 0, days: 7 });
export function venueSideStop(rows = [], venue, side, now = Date.now(), x = SIDE_STOP) {
  let n = 0, sum = 0;
  for (const r of rows) {
    if (r?.kind !== 'close' || r.mode === 'dry' || !r.vid || (r.venue || 'hyperliquid') !== venue) continue;
    if (Math.sign(Number(r.side)) !== Math.sign(side) || !((r.at ?? 0) >= now - x.days * 86400e3)) continue;
    const b = Number(r.net_bps ?? r.bps); if (!Number.isFinite(b)) continue;
    n++; sum += b;
  }
  if (n < x.n || sum / n >= x.mean_bps) return null;
  return `${venue} ${side > 0 ? 'long' : 'short'} live ${n} closes ${Math.round(sum / n * 10) / 10}bp in ${x.days}d, paper only`;
}
// sp-pool (owner 2026-11-27 "과거 거래내역 ... 파악분석분별하고 ... 전략적으로 개선"): SIDE_STOP needs n closes on one venue,
// so losing shorts spread thin over several venues never reached it. Live 11-22..11-27 shorts off Lighter: n15 -51bp
// (HL n4 -138bp, Pacifica n4 -58bp, Bybit n2 -46bp), Lighter shorts n8 about flat; the paper seeds of every short off
// Lighter are negative too (FORWARD_STOP seed). Now a short on a venue with fewer than n own closes is judged by the
// pooled short record of all such venues: n closes averaging below mean_bps in days days = paper only. Replay over the
// 150 live closes: blocks 9, -52.2bp, -$7.15, negative in both halves (n3 -64.5bp, n6 -46.1bp). Shorts only: the same
// pool on longs blocked winners (n20 +33.9bp in the first half). A venue with its own n closes keeps its own verdict
// (Lighter), and the pool ages out like SIDE_STOP. Tightens only, thresholds are SIDE_STOP's.
export function shortPoolStop(rows = [], venue, side, now = Date.now(), x = SIDE_STOP) {
  if (!(side < 0)) return null;
  const by = {};
  for (const r of rows) {
    if (r?.kind !== 'close' || r.mode === 'dry' || !r.vid || !(Number(r.side) < 0) || !((r.at ?? 0) >= now - x.days * 86400e3)) continue;
    const b = Number(r.net_bps ?? r.bps); if (!Number.isFinite(b)) continue;
    const a = by[r.venue || 'hyperliquid'] ??= { n: 0, sum: 0 }; a.n++; a.sum += b;
  }
  if ((by[venue]?.n || 0) >= x.n) return null;
  let n = 0, sum = 0;
  for (const a of Object.values(by)) if (a.n < x.n) { n += a.n; sum += a.sum; }
  if (n < x.n || sum / n >= x.mean_bps) return null;
  return `${venue} short: shorts on venues without their own record live ${n} closes ${Math.round(sum / n * 10) / 10}bp in ${x.days}d, paper only`;
}

export function venuePerf(rows = [], cell, venues = {}, minN = 3) {
  const fam = cellFamily(cell), acc = {};
  for (const r of rows) {
    if (r?.kind !== 'close' || r.mode === 'dry' || !r.vid || cellFamily(r.vid) !== fam) continue;
    const b = Number(r.net_bps ?? r.bps); if (!Number.isFinite(b)) continue;
    const v = r.venue || 'hyperliquid'; const a = acc[v] ??= { n: 0, sum: 0 }; a.n++; a.sum += b;
  }
  const out = {};
  for (const [v, st] of Object.entries(venues || {})) if (Number.isFinite(Number(st?.all_mean_bps))) out[v] = Number(st.all_mean_bps);
  for (const [v, a] of Object.entries(acc)) if (a.n >= minN) out[v] = Math.round(a.sum / a.n * 100) / 100;
  return out;
}

// owner 2026-11-23 "단계조건으로 해서 상한을 고쳐서 적용하고 시나리오대로 계속해서 진행": the measurement size climbs a
// per venue stage ladder from that venue's own real closes (live ledger close rows, measure or not). Stage 0 = the
// equity size above (measureUsdFor). A stage needs n closes and a net average above avg_bps; its size is pct x total
// account equity, at most cap_x x that venue's equity (margin), never under the stage 0 size. One stage down when the
// last recent_n average is below 0 or the venue's realized pnl is dd_pct below its peak (vs venue equity). The daily
// loss stop is the highest stage's day_pct x total equity (stage 0 keeps caps.day_loss_usd).
export const LADDER = Object.freeze({
  stages: Object.freeze([
    Object.freeze({ stage: 1, n: 30, avg_bps: 0, pct: 0.10, day_pct: 0.02 }),
    Object.freeze({ stage: 2, n: 60, avg_bps: 10, pct: 0.25, day_pct: 0.03 }),
    Object.freeze({ stage: 3, n: 120, avg_bps: 10, pct: 0.50, day_pct: 0.04 }),
  ]),
  cap_x: 3, recent_n: 20, dd_pct: 8, version: 'ladder-1',
});
const closeBps = (r) => Number(r.net_bps ?? r.bps);
export function ladderStats(rows = [], venue) {
  const c = rows.filter((r) => r?.kind === 'close' && (r.venue || 'hyperliquid') === venue && Number.isFinite(closeBps(r)))
    .sort((a, b) => a.at - b.at);
  const avg = (xs) => (xs.length ? r2(xs.reduce((s, r) => s + closeBps(r), 0) / xs.length) : null);
  let cum = 0, peak = 0;
  for (const r of c) { cum += Number(r.pnl_usd) || 0; peak = Math.max(peak, cum); }
  return { n: c.length, avg_bps: avg(c), recent_bps: avg(c.slice(-LADDER.recent_n)), pnl_usd: r2(cum), dd_usd: r2(peak - cum) };
}
export function ladderStage(st, venueEq, L = LADDER) {
  let s = 0;
  for (const x of L.stages) if (st.n >= x.n && st.avg_bps != null && st.avg_bps > x.avg_bps) s = x.stage;
  const why = [];
  if (s > 0 && st.n >= L.recent_n && st.recent_bps != null && st.recent_bps < 0) why.push(`last ${L.recent_n} avg ${st.recent_bps}bp`);
  if (s > 0 && Number(venueEq) > 0 && st.dd_usd > (L.dd_pct / 100) * Number(venueEq)) why.push(`drawdown $${st.dd_usd} > ${L.dd_pct}%`);
  return { stage: why.length ? s - 1 : s, earned: s, down: why.join(', ') || null };
}
// owner 2026-11-23 "증거금을 $20으로 쓴다 ... 레버리지는 상황에 따라 그때그때 합리적으로, 하루 손실 한도는 레버리지 배수만큼":
// a real entry puts margin_usd of margin in and picks the leverage per venue and per signal, notional = margin x lev.
// lev = the smallest of three caps, at least 1:
//   evidence  this venue's real closes: n < min_n with avg <= 0 -> 1, n < min_n -> new_lev, avg <= 0 or stepped down -> 1, else lev_max
//   risk      loss at the signal's stop <= risk_pct of total equity (margin x lev x stop_bps <= risk)
//   room      venue_open slots together stay under venue_x x venue equity
// The day loss stop is the base day loss x the highest leverage any venue may use now. Revert: MARGIN.on = false.
// owner 2026-11-24 "배팅금액을 조금 더 올려도 ... $30 으로 시작": margin_usd 20 -> 30 at the same grow_ref, so the ratio is
// 5.57% of total equity (was 3.71%) and it still grows and shrinks with equity, never under $30. day_ref_usd keeps the
// day loss stop at the same share per losing order (base x top leverage x margin / $20). Revert: margin_usd 20, margin-2.
// owner 2026-11-25 "각각 금액을 조금씩 점진적으로 보유금액에 따라 더 올려도 좋긴하다" (margin-4): $30 -> $36 at the same
// grow_ref (6.68% of total equity), and the margin now grows faster than equity: margin = 36 x (total / 538.71)^1.5, so
// +10% equity = +15% margin ($600 -> $42, $700 -> $53, $1,000 -> $91), capped at max_share 10% of total equity. A loss
// lowers it faster the same way, never under $36. Leverage caps (evidence, risk 1% of equity at the stop, room, setting)
// and the day loss share per losing order (day_ref_usd) are unchanged. Revert: margin_usd 30, grow_pow 1, max_share 0, margin-3.
// owner 2026-11-27 "담보를 더 크게 올려도 좋다 ... 배율을 더 크게올려도 좋다" (margin-5): $36 -> $50 at the same grow_ref
// (9.3% of total equity, max_share 10% still caps the growth), the rest unchanged. Revert: margin_usd 36, margin-4.
// owner 2026-12-03 "margin_usd 22 lev_max 1 로 바꾸고 재시작 승인한다" (margin-6): live size back to $22 a order. margin_usd
// $50 -> $22 flat (grow_ref 0: no growth with equity, so $637 equity stays $22, not $28), lev_max 10 -> 1 and new_lev 3 -> 1,
// and provenLev / ROUTE_BOOST never go above lev_max either, so every route is 1x of $22. Tightening only.
// Revert: margin_usd 50, grow_ref 538.71, lev_max 10, new_lev 3, margin-5.
// owner 2026-12-03 "실거래 진입은 $60 이상씩 포지션 진입하고 경우에 따라 레버리지를 사용할수있어야해" (margin-7): margin-6 was
// a misread ($22 was a paper size). Margin floor $60 (1x notional is never under $60), growing with equity as in margin-5
// ($637 -> $63.76 under the max_share 10% cap), leverage back to the margin-5 caps (lev_max 10, new_lev 3) and still cut
// per order by evidence, sb-1 stop budget, room, venue setting, sl-1 side record, fp-2 forward proof and young cell.
// The explore route takes the same $60 floor. Revert: margin_usd 22, grow_ref 0, lev_max 1, new_lev 1, margin-6.
export const MARGIN = Object.freeze({ on: true, margin_usd: 60, day_ref_usd: 20, grow_ref: 538.71, grow_pow: 1.5, max_share: 0.1, lev_max: 10, new_lev: 3, min_n: 10, risk_pct: 1, venue_x: 3, down_share: true, version: 'margin-8' });
// owner 2026-11-23 "보유량 늘때마다 이익창출 증가": the margin per order grows with total equity at the starting ratio
// (never under margin_usd (so a drawdown or a partial balance read goes back to $20, never
// lower). Leverage caps (evidence, risk 1% of equity, room, setting) apply on top unchanged.
// owner 2026-11-24 "이익을 볼 때마다 금액을 조금씩 더 늘리는 방식": rounded down to the cent (was $1), so every winning close
// raises the next margin at once (+$1 equity = +3.7 cents) instead of waiting for +$26.94 of equity per $1 step.
// Same 3.71% ratio, a loss lowers it the same way. Revert: Math.floor(x) in place of the cent floor.
// margin-8 (owner 2026-12-16 "응 그것으로 해라"): margin per order = max_share (10%) of total equity on the way up and down,
// no $60 floor ($597 -> $59.70, $400 -> $40, $1000 -> $100). The venue minimum floor in run.mjs still applies.
// Revert: down_share false (margin-7, $60 floor).
export const marginUsd = (total, M = MARGIN) => {
  const t = Number(total);
  if (M.down_share && t > 0 && Number(M.max_share) > 0) return Math.floor(M.max_share * t * 100) / 100;
  if (!(t > 0) || !(M.grow_ref > 0)) return M.margin_usd;
  let m = M.margin_usd * Math.pow(t / M.grow_ref, Number(M.grow_pow) > 0 ? Number(M.grow_pow) : 1);
  if (Number(M.max_share) > 0) m = Math.min(m, Math.max(M.margin_usd, M.max_share * t));
  return Math.max(M.margin_usd, Math.floor(m * 100) / 100);
};
// sb-1 stop budget (owner 2026-11-27 "수익 조금 있었던거 고새 다날렸네 ... SL 을 해야한다"): the stops fill where they are
// set (7d live, 27 stops: median 2bp past the stop), and 14 exit variants on 62k paper trades (10 s bars) do not beat the
// current trail (earlier breakeven lock, stop x0.5, earlier act are all lower). The dollars went out through size: 7d live
// 1x n117 +$3.16 win 74%, 3x and up n27 -$4.03 win 48%; on 11-27 six stops at 4x..5x took -$17.17 while a trail win at 1x
// is about +$0.32. The risk cap let one stop cost 1% (measure route) or 2% (proven route) of total equity, $5.4 / $10.8.
// Now the loss at the stop is at most pct of total equity on every route ($1.35 at $540, about 4 average wins): a 60bp
// stop still takes 4x of the $50 margin, 100bp 2x, 150bp and wider 1x. It scales with equity. 7d live replay at a $1
// cap: worst trade -$4.83 -> -$1.21, 11-27 -$6.96 -> -$4.00, 7d total +$0.59 -> +$0.20 (the big winners shrink too:
// this bounds the give back, it does not add edge). Tightening only. Revert: STOP_BUDGET.on = false.
// op-1 opportunity leverage (owner 2026-12-16 "기회가 많거나 기회가 크다면 레버리지를 언제든 사용해도 좋다. 1회 최대 10배"):
// a big signal may go above the record caps (family, side, young cell, ek-2 family size, hk-1 demote, sb-1 0.25% budget).
// Points: |z| >= s1 x the cell z (+1), >= s2 x (+1), this cell's own live record n >= rec_n and avg >= rec_bps (+1),
// many signals in the same minute >= many (+1). Leverage by points lev[pts], at most 10. A with trend entry gets no points.
// Caps that stay: the loss at the stop <= risk_pct of total equity, notional <= venue_x x venue equity per slot, the
// venue's own setting, the day loss stop. Blocked cells (E) stay blocked. Revert: on false.
export const OPP_LEV = Object.freeze({ on: true, s1: 1.5, s2: 2, many: 3, rec_n: 5, rec_bps: 50, lev: Object.freeze([1, 3, 5, 10]), lev_max: 10, risk_pct: 1, venue_x: 10, version: 'op-1' });
export const cellZ = (cell) => { const m = /(?:^|\s)z(\d+(?:\.\d+)?)(?:\s|$)/.exec(String(cell?.id ?? cell ?? '')); return m ? Number(m[1]) : null; };
// rows: live ledger; returns { n, avg_bps } of this cell's closes
export function cellLive(rows, cell) {
  const xs = rows.filter((r) => r?.kind === 'close' && r.vid === cell && Number.isFinite(Number(r.net_bps ?? r.bps))).map((r) => Number(r.net_bps ?? r.bps));
  return { n: xs.length, avg_bps: xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 100) / 100 : null };
}
export function oppScore({ cell, z, many = 0, rec = null, withTrend = false }, O = OPP_LEV) {
  if (!O.on || withTrend) return { pts: 0, lev: 1, why: null };
  const zt = cellZ(cell), s = zt > 0 && Number.isFinite(Number(z)) ? Math.abs(Number(z)) / zt : 0, why = [];
  let pts = 0;
  if (s >= O.s1) { pts++; why.push(`z ${Math.round(s * 100) / 100}x`); }
  if (s >= O.s2) pts++;
  if (rec && rec.n >= O.rec_n && rec.avg_bps >= O.rec_bps) { pts++; why.push(`cell ${rec.n} closes ${rec.avg_bps}bp`); }
  if (many >= O.many) { pts++; why.push(`${many} signals`); }
  const lev = O.lev[Math.min(pts, O.lev.length - 1)];
  return { pts, lev, why: pts ? `${O.version} ${why.join(', ')}` : null };
}
// op = oppScore result, mu = margin per order. Returns the opportunity leverage after the caps that stay, or null.
export function oppLev({ op, mu, total, eq, stop_bps, slots = 1, set_lev = null, O = OPP_LEV }) {
  if (!op?.pts || !(mu > 0) || !(total > 0) || !(Number(eq) > 0) || !(Number(stop_bps) > 0)) return null;
  const risk = Math.floor(((O.risk_pct / 100) * total) / (mu * Number(stop_bps) / 1e4));
  const room = Math.floor((O.venue_x * Number(eq)) / Math.max(1, slots) / mu);
  const setc = Number(set_lev) > 0 ? Math.floor(Number(set_lev)) : Infinity;
  const lev = Math.max(1, Math.min(op.lev, risk, room, setc, O.lev_max));
  const cap = lev < op.lev ? (lev === risk ? `stop ${stop_bps}bp ${O.risk_pct}% cap` : lev === room ? `room ${O.venue_x}x` : 'venue setting') : null;
  return { lev, why: [op.why, `${lev}x`, cap].filter(Boolean).join(', ') };
}
export const STOP_BUDGET = Object.freeze({ on: true, pct: 0.25, version: 'sb-1' });
// sl-1 side leverage (owner 2026-11-27 "레버리지를 잘 전략적으로 활용 ... 단 승률도 함께 높아야"): the evidence cap of marginLev
// reads the venue's closes of both sides, so a short (or a long on a new venue) borrowed leverage from a record that was
// not its own. Live 11-23..11-27, the 32 closes above 1x: orders whose own venue x side record before the open had
// n >= 5, mean > 0 and win >= 70% made n22 +42.0bp win 64% +$10.81 (halves +56.3bp, +11.1bp); the other 10 made -56.2bp
// win 30% -$12.62 (at 1x they would have cost -$2.39). Without the win rate the pass group's later half is -6.2bp.
// Now leverage above 1x needs this venue x side's own live record in days days: n closes, mean above mean_bps, win rate
// at least win. Otherwise the order still goes, at 1x, so the record keeps growing and the step up comes by itself.
// Both routes (measure and proven). Small sample (32), tightening only. Revert: SIDE_LEV.on = false.
export const SIDE_LEV = Object.freeze({ on: true, n: 5, mean_bps: 0, win: 0.7, days: 7, version: 'sl-1' });
export function sideLevCap(rows = [], venue, side, now = Date.now(), x = SIDE_LEV) {
  if (!x.on) return null;
  let n = 0, sum = 0, w = 0;
  for (const r of rows) {
    if (r?.kind !== 'close' || r.mode === 'dry' || !r.vid || (r.venue || 'hyperliquid') !== venue) continue;
    if (Math.sign(Number(r.side)) !== Math.sign(side) || !((r.at ?? 0) >= now - x.days * 86400e3)) continue;
    const b = Number(r.net_bps ?? r.bps); if (!Number.isFinite(b)) continue;
    n++; sum += b; if (b > 0) w++;
  }
  if (n >= x.n && sum / n > x.mean_bps && w / n >= x.win) return null;
  const s = `${venue} ${side > 0 ? 'long' : 'short'}`;
  return { lev: 1, why: `${x.version} ${s} own live record ${n ? `n${n} ${Math.round(sum / n * 10) / 10}bp win ${Math.round(w / n * 100)}%` : 'none yet'} (needs n${x.n}, mean > ${x.mean_bps}, win ${Math.round(x.win * 100)}%), 1x` };
}

// rb-1 route boost (owner 2026-11-27 "A 둘 다 적용, 손절 예산도 0.5%로 ... 거래소의 잔고 기준으로, 최대는 없도록").
// A venue x side whose own live record in days days has n closes, win rate at least win, mean above mean_bps and both
// chronological halves above mean_bps (on 11-27 only Lighter long: n28 +25.8bp win 82%, halves +27.0 / +24.5) gets:
// 1) margin = max(the normal margin, margin_frac x that venue's own equity), no dollar ceiling (it follows the balance);
// 2) the fp-2 pre proof leverage pre_lev instead of 1x; 3) the stop budget sb_pct of total equity instead of sb-1's 0.25%.
// Every other cap (venue room, venue setting, sl-1, pg-1, fs-1, ad-1 route day loss) is unchanged. The moment the record
// stops passing, the route is back on the normal numbers by itself. Revert: ROUTE_BOOST.on = false.
// 2026-11-28 off (tightening, owner told after): live closes at boosted size (lev > 0.8) n29 win 45% -8.8bp -$6.13 vs normal size n135 win 70% +7.5bp +$1.23;
// flat $50 on the same 164 closes = +$3.76, actual -$4.90. A trailing win rate did not predict the next trades. Turning it back on needs owner.
export const ROUTE_BOOST = Object.freeze({ on: false, n: 20, win: 0.75, mean_bps: 0, days: 7, margin_frac: 0.4, pre_lev: 2, sb_pct: 0.5, version: 'rb-1' });
export function routeBoost(rows = [], venue, side, now = Date.now(), x = ROUTE_BOOST) {
  if (!x.on) return null;
  const l = [];
  for (const r of rows) {
    if (r?.kind !== 'close' || r.mode === 'dry' || !r.vid || (r.venue || 'hyperliquid') !== venue) continue;
    if (Math.sign(Number(r.side)) !== Math.sign(side) || !((r.at ?? 0) >= now - x.days * 86400e3)) continue;
    const b = Number(r.net_bps ?? r.bps); if (Number.isFinite(b)) l.push({ at: r.at, b });
  }
  if (l.length < x.n) return null;
  l.sort((p, q) => p.at - q.at);
  const m = (a) => a.reduce((s, e) => s + e.b, 0) / a.length, h = Math.floor(l.length / 2);
  const mean = m(l), win = l.filter((e) => e.b > 0).length / l.length, h1 = m(l.slice(0, h)), h2 = m(l.slice(h));
  if (!(mean > x.mean_bps && win >= x.win && h1 > x.mean_bps && h2 > x.mean_bps)) return null;
  const r1 = (v) => Math.round(v * 10) / 10;
  return { n: l.length, mean_bps: r1(mean), win: Math.round(win * 100) / 100, margin_frac: x.margin_frac, pre_lev: x.pre_lev, sb_pct: x.sb_pct,
    why: `${x.version} ${venue} ${side > 0 ? 'long' : 'short'} live n${l.length} ${r1(mean)}bp win ${Math.round(win * 100)}% halves ${r1(h1)} / ${r1(h2)}` };
}
// rb-2 forward check of rb-1 itself (tightening only, 2026-11-27 night). Walk forward on the 172 live closes since 11-21:
// closes entered while their route passed rb-1 on the rows before the entry made n13 -16.6bp win 46% (Extended long n5
// -47.8bp, Lighter long n8 +2.9bp), the rest n159 +13.4bp win 70%. A good trailing record alone did not carry forward, so
// the boost also needs the route's own forward record: closes whose entry (at - held_h) came while routeBoost passed on
// the earlier rows. With fwd_n or more of them and a mean at or under mean_bps the boost is off for that route (it trades
// on at the normal numbers). Under fwd_n the boost stays (the approved rb-1). Revert: ROUTE_BOOST_FWD.on = false.
export const ROUTE_BOOST_FWD = Object.freeze({ on: true, fwd_n: 5, mean_bps: 0, version: 'rb-2' });
export function routeBoostFwd(rows = [], venue, side, now = Date.now(), x = ROUTE_BOOST, F = ROUTE_BOOST_FWD) {
  let n = 0, sum = 0;
  for (const r of rows) {
    if (r?.kind !== 'close' || r.mode === 'dry' || !r.vid || (r.venue || 'hyperliquid') !== venue) continue;
    if (Math.sign(Number(r.side)) !== Math.sign(side) || !(r.at < now)) continue;
    const b = Number(r.net_bps ?? r.bps); if (!Number.isFinite(b)) continue;
    const t = r.at - (Number(r.held_h) > 0 ? Number(r.held_h) * 3600e3 : 0);
    if (routeBoost(rows.filter((q) => q.at < t), venue, side, t, x)) { n++; sum += b; }
  }
  const mean = n ? Math.round(sum / n * 10) / 10 : null;
  return { n, mean_bps: mean, stop: !!(F.on && n >= F.fwd_n && mean <= F.mean_bps) };
}
// what run.mjs asks: the boost, or null with the reason when rb-2 holds it back
// rb-3 (owner 2026-11-27 "B로 진행": keep 2x, and 3x by itself once the boost's own forward record earns it). With fwd_n or
// more boosted closes and a mean above mean_bps the pre proof leverage is pre_lev instead of rb-1's 2. On 11-27 the only
// boosted route, Lighter long, stood at n10 +0.8bp, so nothing changes until the record grows. The stop budget, the venue
// room (venue_x x equity) and the venue setting still cap the pick. Revert: ROUTE_BOOST_UP.on = false.
export const ROUTE_BOOST_UP = Object.freeze({ on: true, fwd_n: 20, mean_bps: 10, pre_lev: 3, version: 'rb-3' });
export function routeBoostLive(rows = [], venue, side, now = Date.now(), x = ROUTE_BOOST, F = ROUTE_BOOST_FWD, U = ROUTE_BOOST_UP) {
  const rb = routeBoost(rows, venue, side, now, x);
  if (!rb) return null;
  const f = routeBoostFwd(rows, venue, side, now, x, F);
  if (f.stop) return { off: true, why: `${F.version} ${venue} ${side > 0 ? 'long' : 'short'} boost off: boosted record n${f.n} ${f.mean_bps}bp` };
  const up = !!(U?.on && f.n >= U.fwd_n && f.mean_bps > U.mean_bps && U.pre_lev > rb.pre_lev);
  return { ...rb, ...(up ? { pre_lev: U.pre_lev, up: U.version } : {}), why: `${rb.why}, forward n${f.n}${f.n ? ` ${f.mean_bps}bp` : ''}${up ? `, ${U.version} ${U.pre_lev}x` : ''}` };
}
// the boosted margin of a route: margin_frac x the venue's own equity, to the cent; null when the equity is unknown
export const boostMargin = (rb, eq) => (rb && Number(eq) > 0 ? Math.floor(rb.margin_frac * Number(eq) * 100) / 100 : null);

// owner 2026-11-27 "1, 2 둘 다 적용" (ad-1). Two changes to the account day loss stop, fcscalp only (other engines keep $5):
// 1) the cap follows equity: max(floor $5, 0.92% of total equity). $5 was 0.92% of the $542 it was approved on (11-22), so
//    today's number is the same and it grows with the balance; unknown equity = the floor.
// 2) once the cap is hit, a venue x side whose own live record passes sl-1 (n5, mean > 0, win 70% in 7d) may still enter,
//    until that route's own realized loss today (KST) reaches route_usd. Every other route stays stopped; an unknown
//    account number (no mark, ledger unreadable) still stops everything.
// Evidence is one day: 11-27 KST the cap hit with Lighter long n8 +$12.99 while the other routes lost $17.4, and the stop
// then blocked the winning route too. Cap hit once in 7 days. Revert: ACCOUNT_DAY.on = false.
// owner 2026-11-27 "ad-1 $2.70으로 올리고": route_usd 2 -> 2.7, the $2.70 stop budget of a passing route reported that day,
// so a single stop no longer closes the passing route for the day.
export const ACCOUNT_DAY = Object.freeze({ on: true, pct: 0.92, floor_usd: 5, route_usd: 2.7, version: 'ad-1' });
export function accountDayCap(equity, x = ACCOUNT_DAY) {
  const e = Number(equity);
  if (!x.on || !(e > 0)) return x.floor_usd;
  return Math.max(x.floor_usd, Math.round(e * x.pct) / 100);
}
const kstDayStart = (t) => { const k = 9 * 3600e3; return Math.floor((t + k) / 86400e3) * 86400e3 - k; };
export function routeDayUsd(rows = [], venue, side, now = Date.now()) {
  const d0 = kstDayStart(now); let usd = 0;
  for (const r of rows) {
    if (r?.kind !== 'close' || r.mode === 'dry' || (r.venue || 'hyperliquid') !== venue || !((r.at ?? 0) >= d0)) continue;
    if (Math.sign(Number(r.side)) !== Math.sign(side)) continue;
    const u = Number(r.pnl_usd); if (Number.isFinite(u)) usd += u;
  }
  return Math.round(usd * 100) / 100;
}
// ad-2 (2026-11-27 night): the route stop measures the give-back from the route's realized peak of the KST day, not the
// day's net sum. That night Lighter long had banked about +$13 in the morning, so six stops in a row (-$4.6) never
// reached the net limit and the route kept entering through a market wide -3% drop. Peak starts at 0, so a plain loss
// counts as before; this only tightens. Live replay: only that night differs (no other day had a passing route past the cap).
export function routeDayGiveback(rows = [], venue, side, now = Date.now()) {
  const d0 = kstDayStart(now); let usd = 0, peak = 0;
  const cs = rows.filter((r) => r?.kind === 'close' && r.mode !== 'dry' && (r.venue || 'hyperliquid') === venue && (r.at ?? 0) >= d0
    && Math.sign(Number(r.side)) === Math.sign(side) && Number.isFinite(Number(r.pnl_usd))).sort((a, b) => a.at - b.at);
  for (const r of cs) { usd += Number(r.pnl_usd); if (usd > peak) peak = usd; }
  return Math.round((peak - usd) * 100) / 100;
}
// null = the route stays stopped with the account; { why } = it may enter despite the account day loss
export function accountRoutePass(rows = [], venue, side, now = Date.now(), x = ACCOUNT_DAY) {
  if (!x.on || !venue || !side) return null;
  if (sideLevCap(rows, venue, side, now)) return null;
  const d = routeDayUsd(rows, venue, side, now);
  const gb = routeDayGiveback(rows, venue, side, now);
  if (d <= -x.route_usd || gb >= x.route_usd) return null;
  return { day_usd: d, giveback_usd: gb, why: `${x.version} ${venue} ${side > 0 ? 'long' : 'short'} passes sl-1, route today $${d} > -$${x.route_usd}, off its day peak $${gb} < $${x.route_usd}: entry kept past the account day loss` };
}
// drop tally key: the same reason on any coin, cell or number counts as one line (numbers -> N)
export function dropKey(msg) { return String(msg || '').replace(/-?\d+(\.\d+)?/g, 'N').replace(/\s+/g, ' ').trim().slice(0, 90); }
// set_lev: the venue's own leverage setting for this market (sidecar levcfg, owner 2026-11-23 "거래소 레버리지 설정 확인").
// The pick never goes above it: past the setting the venue locks notional / setting of margin, more than margin_usd.
export function marginLev({ st = {}, down = null, eq = null, total = 0, stop_bps = null, slots = 2, set_lev = null, margin = null, M = MARGIN, SB = STOP_BUDGET }) {
  const why = [], mu = Math.max(marginUsd(total, M), Number(margin) > 0 ? Number(margin) : 0);
  const sb = SB?.on && SB.pct < M.risk_pct, rp = sb ? SB.pct : M.risk_pct;
  let ev = M.lev_max;
  const n = Number(st.n) || 0, avg = st.avg_bps;
  if (n < M.min_n) { ev = avg != null && avg <= 0 ? 1 : M.new_lev; why.push(`evidence ${n} closes${avg != null ? ` ${avg}bp` : ''}`); }
  else if (avg == null || avg <= 0 || down) { ev = 1; why.push(`venue avg ${avg}bp${down ? `, ${down}` : ''}`); }
  // unknown total or venue equity (e.g. just after a restart, balances not read yet) = 1x, never the uncapped value
  let risk = Infinity;
  if (!(total > 0)) { risk = 1; why.push('total equity unknown'); }
  else if (Number(stop_bps) > 0) risk = Math.floor(((rp / 100) * total) / (mu * Number(stop_bps) / 1e4));
  let room = 1;
  if (Number(eq) > 0) room = Math.floor((M.venue_x * Number(eq)) / Math.max(1, slots) / mu);
  else why.push('venue equity unknown');
  const setc = Number(set_lev) > 0 ? Math.max(1, Math.floor(Number(set_lev))) : Infinity;
  const lev = Math.max(1, Math.min(ev, risk, room, setc, M.lev_max));
  if (lev === Math.max(1, risk) && risk < ev) why.push(`stop ${stop_bps}bp risk cap${sb ? ` ${SB.version} ${SB.pct}%` : ''}`);
  if (lev === room && room < ev) why.push(`venue room ${M.venue_x}x equity`);
  if (lev === setc && setc < Math.min(ev, risk, room)) why.push(`venue setting ${setc}x`);
  return { lev, usd: mu * lev, margin_usd: mu, caps: { evidence: ev, risk: Number.isFinite(risk) ? risk : null, room: Number.isFinite(room) ? room : null, setting: Number.isFinite(setc) ? setc : null }, why: why.join(', ') || null };
}
// venues: [{ v, eq, min }], caps: measureCaps. Returns { by: { venue: { stage, usd, why, n, avg_bps, ... } }, day_loss_usd }
export function ladderPlan({ rows = [], venues = [], caps = {}, L = LADDER, M = MARGIN }) {
  const total = venues.reduce((s, x) => s + (Number(x.eq) > 0 ? Number(x.eq) : 0), 0);
  const by = {};
  let top = 0, levTop = 1;
  const mu = M?.on ? marginUsd(total, M) : null;
  for (const x of venues) {
    const st = ladderStats(rows, x.v), lg = ladderStage(st, x.eq, L);
    const base = measureUsdFor(caps, x.eq, x.min);
    let usd = base.usd;
    const def = L.stages.find((s) => s.stage === lg.stage);
    if (def && usd != null && Number(x.eq) > 0 && total > 0) usd = Math.floor(Math.max(usd, Math.min(def.pct * total, L.cap_x * Number(x.eq))));
    top = Math.max(top, lg.stage);
    by[x.v] = { ...st, ...lg, usd, why: base.why, slots: venueSlots(caps, st, lg.down) };
    if (M?.on) {
      // margin mode: the size before the signal's stop is known (the stop cap is applied per order in run.mjs)
      const ml = marginLev({ st, down: lg.down, eq: x.eq, total, slots: Number(caps.venue_open) || 1, M });
      const floor = Math.ceil((Number(x.min) || 0) * 1.1);
      by[x.v] = { ...by[x.v], usd: Math.max(ml.usd, floor), lev: ml.lev, lev_caps: ml.caps, lev_why: ml.why, margin_usd: ml.margin_usd, why: null };
      levTop = Math.max(levTop, ml.lev);
    }
  }
  const tdef = L.stages.find((s) => s.stage === top);
  const base = Number(caps.day_loss_usd) || MEASURE_PROPOSED.day_loss_usd;
  let day_loss_usd = tdef && total > 0 ? r2(Math.max(base, tdef.day_pct * total)) : base;
  // the day loss stop grows with the margin too (same share of equity per losing order)
  if (M?.on) day_loss_usd = r2(Math.max(day_loss_usd, base * levTop * (mu / (M.day_ref_usd || M.margin_usd))));
  return { by, day_loss_usd, total_usd: r2(total), top, ...(M?.on ? { lev_top: levTop, margin: M.version, margin_usd: mu } : {}) };
}

// owner 2026-11-23 "12월 10일까지 ... $5,000 초과": the report compares total equity with the even compounding path from
// start_usd on start_at to target_usd on end_at (a ruler, not a promise).
export const GOAL = Object.freeze({ start_usd: 538.71, start_at: Date.parse('2026-11-23T00:00:00Z'), target_usd: 5000, end_at: Date.parse('2026-12-10T00:00:00Z') });
// flows: capital.json flows. Deposits and withdrawals after start_at are not trading (owner 2026-11-24 Binance 출금), so the
// ratio compares the trading-only total (equity − deposits + withdrawals since the start) with the path.
export function goalPath(total, now = Date.now(), g = GOAL, flows = []) {
  const span = g.end_at - g.start_at, t = Math.min(1, Math.max(0, (now - g.start_at) / span));
  const growth = g.target_usd / g.start_usd, days = span / 86400_000;
  let net = 0;
  for (const f of flows || []) {
    const at = Date.parse(f?.at), u = Number(f?.usd);
    if (!Number.isFinite(at) || at < g.start_at || at > now || !Number.isFinite(u)) continue;
    if (f.dir === 'in') net += u; else if (f.dir === 'out') net -= u;
  }
  const trade = total - net, path = g.start_usd * Math.pow(growth, t);
  return { path_usd: r2(path), total_usd: r2(total), net_flow_usd: r2(net), trade_total_usd: r2(trade), ratio: trade > 0 ? r2(trade / path) : null,
    day_rate_pct: r2((Math.pow(growth, 1 / days) - 1) * 100), days_left: Math.max(0, Math.ceil((g.end_at - now) / 86400_000)) };
}

// mp-1 (owner 2026-11-25 "진입 빈도가 너무 낮고 ... 자주 진입"): a minute with several picked signals used to send only the
// first one. Replay 11-18..11-25 (HL paper pick twins, E long, no guard): the extra picks of the same minute that ran
// against the BTC 1h trend made +125.3bp, 78% win (n 32), the with trend / unknown ones -26.0bp (n 55), K longs lost.
// So after the usual first pick, only counter trend non K picks may follow, up to max_sent orders a minute. Each one
// still runs every venue gate, room, size and leverage rule of the first.
export const MULTI_PICK = Object.freeze({ max_sent: 2 });
export function multiPickOrder(sorted = [], extraOk = () => false, rule = MULTI_PICK) {
  if (!sorted.length) return [];
  const [first, ...rest] = sorted, seen = new Set([first.coin]), out = [first];
  if (!(rule.max_sent > 1)) return out;
  for (const p of rest) if (!seen.has(p.coin) && extraOk(p)) { seen.add(p.coin); out.push(p); }
  return out;
}

// sp-1 side proof (owner 2026-11-27 "숏진입이 거의없다 ... 진입 데이터를 더 많이 쌓아야한다 ... 이익좀 자주 내자"): a
// (cell, side) pair proven on one venue's own paper book goes live on that venue, shorts included. Evidence at 11-27:
// 3 days of venue paper with no guard, Lighter short E rev L3 z4 X4h btc24 t5.45 +99bp n49, rev L30 z2.5 X2h btc24
// t4.23 +53bp n72, E mom L6 z3 X2h btc24 hold t3.40 +35.5bp n103; Extended E mom L6 z3 X2h btc24 hold t3.90 +38.7bp
// n99. Averaged over every short cell shorts lose (Lighter E short -4.7bp), which is why sg-2 kept all of them paper;
// the edge is in a few pairs, so the pair is proven, not the side. A pair needs, on that venue, no guard trades in
// window_d: n >= min_n, t >= min_t, mean > 0, mean without the top3 best > 0, both time halves > 0, >= min_coins coins,
// and the last 24 h mean not below 0 once it has recent_n trades. Proven entries use the paper exit as is (the proof is
// on that exit), skip the side gates (sg-2, BTC 1h counter trend 1x, family and young 1x) and keep every venue price
// gate (quote, book, entry gap, cell stop). Leverage: min(lev, risk at risk_pct of total equity at the stop, venue room,
// venue setting). Revert: on false.
export const SIDE_PROOF = Object.freeze({ on: true, window_d: 3, min_n: 30, min_t: 3, min_coins: 5, recent_n: 5, lev: 5, risk_pct: 2, venue_x: 6, version: 'sp-1' });
// pr-2 (owner 2026-11-27 "바이낸스 잔고 0 ... 다른 거래소로 증명쌍 돌려"): a proven signal whose own venue is unfunded or full
// goes to another funded venue with a free slot (scripts/fcscalp/run.mjs provenTargets). Revert: on false.
export const PROVEN_REROUTE = Object.freeze({ on: true, version: 'pr-2' });
// ph-1 (owner 2026-11-27 "승리 승리 승리"): proven orders went out with the cell's raw exit, so a 'hold' cell (no tp, no
// trail) rode to the time exit: 11-27 ETH long peaked +112bp and closed -7.9bp net, ZEC peaked +155bp and kept +43bp.
// The 10 s replay above (EXPLORE_TRAIL) has hold to time at 6.4bp mean / win 42% against 26.2bp / win 79% for the
// act 50 give max(8, 0.3 x peak) trail. A proven hold cell now carries exploreExit; cells with their own tp or trail and
// K cells keep their exit. Revert: on false.
export const PROVEN_HOLD_TRAIL = Object.freeze({ on: true, version: 'ph-1' });
export function provenExit(p, cost = null, x = PROVEN_HOLD_TRAIL) {
  if (!x.on || isCrashCell(p.cell) || Number.isFinite(p.tp_bps) || p.trail_act > 0 || p.be_act > 0) return p;
  return exploreExit(p, cost);
}
// pg-1 (owner 2026-11-27 "승률이 갑작스럽게 낮아진 이유 ... 승리를 하고 수익을"): the sp-1 / pr-2 orders of 11-27 13:00..17:50
// KST lost 5 of 5 (-$10.27) while the rest of the day won. Three holes: (1) the proven route skipped venueSideStop, so a
// signal rerouted to HL short (live n11 -72bp, already paper only on the measure route) lost -236bp at 4x (-$4.83);
// (2) a reroute went out at the proving venue's 5x though the pair has no record on the new venue (Bybit BTC short
// -10.9bp, XRP short -81.7bp at 5x); (3) shorts went straight to 5x on paper proof while every live short since 11-25
// lost (n4, -99.6bp). Now: a venue x side on SIDE_STOP is skipped, a reroute goes at reroute_lev, and a side whose
// live record over days is n >= side_n with mean < side_mean goes at weak_lev (still trades, so the data keeps coming).
// Replay of those 5 orders under pg-1 + ph-1: about -$10.3 -> +$0.8 (estimate, trail exits recomputed from the peaks).
// Revert: on false.
export const PROVEN_GUARD = Object.freeze({ on: true, reroute_lev: 1, side_n: 4, side_mean: 0, days: 7, weak_lev: 1, version: 'pg-1' });
export function provenGuard(rows = [], venue, side, from = null, now = Date.now(), G = PROVEN_GUARD) {
  if (!G.on) return null;
  const vs = venueSideStop(rows, venue, side, now) || shortPoolStop(rows, venue, side, now);
  if (vs) return { skip: vs };
  const caps = [];
  if (from && from !== venue) caps.push({ lev: G.reroute_lev, why: `rerouted from ${from}, no record on ${venue}` });
  let n = 0, sum = 0;
  for (const r of rows) {
    if (r?.kind !== 'close' || r.mode === 'dry' || !r.vid || Math.sign(Number(r.side)) !== Math.sign(side) || !((r.at ?? 0) >= now - G.days * 86400e3)) continue;
    const b = Number(r.net_bps ?? r.bps); if (!Number.isFinite(b)) continue;
    n++; sum += b;
  }
  if (n >= G.side_n && sum / n < G.side_mean) caps.push({ lev: G.weak_lev, why: `${side > 0 ? 'long' : 'short'} live ${n} closes ${Math.round(sum / n * 10) / 10}bp in ${G.days}d` });
  if (!caps.length) return null;
  return { lev: Math.min(...caps.map((c) => c.lev)), why: caps.map((c) => c.why).join(', ') };
}
// cu-1 per cell short unlock (owner 2026-11-30 "A로 진행해 ... 순차적으로 모두 다", item B). Two Lighter shorts passed sp-1 on
// Lighter's own paper (log 2026-11-30 06:58 UTC): "scalp E mom L6 z5 X2h none" short t3.2 41.8bp n73 and "... none hold"
// short t3.11 48.02bp n71, both positive over the last 24 h too. They were kept paper by pg-1's venue x side stop
// (Lighter short live 9 closes -16.6bp in 7d) and could be by fs-1. Only these pairs, only on the proving venue (no
// reroute), only while sp-1 still passes (src sp-1), at lev 1, and each pair stops by itself once its own live record on
// the venue has n >= stop_n closes with mean < 0. Every other short keeps sg-2 / pg-1 / fs-1. Revert: on false.
// ek-1 (owner 2026-11-30 "응 그것으로 가자"): the explore / measure route sends real orders for K (crash) cells only.
// Evidence 11-23..30 live: E cells 122 closes -$15.72 (-11.7bp), rev 7 -$0.73, mom 4 +$1.90, K 24 +$6.49 (+69.8bp);
// E paper 18,676 twins +1.32bp at 3bp cost, -3.68bp at 8bp (trailtwin.json): no edge over cost. cell_stop 41 closes
// -113bp avg against cell_trail 86 closes +36bp. Non K cells keep paper and go live only through the proven route
// (gate, kn, rg, sp-1 with cu-1 / cu-2). Revert: on false.
// ek-3 (owner 2026-12-15 "그돈들로 소액 트레이딩 진행하면서 매우 다양하고 많은전략들을 체킹하고 진행"): ek-1 off so every
// picked cell may send a measure order. E stays blocked by FAMILY_SIZE.block_e (ek-2), non K non E cells go at the venue
// minimum at 1x (familySize), the measure day loss stop ($2) is unchanged. Revert: on true.
export const EXPLORE_K_ONLY = Object.freeze({ on: false, version: 'ek-3' });
export const exploreLiveCell = (cell, G = EXPLORE_K_ONLY) => !G.on || isCrashCell(cell?.id ?? cell);
// ek-2 (owner 2026-12-03 "K만 크게, E 막기"): the proven route too. Live 11-21..12-02: E 141 closes -$14.25, K 35 closes
// +$6.29, other 41 closes +$1.37 (reallearn.jsonl). E cells send no real order on any route. Non K, non E cells go at the
// venue minimum (margin 0 -> floor, lev 1). K cells keep margin-7 ($60 and up) with leverage at most k_lev_cap until the K
// live record has k_min_n closes. Revert: on false.
export const FAMILY_SIZE = Object.freeze({ on: true, block_e: true, k_lev_cap: 2, k_min_n: 50, version: 'ek-2' });
// ml = { margin_usd, lev, usd, why }; kN = K live closes. Returns { block } or { ml } (ml unchanged when the rule does not bite)
// hk-1 (owner 2026-12-16 "합리적인것으로 진행하자"): K long cells that lose on the 69 big move days (lab q66a/q66b, hist1m,
// Binance 2023-02..2026-11, Lighter cost + 2bp spread, next bar entry) under both the live like exit (stop 250, hold) and
// stop 100 + trail, with t <= -1 on the live like exit, go at the venue minimum like non K cells instead of margin-7.
// Not blocked: they keep a live record. Live since the 12-15 reset: K rev L6 z4 X4h long 4 closes -$5.41 (3 cell_stop).
// The live winner K mom L30 z2.5 X4h long (5 closes +$4.07, one crash hour) is on the list: 69 days 667 trades -34.6bp
// t -1.44 (stop 250) and 867 trades -7.5bp t -2.02 (trail). Revert: on false.
export const HIST_K_DEMOTE = Object.freeze({
  on: true, version: 'hk-1',
  cells: Object.freeze([
    'scalp K rev L6 z2.5 X30m long', 'scalp K rev L6 z2.5 X2h long', 'scalp K rev L6 z2.5 X4h long',
    'scalp K rev L30 z2.5 X2h long', 'scalp K rev L30 z2.5 X4h long',
    'scalp K mom L6 z2.5 X30m long', 'scalp K mom L6 z2.5 X2h long', 'scalp K mom L6 z2.5 X4h long',
    'scalp K mom L6 z4 X2h long', 'scalp K mom L6 z4 X4h long',
    'scalp K mom L30 z2.5 X4h long', 'scalp K mom L30 z4 X2h long', 'scalp K mom L30 z4 X4h long',
  ]),
});
export const histKDemoted = (cell, H = HIST_K_DEMOTE) => !!H.on && H.cells.includes(String(cell?.id ?? cell));
export function familySize(cell, ml, kN, G = FAMILY_SIZE, H = HIST_K_DEMOTE) {
  if (!G.on) return { ml };
  if (histKDemoted(cell, H)) return { ml: { ...ml, lev: 1, usd: 0, why: [ml.why, `${H.version} K cell loses on 69 big move days, venue minimum`].filter(Boolean).join(', ') } };
  const f0 = cellFamily(String(cell?.id ?? cell)), fam = f0 === 'K' || f0 === 'E' ? f0 : 'other', tag = (w) => [ml.why, `${G.version} ${w}`].filter(Boolean).join(', ');
  if (fam === 'E' && G.block_e) return { block: `${G.version} E cell blocked from live` };
  if (fam === 'other') return { ml: { ...ml, lev: 1, usd: 0, why: tag('non K at venue minimum') } };
  if (fam === 'K' && (Number(kN) || 0) < G.k_min_n && ml.lev > G.k_lev_cap) return { ml: { ...ml, lev: G.k_lev_cap, usd: ml.margin_usd * G.k_lev_cap, why: tag(`K ${Number(kN) || 0}/${G.k_min_n} closes, ${G.k_lev_cap}x`) } };
  return { ml };
}

export const CELL_UNLOCK = Object.freeze({
  on: true, lev: 1, stop_n: 4, days: 7, version: 'cu-1',
  pairs: Object.freeze(['lighter|scalp E mom L6 z5 X2h none|-1', 'lighter|scalp E mom L6 z5 X2h none hold|-1']),
  // cu-2 (owner 2026-11-30 "A로 진행해"): Lighter and Extended longs were 74 of 155 live opens in 7 d, then pg-1 stopped both
  // venue x long sides (live 38 closes -5.3bp / -5.6bp in 7d) and rr-1 dropped every reroute (no forward record on the
  // target), so live entries fell to 6 a day. Long sp-1 passes on these venues come and go every few hours (t near 3), so
  // instead of a fixed list any long that passes sp-1 on its own venue's paper at send time is unlocked the same way:
  // lev 1, proving venue only, and stopped by its own live record (n >= stop_n, mean < 0). The venue stop stays for every
  // long without a proof. Revert: long_venues [].
  long_venues: Object.freeze(['lighter', 'extended']),
  // cu-3 (owner 2026-12-01 "검증된것을 진행하도록하고 이익창출 ... 실거래 ㄱ"): since 11-30 21:51 KST no live order went out.
  // rg-1 cells (regime library: n_ev >= 30, t >= 2, span >= 3 d on that venue in the current regime key, e.g. Lighter
  // "scalp E rev L6 z2.5 X2h none hold" up-hi n107 +32.4bp t2.28) and kn cells (K calm) passed their own proof but were
  // all kept paper by pg-1's pooled venue x side record (Lighter long n29 -6bp, every short pool -46bp), which mixes in
  // the losses of unproven cells. The same per cell rule as cu-1 / cu-2 now covers them: lev 1, proving venue only (no
  // reroute, rr-1 stays), any side, stopped by the cell's own live record on that venue (n >= stop_n, mean < 0).
  // Every other cap (cell stop, quote guard, entry gap, measure room, stop budget, account stop) is unchanged. Revert: srcs [].
  srcs: Object.freeze(['rg', 'kn']),
});
// null = no unlock; { lev, why } = this proven order goes despite the venue x side stop; { stop } = the pair's own record lost
export function cellUnlock({ rows = [], venue, cell, side, src = null, from = null, now = Date.now(), G = CELL_UNLOCK } = {}) {
  const byProof = (G.srcs || []).includes(src);
  const listed = byProof || G.pairs.includes(`${venue}|${cell}|${side}`) || (side === 1 && (G.long_venues || []).includes(venue));
  if (!G.on || !(src === 'sp-1' || byProof) || (from && from !== venue) || !listed) return null;
  const ver = byProof ? `cu-3 ${src}` : G.version;
  let n = 0, sum = 0;
  for (const r of rows) {
    if (r?.kind !== 'close' || r.mode === 'dry' || r.vid !== cell || (r.venue || 'hyperliquid') !== venue) continue;
    if (Math.sign(Number(r.side)) !== Math.sign(side) || !((r.at ?? 0) >= now - G.days * 86400e3)) continue;
    const b = Number(r.net_bps ?? r.bps); if (!Number.isFinite(b)) continue;
    n++; sum += b;
  }
  if (n >= G.stop_n && sum / n < 0) return { stop: `${ver} ${venue} ${cell} ${side > 0 ? 'long' : 'short'} own live ${n} closes ${Math.round(sum / n * 10) / 10}bp in ${G.days}d, paper only` };
  return { lev: G.lev, why: `${ver} ${venue} ${cell} ${side > 0 ? 'long' : 'short'} unlocked (own live ${n} closes${n ? ` ${Math.round(sum / n * 10) / 10}bp` : ''})` };
}
export function sideProof(rows = [], nowS = Date.now() / 1000, G = SIDE_PROOF) {
  const from = nowS - G.window_d * 86400, by = new Map();
  for (const r of rows) {
    if (!(r.ts_out >= from) || r.guard || !(r.side === 1 || r.side === -1)) continue;
    const b = Number(r.bps); if (!Number.isFinite(b)) continue;
    const k = `${r.cell}|${r.side}`; (by.get(k) || by.set(k, []).get(k)).push(r);
  }
  const out = new Map();
  const mean = (xs) => xs.reduce((s, x) => s + x, 0) / xs.length;
  for (const [k, list] of by) {
    if (list.length < G.min_n) continue;
    list.sort((a, b) => a.ts_out - b.ts_out);
    const xs = list.map((r) => Number(r.bps)), n = xs.length, m = mean(xs);
    const sd = Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (n - 1)) || 1e-9, t = m / (sd / Math.sqrt(n));
    const top = [...xs].sort((a, b) => b - a).slice(3), h = Math.floor(n / 2);
    const rec = list.filter((r) => r.ts_out >= nowS - 86400).map((r) => Number(r.bps));
    const coins = new Set(list.map((r) => r.coin)).size;
    const why = [];
    if (!(m > 0)) why.push('mean');
    if (!(t >= G.min_t)) why.push('t');
    if (!(mean(top) > 0)) why.push('top3');
    if (!(mean(xs.slice(0, h)) > 0 && mean(xs.slice(h)) > 0)) why.push('halves');
    if (coins < G.min_coins) why.push('coins');
    if (rec.length >= G.recent_n && mean(rec) < 0) why.push('24h');
    const [cell, side] = k.split('|');
    out.set(k, { cell, side: Number(side), n, mean_bps: r2(m), t: r2(t), coins, recent_n: rec.length, recent_bps: rec.length ? r2(mean(rec)) : null, ok: !why.length, why: why.join(',') || null });
  }
  return out;
}
export const sideProven = (proof, cell, side) => !!proof?.get?.(`${cell}|${side}`)?.ok;
// proven leverage: the fixed G.lev, never past the risk, room and venue setting caps of marginLev (evidence cap swapped
// for the proof; a venue that stepped down on its own live record keeps half of it)
export function provenLev({ eq = null, total = 0, stop_bps = null, slots = 1, set_lev = null, down = null, margin = null, G = SIDE_PROOF, M = MARGIN, SB = STOP_BUDGET }) {
  const ml = marginLev({ st: { n: M.min_n, avg_bps: 1 }, eq, total, stop_bps, slots, set_lev, margin, SB, M: { ...M, lev_max: Math.min(G.lev, M.lev_max), risk_pct: G.risk_pct, venue_x: G.venue_x } });
  const lev = down ? Math.max(1, Math.min(ml.lev, Math.floor(G.lev / 2))) : ml.lev;
  return { ...ml, lev, usd: ml.margin_usd * lev, why: [`side proof ${G.version} ${lev}x`, ml.why, down ? `venue down ${down}` : null].filter(Boolean).join(', ') };
}

// fp-1 forward proof before leverage (owner 2026-11-27 "왜 갑작스럽게 마이너스 ... 승률이 낮아진 이유"): on 11-27 the proven
// route (gate pass or sp-1 pair) went out at 5x of a $50 margin ($250..$290 an order) and its 16 closes made -8.1bp,
// win 44%: own venue gate longs n10 +42bp, reroutes n5 -97bp, shorts n4 all lost. Walk forward on the venue paper books
// (selector recomputed hourly from the past only, entries of the next hour, Lighter + Extended, 11-25..11-27): sp-1 pairs
// n827 -11.5bp t-2.3 (+70, +9, -72bp by day; stricter n / t / window variants no better), gate cells n704 +0.2bp t0.0
// (Lighter +6.8bp, Extended -11.4bp). Both selectors are proven in sample only, so the size was ahead of the evidence.
// The exit is not the lever: 14 exit variants on 492 HL pick twins (10 s bars), the current trail is the best one.
// Now every paper entry that was proven eligible at its entry bar carries prov = 'gate' | 'sp-1', and a proven order
// takes its proven leverage only after the tagged entries of that source x venue x side have a forward record of their
// own: one entry per coin per slot_s, n >= min_n in window_d, mean > 0, t >= min_t, both halves > 0, span >= min_span_d.
// Until then it goes at pre_lev (it still trades, so the record keeps growing). Tightening only. Revert: on false.
// fp-2 (owner 2026-11-27 "1~3 전부 적용"): shorts pass on a stricter record (short.min_n, short.min_t): every live short since
// 11-25 lost and the gate walk forward has shorts at -7.3bp. Tightening only.
export const FORWARD_PROOF = Object.freeze({ on: true, window_d: 7, min_n: 60, min_t: 2, min_span_d: 2, slot_s: 600, pre_lev: 1, short: Object.freeze({ min_n: 120, min_t: 3 }), version: 'fp-2' });
export function forwardProof(rows = [], nowS = Date.now() / 1000, G = FORWARD_PROOF) {
  const from = nowS - G.window_d * 86400, by = new Map(), seen = new Set();
  const list = rows.filter((r) => r?.prov && r.ts_out >= from && (r.side === 1 || r.side === -1) && Number.isFinite(Number(r.bps))).sort((a, b) => a.ts_in - b.ts_in);
  for (const r of list) {
    const k = `${r.prov}|${r.venue || 'hyperliquid'}|${r.side}`, d = `${k}|${r.coin}|${Math.floor(r.ts_in / G.slot_s)}`;
    if (seen.has(d)) continue;
    seen.add(d);
    (by.get(k) || by.set(k, []).get(k)).push(r);
  }
  const out = new Map(), mean = (xs) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0);
  for (const [k, l] of by) {
    const xs = l.map((r) => Number(r.bps)), n = xs.length, m = mean(xs), h = Math.floor(n / 2);
    const sd = n > 1 ? Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (n - 1)) || 1e-9 : 1e-9, t = n > 1 ? m / (sd / Math.sqrt(n)) : 0;
    const span = (l[n - 1].ts_in - l[0].ts_in) / 86400, why = [];
    const S = k.endsWith('|-1') ? { ...G, ...(G.short || {}) } : G;
    if (n < S.min_n) why.push(`n ${n}/${S.min_n}`);
    if (!(m > 0)) why.push('mean');
    if (!(t >= S.min_t)) why.push('t');
    if (n >= 2 && !(mean(xs.slice(0, h)) > 0 && mean(xs.slice(h)) > 0)) why.push('halves');
    if (span < G.min_span_d) why.push('span');
    const [src, venue, side] = k.split('|');
    out.set(k, { src, venue, side: Number(side), n, mean_bps: r2(m), t: r2(t), win_pct: Math.round(xs.filter((x) => x > 0).length / n * 100), span_d: r2(span), ok: !why.length, why: why.join(',') || null });
  }
  return out;
}
// the leverage cap of a proven order from its forward record: null = no cap (record passed or switch off)
export function forwardCap(fwd, src, venue, side, G = FORWARD_PROOF) {
  if (!G.on) return null;
  const f = fwd?.get?.(`${src}|${venue}|${side}`);
  if (f?.ok) return null;
  return { lev: G.pre_lev, why: `${G.version} ${src} ${venue} ${side > 0 ? 'long' : 'short'} forward record ${f ? `n${f.n} ${f.mean_bps}bp t${f.t} (${f.why})` : 'none yet'}` };
}

// fs-1 forward stop + rr-1 reroute needs its own record (owner 2026-11-27 "1~3 전부 적용하고 계속 고도화"). fp-1 put the
// unproven selectors at 1x; where the forward record is already negative even 1x is a paid loss, so the live order is
// dropped and the paper book keeps recording. A source x venue x side stops when its forward record has n >= stop_n
// (short: short_stop_n) and mean < 0. The record is the tagged entries (prov); until those reach the n, the walk forward
// reconstruction of 11-25..11-27 below stands in (selector recomputed hourly from the past only, entries of the next
// hour, one per coin x side x 10 min; [n, mean bps]). Gate: Lighter long +12.2bp is the one positive pair with n; Extended
// both sides, Pacifica both sides, Lighter short and Binance short are negative. sp-1: Extended, Bybit, Pacifica and
// Binance shorts are negative. A stopped pair comes back by itself once its own tagged record has the n and mean >= 0.
// rr-1: a rerouted order (pr-2) went 0 of 5 live (-96.7bp); it now needs the passed forward record of the target venue
// itself (source x target x side), otherwise it stays paper. Tightening only. Revert: FORWARD_STOP.on / reroute false.
export const FORWARD_STOP = Object.freeze({
  on: true, reroute: true, stop_n: 30, short_stop_n: 8, mean: 0, version: 'fs-1',
  seed: Object.freeze({
    'gate|lighter|1': [334, 12.2], 'gate|lighter|-1': [121, -3.9], 'gate|extended|1': [206, -9.9], 'gate|extended|-1': [49, -15.6],
    'gate|pacifica|1': [61, -14.4], 'gate|pacifica|-1': [9, -96.6], 'gate|binance|1': [34, 1.1], 'gate|binance|-1': [24, -54.4],
    'sp-1|lighter|1': [17, -22.4], 'sp-1|lighter|-1': [366, 3.1], 'sp-1|extended|1': [7, 9.7], 'sp-1|extended|-1': [102, -23.1],
    'sp-1|bybit|-1': [11, -88.8], 'sp-1|pacifica|1': [12, 103.5], 'sp-1|pacifica|-1': [110, -52.2], 'sp-1|binance|-1': [71, -19.6],
  }),
});
// null = the live order may go; { skip } = paper only. from = the proving venue of a rerouted order.
export function forwardStop(fwd, src, venue, side, from = null, G = FORWARD_STOP) {
  if (!G.on) return null;
  const sd = side > 0 ? 'long' : 'short', need = side > 0 ? G.stop_n : G.short_stop_n;
  if (from && from !== venue && G.reroute && !fwd?.get?.(`${src}|${venue}|${side}`)?.ok)
    return { skip: `rr-1 ${src} ${sd} rerouted ${from} -> ${venue}: no passed forward record on ${venue}` };
  const k = `${src}|${from || venue}|${side}`, f = fwd?.get?.(k), s = G.seed?.[k];
  // the tagged record stops on its own from `need`; it retires the seed only from stop_n (a few lucky shorts do not)
  const own = f && f.n >= need && f.mean_bps < G.mean, seedOut = f && f.n >= G.stop_n;
  const rec = own || seedOut ? { n: f.n, mean: f.mean_bps, by: 'tagged' } : s ? { n: s[0], mean: s[1], by: 'walk forward 11-25..27' } : null;
  if (rec && rec.n >= need && rec.mean < G.mean) return { skip: `${G.version} ${src} ${from || venue} ${sd} forward record n${rec.n} ${rec.mean}bp (${rec.by})` };
  return null;
}
