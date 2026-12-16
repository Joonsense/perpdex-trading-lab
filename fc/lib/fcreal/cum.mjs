// Cumulative real profit (owner 2026-11-22 "누적수익 산출 작업진행").
// One number that answers "how much has real trading made since it started", built only from what the venues recorded:
//   realized   = closed round trips from journal.db real_fills (price move minus the fees the venue charged)
//   funding    = funding the venue paid or charged on held positions. Hyperliquid userFunding is read into journal.db
//                `real_funding` by the 10 minute sync. Lighter and Extended funding is not read yet and is reported as such
//                (`funding_missing`), never guessed.
//   unrealized = open round trips marked at the last hourly live_bbo mid (time of the mark shown). Not counted in the curve.
//   total      = realized + funding + unrealized
// The curve is realized + funding in time order, with peak, max drawdown and the current drawdown from the peak.
// Two scopes: strategy (engine trips only, the KPI) and account (strategy + venue checks + manual, stable conversions out).
import fs from 'node:fs';
import path from 'node:path';
import { REAL_SINCE, baseOf, fundingIn, ledgerTrips, loadContext, realPnl } from './fills.mjs';

export const CUM_VERSION = 'cum-1';
export const FUNDING_VENUES = Object.freeze(['hyperliquid']);
export const REAL_FUNDING_SCHEMA = `
CREATE TABLE IF NOT EXISTS real_funding (
  venue TEXT NOT NULL, fid TEXT NOT NULL, sym TEXT NOT NULL, usd REAL NOT NULL, rate REAL, size REAL, at INTEGER NOT NULL, synced_at TEXT NOT NULL,
  PRIMARY KEY (venue, fid)
);
CREATE INDEX IF NOT EXISTS real_funding_at ON real_funding (at);
CREATE TRIGGER IF NOT EXISTS real_funding_no_update BEFORE UPDATE ON real_funding BEGIN SELECT RAISE(ABORT, 'journal is append-only'); END;
CREATE TRIGGER IF NOT EXISTS real_funding_no_delete BEFORE DELETE ON real_funding BEGIN SELECT RAISE(ABORT, 'journal is append-only'); END;
`;
const DAY = 86_400_000;
const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100 + 0);
const r4 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10000) / 10000 + 0);
const kstDay = (t) => new Date(t + 9 * 3_600_000).toISOString().slice(0, 10);

// HL userFunding rows -> one shape. usdc > 0 = received, < 0 = paid. fid = time|coin (one funding event per coin per hour).
export function normHlFunding(rows) {
  return (rows || []).filter((r) => r?.delta?.type === 'funding' && Number.isFinite(Number(r.delta.usdc)))
    .map((r) => ({ venue: 'hyperliquid', fid: `${r.time}|${r.delta.coin}`, sym: String(r.delta.coin), usd: Number(r.delta.usdc),
      rate: r.delta.fundingRate == null ? null : Number(r.delta.fundingRate), size: r.delta.szi == null ? null : Number(r.delta.szi), at: Number(r.time) }));
}
export function appendFunding(db, rows, now = new Date().toISOString()) {
  db.exec(REAL_FUNDING_SCHEMA);
  const ins = db.prepare('INSERT OR IGNORE INTO real_funding (venue, fid, sym, usd, rate, size, at, synced_at) VALUES (?,?,?,?,?,?,?,?)');
  let added = 0;
  db.exec('BEGIN');
  try { for (const f of rows) added += Number(ins.run(f.venue, f.fid, f.sym, f.usd, f.rate, f.size, f.at, now).changes); db.exec('COMMIT'); }
  catch (e) { db.exec('ROLLBACK'); throw e; }
  return added;
}
export function readFunding(db) {
  try { return db.prepare('SELECT venue, fid, sym, usd, rate, size, at FROM real_funding ORDER BY at').all(); }
  catch (e) { if (/no such table/.test(String(e?.message))) return []; throw e; }
}
// one read per venue (overlap 1 day), the same cadence as the fills sync. call(venue, since) -> {rows} | {error}
export async function syncFunding(db, { call, now = Date.now() }) {
  db.exec(REAL_FUNDING_SCHEMA);
  const out = {};
  for (const v of FUNDING_VENUES) {
    const last = db.prepare('SELECT max(at) m FROM real_funding WHERE venue = ?').get(v)?.m ?? null;
    const since = last == null ? REAL_SINCE : last - DAY;
    try {
      const r = await call(v, since);
      if (r?.error) { out[v] = { error: r.error }; continue; }
      const rows = normHlFunding(r.rows);
      out[v] = { read: rows.length, added: appendFunding(db, rows, new Date(now).toISOString()) };
    } catch (e) { out[v] = { error: String(e?.message || e).slice(0, 200) }; }
  }
  return out;
}

