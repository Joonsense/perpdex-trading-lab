// Replay and forward runners. Both drive the same engine step; they differ only in where hours come
// from and where events go (separate directories: replays never mix with forward results).

import fs from 'node:fs';
import path from 'node:path';
import { makeConfig, HOUR, STRATEGY_VERSION, FCPAPER_DIR } from './config.mjs';
import { EventStore, acquireLock, runDir } from './store.mjs';
import { foldEvents, isLive } from './state.mjs';
import { step } from './engine.mjs';
import { loadWindow, viewAt, readOnly } from './data.mjs';
import { computeMetrics } from './metrics.mjs';

export async function runReplay(sql, { from, to, runId, cfgOver = {}, base = FCPAPER_DIR, force = false, log = () => {} }) {
  const cfg = makeConfig(cfgOver);
  const dir = runDir('replay', runId, base);
  if (fs.existsSync(path.join(dir, 'events.jsonl'))) {
    if (!force) throw new Error(`replay ${runId} exists (use --force to rebuild this replay dir only)`);
    fs.rmSync(dir, { recursive: true, force: true }); // only this replay's own directory
  }
  const release = acquireLock(dir);
  try {
    const store = new EventStore(dir);
    const t0 = Date.now();
    const D = await loadWindow(sql, { from, to });
    log(`loaded ${D.hours.length} h, ${[...D.gapsByT.values()].reduce((a, x) => a + x.length, 0)} prescreened rows, ${D.quotes.size} legs in ${Date.now() - t0} ms`);
    store.append([{ id: 'meta', type: 'run_meta', kind: 'replay', run: runId, sv: STRATEGY_VERSION, from, to, cfg, created_at: new Date().toISOString(),
      note: 'historical replay: as-of view per hour, no look-ahead; fills from stored hourly touch quotes and depth walks, not live books' }]);
    const st = foldEvents(store.events);
    let buf = [];
    for (const T of D.hours) {
      if (T < from || T > to) continue;
      buf.push(...step(st, viewAt(D, T, cfg), cfg, { run: runId, has: (id) => store.has(id) }));
      if (buf.length > 2000) { store.append(buf); buf = []; }
    }
    store.append(buf);
    const m = computeMetrics(store.events, cfg);
    store.writeJson('summary.json', { run: runId, kind: 'replay', sv: STRATEGY_VERSION, from, to, cfg, metrics: m, built_at: new Date().toISOString(), took_ms: Date.now() - t0 });
    return { dir, metrics: m, events: store.events.length };
  } finally { release(); }
}

export async function latestHour(sql) {
  const [r] = await readOnly(sql, (tx) => tx`select max(ts) as mx from venue_market_hourly`);
  return new Date(r.mx).getTime();
}

// One forward pass: every stored hour after the last processed one, up to the latest. Hours whose data
// is older than stale_tick_min (wall clock) open nothing; they still settle and manage open trades.
export async function runForwardOnce(sql, { base = FCPAPER_DIR, cfgOver = {}, now = Date.now(), log = () => {} } = {}) {
  const cfg = makeConfig(cfgOver);
  const dir = runDir('forward', null, base);
  const release = acquireLock(dir);
  try {
    const store = new EventStore(dir);
    if (!store.has('meta')) store.append([{ id: 'meta', type: 'run_meta', kind: 'forward', run: 'forward', sv: STRATEGY_VERSION, cfg, created_at: new Date(now).toISOString(), note: 'forward paper: real-time hours only, no backfill before the first run' }]);
    const st = foldEvents(store.events);
    const Tmax = await latestHour(sql);
    const start = st.lastTick != null ? st.lastTick + HOUR : Tmax;
    const status = { run_at: new Date(now).toISOString(), latest_data_T: new Date(Tmax).toISOString(), lag_min: Math.round((now - Tmax) / 60000), processed: [], pid: process.pid, sv: STRATEGY_VERSION };
    if (start <= Tmax) {
      const extraLegs = [...st.trades.values()].filter(isLive).flatMap((t) => [[t.long_venue, t.canonical], [t.short_venue, t.canonical]]);
      const D = await loadWindow(sql, { from: start, to: Tmax, extraLegs });
      for (const T of D.hours) {
        if (T < start) continue;
        const ev = step(st, viewAt(D, T, cfg, { wallNow: now }), cfg, { run: 'forward', has: (id) => store.has(id), at: new Date(now).toISOString() });
        store.append(ev);
        status.processed.push({ T: new Date(T).toISOString(), events: ev.length, stale: (now - T) / 60000 > cfg.stale_tick_min });
      }
    }
    const live = [...st.trades.values()].filter(isLive);
    status.open = live.map((t) => ({ trade_id: t.trade_id, status: t.status }));
    status.last_tick = st.lastTick != null ? new Date(st.lastTick).toISOString() : null;
    store.writeJson('status.json', status);
    store.writeJson('summary.json', { run: 'forward', kind: 'forward', sv: STRATEGY_VERSION, cfg, metrics: computeMetrics(store.events, cfg), built_at: new Date(now).toISOString() });
    log(`forward: ${status.processed.length} hour(s) processed, last tick ${status.last_tick}, open ${live.length}`);
    return status;
  } finally { release(); }
}

export function requestManualClose(tradeId, { base = FCPAPER_DIR, kind = 'forward', runId = null } = {}) {
  const dir = runDir(kind, runId, base);
  const store = new EventStore(dir);
  const st = foldEvents(store.events);
  const t = st.trades.get(tradeId);
  if (!t) return { ok: false, why: 'unknown trade' };
  if (!isLive(t)) return { ok: false, why: `already ${t.status}` }; // never close twice
  const fresh = store.append([{ id: `manual:${tradeId}`, type: 'manual_close_request', trade_id: tradeId, at: new Date().toISOString(), T: st.lastTick }]);
  return { ok: true, queued: fresh.length === 1, note: 'acted on at the next forward tick (exit decision, then a fill only if both books exist)' };
}
