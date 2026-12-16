// Read only HTTP handlers for the Opportunity Command Center (/api/opps/*). Reads FCOPP_DIR files only:
// no DB, no network, no writes. Mounted by scripts/fcresearch/terminal.mjs.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { FCOPP_DIR, HOUR, RULES, TYPES, STATUSES } from './config.mjs';
import { fp, readL, readJ } from './store.mjs';
import { reasonText, REASON } from './analyze.mjs';
import { evTable, EV_REASON, EV_RULES } from './ev.mjs';
import { DISCOVER, DISCOVER_REASON, poolRank } from './discover.mjs';
import { PLACE, RAILS } from './placement.mjs';
import { accountRows, missedRows, liveReady, LIVE_MISSING, DESK } from './desk.mjs';
import { MIN_SIZE, floorUsd } from './minorder.mjs';
import { PROGRAMS, FARM, farmCfg, farmSummary, deskOnPrograms, liqDistPct } from './points.mjs';
import { runSim, summarizeTrades, verdictOf, sanitizeRule, parseFilters, readLock, pathAt, GRID, FEE_SIDE_BPS, SLIP_SIDE_BPS, MAKER_SIDE_BPS, MAJORS, PATH_MIN } from './follow.mjs';
import { boardRows, rowKey } from './board.mjs';
import { LABEL as WATCH_LABEL } from './watch.mjs';

const OID = /^[\w.:>\-]{1,160}$/;
const bad = (m) => Object.assign(new Error(m), { code: 400 });
const cache = new Map();
function json(file) {
  let st; try { st = fs.statSync(file); } catch { return null; }
  const c = cache.get(file);
  if (c && c.mt === st.mtimeMs) return c.v;
  try { const v = JSON.parse(fs.readFileSync(file, 'utf8')); cache.set(file, { mt: st.mtimeMs, v }); return v; } catch { return c?.v ?? null; }
}

export const LABELS = {
  type: {
    funding_carry: { ko: '펀딩 캐리', en: 'Funding carry' }, price_gap: { ko: '거래소 간 가격차', en: 'Cross venue price gap' },
    spot_perp: { ko: '현물·선물 베이시스', en: 'Spot vs perp basis' }, spot_perp_real: { ko: '현물·선물 실거래 (Bybit, 차입 포함)', en: 'Spot vs perp, executable (Bybit, borrow incl.)' }, stable_peg: { ko: '스테이블 디페그', en: 'Stablecoin depeg' },
    shock: { ko: '가격·OI 급변', en: 'Price and OI shock' }, vol_premium: { ko: '변동성 프리미엄', en: 'Volatility premium' },
    yield_spike: { ko: '온체인 수익률 급등', en: 'On chain yield spike' },
  },
  status: {
    new: { ko: '신규', en: 'New' }, analyzing: { ko: '분석 중', en: 'Analyzing' }, paper_ready: { ko: '페이퍼 검증 가능', en: 'Paper verifiable' },
    validated: { ko: '검증 완료', en: 'Validated' }, unprofitable: { ko: '수익성 없음', en: 'Unprofitable' }, insufficient: { ko: '데이터 부족', en: 'Data insufficient' },
  },
};

// A scan that is late, or sources that stopped, make the board stale even if every process is up.
// The watch state (watch.mjs) as a table: every check, since when, and the scan loop's failure streak.
export function watchView() {
  const w = json(fp('watch.json'));
  if (!w) return null;
  return { at: w.at, loop: w.loop || null, checks: Object.entries(w.checks || {}).map(([key, c]) => ({ key, label: WATCH_LABEL[key] || key, ok: c.ok, detail: c.detail, since: c.since ? new Date(c.since).toISOString() : null })) };
}

