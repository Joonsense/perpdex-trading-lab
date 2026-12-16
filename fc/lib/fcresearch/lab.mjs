// Replay lab. One run of a strategy:
//   pass 1  every grid point on every available item, base scenario (taker, $1k per leg)
//   select  the grid point with the best pooled IS t-stat among those with IS n >= MIN_IS_N
//           (OOS trades of the other grid points are produced but never looked at for selection)
//   pass 2  the chosen point under stress scenarios; OOS metrics per scenario, per item, per regime
//   judge   class rules below are fixed before any result is seen and never relaxed for empty results
// All money is deterministic accounting from backtest.simulate. Nothing here estimates a fill.

import fs from 'node:fs';
import { simulate, metrics, deflatedSharpe, slim } from './backtest.mjs';
import { bars, rolling, clearCache, HOUR } from './panel.mjs';
import { STRATEGIES, UNTESTABLE, T } from './strategies.mjs';
import { p, writeJson, readJson, appendExperiment, DAY } from './store.mjs';

export const MIN_IS_N = 30;
export const SCENARIOS = [
  { id: 'base', title: 'taker $1k', o: {} },
  { id: 'maker', title: 'maker entry (trade through proxy)', o: { mode: 'maker' } },
  { id: 'size10k', title: 'taker $10k per leg', o: { notional: 10_000 } },
  { id: 'size100k', title: 'taker $100k per leg', o: { notional: 100_000 } },
  { id: 'cost2x', title: 'fees and slippage x2', o: { costMult: 2, feeMult: 2 } },
  { id: 'latency1', title: 'one bar later fill', o: { latency: 1 } },
];
export const CLASS_RULES = {
  candidate: 'OOS mean > 0 and bootstrap CI95 low > 0 and IS mean > 0 and OOS n >= 20 and latency1 OOS mean > 0 and DSR >= 0.5',
  watch: 'OOS mean > 0 and IS mean > 0 but at least one candidate check fails',
  reject: 'any other result with trades',
  unverifiable: 'no data for any item, or no trades in IS or OOS',
};
export const GRADE_NOTE = 'Grades: B = settled funding + book sample costs, C = assumed costs, C- = trade closes used as quotes, X = cannot be tested. Never A: no period has full quotes and queue data.';

const toBps = (m, notional = 1000) => (m && m.n ? m.mean / notional * 1e4 : null);
const splitTrades = (trades, item) => ({ is: trades.filter((t) => t.t_signal < item.split), oos: trades.filter((t) => t.t_signal >= item.split) });

// ---------- regimes: BTC 7 d realized vol tercile (cut points from IS only) and 30 d trend sign ----------
let regimeCache = null;
export function regimeModel() {
  if (regimeCache) return regimeCache;
  const B = bars('binance', 'BTC', '1h', T.h1_from, T.end);
  if (!B || !B.n) return (regimeCache = { tag: () => 'na', cuts: null });
  const ret = new Float64Array(B.n).fill(NaN);
  for (let i = 1; i < B.n; i++) if (B.c[i] > 0 && B.c[i - 1] > 0) ret[i] = Math.log(B.c[i] / B.c[i - 1]);
  const sq = ret.map((r) => r * r);
  const vol = rolling(sq, 168).mean; // causal
  const isVols = [];
  for (let i = 0; i < B.n; i++) if (B.ts[i] < T.h1_split && Number.isFinite(vol[i])) isVols.push(vol[i]);
  isVols.sort((a, b) => a - b);
  const cuts = [isVols[Math.floor(isVols.length / 3)], isVols[Math.floor((2 * isVols.length) / 3)]];
  const tag = (t) => {
    let i = Math.min(B.n - 1, Math.floor((t - B.t0) / B.step) - 1); // last bar closed before t
    if (i < 720) return 'na';
    const v = vol[i];
    if (!Number.isFinite(v) || !(B.c[i] > 0) || !(B.c[i - 720] > 0)) return 'na';
    const vt = v < cuts[0] ? 'vol_low' : v < cuts[1] ? 'vol_mid' : 'vol_high';
    return `${vt}|${B.c[i] >= B.c[i - 720] ? 'up' : 'down'}`;
  };
  return (regimeCache = { tag, cuts: cuts.map((c) => +(Math.sqrt(c * 24 * 365) * 100).toFixed(1)) }); // annualized %
}