// last hourly bbo file -> { at, mid: { 'venue|BASE': mid } }. Missing file = no marks (unrealized shows 시세 없음).
export function latestMarks(fcoppDir, now = Date.now()) {
  for (const d of [0, 1]) {
    const f = path.join(fcoppDir, 'live_bbo', `${new Date(now - d * DAY).toISOString().slice(0, 10)}.jsonl`);
    let txt;
    try { txt = fs.readFileSync(f, 'utf8'); } catch { continue; }
    const lines = txt.trimEnd().split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      let j; try { j = JSON.parse(lines[i]); } catch { continue; }
      const mid = {};
      for (const r of j.rows || []) if (Number.isFinite(r[4]) && r[4] > 0) mid[`${r[0]}|${String(r[1]).toUpperCase()}`] = r[4];
      return { at: j.at ?? j.T ?? null, mid };
    }
  }
  return { at: null, mid: {} };
}
// a venue may quote per 1000 units (HL kPEPE, 1000BONK) while the bbo file is per unit: rescale by the power of ten
// that brings the mark next to the entry price (only for 100x or more, a real 100x move in hours does not happen here)
export function scaledMark(mark, entry) {
  if (!(mark > 0) || !(entry > 0)) return null;
  const k = Math.round(Math.log10(entry / mark));
  return Math.abs(k) >= 2 ? mark * 10 ** k : mark;
}
export function unrealizedOf(t, marks) {
  const left = (t.size ?? 0) - (t.exit_q ?? 0);
  // a mark taken before the trip opened says nothing about it (hourly file, minute scalps): 시세 없음, not a guess
  if (marks.at == null || marks.at < t.opened_at) return { mark: null, usd: null };
  const m = scaledMark(marks.mid[`${t.venue}|${baseOf(t.sym)}`], t.entry_px);
  if (m == null || !(left > 0) || !(t.entry_px > 0)) return { mark: null, usd: null };
  const dir = t.side === 'long' ? 1 : -1;
  return { mark: m, usd: r4(dir * (m - t.entry_px) * left + (t.gross_usd ?? 0) - (t.fees_usd ?? 0)) };
}

