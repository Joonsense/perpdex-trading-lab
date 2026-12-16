// History replay for one opportunity key: "has this happened before, could it be entered, what did it pay".
// Only data stamped strictly before T is used, and an episode counts only if its exit also happened before T.
// Entry and exit rules are fixed in config.mjs (never fitted to the outcome). Delays 0/1/2 h test reaction speed.
import { HOUR, DAY, RULES, takerOf, SPOT_TAKER_BPS } from './config.mjs';
import { pairGapHistory, settledFunding, quoteHistory } from './load.mjs';

export const DELAYS = [0, 1, 2];
const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);

// deterministic RNG so the bootstrap gives the same CI on the same data
function rng(seed) { let s = seed >>> 0 || 1; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }
export function bootstrapCI(xs, { iters = 2000, alpha = 0.05, seed = 7 } = {}) {
  if (xs.length < 2) return null;
  const r = rng(seed), means = [];
  for (let k = 0; k < iters; k++) { let s = 0; for (let i = 0; i < xs.length; i++) s += xs[Math.floor(r() * xs.length)]; means.push(s / xs.length); }
  means.sort((a, b) => a - b);
  return [r2(means[Math.floor((alpha / 2) * iters)]), r2(means[Math.floor((1 - alpha / 2) * iters) - 1])];
}

export function summarize(pnls) {
  const xs = pnls.filter(Number.isFinite);
  if (!xs.length) return { n: 0 };
  const s = [...xs].sort((a, b) => a - b), sum = xs.reduce((a, b) => a + b, 0);
  return { n: xs.length, mean: r2(sum / xs.length), median: r2(s[Math.floor(s.length / 2)]), win: r2(xs.filter((x) => x > 0).length / xs.length), worst: r2(s[0]), best: r2(s.at(-1)), sum: r2(sum) };
}

// Walk an hourly series: an episode starts where the signal turns on and lasts while it stays on.
// sim(i) returns { pnl, exit_ts, ... } for an entry at index i, or null when the exit is not reached before T.
function episodes(series, signal, sim, T) {
  const idx = new Map(series.map((r, i) => [r.ts, i]));
  const eps = [];
  let i = 0;
  while (i < series.length) {
    if (!signal(i)) { i++; continue; }
    let j = i; while (j + 1 < series.length && signal(j + 1) && series[j + 1].ts - series[j].ts === HOUR) j++;
    const ep = { start: series[i].ts, on_h: (series[j].ts - series[i].ts) / HOUR + 1, normalized: j + 1 < series.length && series[j + 1].ts < T, by_delay: {} };
    for (const d of DELAYS) {
      const k = idx.get(series[i].ts + d * HOUR);
      const r = k == null ? null : sim(k, i, d);
      ep.by_delay[d] = r && r.exit_ts < T ? r : null;
    }
    eps.push(ep);
    i = j + 1;
  }
  return eps;
}

function report(eps, extra = {}) {
  const done = eps.filter((e) => e.by_delay[1]);
  const by_delay = Object.fromEntries(DELAYS.map((d) => [d, summarize(eps.map((e) => e.by_delay[d]?.pnl).filter((x) => x != null))]));
  const d1 = done.map((e) => e.by_delay[1].pnl);
  const mid = done.length ? done[Math.floor(done.length / 2)].start : null;
  const older = summarize(done.filter((e) => e.start < mid).map((e) => e.by_delay[1].pnl));
  const recent = summarize(done.filter((e) => e.start >= mid).map((e) => e.by_delay[1].pnl));
  const onH = eps.filter((e) => e.normalized).map((e) => e.on_h).sort((a, b) => a - b);
  const losses = done.filter((e) => e.by_delay[1].pnl <= 0).sort((a, b) => a.by_delay[1].pnl - b.by_delay[1].pnl).slice(0, 3)
    .map((e) => ({ start: e.start, pnl: r2(e.by_delay[1].pnl), why: e.by_delay[1].why ?? null }));
  return {
    episodes: eps.length, completed: done.length, per_week: r2((eps.length / RULES.history_days) * 7),
    by_delay, ci_d1: bootstrapCI(d1), halves: { older, recent },
    normalize_h: onH.length ? { median: onH[Math.floor(onH.length / 2)], max: onH.at(-1), n: onH.length } : null,
    losses, last: eps.slice(-5).map((e) => ({ start: e.start, on_h: e.on_h, pnl_d1: r2(e.by_delay[1]?.pnl) })), ...extra,
  };
}