export function healthView(now = Date.now()) {
  const h = json(fp('health.json'));
  const scans = readL(fp('scans.jsonl'), 48);
  if (!h) return { ok: false, state: 'no_scan', note: { ko: '아직 스캔 기록이 없습니다', en: 'No scan yet' }, store: FCOPP_DIR };
  const last = scans.at(-1) || h.last_scan;
  const scanAgeH = last ? (now - Date.parse(last.at)) / HOUR : null;
  const dataLagH = last ? (now - Date.parse(last.T)) / HOUR : null;
  const badSources = Object.entries(h.sources || {}).filter(([, v]) => !v.ok).map(([k, v]) => ({ source: k, last: v.last, lag_h: v.lag_h }));
  const core = ['venue_market_hourly', 'ext_market_hourly', 'funding_gap_hourly'];
  const coreBad = badSources.filter((b) => core.includes(b.source));
  const state = scanAgeH == null || scanAgeH > 2 ? 'scan_late' : dataLagH > 2.5 || coreBad.length ? 'data_stale' : badSources.length ? 'degraded' : 'healthy';
  return {
    ok: state === 'healthy' || state === 'degraded', state, scan_age_h: scanAgeH && Math.round(scanAgeH * 10) / 10, data_lag_h: dataLagH && Math.round(dataLagH * 10) / 10,
    last_scan: last, sources: h.sources, bad_sources: badSources,
    scans: scans.map((s) => ({ T: s.T, at: s.at, ms: s.ms, lag: s.data_lag_h, counts: s.counts?.by_status, bad: s.sources_bad?.length ?? 0, errors: s.fetch_errors?.length ?? 0 })),
    duplicate_hours: scans.length - new Set(scans.map((s) => s.T)).size, store: FCOPP_DIR, watch: watchView(),
  };
}

function row(o) {
  return {
    id: o.id, type: o.type, key: o.key, c: o.c, status: o.status, active: o.active, first_seen: o.first_seen, last_seen: o.last_seen, scans: o.scans,
    src: o.src, venues: o.instruments.map((i) => `${i.side}:${i.venue}`).join(' / '), gap_bps: o.gap_bps, cost_bps: o.cost_bps, net_bps: o.net_bps,
    grade: o.quality?.grade, flags: o.quality?.flags ?? [], d1_mean: o.history?.by_delay?.[1]?.mean ?? null, d1_win: o.history?.by_delay?.[1]?.win ?? null,
    episodes: o.history?.episodes ?? null, strategy: o.strategy?.id, verdict: o.strategy?.verdict, why: o.status_why, capacity_usd: o.capacity?.usd ?? null,
    live: o.live ?? null,
  };
}

// real order gate table: written by each scan; computed here from the books if the scan has not written it yet
let evMemo = null;
function evView() {
  const f = json(fp('ev.json'));
  if (f) return { ...f, source: 'scan', reasons: EV_REASON };
  const fw = json(fp('paper.json')), rp = json(fp('replay', 'paper.json')), rl = json(fp('paper_real.json')), lv = json(fp('paper_live.json')), sd = json(fp('replay', 'real_seed.json'));
  const k = `${fw?.last_T}|${rp?.range?.to}|${rl?.last_at}|${lv?.last_T}|${sd?.at}`;
  if (!evMemo || evMemo.k !== k) evMemo = { k, v: evTable([...(fw?.trades || []), ...(rl?.trades || []), ...(lv?.trades || [])], [...(rp?.trades || []), ...(sd?.trades || [])]) };
  return { ...evMemo.v, source: 'api', reasons: EV_REASON };
}

// executable Bybit spot vs perp book: open positions and closed trades, real prices, borrow and settled funding
function realView() {
  const b = json(fp('paper_real.json')), sd = json(fp('replay', 'real_seed.json'));
  return { last_at: b?.last_at ? new Date(b.last_at).toISOString() : null, open: (b?.open || []).map((p) => ({ key: p.key, entry_at: new Date(p.entry_at).toISOString(), borrow_bps: Math.round(p.borrow_bps * 100) / 100, edge_bps: p.edge_bps })),
    trades: (b?.trades || []).slice(-50), closed: b?.trades?.length || 0, skipped: b?.skipped || {}, seed: sd ? { at: sd.at, n: sd.trades.length, basis: sd.basis } : null };
}

