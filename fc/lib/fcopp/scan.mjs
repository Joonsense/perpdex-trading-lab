// Orchestration: one scan at hour T (detect → replay history → paper step → analyze → store), and a historical
// paper replay that walks past hours with the same frozen rules. Read only on Postgres; writes only FCOPP_DIR.
import { HOUR, DAY, RULES, ENGINE_VERSION, TYPES, STATUSES, orderApi } from './config.mjs';
import { db, latestHour, snapshot, loadExternal } from './load.mjs';
import { detectAll, detectPriceGap } from './detect.mjs';
import { replayOpp, realizedVol } from './replay.mjs';
import { analyzeOpp, verdictMap, fcpaperDecisions, newHypothesis, STRATEGY_OF } from './analyze.mjs';
import { newBook, stepPaper, paperStats } from './paper.mjs';
import { evTable, evForOpp } from './ev.mjs';
import { fetchBybit, bybitSettled, stepReal, newRealBook, borrowSnapshot } from './spreal.mjs';
import { stepSp } from './spexec.mjs';
import { sidecar } from './exec.mjs';
import { fp, readJ, writeJ, appendL, mergeScan, readLedger } from './store.mjs';
import { runExec } from './exec.mjs';
import { armList, WATCH_FILE } from './pulse.mjs';
import { loadRegistry, championParams } from './strategy.mjs';
import { fetchHyperliquidQuotes } from './hlbook.mjs';
import { setHlMeta } from './hlexec.mjs';
import { fetchExtended, fetchLighter, lighterSpread } from '../venues.mjs';
import { manualStep, dirOf } from './manual.mjs';
import { LIVE, paradexQuotes, variationalQuotes, extendedQuotes, bybitQuotes, lighterPicks, lighterQuote, liveSnap, withAnchor, splitMismatch, manualSignals, manualGate, bboRows } from './livebook.mjs';

const PARADEX = 'https://api.prod.paradex.trade/v1';
async function fetchParadexSummary() {
  const r = await fetch(`${PARADEX}/markets/summary?market=ALL`, { headers: { accept: 'application/json', 'user-agent': 'perpdex-lab/1' }, signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`paradex summary ${r.status}`);
  return r.json();
}
const VARIATIONAL = 'https://omni-client-api.prod.ap-northeast-1.variational.io';
async function fetchVariationalStats() {
  const r = await fetch(`${VARIATIONAL}/metadata/stats`, { headers: { accept: 'application/json', 'user-agent': 'perpdex-lab/1' }, signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`variational stats ${r.status}`);
  return r.json();
}
// at most `n` calls in flight
async function pool(items, n, f) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await f(items[k]); } }));
  return out;
}
// one moment: Paradex, Variational, Extended and Bybit touch prices fetched together (bybitMkt is the scan's own Bybit
// fetch), then Lighter books for the coins Variational points at plus the coins the live book holds (`must`)
const part = async (venue, f) => { try { const x = await f(); return { venue, ...x }; } catch (e) { return { venue, at: Date.now(), quotes: [], error: String(e?.message || e).slice(0, 160) }; } };
// Hyperliquid goes first, before the Bybit fetch: its one metaAndAssetCtxs (weight 20) can queue in the shared
// same-IP ledger behind the other collectors for tens of seconds (36 s at 05:01Z 2026-11-20, which pushed HL and the
// Lighter books past max_skew_ms). Waiting for the ledger before the other venues are fetched keeps all legs within
// seconds of each other. Its meta also sizes HL orders.
export const hlLivePart = () => part('hyperliquid', async () => { const r = await fetchHyperliquidQuotes(); if (r.meta) setHlMeta(r.meta, r.at); return { at: r.at, quotes: r.quotes }; });
async function liveParts(bybitMkt, must, hl) {
  const [pdx, va, ex, by, lm] = await Promise.all([
    part('paradex', async () => { const j = await fetchParadexSummary(); const at = Date.now(); return { at, quotes: paradexQuotes(j, at) }; }),
    part('variational', async () => { const j = await fetchVariationalStats(); const at = Date.now(); return { at, quotes: variationalQuotes(j, at) }; }),
    part('extended', async () => { const m = await fetchExtended(); const at = Date.now(); return { at, quotes: extendedQuotes(m.markets, at) }; }),
    part('bybit', async () => { if (!bybitMkt) throw new Error('bybit fetch failed this hour'); return { at: bybitMkt.at, quotes: bybitQuotes(bybitMkt.perp, bybitMkt.at) }; }),
    fetchLighter().catch((e) => ({ error: String(e?.message || e).slice(0, 160) })),
  ]);
  const li = await part('lighter', async () => {
    if (lm.error) throw new Error(lm.error);
    const picks = lighterPicks(va.quotes, lm.markets, must, ex.quotes);
    const qs = (await pool(picks, 8, async (m) => { try { const b = await lighterSpread(m.market_id); return lighterQuote(m, b, Date.now()); } catch { return null; } })).filter((x) => x && x.bid > 0 && x.ask > 0);
    return { at: Date.now(), quotes: qs, picked: picks.length };
  });
  return hl ? [pdx, va, ex, by, li, hl] : [pdx, va, ex, by, li];
}

