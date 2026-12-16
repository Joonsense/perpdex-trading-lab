// Strategy families. Common interface (add a new hypothesis by adding one object):
//   id, family, version, title, hypothesis, rationale, data_needs, grade,
//   items(universe) -> [{ key, sym, from, to, split, ... }]    what the strategy runs on, with its own IS/OOS split
//   available(item) -> null | { reason, need }                     why it cannot run on this item
//   grid -> [params]                                               every parameter set tried (counted as trials)
//   entries(item, params) -> [entry]                               causal: entry.i decides at the close of bar i
// Entries feed backtest.simulate. Accounting and risk numbers are all computed there, never here.

import { bars, fundingSeries, fundingAsOf, rolling, lowerBound, HOUR, MIN } from './panel.mjs';
import { readSeries } from './store.mjs';
import { roundTripBps } from './costs.mjs';
import { STUDY_END } from './period.mjs';

export const T = {
  m1_from: Date.UTC(2025, 10, 1), h1_from: Date.UTC(2023, 5, 1), end: STUDY_END, // splits stay fixed: rows after 2026-11-18 are pure OOS
  m1_split: Date.UTC(2026, 6, 1),   // 1m tier: IS 2025-11-01..2026-06-30, OOS 2026-07-01..2026-11-17
  h1_split: Date.UTC(2025, 10, 1),  // 1h tier: IS 2023-06-01..2025-10-31, OOS 2025-11-01..2026-11-17
  hl_from: Date.UTC(2026, 3, 24), hl_split: Date.UTC(2026, 8, 1), // HL 1h candles exist only for the last 5000 h
  depth_from: Date.UTC(2026, 9, 4), depth_split: Date.UTC(2026, 10, 1),
};

const grid = (o) => Object.entries(o).reduce((acc, [k, vs]) => acc.flatMap((a) => vs.map((v) => ({ ...a, [k]: v }))), [{}]);
const finite = Number.isFinite;
const leg = (B, venue, sym, side, withFunding = true) => ({ bars: B, venue, sym, side, funding: withFunding ? fundingSeries(venue, sym) : null });
const has = (venue, sym, kind, res) => !!readSeries(venue, sym, kind, res);

// ---- expected funding as of time t (what a trader could know then) ----
// Binance / Bybit: next settlement rate rebuilt from the premium index since the last settlement:
// avg premium + clamp(interest - avg premium, +-0.05 %), interest 0.01 % per 8 h (scaled to the interval).
// Hyperliquid: last settled hourly rate (persistence).
export function expectedRate(venue, sym, t, fs, prem) {
  const a = fundingAsOf(fs, t);
  if (!a) return null;
  if (venue === 'hyperliquid') return { rate: a.rate, next: a.ts + HOUR, iv: 1, basis: 'last_settled' };
  if (!prem) return null;
  const k1 = Math.max(0, Math.ceil((a.ts - prem.t0) / HOUR)), k2 = Math.floor((t - prem.t0) / HOUR) - 1; // closed premium bars
  let s = 0, n = 0;
  for (let k = k1; k <= k2 && k < prem.n; k++) if (finite(prem.c[k])) { s += prem.c[k]; n++; }
  const iv = a.iv || 8;
  if (!n) return { rate: a.rate, next: a.ts + iv * HOUR, iv, basis: 'last_settled' };
  const avg = s / n, interest = 0.0001 * (iv / 8);
  const rate = avg + Math.max(-0.0005, Math.min(0.0005, interest - avg));
  return { rate, next: a.ts + iv * HOUR, iv, basis: 'premium_index_estimate' };
}

export function premiumBars(venue, sym, from, to) {
  const s = readSeries(venue, sym, 'premium', '1h');
  if (!s) return null;
  const t0 = Math.ceil(from / HOUR) * HOUR, n = Math.floor((to - t0) / HOUR);
  const c = new Float64Array(n).fill(NaN);
  for (let k = 0; k < s.n; k++) { const i = (s.col.ts[k] - t0) / HOUR; if (i >= 0 && i < n) c[i] = s.col.c[k]; }
  return { t0, n, c };
}