function byKey(trades, keyFn) {
  const g = {};
  for (const t of trades) (g[keyFn(t)] ||= []).push(t);
  return Object.fromEntries(Object.entries(g).map(([k, v]) => [k, slim(metrics(v, { boot: 0 }))]));
}

export function classify(r) {
  if (!r.is || !r.oos || !r.is.n || !r.oos.n) return { cls: 'unverifiable', why: ['no trades in IS or OOS'] };
  const fails = [];
  if (!(r.oos.mean > 0)) fails.push('OOS mean <= 0');
  if (!(r.is.mean > 0)) fails.push('IS mean <= 0');
  if (!(r.oos.ci95 && r.oos.ci95[0] > 0)) fails.push('OOS CI95 low <= 0');
  if (!(r.oos.n >= 20)) fails.push(`OOS n ${r.oos.n} < 20`);
  if (!(r.scenarios?.latency1?.oos?.mean > 0)) fails.push('latency1 OOS mean <= 0');
  if (!(r.dsr?.dsr >= 0.5)) fails.push(`DSR ${r.dsr ? r.dsr.dsr.toFixed(2) : 'na'} < 0.5`);
  if (!fails.length) return { cls: 'candidate', why: [] };
  if (r.oos.mean > 0 && r.is.mean > 0) return { cls: 'watch', why: fails };
  return { cls: 'reject', why: fails };
}

// where the money went, and the main reason it failed
function attribution(m) {
  if (!m || !m.n) return null;
  const cost = m.fees + m.slip;
  return {
    gross: m.gross, funding: m.funding, fees: m.fees, slip: m.slip, net: m.net,
    edge_before_cost: m.gross + m.funding,
    cost_share: m.gross + m.funding > 0 ? +(cost / (m.gross + m.funding)).toFixed(2) : null,
    verdict: m.gross + m.funding <= 0 ? 'no edge before costs' : m.net <= 0 ? 'edge exists but costs exceed it' : 'edge survives costs',
  };
}

function followUps(r) {
  const out = [];
  const a = r.attribution_oos;
  if (r.class === 'unverifiable') out.push('collect the missing data listed under unavailable');
  if (a?.verdict === 'edge exists but costs exceed it') out.push('test maker entry on a real book (queue data) or a lower fee tier; edge before costs is positive');
  if (a?.verdict === 'no edge before costs') out.push('drop or change the signal; costs are not the problem');
  if (r.class === 'watch') out.push('forward paper on the chosen parameters to grow OOS n; do not retune');
  if (r.class === 'candidate') out.push('forward paper with virtual allocation; compare live fills to the replay');
  if (r.scenarios?.size100k?.oos?.mean < 0 && r.oos?.mean > 0) out.push('capacity: profit disappears at $100k per leg');
  return out;
}

const slimTrade = (t) => ({
  slot: t.slot, sym: t.sym, t_signal: t.t_signal, t_entry: t.t_entry, t_exit: t.t_exit, reason: t.reason, entry_mode: t.entry_mode,
  hours: +t.hours.toFixed(3), legs: t.legs.map((L) => ({ ...L, gross: +L.gross.toFixed(4), funding: +L.funding.toFixed(4) })),
  gross: +t.gross.toFixed(4), funding: +t.funding.toFixed(4), fees: +t.fees.toFixed(4), slip: +t.slip.toFixed(4), net: +t.net.toFixed(4),
  capital: t.capital, settlements: t.settlements, slip_basis: t.slip_basis, meta: t.meta,
});