const iso = (t) => (t == null ? null : new Date(t).toISOString());

// Freshness of every upstream source, measured from the data itself (not from "the process is running").
export async function sourceHealth(sql, T, ext) {
  const q = async (t, col = 'ts') => { const [r] = await sql.unsafe(`select max(${col}) as t from ${t}`); return r?.t ? new Date(r.t).getTime() : null; };
  const now = Date.now();
  const src = {
    venue_market_hourly: await q('venue_market_hourly'), ext_market_hourly: await q('ext_market_hourly'), funding_gap_hourly: await q('funding_gap_hourly'),
    funding_history: await q('funding_history'), orderbook_depth: await q('orderbook_depth'), yield_pools: await q('yield_pools'),
  };
  for (const [k, rows] of Object.entries(ext?.stables || {})) src[`stable_${k}`] = rows.at(-1) ? rows.at(-1)[0] + HOUR : null;
  for (const [k, rows] of Object.entries(ext?.dvol || {})) src[`dvol_${k}`] = rows.at(-1)?.[0] ?? null;
  const out = {};
  for (const [k, t] of Object.entries(src)) {
    const lagH = t == null ? null : (now - t) / HOUR;
    // hourly tables are written at about :05 to :12; more than 2 hours behind wall clock is a broken pipeline
    out[k] = { last: iso(t), lag_h: lagH == null ? null : Math.round(lagH * 10) / 10, ok: lagH != null && lagH <= 2.5 };
  }
  // retired: the venue halted or delisted the pair, so silence is expected. Shown, but not counted as a bad source.
  for (const [s, st] of Object.entries(ext?.stable_status || {})) {
    const o = out[`stable_${s}`];
    if (o && st && st !== 'TRADING' && !o.ok) Object.assign(o, { ok: true, retired: st });
  }
  return out;
}