// ======================= 1. Cross-venue perpetual basis convergence =======================
const basis = {
  id: 'basis_xv', family: 'Cross-Venue Perpetual Basis Convergence', version: 'bx-1',
  title: '거래소 간 무기한 가격차 수렴',
  hypothesis: 'The same perpetual on two venues cannot drift apart for long; a gap far from its recent mean closes within minutes to hours.',
  rationale: 'Arbitrageurs with inventory on both venues close gaps; the trade earns the closing of the gap minus four taker fills.',
  data_needs: ['1m klines on both venues (trade closes)', 'funding both venues'],
  grade: 'C: last trade closes, not quotes; bid/ask bounce can create gaps that were never tradable',
  items: (U) => [
    ...U.map((s) => ({ key: `${s}:binance-bybit`, sym: s, a: 'binance', b: 'bybit', res: '1m', from: T.m1_from, to: T.end, split: T.m1_split })),
    ...U.map((s) => ({ key: `${s}:binance-hyperliquid`, sym: s, a: 'binance', b: 'hyperliquid', res: '1h', from: T.hl_from, to: T.end, split: T.hl_split })),
  ],
  available: (it) => (!has(it.a, it.sym, 'kline', it.res) || !has(it.b, it.sym, 'kline', it.res) ? { reason: `missing ${it.res} klines on ${it.a} or ${it.b}`, need: `${it.res} klines both venues` } : null),
  grid: grid({ w: [60, 240], thr_x: [1.0, 1.5], persist: [1, 2], hold: [15, 60, 240], sl_bps: [50] }),
  entries(it, P) {
    const A = bars(it.a, it.sym, it.res, it.from, it.to), Bb = bars(it.b, it.sym, it.res, it.from, it.to);
    if (!A || !Bb) return [];
    const scale = it.res === '1h' ? 60 : 1; // hold and window are in minutes; on 1h bars divide
    const w = Math.max(6, Math.round(P.w / scale)), hold = Math.max(1, Math.round(P.hold / scale));
    let usdc = null;
    if (it.b === 'hyperliquid') usdc = bars('binance', 'USDC', '1h', it.from, it.to);
    const s = new Float64Array(A.n);
    for (let i = 0; i < A.n; i++) { const pb = Bb.c[i] * (usdc ? usdc.c[i] : 1); s[i] = finite(A.c[i]) && finite(pb) ? Math.log(pb / A.c[i]) * 1e4 : NaN; }
    const { mean } = rolling(s, w);
    const cost = roundTripBps([{ venue: it.a, sym: it.sym }, { venue: it.b, sym: it.sym }], 1_000) / 2; // per leg-notional, both legs
    const thr = cost * 2 * P.thr_x; // gap (bps) must pay the round trip of both legs at least thr_x times
    const out = [];
    for (let i = w + P.persist; i < A.n - 1; i++) {
      let ok = true;
      for (let k = 0; k < P.persist; k++) { const d = s[i - k] - mean[i - k - 1]; if (!finite(d) || Math.abs(d) < thr || Math.sign(d) !== Math.sign(s[i] - mean[i - 1])) { ok = false; break; } }
      if (!ok) continue;
      const m0 = mean[i - 1], dev = s[i] - m0, dir = Math.sign(dev); // dir>0: venue b rich -> short b, long a
      out.push({
        i, sym: it.sym, slot: it.key, hold, sl_bps: P.sl_bps,
        legs: [leg(A, it.a, it.sym, dir), leg(Bb, it.b, it.sym, -dir)],
        exitFn: (j) => (finite(s[j]) && Math.abs(s[j] - m0) <= Math.abs(dev) * 0.25 ? 'converged' : null),
        meta: { gap_bps: +dev.toFixed(2), mean_bps: +m0.toFixed(2), thr_bps: +thr.toFixed(2) },
      });
    }
    return out;
  },
};