const inScope = (scope) => (t) => t.source !== 'convert' && (scope === 'account' || t.source === 'strategy');
// trips: roundTrips() output (all), funding: readFunding(), marks: latestMarks(). Pure.
export function cumulative(trips, { funding = [], marks = { at: null, mid: {} }, since = REAL_SINCE, now = Date.now(), scope = 'strategy' } = {}) {
  const keep = inScope(scope);
  const xs = trips.filter((t) => keep(t) && (t.closed_at ?? t.opened_at) >= since);
  const closed = xs.filter((t) => t.status === 'closed').sort((a, b) => a.closed_at - b.closed_at);
  const fund = fundingIn(scope, funding.filter((f) => f.at >= since), trips);
  const ev = [...closed.map((t) => ({ at: t.closed_at, usd: t.net_usd ?? 0, kind: 'trip', venue: t.venue, fees: t.fees_usd ?? 0, win: (t.net_usd ?? 0) > 0 })),
    ...fund.map((f) => ({ at: f.at, usd: f.usd, kind: 'funding', venue: f.venue, fees: 0 }))].sort((a, b) => a.at - b.at);
  let cum = 0, peak = 0, maxDd = 0, ddAt = null, peakAt = null;
  const curve = [], days = new Map(), venues = {};
  for (const e of ev) {
    cum += e.usd;
    if (cum > peak) { peak = cum; peakAt = e.at; }
    if (peak - cum > maxDd) { maxDd = peak - cum; ddAt = e.at; }
    if (e.kind === 'trip') curve.push({ at: e.at, cum: r4(cum) });
    const d = days.get(kstDay(e.at)) ?? days.set(kstDay(e.at), { day: kstDay(e.at), n: 0, wins: 0, realized_usd: 0, funding_usd: 0, fees_usd: 0 }).get(kstDay(e.at));
    const v = (venues[e.venue] ||= { n: 0, wins: 0, realized_usd: 0, funding_usd: 0, fees_usd: 0 });
    for (const o of [d, v]) {
      if (e.kind === 'trip') { o.n++; o.wins += e.win ? 1 : 0; o.realized_usd += e.usd; o.fees_usd += e.fees; } else o.funding_usd += e.usd;
    }
    d.cum_usd = cum;
  }
  if (curve.length && curve.at(-1).cum !== r4(cum)) curve.push({ at: ev.at(-1).at, cum: r4(cum) });
  const opens = xs.filter((t) => t.status === 'open').map((t) => ({ trip_id: t.trip_id, venue: t.venue, sym: t.sym, side: t.side, opened_at: t.opened_at,
    entry_px: t.entry_px, notional_usd: t.notional_usd, ...unrealizedOf(t, marks) }));
  const unreal = opens.reduce((s, o) => s + (o.usd ?? 0), 0);
  const realized = closed.reduce((s, t) => s + (t.net_usd ?? 0), 0), fundSum = fund.reduce((s, f) => s + f.usd, 0);
  const win = (ms) => { const a = now - ms; const es = ev.filter((e) => e.at >= a); return { n: es.filter((e) => e.kind === 'trip').length, usd: r4(es.reduce((s, e) => s + e.usd, 0)) }; };
  const fin = (o) => ({ ...o, realized_usd: r4(o.realized_usd), funding_usd: r4(o.funding_usd), fees_usd: r4(o.fees_usd), net_usd: r4(o.realized_usd + o.funding_usd),
    win_pct: o.n ? r2((100 * o.wins) / o.n) : null, ...(o.cum_usd != null ? { cum_usd: r4(o.cum_usd) } : {}) });
  const venuesWithTrips = [...new Set(xs.map((t) => t.venue))];
  return {
    version: CUM_VERSION, scope, since, at: now,
    // the totals come from realPnl, the one profit function every screen uses (fc-plan stage 1 item 2)
    ...(({ n, wins, realized_usd, funding_usd, fees_usd, rebates_usd, net_usd }) => ({ n, wins, realized_usd, funding_usd, fees_usd, rebates_usd, net_usd }))(
      realPnl(trips, { since, until: Infinity, source: scope === 'strategy' ? 'strategy' : 'account', funding })), unrealized_usd: opens.length ? r4(unreal) : 0, total_usd: r4(realized + fundSum + unreal),
    unrealized_missing: opens.filter((o) => o.usd == null).length, mark_at: marks.at,
    peak_usd: r4(peak), peak_at: peakAt, max_dd_usd: r4(maxDd), max_dd_at: ddAt, dd_usd: r4(peak - cum),
    last_24h: win(DAY), last_7d: win(7 * DAY),
    funding_venues: FUNDING_VENUES, funding_missing: venuesWithTrips.filter((v) => !FUNDING_VENUES.includes(v)),
    open: opens, curve,
    days: [...days.values()].map(fin).sort((a, b) => b.day.localeCompare(a.day)),
    venues: Object.fromEntries(Object.entries(venues).map(([k, v]) => [k, fin(v)]).sort((a, b) => b[1].n - a[1].n)),
  };
}