export async function runScan({ T = null, live = true, sql = null } = {}) {
  const own = !sql; sql ||= db();
  const t0 = Date.now();
  try {
    T ??= await latestHour(sql);
    const [snap, ext, rv, verdicts] = await Promise.all([snapshot(sql, T), loadExternal({ live, T }), realizedVol(sql, T), verdictMap()]);
    Object.assign(snap, { stables: ext.stables, dvol: ext.dvol, rv });
    const det = detectAll(snap);
    const fcpaper = fcpaperDecisions(T);

    // forward paper book: one step per new hour (a re-run of the same hour does not double count)
    const book = readLedger(fp('paper.json'), () => newBook('forward'));
    const paperEv = book.last_T != null && book.last_T >= T ? { skipped: 'hour_already_stepped' } : stepPaper(book, T, snap, det.opps);
    const replayBook = readJ(fp('replay', 'paper.json'));
    const pstats = paperStats(book, replayBook);
    // executable spot vs perp on Bybit: live touch prices, borrowability and hourly borrow rate, settled funding.
    // Network failure only skips this book for the hour; the scan itself never fails on it.
    const realBook = readLedger(fp('paper_real.json'), newRealBook);
    let realEv = null, bybitMkt = null;
    const hlPart = live ? await hlLivePart() : null;
    if (live) {
      try {
        const mkt = bybitMkt = await fetchBybit();
        appendL(fp('borrow', `${new Date(mkt.at).toISOString().slice(0, 10)}.jsonl`), borrowSnapshot(mkt));
        realEv = await stepReal(realBook, mkt, det.opps, bybitSettled);
        writeJ(fp('paper_real.json'), realBook);
        // carry executor follows the 100bp+ tier of this book (off unless spexec.json says dry); never fails the scan
        try { realEv.spexec = await stepSp({ paper: realBook, mkt, call: sidecar }); } catch (e) { realEv.spexec = { error: String(e?.message || e).slice(0, 200) }; }
      } catch (e) { realEv = { error: String(e?.message || e).slice(0, 200) }; }
    }
    // live gap book (Paradex, Variational): all legs from one moment; failure only skips this book for the hour
    const liveBook = readLedger(fp('paper_live.json'), () => ({ ...newBook('live'), version: LIVE.version }));
    let liveEv = null, execEv = null;
    if (live) {
      try {
        const execOpen = readJ(fp('exec_book.json'))?.open || [];
        const must = new Set([...liveBook.open, ...liveBook.pending, ...execOpen].map((p) => String(p.key).split(':')[0]));
        const ls = liveSnap(T, await liveParts(bybitMkt, must, hlPart));
        const allGaps = detectPriceGap(ls).opps;
        const { kept: lopps, mismatch } = splitMismatch(withAnchor(allGaps));
        // real gap trading (off unless FCOPP_DIR/exec.json is armed); its failure never touches the paper books
        // pulse watch list: HL pairs near the bar, so the 1~60 s pulse loop reads their HL book between scans
        try { writeJ(WATCH_FILE(), { at: new Date().toISOString(), T, items: armList(ls.quotes, { bar: championParams(loadRegistry()).min_net_bps ?? 10 }) }); } catch { /* watch list is optional */ }
        try { execEv = await runExec({ opps: splitMismatch(allGaps).kept, quotes: ls.quotes, trades: [...book.trades, ...realBook.trades, ...liveBook.trades.map((t) => ({ ...t, sync: true }))], who: 'scan' }); }
        catch (e) { execEv = { error: String(e?.message || e).slice(0, 200) }; }
        if (mismatch.length) {
          ls.live.dropped.push(`mismatch >${LIVE.max_gap_bps}bp: ${mismatch.slice(0, 8).map((o) => `${o.key} ${Math.round(o.gap_bps)}bp`).join(', ')}`);
          const bad = new Set(mismatch.map((o) => o.key));
          liveBook.pending = liveBook.pending.filter((p) => !bad.has(p.key));
        }
        appendL(fp('live_bbo', `${new Date(T).toISOString().slice(0, 10)}.jsonl`), { T, at: Date.now(), venues: ls.live.venues, dropped: ls.live.dropped, rows: bboRows(ls) });
        liveEv = liveBook.last_T != null && liveBook.last_T >= T ? { skipped: 'hour_already_stepped' } : stepPaper(liveBook, T, ls, lopps);
        liveBook.live = { at: Date.now(), venues: ls.live.venues, dropped: ls.live.dropped, signals: lopps.length, top: lopps.slice(0, 10).map((o) => ({ key: o.key, net_bps: Math.round(o.net_bps * 10) / 10, gap_bps: Math.round(o.gap_bps * 10) / 10 })) };
        writeJ(fp('paper_live.json'), liveBook);
        // manual signals (no order API on one leg): recorded every hour; telegram per direction once the live book backs that
        // direction (manual.mjs dirGates), exit alert when the paper book closes an alerted pair (after this hour's step)
        const msig = manualSignals(lopps, orderApi, Date.now());
        const mprev = readJ(fp('manual.json'));
        const gate = manualGate(liveBook.trades, orderApi);
        const mst = manualStep(mprev, msig, liveBook.trades, T, orderApi);
        writeJ(fp('manual.json'), { at: new Date().toISOString(), T: iso(T), rule: { min_net_bps: LIVE.manual_min_net_bps, quote: 'variational size_1k vs touch', alert: gate, version: mst.version, gates: mst.gates },
          signals: msig, sent: mst.sent, watching: mst.watching });
        for (const x of msig) appendL(fp('manual.jsonl'), { ...x, T, dir: dirOf(x.key, orderApi), alerted: mst.fresh.some((f) => f.key === x.key) });
        for (const x of mst.exits) appendL(fp('manual.jsonl'), { exit: true, key: x.key, T, entry_T: x.T, reason: x.reason, pnl_bps: x.pnl_bps });
        liveEv = { ...liveEv, signals: lopps.length, dropped: ls.live.dropped, manual: msig.length, manual_gate: gate, manual_gates: mst.gates,
          manual_fresh: mst.fresh, manual_exits: mst.exits, manual_expired: mst.expired };
      } catch (e) { liveEv = { error: String(e?.message || e).slice(0, 200) }; }
    }
    const realSeed = readJ(fp('replay', 'real_seed.json'));
    // real order gate: probability weighted EV after costs and capital opportunity cost, per bucket
    const evt = evTable([...book.trades, ...realBook.trades, ...liveBook.trades], [...(replayBook?.trades || []), ...(realSeed?.trades || [])]);
    writeJ(fp('ev.json'), evt);

    const rows = [];
    const hyps = readLedger(fp('hypotheses.json'), () => ({ items: {} }));
    for (const o of det.opps) {
      const h = await replayOpp(sql, o, T, ext);
      const a = await analyzeOpp(sql, o, h, { T, paperByType: pstats, verdicts, fcpaper });
      const hy = newHypothesis(o);
      if (hy) {
        const old = hyps.items[hy.id];
        hyps.items[hy.id] = { ...hy, first_T: old?.first_T ?? T, last_T: T, instances: (old?.instances || 0) + (old?.last_T === T ? 0 : 1), examples: [...new Set([...(old?.examples || []), o.id])].slice(-10) };
        a.hypothesis = hy.id;
      }
      const { by_delay, ci_d1, halves, normalize_h, losses, last, episodes, completed, per_week, rule, funding_estimated, follow_d1, delegated, reason, error } = h || {};
      rows.push({ ...o, ...a, live: evForOpp(o, evt), history: { episodes, completed, per_week, by_delay, ci_d1, halves, normalize_h, losses, last, rule, funding_estimated, follow_d1, delegated, reason, error } });
    }
    hyps.at = iso(Date.now());
    writeJ(fp('hypotheses.json'), hyps);
    writeJ(fp('paper.json'), book);

    const prev = readLedger(fp('opps.json'), () => null);
    const reg = mergeScan(prev, T, rows);
    reg.engine = ENGINE_VERSION; reg.rules = RULES; reg.stats = det.stats; reg.paper = pstats;
    reg.strategy_of = STRATEGY_OF;
    reg.verdicts = Object.fromEntries(Object.values(STRATEGY_OF).map((id) => [id, verdicts[id] ?? null]));
    const active = Object.values(reg.opps).filter((o) => o.active);
    reg.counts = { by_type: Object.fromEntries(TYPES.map((t) => [t, active.filter((o) => o.type === t).length])), by_status: Object.fromEntries(STATUSES.map((s) => [s, active.filter((o) => o.status === s).length])) };
    reg.validated_strategies = new Set(active.filter((o) => o.status === 'validated').map((o) => o.strategy.id)).size;
    reg.fetch_errors = ext.fetch_errors;
    reg.live_go = active.filter((o) => o.live?.verdict === 'go').map((o) => o.id);
    writeJ(fp('opps.json'), reg);

    const health = await sourceHealth(sql, T, ext);
    const dur = Date.now() - t0;
    const scan = { T: iso(T), at: iso(Date.now()), ms: dur, live, engine: ENGINE_VERSION, data_lag_h: Math.round(((Date.now() - T) / HOUR) * 10) / 10, counts: reg.counts, paper: paperEv,
      fetch_errors: ext.fetch_errors, sources_bad: Object.entries(health).filter(([, v]) => !v.ok).map(([k]) => k), validated_strategies: reg.validated_strategies, live_go: reg.live_go.length, ev_go_buckets: evt.go, real: realEv, live_gap: liveEv, exec: execEv };
    appendL(fp('scans.jsonl'), scan);
    writeJ(fp('health.json'), { at: iso(Date.now()), pid: process.pid, last_scan: scan, sources: health });
    return scan;
  } finally { if (own) await sql.end({ timeout: 5 }); }
}

