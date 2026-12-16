// Funding carry paper dashboard handler, shared by its own server (scripts/fcpaper/server.mjs, standalone) and the one
// port hub (scripts/fcresearch/terminal.mjs mounts it under /carry, owner 2026-11-19 "1개의 포트에 다양하게 넣고 선택").
// Reads only the fcpaper store (FCPAPER_DIR). No DB connection, no exchange call, no LLM.
// The only write is a manual paper-close request for a forward trade (an event in the forward log).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FCPAPER_DIR, makeConfig, STRATEGY_VERSION } from '../../lib/fcpaper/config.mjs';
import { EventStore, runDir } from '../../lib/fcpaper/store.mjs';
import { computeMetrics, tradeRows, inPeriod } from '../../lib/fcpaper/metrics.mjs';
import { requestManualClose } from '../../lib/fcpaper/runner.mjs';
import { isLive } from '../../lib/fcpaper/state.mjs';
import { researchApi } from '../../lib/fcresearch/api.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');

// ---- store reading (cached by file mtime; logs are append-only) ----
const cache = new Map();
function loadRun(kind, id) {
  if (kind === 'replay' && !/^[\w.-]{1,64}$/.test(id || '')) throw Object.assign(new Error('bad run id'), { code: 400 });
  const dir = runDir(kind, kind === 'replay' ? id : null, FCPAPER_DIR);
  const file = path.join(dir, 'events.jsonl');
  if (!fs.existsSync(file)) return null;
  const mt = fs.statSync(file).mtimeMs;
  const key = `${kind}|${id}`;
  const c = cache.get(key);
  if (c && c.mt === mt) return c.run;
  const events = new EventStore(dir).events;
  const meta = events.find((e) => e.type === 'run_meta') || {};
  const status = readJson(path.join(dir, 'status.json'));
  const run = { kind, id: kind === 'forward' ? 'forward' : id, dir, events, meta, cfg: makeConfig(meta.cfg || {}), status };
  cache.set(key, { mt, run });
  return run;
}
function readJson(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } }

function listRuns() {
  const out = [];
  if (fs.existsSync(path.join(runDir('forward', null, FCPAPER_DIR), 'events.jsonl'))) out.push({ kind: 'forward', id: 'forward' });
  const rd = path.join(FCPAPER_DIR, 'replay');
  if (fs.existsSync(rd)) for (const id of fs.readdirSync(rd).sort()) if (fs.existsSync(path.join(rd, id, 'events.jsonl'))) {
    const s = readJson(path.join(rd, id, 'summary.json'));
    out.push({ kind: 'replay', id, experiment: !!s?.cfg?.experiment, from: s?.from ?? null, to: s?.to ?? null, built_at: s?.built_at ?? null });
  }
  return out;
}

const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
function tradeView(t) {
  const L = t.legs?.long, S = t.legs?.short, R = t.realized, m = t.last_mark;
  const cls = {};
  for (const f of t.funding || []) cls[f.class] = (cls[f.class] || 0) + 1;
  return {
    trade_id: t.trade_id, canonical: t.canonical, long_venue: t.long_venue, short_venue: t.short_venue, status: t.status,
    signal_T: t.signal_T, entry_T: t.entry_T ?? null, planned_exit_T: t.planned_exit_T ?? null, closed_T: t.closed_T ?? null, hold_h: t.hold_h ?? null,
    exit_reason: t.exit_reason ?? t.fail?.reason ?? null, abnormal: t.abnormal ?? null, partial: !!t.partial, exit_waits: t.exit_waits || 0,
    qty: L?.qty ?? null,
    long_entry_px: L?.entry?.px ?? null, short_entry_px: S?.entry?.px ?? null, long_exit_px: L?.exit?.px ?? null, short_exit_px: S?.exit?.px ?? null,
    fill_tier: L?.entry && S?.entry ? (L.entry.tier === 'touch' || S.entry.tier === 'touch' ? 'touch' : 'depth') : null,
    funding_n: t.funding?.length ?? 0, funding_classes: cls,
    expected_net_usd: r2(t.expected?.net_usd),
    realized: R ? { net_usd: r2(R.net_usd), funding_usd: r2(R.funding_usd), funding_verified_usd: r2(R.funding_verified_usd), fees_usd: r2(R.fees_usd), slip_usd: r2(R.slip_usd), mid_move_usd: r2(R.mid_move_usd), held_h: R.held_h ?? null, funding_basis: R.funding_basis ?? null, fill_basis: R.fill_basis ?? null, verified: !!R.verified, error_usd: r2(R.error_usd) } : null,
    unrealized_usd: isLive(t) ? r2(m?.unrealized_usd) : null, mark_missing: isLive(t) ? !!m?.missing : null, last_mark_T: m?.T ?? null,
  };
}

