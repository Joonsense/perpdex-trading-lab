// Token unlock hypothesis test (paper research only, no orders).
// Hypothesis: large scheduled cliff unlocks to insiders or private sale buyers push the price down around
// the unlock date, so a short from before the unlock to shortly after earns more than costs.
// Everything here is pure: event extraction from DefiLlama emissions documents, symbol matching, the trade
// grid with costs and funding, and the event study. Fetching and caching live in scripts/fcunlock/run.mjs.

export const DAY = 86_400_000;

// Fixed before looking at results (2026-11-19).
export const UNLOCK = Object.freeze({
  categories: ['insiders', 'privateSale'],
  min_frac: 0.01,              // cliff to those categories >= 1% of the supply unlocked the day before
  merge_days: 3,               // cliffs of one token within 3 days are one event
  entry_days: [14, 7, 3, 1],   // short at the close of event day - E
  exit_days: [0, 1, 3, 7],     // cover at the close of event day + X
  notional_usd: 1000,
  taker_bp: 5,                 // per side per leg
  slip_bp: 5,                  // per side per leg, estimate
  study_window: 20,            // event study days before and after
});

const dayOf = (ms) => Math.floor(ms / DAY) * DAY;

// Unlocked supply at a time: sum of each documented section's cumulative `unlocked` at the last point <= t.
export function supplyAt(doc, tMs) {
  let s = 0;
  for (const sec of doc?.documentedData?.data || []) {
    let v = 0;
    for (const pt of sec.data || []) { if (pt.timestamp * 1000 <= tMs) v = pt.unlocked || 0; else break; }
    s += v;
  }
  return s;
}

// Cliff events to the chosen categories, merged within merge_days, sized as a fraction of the prior supply.
export function extractEvents(doc, cfg = UNLOCK) {
  const cats = new Set(cfg.categories);
  const raw = [];
  for (const ev of doc?.metadata?.unlockEvents || []) {
    const amt = (ev.cliffAllocations || []).filter((a) => cats.has(a.category)).reduce((s, a) => s + (+a.amount || 0), 0);
    if (amt > 0) raw.push({ t: ev.timestamp * 1000, amount: amt, recipients: (ev.cliffAllocations || []).filter((a) => cats.has(a.category)).map((a) => a.recipient) });
  }
  raw.sort((a, b) => a.t - b.t);
  const merged = [];
  for (const e of raw) {
    const last = merged.at(-1);
    if (last && e.t - last.t <= cfg.merge_days * DAY) { last.amount += e.amount; last.recipients.push(...e.recipients); }
    else merged.push({ ...e, recipients: [...e.recipients] });
  }
  const out = [];
  for (const e of merged) {
    const prior = supplyAt(doc, e.t - DAY);
    if (!(prior > 0)) continue;
    const frac = e.amount / prior;
    if (frac >= cfg.min_frac) out.push({ t: e.t, day: dayOf(e.t), amount: e.amount, prior_supply: prior, frac, recipients: [...new Set(e.recipients)] });
  }
  return out;
}

// Match a token symbol to a Binance USDT perp in the cached universe ({sym -> {k, f}}).
// Price check when both prices exist: llama current price vs the perp's last close within 0.4x..2.5x
// (after the 1000x contract scaling). Delisted perps (last close older than 45 days) cannot be checked.
export function matchPerp(symbol, llamaPrice, universe, nowMs) {
  if (!symbol) return null;
  const S = symbol.toUpperCase().replace(/[^A-Z0-9]/g, '');
  for (const [sym, mult] of [[`${S}USDT`, 1], [`1000${S}USDT`, 1000], [`1000000${S}USDT`, 1e6]]) {
    const d = universe[sym];
    if (!d?.k?.length) continue;
    const last = d.k.at(-1);
    const stale = nowMs - last[0] > 45 * DAY;
    if (!stale && llamaPrice > 0) {
      const r = last[4] / mult / llamaPrice;
      if (r < 0.4 || r > 2.5) return { sym, mult, checked: false, rejected: `price ratio ${r.toFixed(2)}` };
      return { sym, mult, checked: true };
    }
    return { sym, mult, checked: false };
  }
  return null;
}