export function runStrategy(S, U, { log = () => {}, maxItems = Infinity } = {}) {
  const t0 = Date.now();
  const items = S.items(U).slice(0, maxItems);
  const avail = [], unavailable = [];
  for (const it of items) { const why = S.available(it); if (why) unavailable.push({ key: it.key, ...why }); else avail.push(it); }
  const base = { id: S.id, family: S.family, version: S.version, title: S.title, hypothesis: S.hypothesis, rationale: S.rationale, data_needs: S.data_needs, grade: S.grade, items_total: items.length, items_run: avail.map((i) => i.key), unavailable, rules: CLASS_RULES, min_is_n: MIN_IS_N };
  if (!avail.length) return { ...base, class: 'unverifiable', why: ['no item has the data'], trials: [], elapsed_s: 0 };

  // ---- pass 1 ----
  const trials = [];
  S.grid.forEach((P, gi) => {
    const is = [], oos = [];
    let signals = 0;
    for (const it of avail) {
      const en = S.entries(it, P);
      signals += en.length;
      const { trades } = simulate(en, {});
      const s = splitTrades(trades, it);
      is.push(...s.is); oos.push(...s.oos);
    }
    const mi = metrics(is, { boot: 0 });
    trials.push({ gi, params: P, signals, is: slim(mi), is_bps: toBps(mi), is_sr: mi.n ? mi.sharpe_trade : 0, _oos: oos.length });
    log(`  ${S.id} grid ${gi + 1}/${S.grid.length} ${JSON.stringify(P)} IS n=${mi.n || 0} mean=${mi.n ? mi.mean.toFixed(3) : '-'} t=${mi.n ? mi.t.toFixed(2) : '-'}`);
  });
  const eligible = trials.filter((t) => t.is.n >= MIN_IS_N);
  const pool = eligible.length ? eligible : trials.filter((t) => t.is.n > 0);
  if (!pool.length) return { ...base, class: 'unverifiable', why: ['no IS trades for any grid point'], trials: trials.map(({ _oos, ...t }) => t), elapsed_s: (Date.now() - t0) / 1000 };
  const best = pool.reduce((a, b) => (b.is.t > a.is.t ? b : a));
  const P = best.params;

  // ---- pass 2 ----
  const scen = {};
  let baseTrades = null;
  for (const sc of SCENARIOS) {
    const all = [];
    const st = { signals: 0, skipped_busy: 0, skipped_data: 0, maker_missed: 0, hedge_fail: 0 };
    for (const it of avail) {
      const { trades, stats } = simulate(S.entries(it, P), sc.o);
      for (const k in st) st[k] += stats[k] || 0;
      for (const t of trades) { t._split = it.split; all.push(t); }
    }
    const is = all.filter((t) => t.t_signal < t._split), oos = all.filter((t) => t.t_signal >= t._split);
    const notional = sc.o.notional || 1000;
    const mi = metrics(is, { boot: sc.id === 'base' ? 2000 : 500 }), mo = metrics(oos, { boot: sc.id === 'base' ? 2000 : 500 });
    scen[sc.id] = { title: sc.title, stats: st, is: slim(mi), oos: slim(mo), is_bps: toBps(mi, notional), oos_bps: toBps(mo, notional), _mi: mi, _mo: mo };
    if (sc.id === 'base') baseTrades = { is, oos, mi, mo };
  }
  const { is, oos, mi, mo } = baseTrades;
  const dsr = deflatedSharpe(mi.sharpe_trade || 0, mi.n || 0, mi.skew || 0, mi.kurt || 3, trials.filter((t) => t.is.n > 1).map((t) => t.is_sr));
  const R = regimeModel();
  for (const t of [...is, ...oos]) t.regime = R.tag(t.t_signal);
  const res = {
    ...base,
    params: P, selected_by: `max IS t-stat among ${eligible.length ? `grid points with IS n >= ${MIN_IS_N}` : 'all grid points with trades (none reached the minimum)'}`,
    trials: trials.map(({ _oos, ...t }) => t), n_trials: trials.length,
    is: slim(mi), oos: slim(mo), is_bps: toBps(mi), oos_bps: toBps(mo),
    oos_bps_per_capital_hour: mo.n ? mo.bps_per_capital_hour : null,
    dsr: dsr ? { dsr: +dsr.dsr.toFixed(3), sr0: +dsr.sr0.toFixed(4), trials: dsr.trials } : null,
    scenarios: Object.fromEntries(Object.entries(scen).map(([k, v]) => [k, { title: v.title, stats: v.stats, is: v.is, oos: v.oos, is_bps: v.is_bps, oos_bps: v.oos_bps }])),
    by_item_oos: byKey(oos, (t) => t.slot), by_item_is: byKey(is, (t) => t.slot),
    by_regime_oos: byKey(oos, (t) => t.regime), by_regime_is: byKey(is, (t) => t.regime), regime_cuts_annual_vol_pct: R.cuts,
    by_reason_oos: mo.n ? slim(mo).reasons : null,
    attribution_is: attribution(mi), attribution_oos: attribution(mo),
    splits: [...new Set(avail.map((i) => new Date(i.split).toISOString().slice(0, 10)))],
    periods: [...new Set(avail.map((i) => `${new Date(i.from).toISOString().slice(0, 10)}..${new Date(i.to).toISOString().slice(0, 10)}`))],
    elapsed_s: (Date.now() - t0) / 1000,
  };
  const c = classify(res);
  res.class = c.cls; res.why = c.why;
  res.follow_ups = followUps(res);
  res._trades = { is: is.map(slimTrade), oos: oos.map(slimTrade) };
  return res;
}