function period(q) {
  const p = {};
  if (q.get('from')) p.from = new Date(q.get('from')).getTime();
  if (q.get('to')) p.to = new Date(q.get('to')).getTime() + (q.get('to').length <= 10 ? 86399999 : 0);
  return p.from != null || p.to != null ? p : null;
}
const inP = (t, p) => inPeriod(t.closed_T ?? t.entry_T ?? t.signal_T, p) || isLive(t);

function runPayload(run, p) {
  const trades = tradeRows(run.events).filter((t) => inP(t, p)).map(tradeView).sort((a, b) => (b.signal_T ?? 0) - (a.signal_T ?? 0));
  return { kind: run.kind, id: run.id, sv: run.meta.sv ?? STRATEGY_VERSION, note: run.meta.note ?? null, cfg: run.cfg, created_at: run.meta.created_at ?? null, status: run.status, metrics: computeMetrics(run.events, run.cfg, p), trades };
}

// latest decisions: what was considered in the last N hours and why each was taken or refused
function scanner(run, hours = 24) {
  const lastT = run.events.reduce((a, e) => (e.type === 'tick' ? Math.max(a, e.T) : a), 0);
  const since = lastT - (hours - 1) * 3600e3;
  const rows = [];
  for (const e of run.events) {
    if ((e.type !== 'signal_rejected' && e.type !== 'signal_accepted') || e.T < since) continue;
    const d = e.detail || {};
    rows.push({ T: e.T, canonical: e.canonical, long_venue: e.long_venue, short_venue: e.short_venue, decision: e.type === 'signal_accepted' ? 'accepted' : 'rejected',
      reasons: e.reasons || [], gap_bp_h: d.gap_1h != null ? r2(d.gap_1h * 1e4) : null, run_h: d.run_h ?? null, px_gap_bps: r2(d.px_gap_bps),
      cost_usd: r2(d.cost?.cost_usd), best_hold_h: d.best_hold_h ?? e.hold_h ?? null, exp_net_usd: d.best_hold_h != null ? r2(d.holds?.[d.best_hold_h]?.net_usd) : null,
      spread_l: r2(d.long?.spread_bps), spread_s: r2(d.short?.spread_bps), quote_cov: d.quote_cov ?? null });
  }
  rows.sort((a, b) => b.T - a.T);
  const lastTick = run.events.filter((e) => e.type === 'tick').at(-1) || null;
  return { last_T: lastT || null, hours, rows, funnel: lastTick?.funnel ?? null, stale: lastTick?.stale ?? null };
}

function lab(p) {
  const meta = readJson(path.join(FCPAPER_DIR, 'lab.json'));
  if (!meta) return { runs: [], note: 'no lab yet: node --env-file=.env scripts/fcpaper/run.mjs lab' };
  const runs = [];
  for (const r of meta.runs) {
    const run = loadRun('replay', r.id);
    if (!run) continue;
    const m = computeMetrics(run.events, run.cfg, p);
    runs.push({ id: r.id, experiment: r.experiment, over: r.over, hold: r.over.fixed_hold_h ?? 'auto', n: m.realized.n, win_rate: m.realized.win_rate, net_usd: m.realized.net_usd,
      fees_usd: m.realized.fees_usd, slip_usd: m.realized.slip_usd, funding_usd: m.realized.funding_usd, funding_verified_usd: m.realized.funding_verified_usd, mid_move_usd: m.realized.mid_move_usd,
      mdd_usd: m.realized.max_drawdown_usd, held_avg_h: m.realized.held_avg_h, net_per_pair_hour_usd: m.realized.net_per_pair_hour_usd, ret_on_capital_bps: m.realized.ret_on_capital_bps,
      recovery_never: m.realized.recovery_never, hedge_failed: m.trades.hedge_failed, size_verified: m.realized.size_verified_trades, funding_verified_trades: m.realized.funding_verified_trades,
      by_exit: m.by_exit, rejected: m.signals.rejected, accepted: m.signals.accepted });
  }
  return { built_at: meta.built_at, from: meta.from, to: meta.to, runs };
}

