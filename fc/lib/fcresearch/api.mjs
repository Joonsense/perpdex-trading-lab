// Read only HTTP handlers for the research dashboard (/research). Reads the research store only:
// catalog.json, runs/<exp>/, experiments.jsonl, diagnosis.json and the series files (trade replay).
// No network, no DB, no exchange, no writes.
import fs from 'node:fs';
import { p, readJson, tradesPath, RESEARCH_DIR, HOUR, MIN } from './store.mjs';
import { bars, fundingSeries, lowerBound } from './panel.mjs';
import { STRATEGIES, UNTESTABLE, T } from './strategies.mjs';
import { FEES } from './costs.mjs';
import { SCENARIOS, CLASS_RULES, GRADE_NOTE } from './lab.mjs';

const ID = /^[\w.-]{1,80}$/;
const cache = new Map();
function cached(file, fn) {
  if (!fs.existsSync(file)) return null;
  const mt = fs.statSync(file).mtimeMs;
  const c = cache.get(file);
  if (c && c.mt === mt) return c.v;
  const v = fn(file);
  cache.set(file, { mt, v });
  return v;
}
const json = (f) => cached(f, (x) => JSON.parse(fs.readFileSync(x, 'utf8')));
const expDir = (exp) => { if (!ID.test(exp || '')) throw Object.assign(new Error('bad exp'), { code: 400 }); return p('runs', exp); };
const latestExp = () => readJson(p('runs', 'latest.json'))?.exp ?? null;

function catalogView() {
  const cat = json(p('catalog.json'));
  if (!cat) return null;
  const series = cat.series.map((s) => ({ venue: s.venue, symbol: s.symbol, kind: s.kind, res: s.res, rows: s.rows, first: s.first_ts, last: s.last_ts, source: s.source, license: s.license, dq: s.dq, availability_rule: s.availability_rule, coverage_note: s.coverage_note || null }));
  return { built_at: cat.built_at, universe: cat.universe, period: cat.period, failures: cat.failures, http: cat.http, instruments: cat.instruments, samples: cat.samples, series };
}

function experiments(limit = 500) {
  const f = p('experiments.jsonl');
  return cached(f, (x) => fs.readFileSync(x, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean))?.slice(-limit) ?? [];
}

function runsList() {
  const d = p('runs');
  if (!fs.existsSync(d)) return [];
  return fs.readdirSync(d).filter((x) => x.startsWith('exp-') && fs.existsSync(p('runs', x, 'result.json'))).sort().reverse();
}

function tradesOf(exp, id) {
  if (!ID.test(id || '')) throw Object.assign(new Error('bad id'), { code: 400 });
  const f = tradesPath(exp, id);
  return f ? json(f) : null;
}

const slimT = (t, k, side) => ({ k, side, sym: t.sym, slot: t.slot, t_signal: t.t_signal, t_entry: t.t_entry, t_exit: t.t_exit, reason: t.reason, hours: t.hours, net: t.net, gross: t.gross, funding: t.funding, fees: t.fees, slip: t.slip, capital: t.capital, entry_mode: t.entry_mode, legs: t.legs.map((L) => `${L.side > 0 ? '+' : '-'}${L.venue}`).join(' ') });

function replay(exp, id, side, k) {
  const tr = tradesOf(exp, id);
  const t = tr?.[side]?.[k];
  if (!t) return null;
  const S = STRATEGIES.find((s) => s.id === id);
  const span = Math.max(t.t_exit - t.t_entry, MIN);
  // 1m bars when the trade is short and minute data covers it; else 1h
  const useMin = span <= 12 * HOUR && t.t_entry >= T.m1_from;
  const res = useMin ? '1m' : '1h';
  const step = useMin ? MIN : HOUR;
  const pad = Math.max(span * 1.5, 30 * step);
  const from = Math.floor((t.t_entry - pad) / step) * step, to = Math.ceil((t.t_exit + pad) / step) * step;
  const legs = t.legs.map((L) => {
    let B = bars(L.venue, L.sym, res, from, to);
    let r = res;
    if ((!B || !B.filled.some(Boolean)) && res === '1m') { B = bars(L.venue, L.sym, '1h', from, to); r = '1h'; }
    const f = fundingSeries(L.venue, L.sym);
    const settle = [];
    if (f) for (let i = lowerBound(f.ts, from); i < f.n && f.ts[i] <= to; i++) settle.push({ ts: f.ts[i], rate: f.rate[i], inside: f.ts[i] > t.t_entry && f.ts[i] < t.t_exit });
    const series = [];
    if (B) for (let i = 0; i < B.n; i++) if (B.filled[i]) series.push([B.ts[i], B.o[i], B.h[i], B.l[i], B.c[i]]);
    return { ...L, res: r, bars: series, settlements: settle, fee_bps_taker: FEES[L.venue]?.taker ?? null };
  });
  return { exp, id, title: S?.title, side, k, trade: t, legs, note: 'bars are trade closes (not quotes); entry fills at the next bar open after the signal bar close; costs are model assumptions (see Simulation Assumptions)' };
}