// ── account loss limit (fc-plan stage 1 item 6, owner 2026-11-22 "계정 합 기준, 미실현 포함") ──
// One check for every engine (scalp, dir, pair) before a new real entry:
//   day_usd = account scope realized + funding since the KST day start (realPnl, the one profit function)
//           + unrealized of every open account trip (opened today or earlier), marked at a live mid when the caller has
//             one (key 'venue|BASE'), else at the last hourly live_bbo mid when it is newer than the trip
//   day_usd <= -cap        -> hit: no new entry on any engine, exits unchanged
//   an open trip without a mark, or the ledger unreadable -> 미확인: no new entry (item 4 rule: unknown is not zero)
// cap null = off (the default until owner approves a number). What happens to positions already open when the cap is hit
// is a separate policy (ACCOUNT_LOSS_POLICIES), proposed only: the code keeps today's behaviour (positions run their own exits).
// The ledger is journal.db, synced every 10 minutes (com.perpdexlab.fcjournal-real): a fill newer than the last sync is not
// in it yet, the result carries ledger_at so the screen shows how old the account number is.
export const ACCOUNT_LOSS = Object.freeze({ cap_usd: 5, policy: 'keep', approved: 'owner 2026-11-22 "승인이 필요한거 모두 다 진행" (ACCOUNT_LOSS_PROPOSED)' });
export const ACCOUNT_LOSS_PROPOSED = Object.freeze({
  proposed: true, cap_usd: 5, policy: 'keep',
  evidence: 'existing day caps: explore $5 (explore.mjs), spexec $5 (spexec.mjs), dir 5% and pair 2.5% (runtime 5%) of equity; account cumulative tracked since REAL_SINCE (journal.db)',
});
export const ACCOUNT_LOSS_POLICIES = Object.freeze({
  keep: 'open positions keep their own stop, take profit, trail and time exits (current behaviour)',
  close: 'close every open real position at market once (taker fee and spread paid)',
  tighten: 'move every open position stop to break even or the current price, whichever is worse for the position',
});
export const ACCOUNT_GUARD_VERSION = 'acct-1';
const kstDay0 = (t) => { const k = 9 * 3_600_000; return Math.floor((t + k) / DAY) * DAY - k; };
export function accountGuard(trips, { funding = [], marks = { at: null, mid: {} }, live = {}, now = Date.now(), cap = ACCOUNT_LOSS.cap_usd, ledgerAt = null } = {}) {
  if (!(cap > 0)) return { version: ACCOUNT_GUARD_VERSION, on: false, hit: false, unknown: false, why: null, cap: null };
  const since = Math.max(REAL_SINCE, kstDay0(now));
  const p = realPnl(trips, { since, until: Infinity, source: 'account', funding });
  // a trip opened before the ledger start (REAL_SINCE) is outside every profit number the screens show; it is listed, not
  // summed (2026-11-22: HL spot @107 sold 2025-04-30 has no buy inside the ledger and would keep the guard unknown forever)
  const pre = trips.filter((t) => t.status === 'open' && t.source !== 'convert' && t.opened_at < REAL_SINCE).map((t) => `${t.venue} ${t.sym}`);
  const opens = trips.filter((t) => t.status === 'open' && t.source !== 'convert' && t.opened_at >= REAL_SINCE).map((t) => {
    const k = `${t.venue}|${baseOf(t.sym)}`;
    const u = live[k] > 0 ? unrealizedOf(t, { at: now, mid: { [k]: live[k] } }) : unrealizedOf(t, marks);
    return { trip_id: t.trip_id, venue: t.venue, sym: t.sym, usd: u.usd, mark: u.mark, live: live[k] > 0 };
  });
  const missing = opens.filter((o) => o.usd == null);
  const unreal = r4(opens.reduce((s, o) => s + (o.usd ?? 0), 0));
  const day = r4((p.net_usd ?? 0) + unreal);
  const base = { version: ACCOUNT_GUARD_VERSION, on: true, cap, since, at: now, ledger_at: ledgerAt, day_usd: day, realized_usd: p.realized_usd, funding_usd: p.funding_usd,
    unrealized_usd: unreal, open: opens.length, missing: missing.map((o) => `${o.venue} ${o.sym}`), excluded: pre };
  if (missing.length) return { ...base, hit: false, unknown: true, why: `account loss 미확인: ${missing.length} open trip(s) without a mark (${base.missing.join(', ')})` };
  if (day <= -cap) return { ...base, hit: true, unknown: false, why: `account day loss $${r2(-day)} >= $${cap} (realized + funding + unrealized, KST day)` };
  return { ...base, hit: false, unknown: false, why: null };
}
// fc-plan 04 item 8 (owner 2026-11-22 "HL 시세만 가진 잡은 경고만 한다"): a job that only streams HL mids (dirwatch, fcdir2,
// runExec) cannot mark a Lighter or Extended trip, so "no mark" there is a warning, not an entry block. Still blocks when the
// trips it could mark already reach the cap, and a ledger read failure (no missing list) still blocks.
export function guardStop(g, { hlOnly = false } = {}) {
  if (!g?.why) return { stop: null, warn: null };
  if (!hlOnly || !g.unknown || !Array.isArray(g.missing) || !g.missing.length) return { stop: g.why, warn: null };
  if (g.cap > 0 && g.day_usd <= -g.cap) return { stop: `account day loss $${r2(-g.day_usd)} >= $${g.cap} (marked trips only; ${g.missing.length} without a mark)`, warn: null };
  return { stop: null, warn: `${g.why} (HL 시세만 가진 잡: 경고만)` };
}
// reads journal.db read only. Off (cap null) = no read at all. Any read error = 미확인 (blocks), never a silent pass.
// dbPath, fcoppDir, venuecheckDir default to the live paths (JOURNAL_DB, REAL_DIRS); tests pass their own.
export async function readAccountGuard({ cap = ACCOUNT_LOSS.cap_usd, dbPath = null, fcoppDir = null, venuecheckDir = null, live = {}, now = Date.now() } = {}) {
  if (!(cap > 0)) return { version: ACCOUNT_GUARD_VERSION, on: false, hit: false, unknown: false, why: null, cap: null };
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const { REAL_DIRS } = await import('./real.mjs');
    const { JOURNAL_DB } = await import('../fcjournal/db.mjs');
    fcoppDir ??= REAL_DIRS.fcopp;
    const ctx = loadContext(fcoppDir, venuecheckDir ?? REAL_DIRS.venuecheck);
    const db = new DatabaseSync(dbPath ?? JOURNAL_DB, { readOnly: true });
    let trips, funding, ledgerAt;
    try { ({ trips } = ledgerTrips(db, ctx)); funding = readFunding(db); ledgerAt = db.prepare('SELECT max(synced_at) AS m FROM real_fills').get()?.m ?? null; } finally { db.close(); }
    return accountGuard(trips, { funding, marks: latestMarks(fcoppDir, now), live, now, cap, ledgerAt });
  } catch (e) {
    return { version: ACCOUNT_GUARD_VERSION, on: true, hit: false, unknown: true, cap, why: `account loss 미확인: ledger read failed (${String(e?.message || e).slice(0, 120)})` };
  }
}