// ---- CSV ----
const csvCell = (v) => { if (v == null) return ''; const s = typeof v === 'object' ? JSON.stringify(v) : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const iso = (t) => (t ? new Date(t).toISOString() : '');
function toCsv(rows, cols) { return [cols.map((c) => c[0]).join(','), ...rows.map((r) => cols.map((c) => csvCell(c[1](r))).join(','))].join('\n') + '\n'; }
const TRADE_COLS = [['trade_id', (r) => r.trade_id], ['asset', (r) => r.canonical], ['long', (r) => r.long_venue], ['short', (r) => r.short_venue], ['status', (r) => r.status],
  ['signal_utc', (r) => iso(r.signal_T)], ['entry_utc', (r) => iso(r.entry_T)], ['closed_utc', (r) => iso(r.closed_T)], ['hold_h', (r) => r.hold_h], ['exit_reason', (r) => r.exit_reason],
  ['net_usd_realized', (r) => r.realized?.net_usd], ['funding_usd', (r) => r.realized?.funding_usd], ['funding_verified_usd', (r) => r.realized?.funding_verified_usd],
  ['fees_usd', (r) => r.realized?.fees_usd], ['slip_usd', (r) => r.realized?.slip_usd], ['mid_move_usd', (r) => r.realized?.mid_move_usd], ['held_h', (r) => r.realized?.held_h],
  ['funding_basis', (r) => r.realized?.funding_basis], ['fill_basis', (r) => r.realized?.fill_basis], ['expected_net_usd', (r) => r.expected_net_usd],
  ['unrealized_usd_open_only', (r) => r.unrealized_usd], ['abnormal', (r) => r.abnormal], ['partial', (r) => r.partial], ['exit_waits', (r) => r.exit_waits]];
const SCAN_COLS = [['hour_utc', (r) => iso(r.T)], ['asset', (r) => r.canonical], ['long', (r) => r.long_venue], ['short', (r) => r.short_venue], ['decision', (r) => r.decision],
  ['reasons', (r) => r.reasons.join(' ')], ['gap_bp_h', (r) => r.gap_bp_h], ['run_h', (r) => r.run_h], ['px_gap_bps', (r) => r.px_gap_bps], ['best_hold_h', (r) => r.best_hold_h], ['cost_usd', (r) => r.cost_usd], ['exp_net_usd', (r) => r.exp_net_usd]];

// ---- http ----
function send(res, code, body, type = 'application/json; charset=utf-8', extra = {}) {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...extra });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
const runFrom = (q) => loadRun(q.get('kind') === 'replay' ? 'replay' : 'forward', q.get('id'));