// ======================= 2. Short-horizon funding carry =======================
const carry = {
  id: 'carry_xv', family: 'Short-Horizon Funding Carry', version: 'cx-1',
  title: '단기 펀딩 캐리 (거래소 간 헤지)',
  hypothesis: 'When the expected funding gap between two venues over the next 1-8 h exceeds the four-fill cost, a hedged pair earns it.',
  rationale: 'Funding is paid by the crowded side; hedging across venues removes most price risk, leaving the funding gap and the relative price drift.',
  data_needs: ['1h klines both venues', 'settled funding both venues', 'premium index (Binance/Bybit) for the expectation as of entry'],
  grade: 'B: settled funding from the venues; prices are 1h trade closes; costs from book samples where available',
  items: (U) => [
    ...U.map((s) => ({ key: `${s}:binance-bybit`, sym: s, a: 'binance', b: 'bybit', res: '1h', from: T.h1_from, to: T.end, split: T.h1_split })),
    ...U.map((s) => ({ key: `${s}:hyperliquid-binance`, sym: s, a: 'hyperliquid', b: 'binance', res: '1h', from: T.hl_from, to: T.end, split: T.hl_split })),
    ...U.map((s) => ({ key: `${s}:hyperliquid-bybit`, sym: s, a: 'hyperliquid', b: 'bybit', res: '1h', from: T.hl_from, to: T.end, split: T.hl_split })),
  ],
  available: (it) => (!has(it.a, it.sym, 'kline', '1h') || !has(it.b, it.sym, 'kline', '1h') ? { reason: 'missing 1h klines', need: '1h klines both venues' } : !fundingSeries(it.a, it.sym) || !fundingSeries(it.b, it.sym) ? { reason: 'missing funding history', need: 'settled funding both venues' } : null),
  grid: grid({ hold_h: [1, 2, 4, 8], edge_x: [1, 1.5, 2.5], sl_bps: [null, 60] }),
  entries(it, P) {
    const A = bars(it.a, it.sym, '1h', it.from, it.to), Bb = bars(it.b, it.sym, '1h', it.from, it.to);
    const fa = fundingSeries(it.a, it.sym), fb = fundingSeries(it.b, it.sym);
    const pa = it.a === 'hyperliquid' ? null : premiumBars(it.a, it.sym, it.from, it.to), pb = it.b === 'hyperliquid' ? null : premiumBars(it.b, it.sym, it.from, it.to);
    const cost = roundTripBps([{ venue: it.a, sym: it.sym }, { venue: it.b, sym: it.sym }], 1_000) / 2;
    const out = [];
    const H = P.hold_h;
    for (let i = 24; i < A.n - H - 1; i++) {
      if (!finite(A.c[i]) || !finite(Bb.c[i])) continue;
      const t = A.ts[i] + HOUR; // decision time = entry fill time (open of bar i+1)
      const ea = expectedRate(it.a, it.sym, t, fa, pa), eb = expectedRate(it.b, it.sym, t, fb, pb);
      if (!ea || !eb) continue;
      // expected funding (fraction) for a short on each venue over settlements strictly inside (t, t+H)
      const take = (e) => { let s = 0; for (let x = e.next; x < t + H * HOUR; x += e.iv * HOUR) if (x > t) s += e.rate; return s; };
      const ga = take(ea), gb = take(eb);
      const edge = Math.abs(ga - gb) * 1e4; // bps of one leg's notional
      if (edge < cost * P.edge_x) continue;
      const dirA = ga > gb ? -1 : 1; // short the venue whose shorts get paid more
      out.push({ i, sym: it.sym, slot: it.key, hold: H, sl_bps: P.sl_bps ?? undefined, legs: [leg(A, it.a, it.sym, dirA), leg(Bb, it.b, it.sym, -dirA)], meta: { exp_edge_bps: +edge.toFixed(2), cost_bps: +cost.toFixed(2), exp_a: ea.rate, exp_b: eb.rate, basis_a: ea.basis, basis_b: eb.basis } });
    }
    return out;
  },
};