// continuous discovery: written once a day by run.mjs discover; items keep found / candidate / retired with history
function discoverView() {
  const d = json(fp('discover.json'));
  if (!d) return { ready: false, rules: DISCOVER, reasons: DISCOVER_REASON };
  const items = Object.values(d.state?.items || {}).sort((a, b) => ({ candidate: 0, found: 1, retired: 2 }[a.status] - { candidate: 0, found: 1, retired: 2 }[b.status]) || b.found_at - a.found_at)
    .map((it) => ({ ...it, found_at: new Date(it.found_at).toISOString(), history: (it.history || []).map((h) => ({ ...h, at: new Date(h.at).toISOString() })) }));
  return { ready: true, ran_at: d.ran_at, version: d.version, rules: d.rules ?? DISCOVER, reasons: DISCOVER_REASON, steps: d.steps, replay_range: d.replay_range,
    search: d.search, top: (d.top || []).slice(0, 20), items,
    pool: poolRank(d.state?.pool).slice(0, 40).map((x) => ({ ...x, first_at: new Date(x.first_at).toISOString(), last_at: new Date(x.last_at).toISOString() })), pool_n: Object.keys(d.state?.pool || {}).length, events: readL(fp('discover.jsonl'), 50).reverse() };
}

// capital placement: written by run.mjs place (daily after discover). Plan only; real moves are owner, hardware wallet
function placementView() {
  const p = json(fp('placement_plan.json'));
  if (!p) return { ready: false, rules: PLACE, rails: RAILS, note: { ko: '배치 계획이 없습니다: node --env-file=.env scripts/fcopp/run.mjs place', en: 'No plan yet: run.mjs place' } };
  return { ready: true, ...p, rails: RAILS, log: readL(fp('placement.jsonl'), 30).reverse() };
}

// simulated auto trading desk (paper): written by run.mjs desk after every scan
function deskView() {
  const d = json(fp('desk.json'));
  const live = liveReady({ discoverItems: json(fp('discover.json'))?.state?.items ?? {}, cfg: json(fp('desk_live.json')) ?? {} });
  const liveOut = { ...live, missing: live.missing.map((k) => ({ key: k, ...LIVE_MISSING[k] })) };
  if (!d) return { ready: false, rules: DESK, live: liveOut, note: { ko: '데스크 기록이 아직 없습니다 (다음 정각 스캔 뒤 생김)', en: 'No desk yet (after the next hourly scan)' } };
  const last = d.equity.at(-1) ?? null;
  const size = d.trade_usd ?? RULES.notional_usd;
  // venue minimum order at this trade size: how many markets per desk venue would refuse a leg (venue_specs.json)
  const sp = json(fp('venue_specs.json'));
  const minorder = sp ? { at: new Date(sp.at).toISOString(), errors: sp.errors ?? [], venues: Object.keys(d.accounts).filter((v) => sp.venues?.[v]).map((v) => {
    const m = Object.entries(sp.venues[v]);
    const over = m.filter(([, x]) => x.min_usd > size + 1e-9).sort((a, b) => b[1].min_usd - a[1].min_usd);
    const bump = m.filter(([, x]) => floorUsd(x.min_usd) > size + 1e-9).length, refused = MIN_SIZE.risk_cap_usd == null ? [] : m.filter(([, x]) => floorUsd(x.min_usd) > MIN_SIZE.risk_cap_usd + 1e-9);
    const cap = refused.length;
    return { venue: v, markets: m.length, below_at_size: over.length, bumped_at_size: bump, refused_at_size: cap, refused: refused.map(([c, x]) => ({ c, min_usd: x.min_usd })).slice(0, 40), worst: over.slice(0, 5).map(([c, x]) => ({ c, min_usd: x.min_usd })) };
  }), size_rule: MIN_SIZE } : null;
  return { ready: true, mode: d.mode, version: d.version, trade_usd: d.trade_usd ?? RULES.notional_usd, started_at: new Date(d.started_at).toISOString(), last_at: d.last_at ? new Date(d.last_at).toISOString() : null,
    equity: last, curve: d.equity.slice(-24 * 7), realized_usd: d.realized_usd, closed: d.closed, wins: d.wins, skipped: d.skipped, missed: missedRows(d), minorder, sources: d.sources ?? null,
    accounts: accountRows(d), positions: Object.values(d.positions), feed: readL(fp('desk.jsonl'), DESK.feed_max).reverse().slice(0, 60), live: liveOut };
}