const firstAtOrAfter = (series, ts) => { for (let k = 0; k < series.length; k++) if (series[k].ts >= ts) return k; return -1; };

// ---------- funding carry ----------
async function replayFundingCarry(sql, o, T) {
  const [long, short] = [o.instruments[0].venue, o.instruments[1].venue];
  const hist = (await pairGapHistory(sql, { c: o.c, long, short }, T - HOUR)).filter((r) => r.gap != null && r.cost != null);
  const from = T - RULES.history_days * DAY;
  const settled = await settledFunding(sql, o.c, [long, short], from, T - HOUR);
  const byV = { [long]: settled.filter((r) => r.venue === long), [short]: settled.filter((r) => r.venue === short) };
  let estimated = 0;
  const sim = (i) => {
    const j = firstAtOrAfter(hist, hist[i].ts + RULES.fc_hold_h * HOUR);
    if (j < 0) return null;
    const a = hist[i].ts, b = hist[j].ts;
    const sl = byV[long].filter((r) => r.ts > a && r.ts <= b), ss = byV[short].filter((r) => r.ts > a && r.ts <= b);
    let fund;
    if (sl.length && ss.length) fund = (ss.reduce((x, r) => x + r.rate, 0) - sl.reduce((x, r) => x + r.rate, 0)) * 1e4;
    else { estimated++; fund = hist.slice(i + 1, j + 1).reduce((x, r) => x + r.gap, 0) * 1e4; }
    const px = (hist[i].px ?? 0) - (hist[j].px ?? 0);
    return { pnl: fund + px - hist[i].cost, fund: r2(fund), px: r2(px), cost: r2(hist[i].cost), exit_ts: b, why: fund < hist[i].cost ? 'funding_below_cost' : px < 0 ? 'price_gap_widened' : null };
  };
  const eps = episodes(hist, (i) => hist[i].gap * 1e4 * RULES.fc_hold_h > hist[i].cost, sim, T);
  return report(eps, { rule: `enter when 24h gap > cost, exit after ${RULES.fc_hold_h}h`, hours: hist.length, funding_estimated: estimated });
}

// ---------- executable price gap ----------
async function replayPriceGap(sql, o, T) {
  const [A, B] = [o.instruments[0].venue, o.instruments[1].venue];
  const qh = await quoteHistory(sql, o.c, [A, B], T - HOUR);
  const ta = takerOf(A).bps, tb = takerOf(B).bps;
  const series = [...(qh[A]?.keys() || [])].sort((x, y) => x - y)
    .map((ts) => ({ ts, a: qh[A].get(ts), b: qh[B]?.get(ts) }))
    .filter((r) => r.b && r.a.bid > 0 && r.a.ask > 0 && r.b.bid > 0 && r.b.ask > 0);
  const mid = (r) => (r.a.bid + r.a.ask + r.b.bid + r.b.ask) / 4;
  const open = (r) => ((r.b.bid - r.a.ask) / mid(r)) * 1e4;
  const close = (r) => ((r.b.ask - r.a.bid) / mid(r)) * 1e4;
  const costEst = (r) => 2 * (ta + tb) + ((r.a.ask - r.a.bid) / ((r.a.ask + r.a.bid) / 2) + (r.b.ask - r.b.bid) / ((r.b.ask + r.b.bid) / 2)) * 1e4 / 2;
  const sim = (i) => {
    let j = i + 1, fund = 0;
    for (; j < series.length; j++) {
      fund += ((series[j].b.f1h ?? 0) - (series[j].a.f1h ?? 0)) * 1e4;
      if (close(series[j]) <= 0 || series[j].ts - series[i].ts >= RULES.pg_max_hold_h * HOUR) break;
    }
    if (j >= series.length) return null;
    const px = open(series[i]) - close(series[j]);
    return { pnl: px + fund - 2 * (ta + tb), px: r2(px), fund: r2(fund), exit_ts: series[j].ts, why: close(series[j]) > 0 ? 'gap_did_not_close_24h' : null };
  };
  const eps = episodes(series, (i) => open(series[i]) > costEst(series[i]) && open(series[i]) <= RULES.pg_suspect_bps, sim, T);
  return report(eps, { rule: 'enter when executable gap > fees + half spreads, exit when the closing gap <= 0 or 24h', hours: series.length });
}