// ======================= 3. Funding settlement event study =======================
const settle = {
  id: 'settle_event', family: 'Funding Settlement Event Study', version: 'se-1',
  title: '펀딩 정산 시각 전후 가격 움직임',
  hypothesis: 'When the expected rate is large, the paying side closes before settlement and reopens after, so price drifts against it into the settlement and the short (receiver) also collects the payment.',
  rationale: 'Short horizon position management around the 8h/4h settlement on Binance and Bybit.',
  data_needs: ['1m klines', 'settled funding (times + rates)', 'premium index 1h (expected rate as of entry)'],
  grade: 'B: settled funding and 1m trade bars; costs from book samples where available',
  items: (U) => U.flatMap((s) => ['binance', 'bybit'].map((v) => ({ key: `${s}:${v}`, sym: s, venue: v, res: '1m', from: T.m1_from, to: T.end, split: T.m1_split }))),
  available: (it) => (!has(it.venue, it.sym, 'kline', '1m') ? { reason: '1m klines missing', need: '1m klines' } : !fundingSeries(it.venue, it.sym) ? { reason: 'funding missing', need: 'funding history' } : null),
  grid: grid({ thr_bp: [1, 3, 6], pre_min: [15, 60], post_min: [5, 30] }),
  entries(it, P) {
    const B = bars(it.venue, it.sym, '1m', it.from, it.to), f = fundingSeries(it.venue, it.sym), pr = premiumBars(it.venue, it.sym, it.from - 10 * 24 * HOUR, it.to);
    const out = [];
    for (let k = 0; k < f.n; k++) {
      const S = f.ts[k];
      if (S < it.from + 2 * HOUR || S >= it.to) continue;
      const tDec = S - P.pre_min * MIN; // decide at the close of the bar ending at tDec
      const i = B.index(tDec - MIN);
      if (i < 0) continue;
      const e = expectedRate(it.venue, it.sym, tDec, f, pr);
      if (!e || Math.abs(e.next - S) > MIN) continue; // the upcoming settlement must be S
      if (Math.abs(e.rate) * 1e4 < P.thr_bp) continue;
      const dir = e.rate > 0 ? -1 : 1; // receive the payment and ride the expected drift
      out.push({ i, sym: it.sym, slot: it.key, hold: P.pre_min + P.post_min, legs: [leg(B, it.venue, it.sym, dir)], meta: { exp_rate_bp: +(e.rate * 1e4).toFixed(3), settled_rate_bp: +(f.rate[k] * 1e4).toFixed(3), settlement: S } });
    }
    return out;
  },
};