// Daily close map and the funding list for one perp.
export function closes(k) { const m = new Map(); for (const r of k) m.set(dayOf(r[0]), r[4]); return m; }
export function fundingSum(f, fromMs, toMs) {  // short receives positive funding; sum over (from, to]
  let s = 0;
  for (const [ts, rate] of f) if (ts > fromMs && ts <= toMs) s += rate;
  return s;
}

// One trade: short at close of (event day - E), cover at close of (event day + X).
// Close of day d is at d + DAY. Requires both closes; the perp must exist at entry (no look ahead on listing).
export function trade(ev, perp, btc, E, X, hedged, cfg = UNLOCK) {
  const c = perp.closeMap, b = btc.closeMap;
  const dIn = ev.day - E * DAY, dOut = ev.day + X * DAY;
  const pIn = c.get(dIn), pOut = c.get(dOut);
  if (!(pIn > 0 && pOut > 0)) return null;
  const tIn = dIn + DAY, tOut = dOut + DAY;
  const N = cfg.notional_usd;
  const shortRet = -(pOut / pIn - 1);
  const fund = fundingSum(perp.f, tIn, tOut);
  const legCost = 2 * (cfg.taker_bp + cfg.slip_bp) / 1e4;
  let gross = shortRet + fund, cost = legCost, hedgeRet = 0, hedgeFund = 0;
  if (hedged) {
    const bIn = b.get(dIn), bOut = b.get(dOut);
    if (!(bIn > 0 && bOut > 0)) return null;
    hedgeRet = bOut / bIn - 1;
    hedgeFund = -fundingSum(btc.f, tIn, tOut);   // long pays positive funding
    gross += hedgeRet + hedgeFund;
    cost += legCost;
  }
  const net = gross - cost;
  return { entry_ts: tIn, exit_ts: tOut, short_ret: shortRet, funding: fund, hedge_ret: hedgeRet, hedge_funding: hedgeFund,
    gross_bp: gross * 1e4, net_bp: net * 1e4, net_usd: net * N, legs: hedged ? 2 : 1 };
}

export function gridConfigs(cfg = UNLOCK) {
  const out = [];
  for (const hedged of [false, true]) for (const E of cfg.entry_days) for (const X of cfg.exit_days) out.push({ id: `${hedged ? 'h' : 'u'}_E${E}_X${X}`, E, X, hedged });
  return out;
}

// Equity drawdown with capital = notional x legs x peak number of overlapping trades.
export function drawdown(trades, cfg = UNLOCK) {
  if (!trades.length) return { mdd: null, capital: 0 };
  const pts = [];
  for (const t of trades) { pts.push([t.entry_ts, 1, t.legs]); pts.push([t.exit_ts, -1, t.legs]); }
  pts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let open = 0, peakOpen = 0;
  for (const [, d, legs] of pts) { open += d * legs; peakOpen = Math.max(peakOpen, open); }
  const capital = peakOpen * cfg.notional_usd;
  const byExit = [...trades].sort((a, b) => a.exit_ts - b.exit_ts);
  let eq = capital, peak = capital, mdd = 0;
  for (const t of byExit) { eq += t.net_usd; peak = Math.max(peak, eq); mdd = Math.min(mdd, eq / peak - 1); }
  return { mdd, capital };
}

// Event study: mean daily abnormal return (token minus BTC, close to close) by relative day, t across events.
export function eventStudy(items, btc, W = UNLOCK.study_window) {
  const rows = [];
  for (let r = -W; r <= W; r++) {
    const xs = [];
    for (const { ev, perp } of items) {
      const d = ev.day + r * DAY, prev = d - DAY;
      const p1 = perp.closeMap.get(d), p0 = perp.closeMap.get(prev), b1 = btc.closeMap.get(d), b0 = btc.closeMap.get(prev);
      if (p1 > 0 && p0 > 0 && b1 > 0 && b0 > 0) xs.push((p1 / p0 - 1) - (b1 / b0 - 1));
    }
    const n = xs.length, mean = n ? xs.reduce((s, x) => s + x, 0) / n : null;
    const sd = n > 2 ? Math.sqrt(xs.reduce((s, x) => s + (x - mean) ** 2, 0) / (n - 1)) : null;
    rows.push({ rel: r, n, mean_bp: mean == null ? null : mean * 1e4, t: sd ? mean / (sd / Math.sqrt(n)) : null });
  }
  let cum = 0;
  for (const row of rows) { cum += row.mean_bp || 0; row.car_bp = cum; }
  return rows;
}

