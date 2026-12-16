// Read only HTTP handlers for the Quant Intelligence Terminal (/api/terminal/*).
// Reads the research store only (runs, audit_basis.json, funding_correction.json, studies.json, catalog.json).
// No network, no DB, no exchange, no writes. Everything else is delegated to researchApi (/api/research/*).
import fs from 'node:fs';
import { p, readJson, tradesPath, RESEARCH_DIR } from './store.mjs';
import { buildVerdicts, STATUS, MAKER_NOTE } from './verdicts.mjs';
import { AREAS, HYPOTHESES } from './hypotheses.mjs';
import { bi } from './i18n_audit.mjs';

const ID = /^[\w.-]{1,80}$/;
const cache = new Map();
function json(file) {
  if (!fs.existsSync(file)) return null;
  const mt = fs.statSync(file).mtimeMs;
  const c = cache.get(file);
  if (c && c.mt === mt) return c.v;
  const v = JSON.parse(fs.readFileSync(file, 'utf8'));
  cache.set(file, { mt, v });
  return v;
}
const latestExp = () => readJson(p('runs', 'latest.json'))?.exp ?? null;
const bad = (m) => Object.assign(new Error(m), { code: 400 });
const r2 = (x) => (Number.isFinite(x) ? Math.round(x * 100) / 100 : null);

function runOf(exp) {
  if (!ID.test(exp || '')) throw bad('bad exp');
  return json(p('runs', exp, 'result.json'));
}
function verdictsOf(exp) {
  const result = runOf(exp);
  if (!result) return null;
  return buildVerdicts({ result, audit: json(p('audit_basis.json')), studies: json(p('studies.json')), fcorr: json(p('funding_correction.json')), breadth: json(p('breadth.json')), breadthHoldout: json(p('breadth_holdout.json')) });
}

// Strategy leaderboard: net of costs, with risk and every cost scenario. Maker scenario is an assumption.
function leaderboard(result, V) {
  const st = new Map(V.items.map((i) => [i.id, i]));
  return result.results.map((e) => {
    const v = st.get(e.id);
    const sc = Object.fromEntries(Object.entries(e.scenarios || {}).map(([k, s]) => [k, r2(s?.oos_bps)]));
    return {
      id: e.id, title: e.title, family: e.family, area: v?.area ?? null, status: v?.status ?? 'data_insufficient', lab_class: e.class, grade: e.grade,
      params: e.params, n_trials: e.n_trials, items: e.items_run?.length ?? 0,
      is_n: e.is?.n ?? 0, oos_n: e.oos?.n ?? 0, oos_clusters: e.oos?.clusters ?? 0,
      is_bps: r2(e.is_bps), oos_bps: r2(e.oos_bps),
      oos_ci95_bps: e.oos?.ci95 ? e.oos.ci95.map((x) => r2(x * 10)) : null,
      oos_net_usd: r2(e.oos?.net), oos_mdd_usd: r2(e.oos?.mdd), oos_win: e.oos?.win ?? null, oos_worst_usd: r2(e.oos?.worst),
      avg_hours: r2(e.oos?.avg_hours ?? e.is?.avg_hours),
      cost_usd: r2((e.oos?.fees ?? 0) + (e.oos?.slip ?? 0)), gross_usd: r2(e.oos?.gross), funding_usd: r2(e.oos?.funding),
      dsr: e.dsr?.dsr ?? null, dsr_trials: e.dsr?.trials ?? null,
      scenarios: sc, maker_assumed: true,
      why: e.why || [],
    };
  });
}

// Equity curve of one strategy (cumulative net USD per $1k trade), optional period filter.
function equity(exp, id, from, to) {
  if (!ID.test(id || '')) throw bad('bad id');
  const f = tradesPath(exp, id);
  const tr = f ? json(f) : null;
  if (!tr) return null;
  const out = {};
  for (const side of ['is', 'oos']) {
    let c = 0, peak = 0, mdd = 0;
    const pts = [];
    for (const t of (tr[side] || []).slice().sort((a, b) => a.t_exit - b.t_exit)) {
      if (from && t.t_exit < from) continue;
      if (to && t.t_exit > to) continue;
      c += t.net; peak = Math.max(peak, c); mdd = Math.min(mdd, c - peak);
      pts.push([t.t_exit, r2(c)]);
    }
    out[side] = { n: pts.length, net: r2(c), mdd: r2(mdd), points: pts };
  }
  return { exp, id, from: from || null, to: to || null, ...out };
}

function auditView(a) {
  if (!a) return { empty: true };
  return {
    exp: a.exp, at: a.at, strategy: a.strategy, params: a.params, verdict: a.verdict, verdict_text: bi(a.verdict_text),
    latency_sweep: a.latency_sweep, events: a.events, findings: (a.findings || []).map(bi), needed_to_resolve: bi(a.needed_to_resolve),
    trades: a.trades,
  };
}