// points farm (paper): written by run.mjs points after every scan
function pointsView() {
  const f = json(fp('points_paper.json')), m = json(fp('points_markets.json'));
  const cfg = farmCfg(json(fp('points.json')) ?? {});
  const deskEv = readL(fp('desk.jsonl'), 2000);
  const base = { programs: Object.entries(PROGRAMS).map(([id, p]) => ({ id, ...p })), rules: FARM, cfg, liq_pct: liqDistPct(cfg.leverage, 0.012),
    desk_venues: deskOnPrograms(deskEv, json(fp('desk.json'))) };
  if (!f) return { ready: false, ...base, note: { ko: '포인트 장부가 아직 없습니다 (다음 정각 스캔 뒤 생김)', en: 'No points book yet' } };
  return { ready: true, ...base, started_at: new Date(f.started_at).toISOString(), last_at: f.last_at ? new Date(f.last_at).toISOString() : null,
    pos: f.pos, summary: farmSummary(f, readJ(fp('points_observed.json'), [])), hourly: f.hourly.slice(-48), markets: m ? { at: m.at, boost: m.boost, listed_both: m.listed_both, errors: m.errors, ranked: m.ranked.slice(0, 12) } : null,
    log: readL(fp('points.jsonl'), 30).reverse() };
}

function overview() {
  const r = json(fp('opps.json'));
  const rep = json(fp('replay', 'summary.json'));
  const hy = json(fp('hypotheses.json'));
  if (!r) return { empty: true, note: { ko: '스캔 결과가 없습니다: node --env-file=.env scripts/fcopp/run.mjs scan', en: 'No scan yet: node --env-file=.env scripts/fcopp/run.mjs scan' }, health: healthView(), labels: LABELS };
  const all = Object.values(r.opps);
  const active = all.filter((o) => o.active);
  const topBy = (st) => active.filter((o) => o.status === st).sort((a, b) => (b.net_bps ?? -1e9) - (a.net_bps ?? -1e9)).slice(0, 5).map(row);
  return {
    T: r.T, at: r.at, engine: r.engine, rules: r.rules, labels: { ...LABELS, reason: REASON }, types: TYPES, statuses: STATUSES,
    counts: r.counts, total_active: active.length, total_tracked: all.length, validated_strategies: r.validated_strategies ?? 0,
    detectors: r.stats, paper: r.paper, verdicts: r.verdicts, strategy_of: r.strategy_of, fetch_errors: r.fetch_errors ?? [],
    replay: rep ? { range: rep.range, stats: rep.stats, detections: rep.detections, skipped: rep.skipped, at: rep.at } : null,
    hypotheses: hy ? Object.values(hy.items || {}) : [],
    top: { paper_ready: topBy('paper_ready'), analyzing: topBy('analyzing') },
    health: healthView(),
    ev: (() => { const e = evView(); return { go: e.go, rules: e.rules ?? EV_RULES, rows: e.rows.slice(0, 40), reasons: e.reasons, source: e.source, at: e.at }; })(),
    live_go: r.live_go ?? [],
    real: realView(),
    discover: (() => { const v = discoverView(); return v.ready ? { ready: true, ran_at: v.ran_at, search: v.search, items: v.items, top: v.top.slice(0, 8), rules: v.rules, reasons: v.reasons, replay_range: v.replay_range } : v; })(),
    placement: (() => { const v = placementView(); return v.ready ? { ready: true, at: v.at, budget_usd: v.budget_usd, budget_basis: v.budget_basis, hub: v.hub, hub_asset: v.hub_asset, placed_usd: v.placed_usd, idle_usd: v.idle_usd, idle_usd_day: v.idle_usd_day, excess_usd_day: v.excess_usd_day, venues: v.venues, skipped: v.skipped, moves: v.moves, capacity: v.capacity, applied: v.applied, sources: v.sources, replay_days: v.replay_days, rules: v.rules } : v; })(),
    desk: (() => { const v = deskView(); return v.ready ? { ready: true, equity: v.equity, realized_usd: v.realized_usd, closed: v.closed, wins: v.wins, accounts: v.accounts, positions: v.positions.slice(0, 10), feed: v.feed.slice(0, 8), skipped: v.skipped, live: v.live, started_at: v.started_at } : v; })(),
    points: (() => { const v = pointsView(); return v.ready ? { ready: true, pos: v.pos, summary: v.summary, cfg: v.cfg, liq_pct: v.liq_pct, boost: v.markets?.boost ?? null, top: v.markets?.ranked.slice(0, 5) ?? [], programs: v.programs, desk_venues: v.desk_venues, log: v.log.slice(0, 5) } : v; })(),
    guard: { ko: '현재 검증된 수익 전략 0개. 실제 주문·키 사용·자산 이동·SWAN 브리지 호출은 하지 않습니다.', en: 'Validated profitable strategies: 0. No orders, keys, fund movement or SWAN bridge calls.' },
  };
}