// Historical paper replay: walk hours [T - days, T] and run detect + paper only (no per opportunity history, which
// would re-read 30 days per opportunity per hour). Signals at hour h fill at h + 1 h, so no hour sees its own future.
export async function runReplay({ days = 30, sql = null, onHour = null } = {}) {
  const own = !sql; sql ||= db();
  try {
    const Tend = await latestHour(sql);
    const Tstart = Tend - days * DAY;
    const ext = await loadExternal({ live: false, T: Tend });
    const book = newBook('replay');
    const counts = {};
    let hours = 0;
    for (let T = Tstart; T <= Tend; T += HOUR) {
      const snap = await snapshot(sql, T);
      if (!snap.quotes.length) continue;
      snap.stables = Object.fromEntries(Object.entries(ext.stables).map(([k, rows]) => [k, rows.filter((r) => r[0] + HOUR <= T)]));
      snap.dvol = {}; snap.rv = {}; // vol and yield are not paper traded
      const det = detectAll(snap);
      for (const o of det.opps) counts[o.type] = (counts[o.type] || 0) + 1;
      stepPaper(book, T, snap, det.opps);
      hours++;
      if (onHour && hours % 24 === 0) onHour({ T: iso(T), hours, trades: book.trades.length, open: book.open.length });
    }
    book.range = { from: iso(Tstart), to: iso(Tend), hours };
    book.detections = counts;
    writeJ(fp('replay', 'paper.json'), book);
    const stats = paperStats(book);
    writeJ(fp('replay', 'summary.json'), { at: iso(Date.now()), engine: ENGINE_VERSION, range: book.range, detections: counts, stats, skipped: book.skipped, open_at_end: book.open.length });
    return { range: book.range, stats, skipped: book.skipped };
  } finally { if (own) await sql.end({ timeout: 5 }); }
}