// fc-plan stage 3 item 10 (owner 2026-11-22): what the real points engine spent, source 'points' only (never mixed into strategy pnl).
// cost = −net (realized + funding of closed points trips), day = KST day, total = since REAL_SINCE. null = 미확인 (ledger unreadable).
export function pointsCost(trips, { funding = [], now = Date.now() } = {}) {
  const day = realPnl(trips, { since: Math.max(REAL_SINCE, kstDay0(now)), source: 'points', funding });
  const all = realPnl(trips, { since: REAL_SINCE, source: 'points', funding });
  return { day_usd: r4(-(day.net_usd ?? 0)), total_usd: r4(-(all.net_usd ?? 0)), n: all.n };
}
export async function readPointsCost({ dbPath = null, fcoppDir = null, venuecheckDir = null, now = Date.now() } = {}) {
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const { REAL_DIRS } = await import('./real.mjs');
    const { JOURNAL_DB } = await import('../fcjournal/db.mjs');
    fcoppDir ??= REAL_DIRS.fcopp;
    const ctx = loadContext(fcoppDir, venuecheckDir ?? REAL_DIRS.venuecheck);
    const db = new DatabaseSync(dbPath ?? JOURNAL_DB, { readOnly: true });
    try { const { trips } = ledgerTrips(db, ctx); return pointsCost(trips, { funding: readFunding(db), now }); } finally { db.close(); }
  } catch { return null; }
}