function list(q) {
  const r = json(fp('opps.json'));
  if (!r) return { rows: [], total: 0 };
  let rows = Object.values(r.opps);
  const st = q.get('status'), ty = q.get('type'), s = (q.get('q') || '').trim().toLowerCase(), act = q.get('active') ?? '1';
  if (st && !STATUSES.includes(st)) throw bad('bad status');
  if (ty && !TYPES.includes(ty)) throw bad('bad type');
  if (s.length > 60) throw bad('query too long');
  if (act === '1') rows = rows.filter((o) => o.active);
  if (st) rows = rows.filter((o) => o.status === st);
  if (ty) rows = rows.filter((o) => o.type === ty);
  if (s) rows = rows.filter((o) => `${o.key} ${o.c} ${o.instruments.map((i) => i.venue).join(' ')}`.toLowerCase().includes(s));
  const sort = q.get('sort') || 'net_bps', dir = q.get('dir') === 'asc' ? 1 : -1;
  const SORTS = { net_bps: (o) => o.net_bps, gap_bps: (o) => o.gap_bps, d1_mean: (o) => o.history?.by_delay?.[1]?.mean, last_seen: (o) => o.last_seen, first_seen: (o) => o.first_seen, episodes: (o) => o.history?.episodes };
  if (!Object.hasOwn(SORTS, sort)) throw bad('bad sort');
  rows.sort((a, b) => dir * ((SORTS[sort](a) ?? -1e12) - (SORTS[sort](b) ?? -1e12)));
  const limit = Math.min(Number(q.get('limit')) || 200, 500);
  return { T: r.T, total: rows.length, rows: rows.slice(0, limit).map(row) };
}

function item(id) {
  if (!OID.test(id || '')) throw bad('bad id');
  const r = json(fp('opps.json'));
  const o = r?.opps?.[id];
  if (!o) return null;
  const trades = [json(fp('paper.json')), json(fp('replay', 'paper.json'))].flatMap((b) => (b?.trades || []).filter((t) => t.key === o.key && t.type === o.type).map((t) => ({ ...t, mode: b.mode }))).slice(-100);
  const open = (json(fp('paper.json'))?.open || []).filter((p) => p.key === o.key && p.type === o.type);
  return { ...o, why_text: (o.status_why || []).map(reasonText), labels: { type: LABELS.type[o.type], status: LABELS.status[o.status] }, paper_trades: trades, paper_open: open, verdict: r.verdicts?.[o.strategy?.id] ?? null };
}