// ======================= 4. Intraday mean reversion =======================
const meanrev = {
  id: 'meanrev', family: 'Intraday Mean Reversion', version: 'mr-1',
  title: '단기 과잉 움직임 되돌림',
  hypothesis: 'Moves of several standard deviations within minutes overshoot (liquidations, thin books) and partly revert.',
  rationale: 'Forced flow is price insensitive; liquidity providers are paid to absorb it.',
  data_needs: ['1m klines (resampled to 5m/15m) or 1h klines'],
  grade: 'B: trade bars; single venue; costs from book samples where available',
  items: (U) => [
    ...U.flatMap((s) => ['5m', '15m'].map((r) => ({ key: `${s}:binance:${r}`, sym: s, venue: 'binance', res: r, from: T.m1_from, to: T.end, split: T.m1_split }))),
    ...U.map((s) => ({ key: `${s}:binance:1h`, sym: s, venue: 'binance', res: '1h', from: T.h1_from, to: T.end, split: T.h1_split })),
  ],
  available: (it) => (!has(it.venue, it.sym, 'kline', it.res === '1h' ? '1h' : '1m') ? { reason: 'klines missing', need: 'klines' } : null),
  grid: grid({ L: [1, 3], k: [3, 4.5], hold: [3, 6, 12], exit: ['time', 'tp_sl'] }),
  entries(it, P) {
    const B = bars(it.venue, it.sym, it.res, it.from, it.to);
    const n = B.n, r1 = new Float64Array(n).fill(NaN);
    for (let i = 1; i < n; i++) r1[i] = Math.log(B.c[i] / B.c[i - 1]);
    const vol = rolling(r1, it.res === '1h' ? 24 * 14 : 288 * 3).sd;
    const out = [];
    for (let i = P.L + 1; i < n - 1; i++) {
      const rL = Math.log(B.c[i] / B.c[i - P.L]), sd = vol[i - P.L] * Math.sqrt(P.L); // vol known before the move
      if (!finite(rL) || !finite(sd) || sd <= 0) continue;
      const z = rL / sd;
      if (Math.abs(z) < P.k) continue;
      const dir = -Math.sign(z), sdBps = sd * 1e4;
      out.push({ i, sym: it.sym, slot: it.key, hold: P.hold, legs: [leg(B, it.venue, it.sym, dir)], tp_bps: P.exit === 'tp_sl' ? sdBps * 1.0 : undefined, sl_bps: P.exit === 'tp_sl' ? sdBps * 2.0 : undefined, meta: { z: +z.toFixed(2), move_bps: +(rL * 1e4).toFixed(1), sd_bps: +sdBps.toFixed(1), res: it.res } });
    }
    return out;
  },
};

// ======================= 5. Momentum / trend continuation =======================
const momentum = {
  id: 'momentum', family: 'Momentum / Trend Continuation', version: 'mo-1',
  title: '돌파 추세 지속',
  hypothesis: 'A close beyond the N bar range on heavy volume continues in the same direction for hours.',
  rationale: 'Information diffuses slowly and stops cluster beyond ranges; breakouts on volume attract follow-through.',
  data_needs: ['1m klines (15m bars) or 1h klines', 'quote volume'],
  grade: 'B: trade bars; single venue; costs from book samples where available',
  items: (U) => [
    ...U.map((s) => ({ key: `${s}:binance:15m`, sym: s, venue: 'binance', res: '15m', from: T.m1_from, to: T.end, split: T.m1_split })),
    ...U.map((s) => ({ key: `${s}:binance:1h`, sym: s, venue: 'binance', res: '1h', from: T.h1_from, to: T.end, split: T.h1_split })),
  ],
  available: (it) => (!has(it.venue, it.sym, 'kline', it.res === '1h' ? '1h' : '1m') ? { reason: 'klines missing', need: 'klines' } : null),
  grid: grid({ N: [24, 72], vol_x: [1, 2], hold: [4, 8, 16], sl_atr: [null, 1.5] }),
  entries(it, P) {
    const B = bars(it.venue, it.sym, it.res, it.from, it.to);
    const n = B.n, out = [];
    const { mean: qvMean } = rolling(B.qv, P.N);
    const tr = new Float64Array(n).fill(NaN);
    for (let i = 1; i < n; i++) tr[i] = (B.h[i] - B.l[i]) / B.c[i - 1];
    const atr = rolling(tr, P.N).mean;
    for (let i = P.N + 1; i < n - 1; i++) {
      if (!finite(B.c[i])) continue;
      let hi = -Infinity, lo = Infinity, ok = true;
      for (let k = i - P.N; k < i; k++) { if (!finite(B.h[k])) { ok = false; break; } hi = Math.max(hi, B.h[k]); lo = Math.min(lo, B.l[k]); }
      if (!ok) continue;
      const dir = B.c[i] > hi ? 1 : B.c[i] < lo ? -1 : 0;
      if (!dir || !(B.qv[i] > P.vol_x * qvMean[i - 1])) continue;
      out.push({ i, sym: it.sym, slot: it.key, hold: P.hold, legs: [leg(B, it.venue, it.sym, dir)], sl_bps: P.sl_atr ? atr[i - 1] * 1e4 * P.sl_atr : undefined, meta: { brk: dir > 0 ? 'high' : 'low', range_bps: +(((hi - lo) / B.c[i]) * 1e4).toFixed(1), vol_ratio: +(B.qv[i] / qvMean[i - 1]).toFixed(2), res: it.res } });
    }
    return out;
  },
};