// Under a prefix (the hub's /carry) the pages' absolute paths are pointed back under it. /swan.css and /assets/fonts
// are the same files on both servers, so they stay as they are.
export function carryHtml(html, prefix = '') {
  if (!prefix) return html;
  return html.replace(/(['"`])\/api\//g, `$1${prefix}/api/`).replace(/href="\/research"/g, `href="${prefix}/research"`).replace(/href="\/"/g, `href="${prefix}/"`);
}

// u: URL with the prefix already removed. origins: same-origin list allowed to POST a close.
export async function carryHandle(req, res, u, { origins = [], prefix = '' } = {}) {
  const q = u.searchParams;
  const page = (f) => carryHtml(fs.readFileSync(path.join(HERE, 'ui', f), 'utf8'), prefix);
  try {
    const q = u.searchParams;
    if (req.method === 'GET' && (u.pathname === '/' || u.pathname === '/index.html')) return send(res, 200, page('index.html'), 'text/html; charset=utf-8');
    if (req.method === 'GET' && (u.pathname === '/research' || u.pathname === '/research.html')) return send(res, 200, page('research.html'), 'text/html; charset=utf-8');
    if (req.method === 'GET' && u.pathname.startsWith('/api/research/')) {
      const r = researchApi(u);
      if (r) return send(res, r.code, r.body);
    }
    if (req.method === 'GET' && u.pathname === '/swan.css') return send(res, 200, fs.readFileSync(path.join(ROOT, 'assets', 'swan.css')), 'text/css; charset=utf-8');
    if (u.pathname === '/favicon.ico') return send(res, 204, '');
    const font = u.pathname.match(/^\/assets\/fonts\/([\w.-]+\.woff2)$/);
    if (req.method === 'GET' && font) {
      const f = path.join(ROOT, 'assets', 'fonts', font[1]);
      return fs.existsSync(f) ? send(res, 200, fs.readFileSync(f), 'font/woff2', { 'cache-control': 'max-age=86400' }) : send(res, 404, { error: 'no font' });
    }
    if (req.method === 'GET' && u.pathname === '/api/health') return send(res, 200, { ok: true, sv: STRATEGY_VERSION, store: FCPAPER_DIR, paper_only: true });
    if (req.method === 'GET' && u.pathname === '/api/runs') {
      const fwd = readJson(path.join(FCPAPER_DIR, 'forward', 'loop.json'));
      return send(res, 200, { runs: listRuns(), forward_loop: fwd, sv: STRATEGY_VERSION });
    }
    if (req.method === 'GET' && u.pathname === '/api/run') {
      const run = runFrom(q);
      if (!run) return send(res, 404, { error: 'no such run (forward not started or replay missing)' });
      return send(res, 200, runPayload(run, period(q)));
    }
    if (req.method === 'GET' && u.pathname === '/api/scanner') {
      const run = runFrom(q);
      if (!run) return send(res, 404, { error: 'no such run' });
      return send(res, 200, scanner(run, Math.min(Math.max(Number(q.get('hours')) || 24, 1), 24 * 30)));
    }
    if (req.method === 'GET' && u.pathname === '/api/lab') return send(res, 200, lab(period(q)));
    if (req.method === 'GET' && u.pathname === '/api/dq') return send(res, 200, readJson(path.join(FCPAPER_DIR, 'dq.json')) ?? { venues: [], note: 'no dq yet: node --env-file=.env scripts/fcpaper/run.mjs dq' });
    if (req.method === 'GET' && u.pathname === '/api/csv') {
      const run = runFrom(q);
      if (!run) return send(res, 404, { error: 'no such run' });
      const what = q.get('what') === 'scanner' ? 'scanner' : 'trades';
      const body = what === 'scanner' ? toCsv(scanner(run, Math.min(Number(q.get('hours')) || 24, 720)).rows, SCAN_COLS) : toCsv(runPayload(run, period(q)).trades, TRADE_COLS);
      return send(res, 200, body, 'text/csv; charset=utf-8', { 'content-disposition': `attachment; filename="fcpaper-${run.id}-${what}.csv"` });
    }
    if (req.method === 'POST' && u.pathname === '/api/close') {
      // same-origin only: a page on another site cannot queue a close on this local server
      const origin = req.headers.origin;
      if (origin && !origins.includes(origin)) return send(res, 403, { error: 'cross-origin' });
      if (!String(req.headers['content-type'] || '').includes('application/json')) return send(res, 415, { error: 'json only' });
      let raw = '';
      for await (const ch of req) { raw += ch; if (raw.length > 4096) return send(res, 413, { error: 'too large' }); }
      const { trade_id } = JSON.parse(raw || '{}');
      if (typeof trade_id !== 'string' || !trade_id) return send(res, 400, { error: 'trade_id required' });
      return send(res, 200, requestManualClose(trade_id, { base: FCPAPER_DIR })); // forward paper log only
    }
    return send(res, 404, { error: 'not found' });
  } catch (e) {
    return send(res, e.code === 400 ? 400 : 500, { error: e.message });
  }
}