export function researchApi(u) {
  const q = u.searchParams;
  const path = u.pathname.replace(/^\/api\/research/, '');
  const exp = q.get('exp') || latestExp();
  switch (path) {
    case '/summary': {
      if (!exp) return { code: 200, body: { empty: true, note: 'no batch yet: node scripts/fcresearch/research.mjs', store: RESEARCH_DIR } };
      expDir(exp);
      const r = json(p('runs', exp, 'result.json'));
      if (!r) return { code: 404, body: { error: 'no result for ' + exp } };
      const results = r.results.map(({ trials, ...rest }) => ({ ...rest, trials_n: trials?.length ?? 0, trials: (trials || []).map((x) => ({ params: x.params, is_n: x.is?.n ?? x.is_n, is_mean: x.is?.mean ?? x.is_mean, is_t: x.is?.t ?? x.is_t })) }));
      return { code: 200, body: { ...r, results, runs: runsList(), store: RESEARCH_DIR } };
    }
    case '/catalog': return { code: 200, body: catalogView() ?? { empty: true } };
    case '/experiments': {
      const lite = (e) => ({ exp: e.exp, at: e.at, id: e.id, version: e.version, grade: e.grade, class: e.class, why: e.why, params: e.params, selected_by: e.selected_by, n_trials: e.n_trials,
        is_n: e.is?.n ?? 0, oos_n: e.oos?.n ?? 0, is_bps: e.is_bps, oos_bps: e.oos_bps, dsr: e.dsr?.dsr ?? null, items_run: e.items_run, items_total: e.items_total, elapsed_s: e.elapsed_s, edge: e.attribution_oos?.verdict ?? null, follow_ups: e.follow_ups });
      return { code: 200, body: { experiments: experiments(Number(q.get('limit')) || 500).map(lite) } };
    }
    case '/diagnosis': return { code: 200, body: readJson(p('diagnosis.json')) ?? { empty: true, note: 'node scripts/fcresearch/diagnose.mjs' } };
    case '/assumptions': return { code: 200, body: { fees: FEES, scenarios: SCENARIOS.map((s) => ({ id: s.id, title: s.title, opts: s.o })), rules: CLASS_RULES, grades: GRADE_NOTE, periods: T, untestable: UNTESTABLE, strategies: STRATEGIES.map((s) => ({ id: s.id, family: s.family, version: s.version, title: s.title, hypothesis: s.hypothesis, rationale: s.rationale, data_needs: s.data_needs, grade: s.grade, grid_n: s.grid.length })) } };
    case '/trades': {
      const id = q.get('id'), side = q.get('side') === 'is' ? 'is' : 'oos';
      expDir(exp);
      const tr = tradesOf(exp, id);
      if (!tr) return { code: 404, body: { error: 'no trades' } };
      const list = (tr[side] || []).map((t, k) => slimT(t, k, side));
      const sort = q.get('sort') || 'time';
      if (sort === 'net') list.sort((a, b) => b.net - a.net); else if (sort === 'worst') list.sort((a, b) => a.net - b.net);
      const limit = Math.min(Number(q.get('limit')) || 200, 2000);
      return { code: 200, body: { exp, id, side, total: list.length, trades: list.slice(0, limit) } };
    }
    case '/replay': {
      const id = q.get('id'), side = q.get('side') === 'is' ? 'is' : 'oos', k = Number(q.get('k'));
      if (!Number.isInteger(k) || k < 0) return { code: 400, body: { error: 'bad k' } };
      expDir(exp);
      const r = replay(exp, id, side, k);
      return r ? { code: 200, body: r } : { code: 404, body: { error: 'no such trade' } };
    }
    default: return null;
  }
}