// ======================= 6. Liquidity / order book dislocation =======================
const liquidity = {
  id: 'liquidity', family: 'Liquidity / Orderbook Dislocation', version: 'lq-1',
  title: '호가 깊이 불균형·체결 흐름 쏠림',
  hypothesis: 'A one sided book (bids within 1 % far larger than asks) or a burst of one sided taker flow predicts the next minutes of price.',
  rationale: 'Resting depth is where large players defend or absorb; taker bursts mark forced or informed flow.',
  data_needs: ['Binance bookDepth (±0.2/1/2 % notional, ~30 s) for the depth variant', '1m klines with taker buy volume for the flow variant'],
  grade: 'B for flow (taker volume in every 1m bar); depth variant only on 45 days of bookDepth',
  items: (U) => [
    ...U.map((s) => ({ key: `${s}:binance:depth`, sym: s, venue: 'binance', res: '1m', kind: 'depth', from: T.depth_from, to: T.end, split: T.depth_split })),
    ...U.map((s) => ({ key: `${s}:binance:flow5m`, sym: s, venue: 'binance', res: '5m', kind: 'flow', from: T.m1_from, to: T.end, split: T.m1_split })),
  ],
  available: (it) => (it.kind === 'depth' && !has('binance', it.sym, 'depth', '1m') ? { reason: 'no bookDepth series', need: 'Binance bookDepth archives' } : !has('binance', it.sym, 'kline', '1m') ? { reason: '1m klines missing', need: '1m klines' } : null),
  grid: grid({ k: [2, 3], hold: [3, 6, 15], mode: ['follow', 'fade'] }),
  entries(it, P) {
    const B = bars('binance', it.sym, it.res, it.from, it.to);
    const n = B.n, sig = new Float64Array(n).fill(NaN);
    if (it.kind === 'depth') {
      const d = readSeries('binance', it.sym, 'depth', '1m');
      for (let k = 0; k < d.n; k++) {
        const i = B.index(d.col.ts[k]);
        const b1 = d.col.bid1[k], a1 = d.col.ask1[k];
        if (i >= 0 && b1 + a1 > 0) sig[i] = (b1 - a1) / (b1 + a1);
      }
    } else {
      for (let i = 0; i < n; i++) if (B.qv[i] > 0 && finite(B.tbq[i])) sig[i] = (2 * B.tbq[i]) / B.qv[i] - 1;
    }
    const { mean, sd } = rolling(sig, it.kind === 'depth' ? 1440 : 288 * 3);
    const out = [];
    const hold = it.kind === 'depth' ? P.hold * 2 : P.hold; // depth: 6/12/30 minutes; flow: 15/30/75 minutes
    for (let i = 10; i < n - 1; i++) {
      const z = (sig[i] - mean[i - 1]) / sd[i - 1];
      if (!finite(z) || Math.abs(z) < P.k || !finite(B.c[i])) continue;
      const dir = (P.mode === 'follow' ? 1 : -1) * Math.sign(z);
      out.push({ i, sym: it.sym, slot: it.key, hold, legs: [leg(B, 'binance', it.sym, dir)], meta: { z: +z.toFixed(2), sig: +sig[i].toFixed(4), kind: it.kind } });
    }
    return out;
  },
};