function paper(q) {
  const ty = q.get('type'), mode = q.get('mode') || 'all';
  if (ty && !TYPES.includes(ty)) throw bad('bad type');
  if (!['all', 'forward', 'replay'].includes(mode)) throw bad('bad mode');
  const books = [mode !== 'replay' && json(fp('paper.json')), mode !== 'forward' && json(fp('replay', 'paper.json'))].filter(Boolean);
  const trades = books.flatMap((b) => b.trades.map((t) => ({ ...t, mode: b.mode }))).filter((t) => !ty || t.type === ty).sort((a, b) => a.exit_T - b.exit_T);
  // cumulative paper P&L per type in bps of notional, for the equity chart
  const curve = {};
  for (const t of trades) { const c = (curve[t.type] ||= []); c.push([t.exit_T, Math.round(((c.at(-1)?.[1] ?? 0) + t.pnl_bps) * 100) / 100]); }
  return { notional_usd: RULES.notional_usd, trades: trades.slice(-500), total: trades.length, open: books.flatMap((b) => (b.open || []).map((p) => ({ ...p, mode: b.mode }))).filter((p) => !ty || p.type === ty), curve, stats: json(fp('opps.json'))?.paper ?? null, skipped: Object.fromEntries(books.map((b) => [b.mode, b.skipped])) };
}