// Placebo: the same token at dates with no qualifying unlock nearby. Offsets are fixed; a placebo day is kept
// only if no real event of that token lies within `gap` days (any size, so small cliffs do not leak in).
export const PLACEBO = Object.freeze({ offsets: [-90, -60, -40, 40, 60, 90], gap: 20 });
export function placeboDays(evDay, tokenEventDays, cfg = PLACEBO) {
  return cfg.offsets.map((o) => evDay + o * DAY).filter((d) => tokenEventDays.every((e) => Math.abs(e - d) > cfg.gap * DAY));
}

// Matched test: per event, unlock trade net minus the mean of its placebo trades (same token, same rule).
// t over events, plus the same split by event date as the grid (first 60% in sample).
export function matchedDiff(pairs, splitTs) {
  const tOf = (xs) => {
    const n = xs.length; if (n < 3) return { n, mean: null, t: null };
    const m = xs.reduce((s, x) => s + x, 0) / n, sd = Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (n - 1));
    return { n, mean: m, t: sd > 0 ? m / (sd / Math.sqrt(n)) : null };
  };
  const d = pairs.filter((p) => p.placebo.length).map((p) => ({ ts: p.real.exit_ts, v: p.real.net_bp - p.placebo.reduce((s, x) => s + x.net_bp, 0) / p.placebo.length,
    pl: p.placebo.reduce((s, x) => s + x.net_bp, 0) / p.placebo.length }));
  return { all: tOf(d.map((x) => x.v)), is: tOf(d.filter((x) => x.ts < splitTs).map((x) => x.v)), oos: tOf(d.filter((x) => x.ts >= splitTs).map((x) => x.v)),
    placebo_mean_bp: d.length ? d.reduce((s, x) => s + x.pl, 0) / d.length : null };
}

// Market control with full coverage: equal weighted daily index of every perp in the universe except BTC,
// daily returns clipped to +-50% against bad prints. Returns Map(day -> index level).
export function altIndex(perps, clip = 0.5) {
  const sums = new Map();
  for (const p of perps) {
    let prev = null, prevDay = null;
    for (const r of p.k) {
      const d = Math.floor(r[0] / DAY) * DAY;
      if (prev > 0 && r[4] > 0 && d - prevDay === DAY) {
        const x = Math.max(-clip, Math.min(clip, r[4] / prev - 1));
        const s = sums.get(d) || [0, 0]; s[0] += x; s[1]++; sums.set(d, s);
      }
      prev = r[4]; prevDay = d;
    }
  }
  const idx = new Map();
  let lvl = 1;
  for (const d of [...sums.keys()].sort((a, b) => a - b)) { const [s, n] = sums.get(d); if (n >= 10) lvl *= 1 + s / n; idx.set(d, lvl); }
  return idx;
}

// Token short minus alt basket short over the same trade window, price only (funding is excluded on both sides).
export function excessVsBasket(ev, perp, idx, E, X) {
  const dIn = ev.day - E * DAY, dOut = ev.day + X * DAY;
  const pIn = perp.closeMap.get(dIn), pOut = perp.closeMap.get(dOut), iIn = idx.get(dIn), iOut = idx.get(dOut);
  if (!(pIn > 0 && pOut > 0 && iIn > 0 && iOut > 0)) return null;
  return { exit_ts: dOut + DAY, net_usd: ((iOut / iIn - 1) - (pOut / pIn - 1)) * 1000, bp: ((iOut / iIn - 1) - (pOut / pIn - 1)) * 1e4 };
}