// ---------- spot vs perp (index as spot) ----------
async function replaySpotPerp(sql, o, T) {
  const v = o.instruments[0].venue, side = o.metrics.side;
  const qh = await quoteHistory(sql, o.c, [v], T - HOUR);
  const t = takerOf(v).bps;
  const series = [...(qh[v]?.entries() || [])].sort((x, y) => x[0] - y[0]).map(([ts, q]) => ({ ts, ...q })).filter((r) => r.mark > 0 && r.index > 0 && r.f1h != null);
  const prem = (r) => (r.mark / r.index - 1) * 1e4;
  const cost = (r) => 2 * (t + SPOT_TAKER_BPS) + (r.bid > 0 && r.ask > 0 ? ((r.ask - r.bid) / ((r.ask + r.bid) / 2)) * 1e4 : 0);
  const sim = (i) => {
    const j = firstAtOrAfter(series, series[i].ts + RULES.sp_hold_h * HOUR);
    if (j < 0) return null;
    const fund = series.slice(i + 1, j + 1).reduce((x, r) => x + r.f1h * 1e4, 0);
    const conv = prem(series[i]) - prem(series[j]);
    return { pnl: side * (conv + fund) - cost(series[i]), conv: r2(side * conv), fund: r2(side * fund), exit_ts: series[j].ts, why: side * fund < 0 ? 'funding_flipped' : side * conv < 0 ? 'premium_widened' : null };
  };
  const eps = episodes(series, (i) => side * (prem(series[i]) + series[i].f1h * 1e4 * RULES.sp_hold_h) > cost(series[i]) && Math.abs(prem(series[i])) <= RULES.pg_suspect_bps, sim, T);
  return report(eps, { rule: `enter when premium + 24h funding > cost on the same side, exit after ${RULES.sp_hold_h}h`, hours: series.length });
}

// ---------- stablecoin peg ----------
function replayStablePeg(o, T, stables) {
  const rows = (stables?.[o.c] || []).filter((r) => r[0] + HOUR < T && r[0] >= T - RULES.history_days * DAY);
  const series = rows.map(([ts, c]) => ({ ts, px: c }));
  const side = o.instruments[0].side === 'long' ? 1 : -1;
  const dev = (r) => (r.px - 1) * 1e4;
  const sim = (i) => {
    let j = i + 1;
    for (; j < series.length; j++) if (Math.abs(dev(series[j])) <= RULES.st_threshold_bps / 4 || series[j].ts - series[i].ts >= RULES.st_max_hold_h * HOUR) break;
    if (j >= series.length) return null;
    return { pnl: side * (series[j].px - series[i].px) * 1e4 - 2 * SPOT_TAKER_BPS, exit_ts: series[j].ts + HOUR, why: Math.abs(dev(series[j])) > RULES.st_threshold_bps / 4 ? 'no_reversion_7d' : null };
  };
  const eps = episodes(series, (i) => side * -dev(series[i]) > RULES.st_threshold_bps, sim, T);
  return report(eps, { rule: `enter when ${side > 0 ? 'below' : 'above'} peg by > ${RULES.st_threshold_bps}bp, exit within ${RULES.st_threshold_bps / 4}bp of 1 or 7d`, hours: series.length });
}