// ---- wallet entry follow (lib/fcopp/follow.mjs): copy the cohort wallet's entry, exit by the owner's rule ----
let fcache = null;
function followData() {
  const fj = fp('follow', 'entries.json'), fb = fp('follow', 'paths.bin');
  let a, b; try { a = fs.statSync(fj).mtimeMs; b = fs.statSync(fb).mtimeMs; } catch { return null; }
  if (fcache && fcache.a === a && fcache.b === b) return fcache;
  try { fcache = { a, b, idx: JSON.parse(fs.readFileSync(fj, 'utf8')), bin: fs.readFileSync(fb) }; } catch { return fcache; }
  return fcache;
}
const qObj = (q) => Object.fromEntries(q.entries());
function daily(trades) {
  const m = new Map();
  for (const t of trades) { const d = new Date(t.t_in).toISOString().slice(0, 10); const c = m.get(d) || { d, n: 0, sum: 0 }; c.n++; c.sum += t.net_bps; m.set(d, c); }
  let cum = 0;
  return [...m.values()].sort((x, y) => (x.d < y.d ? -1 : 1)).map((c) => ({ ...c, sum: Math.round(c.sum * 10) / 10, cum: Math.round((cum += c.sum) * 10) / 10 }));
}
function follow(q) {
  const D = followData();
  if (!D) return { ready: false };
  const E = D.idx.entries, bin = D.bin, o = qObj(q);
  const rule = sanitizeRule(o), f = parseFilters(o);
  const dedupe = o.dedupe !== '0';
  const main = runSim(E, bin, rule, f, { dedupe });
  const s = summarizeTrades(main.trades);
  const mirror = summarizeTrades(runSim(E, bin, rule, f, { dedupe, mirror: true }).trades);
  // cohort and coin tables for the same rule (direction and cohort filter dropped so every label is comparable)
  const labels = [...new Set(E.flatMap((e) => e.labels))].sort();
  const byCohort = labels.map((l) => { const x = summarizeTrades(runSim(E, bin, rule, { ...f, cohorts: [l] }, { dedupe }).trades); return { label: l, ...pick(x), verdict: verdictOf(x) }; });
  const coinN = new Map(); for (const t of main.trades) coinN.set(t.coin, (coinN.get(t.coin) || 0) + 1);
  const byCoin = [...coinN].sort((x, y) => y[1] - x[1]).slice(0, 12).map(([c]) => { const x = summarizeTrades(main.trades.filter((t) => t.coin === c)); return { coin: c, ...pick(x) }; });
  const grid = GRID.tp.map((tp) => GRID.sl.map((sl) => { const x = summarizeTrades(runSim(E, bin, { ...rule, tp_bps: tp, sl_bps: sl }, f, { dedupe }).trades); return { tp, sl, n: x.n, mean: x.mean ?? null, win: x.win ?? null }; }));
  // market regime split (BTC 50d mean and 7d return, pre-registered in follow.mjs): same rule and filters, with a grid
  // per regime so "bull + quick take profit" can be read directly. Entries with no regime (too little BTC history) drop.
  const byRegime = ['bull', 'notbull'].map((rg) => {
    const ff = { ...f, regime: rg };
    const x = summarizeTrades(runSim(E, bin, rule, ff, { dedupe }).trades);
    const g = GRID.tp.map((tp) => GRID.sl.map((sl) => { const y = summarizeTrades(runSim(E, bin, { ...rule, tp_bps: tp, sl_bps: sl }, ff, { dedupe }).trades); return { tp, sl, n: y.n, mean: y.mean ?? null, win: y.win ?? null }; }));
    return { regime: rg, ...pick(x), verdict: verdictOf(x), grid: g };
  });
  const untagged = E.filter((e) => !e.regime).length;
  // the locked rule's forward record: entries first seen after the lock only
  const L = readLock();
  let forward = null;
  if (L) {
    const fw = runSim(E, bin, L.rule, { ...L.filters, from: L.locked_at }, { dedupe: true });
    const fs_ = summarizeTrades(fw.trades);
    forward = { locked_at: new Date(L.locked_at).toISOString(), rule: L.rule, filters: L.filters, note: L.note, history: (L.history || []).length,
      summary: fs_, verdict: verdictOf(fs_, { forward: true }), pending: fw.pending, selected: fw.selected, daily: daily(fw.trades), recent: fw.trades.slice(-20).reverse() };
  }
  const cost = FEE_SIDE_BPS + SLIP_SIDE_BPS + (rule.tp_maker ? MAKER_SIDE_BPS : FEE_SIDE_BPS + SLIP_SIDE_BPS);
  return { ready: true, meta: { ...D.idx, entries: undefined, count: E.length }, rule, filters: f, dedupe,
    costs: { fee_side: FEE_SIDE_BPS, slip_side: SLIP_SIDE_BPS, maker_side: MAKER_SIDE_BPS, round_trip_tp: cost, round_trip_taker: 2 * (FEE_SIDE_BPS + SLIP_SIDE_BPS) },
    // a coin flip price path with no edge hits +tp before -sl with probability sl/(tp+sl)
    random_walk_win: rule.sl_bps / (rule.tp_bps + rule.sl_bps),
    summary: s, verdict: verdictOf(s), mirror: pick(mirror), pending: main.pending, no_path: main.no_path, selected: main.selected,
    daily: daily(main.trades), by_cohort: byCohort, by_coin: byCoin, by_regime: byRegime, regime_untagged: untagged, grid, labels, majors: MAJORS, path_min: PATH_MIN,
    recent: main.trades.slice(-30).reverse(), forward };
}
function pick(x) { return { n: x.n, mean: x.mean ?? null, win: x.win ?? null, ci: x.ci ?? null, days: x.days ?? null, gross_mean: x.gross_mean ?? null, avg_hold_min: x.avg_hold_min ?? null }; }