// ======================= 7. Spot / perp basis (cash and carry) =======================
// Binance perp vs Binance spot of the same coin. Long spot, short perp only (no spot borrow is assumed).
const spotPerp = {
  id: 'spot_perp_basis', family: 'Spot / Perp Basis (cash and carry)', version: 'sp-1',
  title: '현물·무기한 가격차 (캐시앤캐리)',
  hypothesis: 'When the perp trades rich to spot by more than the round trip, buying spot and shorting the perp earns the premium decay plus the funding the short receives.',
  rationale: 'Leveraged longs pay for perp exposure; the premium and funding are the price of that demand. Spot holders can sell it.',
  data_needs: ['Binance spot 1h klines', 'Binance perp 1h klines', 'settled funding', 'premium index (expected funding as of entry)'],
  grade: 'C: spot costs assumed (no spot book sample); 1h trade closes on both legs',
  mechanism: 'premium decay + funding received by the short perp leg',
  holding: '8 h to 3 days', execution: 'two taker legs on one venue; spot leg needs no borrow; capital 2x notional',
  items: (U) => U.map((s) => ({ key: `${s}:spot-perp`, sym: s, res: '1h', from: T.h1_from, to: T.end, split: T.h1_split })),
  available: (it) => (!has('binance_spot', it.sym, 'kline', '1h') ? { reason: 'no Binance spot klines', need: 'Binance spot 1h klines' } : !has('binance', it.sym, 'kline', '1h') ? { reason: 'no perp klines', need: 'perp 1h klines' } : !fundingSeries('binance', it.sym) ? { reason: 'no funding', need: 'funding history' } : null),
  grid: grid({ w: [72, 336], edge_x: [1, 2], hold_h: [8, 24, 72] }),
  entries(it, P) {
    const S = bars('binance_spot', it.sym, '1h', it.from, it.to), F = bars('binance', it.sym, '1h', it.from, it.to);
    if (!S || !F) return [];
    const f = fundingSeries('binance', it.sym), pr = premiumBars('binance', it.sym, it.from, it.to);
    const b = new Float64Array(F.n);
    for (let i = 0; i < F.n; i++) b[i] = finite(F.c[i]) && finite(S.c[i]) ? Math.log(F.c[i] / S.c[i]) * 1e4 : NaN;
    const { mean } = rolling(b, P.w);
    const cost = roundTripBps([{ venue: 'binance_spot', sym: it.sym }, { venue: 'binance', sym: it.sym }], 1_000) / 2;
    const out = [];
    for (let i = P.w + 1; i < F.n - 1; i++) {
      if (!finite(b[i]) || !finite(mean[i - 1])) continue;
      const t = F.ts[i] + HOUR;
      const e = expectedRate('binance', it.sym, t, f, pr);
      let fund = 0;
      if (e) for (let x = e.next; x < t + P.hold_h * HOUR; x += e.iv * HOUR) if (x > t) fund += e.rate;
      const decay = b[i] - mean[i - 1];             // bps the premium sits above its own recent mean
      const edge = decay + fund * 1e4;               // short perp receives positive funding
      if (edge < cost * P.edge_x || decay <= 0) continue;
      const m0 = mean[i - 1];
      out.push({
        i, sym: it.sym, slot: it.key, hold: P.hold_h,
        legs: [{ bars: S, venue: 'binance_spot', sym: it.sym, side: 1, funding: undefined }, leg(F, 'binance', it.sym, -1)],
        exitFn: (j) => (finite(b[j]) && b[j] <= m0 ? 'converged' : null),
        meta: { basis_bps: +b[i].toFixed(2), mean_bps: +m0.toFixed(2), exp_funding_bps: +(fund * 1e4).toFixed(2), cost_bps: +cost.toFixed(2) },
      });
    }
    return out;
  },
};