// ---------- shocks: fade (pre registered) and follow (reported) ----------
async function replayShock(sql, o, T) {
  const v = o.instruments[0].venue;
  const qh = await quoteHistory(sql, o.c, [v], T - HOUR);
  const t = takerOf(v).bps;
  const series = [...(qh[v]?.entries() || [])].sort((x, y) => x[0] - y[0]).map(([ts, q]) => ({ ts, ...q })).filter((r) => r.mark > 0);
  const dpx = (i) => (i > 0 && series[i].ts - series[i - 1].ts === HOUR ? (series[i].mark / series[i - 1].mark - 1) * 100 : 0);
  const doi = (i) => (i > 0 && series[i].ts - series[i - 1].ts === HOUR && series[i - 1].oi > 0 && series[i].oi != null ? (series[i].oi / series[i - 1].oi - 1) * 100 : 0);
  const sig = (i) => (series[i].oi ?? 0) >= RULES.shock_min_oi_usd && (Math.abs(dpx(i)) >= RULES.shock_px_pct || Math.abs(doi(i)) >= RULES.shock_oi_pct);
  const follow = [];
  const sim = (i, i0, d) => {
    const startDir = dpx(i0) >= 0 ? 1 : -1;
    const j = firstAtOrAfter(series, series[i].ts + RULES.shock_follow_h * HOUR);
    if (j < 0) return null;
    const mv = (series[j].mark / series[i].mark - 1) * 1e4;
    if (d === 1) follow.push(startDir * mv - 2 * t);
    return { pnl: -startDir * mv - 2 * t, exit_ts: series[j].ts, why: startDir * mv > 0 ? 'move_continued' : null };
  };
  const eps = episodes(series, sig, sim, T);
  return report(eps, { rule: `fade the 1h move, exit after ${RULES.shock_follow_h}h (follow shown for contrast, not used for status)`, hours: series.length, follow_d1: summarize(follow) });
}

export async function replayOpp(sql, o, T, ext) {
  try {
    switch (o.type) {
      case 'funding_carry': return await replayFundingCarry(sql, o, T);
      case 'price_gap': return await replayPriceGap(sql, o, T);
      case 'spot_perp': return await replaySpotPerp(sql, o, T);
      case 'stable_peg': return replayStablePeg(o, T, ext?.stables);
      case 'shock': return await replayShock(sql, o, T);
      case 'vol_premium': return { episodes: null, delegated: 'vol_risk_premium', reason: { ko: '옵션 체결가·호가 이력이 없어 기회별 재현 대신 리서치 백테스트(vol_risk_premium)를 씁니다', en: 'No option fill or quote history, so the research backtest (vol_risk_premium) stands in' } };
      case 'yield_spike': return { episodes: null, reason: { ko: 'yield_pools 이력이 한 시점뿐이라 과거 재현이 불가능합니다', en: 'yield_pools holds a single snapshot, no history to replay' } };
      default: return { episodes: null };
    }
  } catch (e) { return { episodes: null, error: e.message }; }
}

// Realized vol (annualized %) from hourly marks over the 30 days before T.
export async function realizedVol(sql, T, venue = 'hyperliquid') {
  const out = {};
  for (const c of ['BTC', 'ETH']) {
    const qh = await quoteHistory(sql, c, [venue], T, 30);
    const s = [...(qh[venue]?.entries() || [])].sort((a, b) => a[0] - b[0]).filter(([, q]) => q.mark > 0);
    const rets = [];
    for (let i = 1; i < s.length; i++) if (s[i][0] - s[i - 1][0] === HOUR) rets.push(Math.log(s[i][1].mark / s[i - 1][1].mark));
    if (rets.length < 24 * 20) { out[c] = null; continue; }
    const m = rets.reduce((a, b) => a + b, 0) / rets.length;
    const sd = Math.sqrt(rets.reduce((a, b) => a + (b - m) ** 2, 0) / (rets.length - 1));
    out[c] = r2(sd * Math.sqrt(24 * 365) * 100);
  }
  return out;
}