// ---- one judgment board over both paper systems (lib/fcopp/board.mjs). 8077 is read over HTTP, cached 5 minutes. ----
const FARM_URL = process.env.FARM_LAB_URL || 'http://127.0.0.1:8077/api/lab';
let farmCache = { at: 0, lab: null, err: null };
async function farmLab() {
  if (Date.now() - farmCache.at < 5 * 60_000) return farmCache;
  try {
    const r = await fetch(FARM_URL, { signal: AbortSignal.timeout(15_000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    farmCache = { at: Date.now(), lab: await r.json(), err: null };
  } catch (e) { farmCache = { at: Date.now(), lab: farmCache.lab, err: e.message }; }
  return farmCache;
}
// 1s micro forward recorder output (farm lab microfwd.py, written each lab cycle). Local file, read only.
const MFWD_FILE = process.env.FARM_MFWD_FILE || path.join(os.homedir(), 'swan-farm', 'var', 'farm', 'microfwd.json');
function microFwd() {
  try { return JSON.parse(fs.readFileSync(MFWD_FILE, 'utf8')); } catch { return null; }
}
// Board snapshots for the ETA column: forward counts per row, at most one per hour, 8 days kept.
const BOARD_HIST = path.join(FCOPP_DIR, 'board_hist.json');
function boardHist(rows, now = Date.now()) {
  let h = [];
  try { h = JSON.parse(fs.readFileSync(BOARD_HIST, 'utf8')); } catch { /* first run */ }
  if (!Array.isArray(h)) h = [];
  if (!h.length || now - h[h.length - 1].t >= 3_600_000) {
    const n = Object.fromEntries(rows.filter((r) => r.fwd_n != null).map((r) => [rowKey(r), r.fwd_n]));
    h = [...h.filter((x) => now - x.t <= 8 * 86_400_000), { t: now, n }];
    try { fs.writeFileSync(BOARD_HIST + '.tmp', JSON.stringify(h)); fs.renameSync(BOARD_HIST + '.tmp', BOARD_HIST); } catch { /* read only is fine */ }
  }
  return h;
}
export async function boardApi() {
  const f = await farmLab();
  let ov = null, disc = null, fol = null;
  try { ov = overview(); } catch { /* shown as source not ok */ }
  try { disc = discoverView(); } catch { /* optional */ }
  try { fol = follow(new URLSearchParams()); } catch { /* optional */ }
  let hist = [];
  try { hist = JSON.parse(fs.readFileSync(BOARD_HIST, 'utf8')); } catch { /* none yet */ }
  const out = boardRows({ ov, disc, fol, lab: f.lab, labErr: f.err, mfwd: microFwd(), reasons: EV_REASON, hist: Array.isArray(hist) ? hist : [] });
  boardHist(out.rows);
  return { at: new Date().toISOString(), farm_cached_at: f.at ? new Date(f.at).toISOString() : null, ...out };
}

export function oppsApi(u) {
  const q = u.searchParams;
  const path = u.pathname.replace(/^\/api\/opps/, '');
  switch (path) {
    case '/overview': return { code: 200, body: overview() };
    case '/list': return { code: 200, body: list(q) };
    case '/item': { const it = item(q.get('id')); return it ? { code: 200, body: it } : { code: 404, body: { error: 'no such opportunity' } }; }
    case '/compare': {
      const ids = (q.get('ids') || '').split(',').filter(Boolean);
      if (!ids.length || ids.length > 4) throw bad('1 to 4 ids');
      return { code: 200, body: { items: ids.map((id) => item(id)).filter(Boolean) } };
    }
    case '/paper': return { code: 200, body: paper(q) };
    case '/health': return { code: 200, body: healthView() };
    case '/follow': return { code: 200, body: follow(q) };
    case '/ev': return { code: 200, body: evView() };
    case '/real': return { code: 200, body: realView() };
    case '/discover': return { code: 200, body: discoverView() };
    case '/placement': return { code: 200, body: placementView() };
    case '/desk': return { code: 200, body: deskView() };
    case '/points': return { code: 200, body: pointsView() };
    case '/hypotheses': return { code: 200, body: json(fp('hypotheses.json')) ?? { items: {} } };
    default: return null;
  }
}