function fundingView(f) {
  if (!f) return { empty: true };
  const m = f.runs?.find((x) => x.trades_n) || f.runs?.[0];
  if (!m) return { empty: true };
  return {
    at: f.at, source: f.source, run: m.run, trades_n: m.trades_n, totals: m.totals, verifiable: m.verifiable, phantom: m.phantom, verifiable_all: m.verifiable_all,
    unverifiable: m.unverifiable, selection: m.selection, by_venue: m.by_venue, by_symbol: (m.by_symbol || []).slice(0, 20), top_excess_share: m.top_excess_share,
    cause: (f.cause || []).map(bi),
  };
}

function studiesView(s) {
  if (!s) return { empty: true };
  const thin = (a, n = 400) => { if (!a || a.length <= n) return a || []; const k = Math.ceil(a.length / n); return a.filter((_, i) => i % k === 0); };
  const vrp = Object.fromEntries(Object.entries(s.vrp || {}).map(([c, v]) => [c, { ...v, series: thin(v.series) }]));
  return { at: s.at, vrp, rates: s.rates };
}

function quality() {
  const cat = json(p('catalog.json'));
  if (!cat) return { empty: true };
  const series = cat.series.map((s) => ({ venue: s.venue, symbol: s.symbol, kind: s.kind, res: s.res, rows: s.rows, first: s.first_ts, last: s.last_ts, source: s.source, license: s.license,
    grade: s.dq?.grade ?? 'unknown', missing_frac: s.dq?.missing_frac ?? null, rows_with_nan: s.dq?.rows_with_nan ?? null, largest_gap: s.dq?.largest_gaps?.[0] ?? null, availability_rule: s.availability_rule || null, coverage_note: s.coverage_note || null }));
  const grades = {};
  for (const s of series) grades[s.grade] = (grades[s.grade] || 0) + 1;
  return { built_at: cat.built_at, period: cat.period, universe: cat.universe, failures: cat.failures, grades, series };
}

function overview(exp, result, V) {
  const fc = fundingView(json(p('funding_correction.json')));
  const au = json(p('audit_basis.json'));
  const q = quality();
  return {
    exp, at: result.at, periods: result.periods, universe: result.universe, experiments_total: result.experiments_total,
    counts: V.counts, status: V.status, maker_note: V.maker_note, independence: V.independence,
    top: V.items.filter((i) => i.status === 'validated' || i.status === 'promising_unverified').map((i) => ({ id: i.id, title: i.title, area: i.area, status: i.status, oos_bps: i.oos_bps, effective_n: i.effective_n, reason: i.reason })),
    corrections: {
      basis: au ? { verdict: au.verdict, base_bps: au.latency_sweep?.[0]?.oos_bps ?? null, lat1_bps: au.latency_sweep?.find((x) => x.latency_bars === 1)?.oos_bps ?? null, events: au.events?.length ?? null, oos_n: au.trades?.filter((t) => t.side === 'oos').length ?? null } : null,
      funding: fc.empty ? null : { before: fc.totals, ratio: fc.verifiable?.ratio ?? null, ratio_all: fc.verifiable_all?.ratio ?? null, phantom: fc.phantom },
    },
    combination: result.combination ? { strategies: result.combination.strategies, corr: result.combination.corr } : null,
    quality: q.empty ? null : { series: q.series.length, grades: q.grades, failures: q.failures?.length ?? 0, built_at: q.built_at },
  };
}

export function terminalApi(u) {
  const q = u.searchParams;
  const path = u.pathname.replace(/^\/api\/terminal/, '');
  const exp = q.get('exp') || latestExp();
  const need = () => {
    if (!exp) return { code: 200, body: { empty: true, note: 'no batch yet: node scripts/fcresearch/research.mjs', store: RESEARCH_DIR } };
    const result = runOf(exp);
    if (!result) return { code: 404, body: { error: 'no result for ' + exp } };
    return { result, V: verdictsOf(exp) };
  };
  switch (path) {
    case '/overview': { const n = need(); return n.code ? n : { code: 200, body: overview(exp, n.result, n.V) }; }
    case '/verdicts': { const n = need(); return n.code ? n : { code: 200, body: n.V }; }
    case '/leaderboard': { const n = need(); return n.code ? n : { code: 200, body: { exp, maker_note: MAKER_NOTE, status: STATUS, rows: leaderboard(n.result, n.V) } }; }
    case '/hypotheses': return { code: 200, body: { areas: AREAS, hypotheses: HYPOTHESES } };
    case '/audit': return { code: 200, body: auditView(json(p('audit_basis.json'))) };
    case '/funding': return { code: 200, body: fundingView(json(p('funding_correction.json'))) };
    case '/studies': return { code: 200, body: studiesView(json(p('studies.json'))) };
    case '/breadth': { const b = json(p('breadth.json')); return b ? { code: 200, body: b } : { code: 404, body: { error: 'no breadth study' } }; }
    case '/quality': return { code: 200, body: quality() };
    case '/equity': {
      if (!exp) return { code: 404, body: { error: 'no run' } };
      runOf(exp);
      const from = Number(q.get('from')) || 0, to = Number(q.get('to')) || 0;
      const e = equity(exp, q.get('id'), from, to);
      return e ? { code: 200, body: e } : { code: 404, body: { error: 'no trades' } };
    }
    default: return null;
  }
}