// daily net P&L per strategy (OOS, base) -> correlation and a combined book
export function combine(results) {
  const series = {};
  for (const r of results) {
    if (!r._trades?.oos?.length) continue;
    const d = {};
    for (const t of r._trades.oos) { const k = Math.floor(t.t_exit / DAY); d[k] = (d[k] || 0) + t.net; }
    series[r.id] = d;
  }
  const ids = Object.keys(series);
  const days = [...new Set(ids.flatMap((i) => Object.keys(series[i]).map(Number)))].sort((a, b) => a - b);
  const vec = (id) => days.map((k) => series[id][k] || 0);
  const corr = {};
  for (const a of ids) for (const b of ids) {
    if (a >= b) continue;
    const x = vec(a), y = vec(b), n = x.length;
    const mx = x.reduce((s, v) => s + v, 0) / n, my = y.reduce((s, v) => s + v, 0) / n;
    let sxy = 0, sxx = 0, syy = 0;
    for (let i = 0; i < n; i++) { sxy += (x[i] - mx) * (y[i] - my); sxx += (x[i] - mx) ** 2; syy += (y[i] - my) ** 2; }
    corr[`${a}|${b}`] = sxx && syy ? +(sxy / Math.sqrt(sxx * syy)).toFixed(3) : null;
  }
  // virtual allocation: equal weight over strategies whose IS mean > 0 (decided on IS only)
  const chosen = results.filter((r) => r.is?.mean > 0 && series[r.id]).map((r) => r.id);
  let eq = 0, peak = 0, mdd = 0;
  const curve = days.map((k) => { const v = chosen.reduce((s, id) => s + (series[id][k] || 0), 0) / Math.max(1, chosen.length); eq += v; peak = Math.max(peak, eq); mdd = Math.min(mdd, eq - peak); return [k * DAY, +eq.toFixed(3)]; });
  const daily = days.map((k) => chosen.reduce((s, id) => s + (series[id][k] || 0), 0) / Math.max(1, chosen.length));
  const m = daily.reduce((s, v) => s + v, 0) / Math.max(1, daily.length);
  const sd = Math.sqrt(daily.reduce((s, v) => s + (v - m) ** 2, 0) / Math.max(1, daily.length - 1));
  return { strategies: ids, corr, combo: { members: chosen, rule: 'equal weight over strategies with IS mean > 0 (IS only, no OOS peeking)', days: days.length, net: +eq.toFixed(2), mdd: +mdd.toFixed(2), daily_sharpe: sd ? +(m / sd).toFixed(3) : null, curve } };
}