// ======================= 8. Stablecoin depeg reversion =======================
const STABLE_FROM = { USDE: Date.UTC(2025, 3, 1) };
const stableDepeg = {
  id: 'stable_depeg', family: 'Stablecoin Peg Reversion', version: 'sd-1',
  title: '스테이블코인 디페그 복귀',
  hypothesis: 'A fiat or collateral backed stablecoin that trades below 1 USDT on a liquidity shock returns toward par within days; buying the discount earns the gap.',
  rationale: 'Redemption at par (direct or through issuers / market makers) anchors the price; forced sellers pay the discount.',
  data_needs: ['Binance spot 1h klines of USDC, FDUSD, TUSD, USDP, USDe against USDT'],
  grade: 'C: spot costs assumed; tail risk (a peg that never returns) is not bounded by the sample',
  mechanism: 'redemption arbitrage closes the discount',
  holding: '1 to 7 days', execution: 'one spot taker leg in, out at par or at max hold; the premium side needs inventory of the stablecoin',
  items: () => ['USDC', 'FDUSD', 'TUSD', 'USDP', 'USDE'].map((s) => ({ key: `${s}:usdt`, sym: s, res: '1h', from: STABLE_FROM[s] ?? T.h1_from, to: T.end, split: T.h1_split })),
  available: (it) => (!has('binance_spot', it.sym, 'kline', '1h') ? { reason: 'no spot pair history', need: `Binance spot ${it.sym}USDT 1h klines` } : null),
  grid: grid({ thr_bp: [20, 50, 100], hold_h: [24, 168], side: ['dip', 'both'] }),
  entries(it, P) {
    const B = bars('binance_spot', it.sym, '1h', it.from, it.to);
    if (!B) return [];
    const out = [];
    const lo = 1 - P.thr_bp / 1e4, hi = 1 + P.thr_bp / 1e4, back = P.thr_bp / 4 / 1e4;
    for (let i = 24; i < B.n - 1; i++) {
      const c = B.c[i];
      if (!finite(c)) continue;
      const dir = c <= lo ? 1 : P.side === 'both' && c >= hi ? -1 : 0;
      if (!dir) continue;
      out.push({
        i, sym: it.sym, slot: it.key, hold: P.hold_h,
        legs: [{ bars: B, venue: 'binance_spot', sym: it.sym, side: dir, funding: undefined }],
        exitFn: (j) => (finite(B.c[j]) && Math.abs(B.c[j] - 1) <= back ? 'repeg' : null),
        meta: { px: c, dev_bps: +((c - 1) * 1e4).toFixed(1) },
      });
    }
    return out;
  },
};

export const STRATEGIES = [basis, carry, settle, meanrev, momentum, liquidity, spotPerp, stableDepeg];

// Hypotheses that the data on hand cannot test, with what would be needed.
export const UNTESTABLE = [
  { id: 'maker_mm', title: '메이커 호가 제시 (마켓 메이킹)', reason: 'Queue position and fills need full L2/L3 order book with trades; we only have 1m bars, 30 s depth bands and a few minutes of Tardis samples per month.', need: 'Continuous L2 incremental book + trades (Tardis paid, or own recorder for weeks)' },
  { id: 'liq_cascade', title: '청산 연쇄 역추세', reason: 'Binance stopped publishing liquidation order archives; Bybit/HL public history has no liquidation feed.', need: 'Liquidation stream recorded live, or a paid archive' },
  { id: 'basis_quotes', title: '호가 기준 거래소 간 가격차', reason: 'Strategy 1 runs on last trade closes. Executable gaps need synchronized best bid/ask on both venues.', need: 'bookTicker / quotes history on both venues (Binance futures bookTicker archive is not published for recent dates; Tardis quotes are paid beyond day-1 samples)' },
  { id: 'onchain_dex_carry', title: 'DEX 펀딩 캐리 (Lighter·Extended·Variational)', reason: 'No public historical funding/price archive for these venues; only SWAN hourly snapshots since 2026-10, with ~20 % book coverage.', need: 'Months of hourly funding + book snapshots from those venues' },
];