export function ranking(results) {
  const order = { candidate: 0, watch: 1, reject: 2, unverifiable: 3 };
  return results
    .filter((r) => r.oos?.n || r.class === 'unverifiable')
    .map((r) => ({
      id: r.id, title: r.title, class: r.class, why: r.why, grade: r.grade?.split(':')[0],
      oos_n: r.oos?.n ?? 0, oos_net: r.oos?.net ?? null, oos_bps: r.oos_bps, oos_ci95: r.oos?.ci95 ?? null, oos_ci95_bps: r.oos?.ci95 ? r.oos.ci95.map((x) => +(x / 1000 * 1e4).toFixed(2)) : null,
      oos_median: r.oos?.median ?? null, oos_p05: r.oos?.p05 ?? null, oos_mdd: r.oos?.mdd ?? null,
      oos_win: r.oos?.win ?? null, oos_clusters: r.oos?.clusters ?? null, avg_hours: r.oos?.avg_hours ?? null,
      bps_per_capital_hour: r.oos_bps_per_capital_hour, is_bps: r.is_bps, dsr: r.dsr?.dsr ?? null,
      latency1_bps: r.scenarios?.latency1?.oos_bps ?? null, maker_bps: r.scenarios?.maker?.oos_bps ?? null,
      cost2x_bps: r.scenarios?.cost2x?.oos_bps ?? null, size100k_bps: r.scenarios?.size100k?.oos_bps ?? null,
      edge_verdict: r.attribution_oos?.verdict ?? null,
    }))
    .sort((a, b) => order[a.class] - order[b.class] || (b.oos_bps ?? -1e9) - (a.oos_bps ?? -1e9));
}

// full batch: writes runs/<exp>/result.json, runs/<exp>/<strategy>.trades.json, appends experiments.jsonl
export function runBatch(U, { only = null, log = console.log, tag = '' } = {}) {
  const exp = `exp-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 13)}${tag ? '-' + tag : ''}`;
  const dir = p('runs', exp);
  fs.mkdirSync(dir, { recursive: true });
  const results = [];
  for (const S of STRATEGIES) {
    if (only && !only.includes(S.id)) continue;
    log(`[${S.id}] ${S.title}  grid ${S.grid.length}`);
    let r;
    try { r = runStrategy(S, U, { log }); } catch (e) { r = { id: S.id, title: S.title, class: 'unverifiable', why: [`error: ${e.message}`] }; log(e.stack); }
    clearCache();
    if (r._trades) writeJson(`${dir}/${S.id}.trades.json`, r._trades);
    results.push(r);
    const { _trades, trials, ...rec } = r;
    appendExperiment({ exp, at: new Date().toISOString(), kind: 'strategy_run', ...rec, trials_summary: (trials || []).map((t) => ({ params: t.params, is_n: t.is.n, is_mean: t.is.mean, is_t: t.is.t })) });
    log(`[${S.id}] -> ${r.class} OOS n=${r.oos?.n ?? 0} bps/trade=${r.oos_bps?.toFixed?.(2) ?? '-'} ${r.why?.join('; ') ?? ''} (${r.elapsed_s ?? 0}s)`);
  }
  const prev = readJson(`${p('runs')}/latest.json`, null);
  const keepOld = prev && only ? (readJson(`${p('runs', prev.exp)}/result.json`, { results: [] }).results || []).filter((r) => !only.includes(r.id)) : [];
  const merged = [...keepOld, ...results.map(({ _trades, ...r }) => ({ ...r, trades_file: _trades ? `${exp}/${r.id}.trades.json` : null }))];
  // trades from carried-over strategies stay in their own run folder
  for (const r of keepOld) r.trades_file ||= null;
  const full = [...keepOld.map((r) => ({ ...r, _trades: r.trades_file ? readJson(p('runs', r.trades_file), null) : null })), ...results];
  const out = {
    exp, at: new Date().toISOString(), universe: U, periods: T, scenarios: SCENARIOS.map(({ id, title }) => ({ id, title })),
    rules: CLASS_RULES, grade_note: GRADE_NOTE, untestable: UNTESTABLE,
    results: merged, ranking: ranking(merged), combination: combine(full),
    experiments_total: merged.reduce((a, r) => a + (r.n_trials || 0) * Math.max(1, r.items_run?.length || 0), 0),
  };
  writeJson(`${dir}/result.json`, out);
  writeJson(`${p('runs')}/latest.json`, { exp, at: out.at });
  return out;
}
