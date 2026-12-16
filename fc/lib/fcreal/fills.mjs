// Real trade history (owner 2026-11-21 "실거래 부분에서 거래내역을 어떤 거래소에 어떤 것으로 얼마만큼 진입했고 어떤 조건으로
// 청산했고 이익이나 손실은 어느정도였다 ... 페이지 넘기는 방식 ... 계속 누적하여 db 에 저장 ... 쌓고 분석").
//
// Every venue fill the account ever made lands once in journal.db `real_fills` (append only, unique venue + fill id). Fills are
// read only from the venues: Lighter and Extended through the sidecar `fills` cmd (auth token / API key read), Hyperliquid
// through userFills in node. Nothing here signs or sends an order.
//
// Fills turn into round trips (`roundTrips`): per venue and symbol the signed position is walked in time order; a trip opens when
// the position leaves 0 and closes when it returns to 0 (a fill that flips the side is split). Closed trips are appended once to
// `real_trips`. Each trip carries where it came from (`source`): strategy (an exec client id), test (venuecheck mainnet check
// orders, vc/vt ids or inside a check run window) or manual (anything else, e.g. orders placed by hand on the venue), and why it
// closed (`reason`): the exec exit reason, the check, a liquidation, or 수동·외부.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { takerOf } from '../fcopp/config.mjs';

export const FILLS_VERSION = 'fills-4';
// Real trading started 2026-11-20 KST (owner 2026-11-21 "실거래내역은 26년 11월 20일부터 시작했다. 그 기준으로 파악해라").
// Older fills stay in journal.db; the views count from here unless asked for everything (all).
export const REAL_SINCE = Date.parse('2026-11-20T00:00:00+09:00');
// A spot trip between two stablecoins (e.g. HL @166 = USDT0/USDC) is a conversion, not a trade: kept, shown, left out of stats.
export const STABLES = new Set(['USDC', 'USDT', 'USDT0', 'USDH', 'USDE', 'FEUSD', 'USDHL', 'USDXL', 'USD1', 'DAI', 'USDS', 'PYUSD', 'RLUSD', 'USDG']);
export function isStablePair(name) {
  const parts = String(name || '').toUpperCase().split('/');
  return parts.length === 2 && parts.every((x) => STABLES.has(x));
}
// HL spotMeta -> {"@166": "USDT0/USDC"} (free info call, cached by the hourly fcjournal sync)
export function spotPairNames(meta) {
  const tok = new Map((meta?.tokens || []).map((t) => [t.index, t.name]));
  const out = {};
  for (const u of meta?.universe || []) {
    const [a, b] = u.tokens || [];
    if (tok.has(a) && tok.has(b)) out[u.index === 0 ? u.name : `@${u.index}`] = `${tok.get(a)}/${tok.get(b)}`;
  }
  return out;
}
export const REAL_SCHEMA = `
CREATE TABLE IF NOT EXISTS real_fills (
  venue TEXT NOT NULL, fill_id TEXT NOT NULL, order_id TEXT, client_id TEXT, sym TEXT NOT NULL, side TEXT NOT NULL,
  size REAL NOT NULL, px REAL NOT NULL, usd REAL, fee_usd REAL, pnl_usd REAL, is_taker INTEGER, at INTEGER NOT NULL,
  kind TEXT, source TEXT, raw TEXT, synced_at TEXT NOT NULL,
  PRIMARY KEY (venue, fill_id)
);
CREATE INDEX IF NOT EXISTS real_fills_at ON real_fills (at);
CREATE TRIGGER IF NOT EXISTS real_fills_no_update BEFORE UPDATE ON real_fills BEGIN SELECT RAISE(ABORT, 'journal is append-only'); END;
CREATE TRIGGER IF NOT EXISTS real_fills_no_delete BEFORE DELETE ON real_fills BEGIN SELECT RAISE(ABORT, 'journal is append-only'); END;
CREATE TABLE IF NOT EXISTS real_trips (
  trip_id TEXT PRIMARY KEY, venue TEXT NOT NULL, sym TEXT NOT NULL, side TEXT NOT NULL, source TEXT NOT NULL, reason TEXT,
  opened_at INTEGER NOT NULL, closed_at INTEGER NOT NULL, payload TEXT NOT NULL, recorded_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS real_trips_closed ON real_trips (closed_at);
CREATE TRIGGER IF NOT EXISTS real_trips_no_update BEFORE UPDATE ON real_trips BEGIN SELECT RAISE(ABORT, 'journal is append-only'); END;
CREATE TRIGGER IF NOT EXISTS real_trips_no_delete BEFORE DELETE ON real_trips BEGIN SELECT RAISE(ABORT, 'journal is append-only'); END;
CREATE TABLE IF NOT EXISTS real_trip_fix (
  trip_id TEXT NOT NULL, source TEXT NOT NULL, reason TEXT, exec_id TEXT, engine TEXT, explore INTEGER, measure INTEGER, why TEXT NOT NULL,
  fixed_at TEXT NOT NULL, PRIMARY KEY (trip_id, fixed_at)
);
CREATE TRIGGER IF NOT EXISTS real_trip_fix_no_update BEFORE UPDATE ON real_trip_fix BEGIN SELECT RAISE(ABORT, 'journal is append-only'); END;
CREATE TRIGGER IF NOT EXISTS real_trip_fix_no_delete BEFORE DELETE ON real_trip_fix BEGIN SELECT RAISE(ABORT, 'journal is append-only'); END;
`;
// Every real trip has exactly one source (fc-plan stage 1 item 2). paper never reaches real_fills: paper books stay in their own
// ledgers (dir_trades mode paper, quickbook) and are labelled paper there; realPnl refuses to mix them in.
// 'points' (fc-plan stage 3): fills of the delta neutral points engine, matched by the client ids it writes to points_real.jsonl.
// They are outside the strategy profit and inside the account total, and have their own ledger (realPnl source 'points').
export const SOURCES = Object.freeze(['strategy', 'manual', 'test', 'convert', 'paper', 'points']);

const num = (x) => (x == null || x === '' || !Number.isFinite(Number(x)) ? null : Number(x));
const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
const r4 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10000) / 10000);

// ── venue rows → one shape ──────────────────────────────────
// sidecar rows (lighter, extended) are already normalized; numbers arrive as strings
export function normSidecar(venue, rows) {
  return (rows || []).map((f) => ({ venue, fill_id: String(f.fill_id), order_id: f.order_id == null ? null : String(f.order_id),
    client_id: f.client_id == null || f.client_id === '' ? null : String(f.client_id), sym: f.sym, side: f.side === 'buy' ? 'buy' : 'sell',
    size: Math.abs(num(f.size) ?? 0), px: num(f.px), usd: num(f.usd) ?? Math.abs(num(f.size) * num(f.px)), fee_usd: num(f.fee_usd) ?? 0,
    pnl_usd: num(f.pnl_usd), is_taker: f.is_taker == null ? null : !!f.is_taker, at: Number(f.at), kind: f.kind ?? 'trade' }))
    .filter((f) => f.size > 0 && f.px != null && Number.isFinite(f.at));
}
// Hyperliquid userFills: coin "@N" is spot, fee in the fee token (USDC / USDT0, ~1 USD)
export function normHl(rows) {
  return (rows || []).map((f) => ({ venue: 'hyperliquid', fill_id: String(f.tid), order_id: f.oid == null ? null : String(f.oid),
    client_id: f.cloid ?? null, sym: f.coin, side: f.side === 'B' ? 'buy' : 'sell', size: Math.abs(num(f.sz) ?? 0), px: num(f.px),
    usd: Math.abs((num(f.sz) ?? 0) * (num(f.px) ?? 0)), fee_usd: num(f.fee) ?? 0, pnl_usd: num(f.closedPnl), is_taker: f.crossed == null ? null : !!f.crossed,
    at: Number(f.time), kind: /^@/.test(String(f.coin)) ? 'spot' : (f.liquidation ? 'liquidation' : 'trade'), dir: f.dir ?? null }))
    .filter((f) => f.size > 0 && f.px != null && Number.isFinite(f.at));
}

// ── where a fill came from ──────────────────────────────────
// Lighter keeps our client id as the integer fcexec.py derives from it (sha256 hex[:10]); the others keep the string.
export const lighterCoid = (cid) => String(parseInt(crypto.createHash('sha256').update(String(cid)).digest('hex').slice(0, 10), 16));
// Hyperliquid keeps the 16 byte cloid fcexec.py derives from it: "0x" + sha256 hex[:32] (fcexec.py:326). Before fills-4 the HL
// fills of the scalp engine matched nothing by id and fell back to the time window, which the HL rows missed (fc-plan item 2).
export const hlCloid = (cid) => '0x' + crypto.createHash('sha256').update(String(cid)).digest('hex').slice(0, 32);
const idForms = (cid) => [String(cid), lighterCoid(cid), hlCloid(cid)];

// exec client ids: entries e<id>l|s, exits x<id>l|s (maybe tagged), one side unwinds u<id>b|s
export function execIndex(book, events) {
  const pos = new Map();
  for (const p of [...(book?.open || []), ...(book?.closed || [])]) if (p?.id != null) pos.set(String(p.id), p);
  const cids = new Set();
  const add = (c) => { if (c) for (const x of idForms(c)) cids.add(x); };
  for (const e of events || []) {
    for (const k of ['entered', 'closed', 'unwound', 'orders', 'legs']) for (const x of [].concat(e?.[k] || [])) {
      add(x?.client_id); add(x?.order?.client_id);
      for (const l of [].concat(x?.legs || [])) { add(l?.client_id); add(l?.order?.client_id); }
    }
  }
  return { pos, cids };
}
const cidPos = (cid, idx) => {
  const m = String(cid ?? '').match(/(?:^|[^a-z])([exu])(\d+)[a-z]?$/i) || String(cid ?? '').match(/^([exu])(\d+)/i);
  return m ? { kind: m[1].toLowerCase(), p: idx.pos.get(m[2]) ?? null } : null;
};
// venuecheck mainnet runs: [at - 1 min, at + run_ms + 5 min] per venue
export function checkWindows(runs) {
  return (runs || []).filter((r) => r?.at).map((r) => ({ venue: r.venue, from: Date.parse(r.at) - 60_000, to: Date.parse(r.at) + (Number(r.run_ms) || 0) + 300_000 }));
}
// the direction / scalp engines (lib/fcopp/direxec.mjs stepDir) write every live fill to dir_trades.jsonl. Rows written
// before 2026-11-22 carry no client id, so a venue fill is matched to a row by venue, base coin, side and time (the row is
// written after the step: fill at [row.at - 5 s, row.at + 180 s]). Newer rows carry cid and match exactly.
// The window was +60 s until fills-4. Measured 2026-11-22 (journal.db real_fills vs FCOPP dir_trades.jsonl): HL open rows are stamped
// 31 to 103 s before their fill (the row time is taken before stepDir, which waits on the HL sidecar up to py_timeout 90 s), Lighter
// rows 2 to 4 s. 180 s covers the HL wait plus margin; the match still needs the same venue, coin and side.
export const DIR_MATCH_MS = Object.freeze({ before: 5_000, after: 180_000 });
export const baseOf = (s) => String(s ?? '').toUpperCase().replace(/[-_/]?(USDC|USDT|USD|PERP)(\.P)?$/, '').replace(/^(K|1000)(?=[A-Z]{3,})/, '');
// fc-plan stage 3: every client id the points engine sent (rows { client_id } or { legs: [{ client_id }] })
export function pointsIndex(rows) {
  const s = new Set();
  for (const r of rows || []) for (const c of [r?.client_id, ...[].concat(r?.legs || []).map((l) => l?.client_id)]) if (c != null) for (const x of idForms(String(c))) s.add(x);
  return s;
}
export function dirIndex(rows) {
  const by = new Map();
  for (const r of rows || []) {
    if (r?.mode !== 'live' || !r.venue || !r.at) continue;
    const side = r.kind === 'open' ? (r.side === 1 ? 'buy' : 'sell') : (r.side === 1 ? 'sell' : 'buy');
    const row = { venue: r.venue, at: Number(r.at), kind: r.kind, side, reason: r.reason ?? null, vid: r.vid ?? null, explore: !!r.explore, measure: !!r.measure, cid: r.cid ?? null, rules: r.rules ?? null,
      ...(r.lev != null ? { lev: r.lev, eq_usd: r.eq_usd ?? null } : {}), ...(r.lev_set != null ? { lev_set: r.lev_set } : {}) };
    for (const b of new Set([baseOf(r.coin), baseOf(r.sym)].filter(Boolean))) {
      const k = `${r.venue}|${b}`;
      (by.get(k) ?? by.set(k, []).get(k)).push(row);
    }
  }
  return by;
}
export function dirMatch(f, idx) {
  const list = idx?.dir?.get(`${f.venue}|${baseOf(f.sym)}`);
  if (!list) return null;
  const cid = f.client_id == null ? null : String(f.client_id);
  let best = null;
  for (const r of list) {
    if (cid && r.cid && (idForms(r.cid).some((x) => x.toLowerCase() === cid.toLowerCase()) || cid.startsWith(r.cid.slice(0, 40)))) return r;
    if (r.side !== f.side || f.at < r.at - DIR_MATCH_MS.before || f.at > r.at + DIR_MATCH_MS.after) continue;
    if (!best || Math.abs(f.at - r.at) < Math.abs(f.at - best.at)) best = r;
  }
  return best;
}
export function sourceOf(f, idx, windows) {
  const cid = f.client_id == null ? null : String(f.client_id);
  if (cid && /^v[ct]\d/.test(cid)) return 'test';
  if (cid && idx.points && (idx.points.has(cid) || idx.points.has(cid.toLowerCase()))) return 'points';
  if (cid && (idx.cids.has(cid) || idx.cids.has(cid.toLowerCase()) || (f.venue !== 'lighter' && cidPos(cid, idx)))) return 'strategy';
  if (dirMatch(f, idx)) return 'strategy';
  if (windows.some((w) => w.venue === f.venue && f.at >= w.from && f.at <= w.to)) return 'test';
  return 'manual';
}
export function loadContext(fcoppDir, venuecheckDir) {
  const readJ = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
  const readL = (f) => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } };
  const idx = execIndex(readJ(path.join(fcoppDir, 'exec_book.json')), readL(path.join(fcoppDir, 'exec.jsonl')));
  idx.dir = dirIndex(readL(path.join(fcoppDir, 'dir_trades.jsonl')));
  idx.points = pointsIndex(readL(path.join(fcoppDir, 'points_real.jsonl')));
  const runs = [];
  let vs = [];
  try { vs = fs.readdirSync(venuecheckDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { /* none */ }
  for (const v of vs) {
    let fsx = [];
    try { fsx = fs.readdirSync(path.join(venuecheckDir, v)).filter((x) => x.endsWith('.mainnet.json')); } catch { /* none */ }
    for (const x of fsx) { const r = readJ(path.join(venuecheckDir, v, x)); if (r) runs.push({ ...r, venue: r.venue ?? v }); }
  }
  return { idx, windows: checkWindows(runs), pairs: readJ(path.join(fcoppDir, 'hl_spot_pairs.json')) || {} };
}

// ── fills → round trips ─────────────────────────────────────
const EPS = 1e-9;
const REASON_KO = { take_profit: '익절', stop_loss: '손절', gap_closed: '가격차 닫힘', max_hold: '최대 보유 시간', unwind: '한쪽 정리', manual: '수동',
  cell_trail: '되돌림 익절', cell_be: '본전 잠금', cell_stop: '손절', trail: '되돌림 익절', stop: '손절', time: '시간 만료', time_trail: '만료 연장 되돌림 익절', time_ext: '만료 연장 끝', tp: '익절', lab_exit: '연구소 청산',
  liquidation: '강제 청산', adl: '자동 감축(ADL)', external: '외부 청산' };
// venue fill kinds the venue made on its own (Lighter liquidation/deleverage, Bybit BustTrade/AdlTrade, Binance forceOrders, HL liquidation)
// fc-plan stage 1 item 7: a take profit or trail exit that is a loss after fees and funding is not shown as 익절
export const TP_REASONS = new Set(['take_profit', 'tp', 'trail', 'cell_trail', 'time_trail']);
export const reasonKo = (reason, net) => (TP_REASONS.has(reason) && net != null && net <= 0 ? `${REASON_KO[reason]} 기준 도달 (비용 뒤 손실)`
  : reason == null ? '보유 중' : reason === 'convert' ? '스테이블 교환 (거래 아님)' : reason === 'check' ? '거래소 검사 주문 (진입 직후 청산)'
  : reason === 'manual' ? '수동·외부 청산' : reason === 'exec' ? '전략 청산' : (REASON_KO[reason] ?? reason));
export const liqReason = (k) => { const x = String(k ?? '').toLowerCase(); return /adl|deleverag/.test(x) ? 'adl' : /liquidat|bust/.test(x) ? 'liquidation' : null; };
export function roundTrips(fills, { idx = { pos: new Map(), cids: new Set() }, windows = [], pairs = {} } = {}) {
  const by = new Map();
  for (const f of [...fills].sort((a, b) => a.at - b.at || String(a.fill_id).localeCompare(String(b.fill_id)))) {
    const k = `${f.venue}|${f.sym}`;
    (by.get(k) ?? by.set(k, []).get(k)).push(f);
  }
  const trips = [];
  for (const list of by.values()) {
    let pos = 0, cur = null;
    const open = (f, q) => ({ venue: f.venue, sym: f.sym, kind: f.kind === 'spot' ? 'spot' : 'perp', side: f.side === 'buy' ? 'long' : 'short',
      first_fill: f.fill_id, opened_at: f.at, closed_at: null, entry: [], exit: [], fees: 0, rebates: 0, venue_pnl: 0, has_venue_pnl: false, srcs: new Set(), cids: new Set(), kinds: new Set(), xsrcs: new Set(), xkinds: new Set(), dirs: [], peak: 0 });
    for (const f of list) {
      const sgn = f.side === 'buy' ? 1 : -1;
      let q = f.size;
      const src = sourceOf(f, idx, windows);
      while (q > EPS) {
        if (!cur) { cur = open(f, q); }
        const dir = cur.side === 'long' ? 1 : -1;
        const share = q / f.size;
        if (sgn === dir) {
          cur.entry.push({ q, px: f.px, at: f.at });
          pos += sgn * q; q = 0;
        } else {
          const take = Math.min(q, Math.abs(pos));
          cur.exit.push({ q: take, px: f.px, at: f.at });
          if (take > EPS) { cur.xsrcs.add(src); cur.xkinds.add(f.kind); }
          pos += sgn * take; q -= take;
        }
        const used = share - q / f.size;
        cur.fees += (f.fee_usd || 0) * used;
        if ((f.fee_usd || 0) < 0) cur.rebates += -f.fee_usd * used;
        if (f.pnl_usd != null) { cur.venue_pnl += f.pnl_usd * used; cur.has_venue_pnl = true; }
        cur.srcs.add(src); if (f.client_id) cur.cids.add(String(f.client_id)); cur.kinds.add(f.kind);
        { const d = dirMatch(f, idx); if (d) cur.dirs.push(d); }
        cur.peak = Math.max(cur.peak, Math.abs(pos));
        if (Math.abs(pos) <= EPS * Math.max(1, cur.peak) * 1e3) { pos = 0; cur.closed_at = f.at; trips.push(finish(cur, idx, pairs)); cur = null; }
      }
    }
    if (cur) trips.push(finish(cur, idx, pairs));
  }
  return trips.sort((a, b) => (b.closed_at ?? b.opened_at) - (a.closed_at ?? a.opened_at));
}
function vwap(xs) { const q = xs.reduce((s, x) => s + x.q, 0); return q > 0 ? xs.reduce((s, x) => s + x.q * x.px, 0) / q : null; }
// leverage of a scalp trip from its ledger rows (recorded from 2026-11-22): lev = notional / venue equity at entry,
// lev_set = the venue setting. Older trips have neither and show nothing rather than a guess.
// lev_pick (owner 2026-11-23 margin mode) = the leverage the engine chose for this order, margin = notional / lev_pick.
function levOf(t) {
  const d = [...(t.dirs || [])].reverse().find((x) => x.lev != null || x.lev_set != null);
  const pk = (t.dirs || []).find((x) => x.lev_pick > 0);
  if (!d && !pk) return { lev: null, lev_set: null };
  return { lev: d?.lev ?? null, lev_set: d?.lev_set ?? null, eq_usd: d?.eq_usd ?? null, ...(pk ? { lev_pick: pk.lev_pick } : {}) };
}
// owner 2026-11-23 "실제 담보금액과 권리를 행사하는 금액을 각각": margin_usd = what the engine put up (notional / chosen
// leverage; orders before margin mode were sized at 1x, so margin = notional), venue_lock_usd = what the venue locks at its
// leverage setting (notional / lev_set). Trips without any engine record (manual, check) show the venue lock only.
// A measure order opened in margin mode before lev_pick was recorded (MARGIN_FROM .. 062cff35) was sized $20 x lev, so its
// leverage is read back as notional / $20 (lev_est marks it).
export const MARGIN_FROM = Date.parse('2026-11-23T04:42:49Z'), MARGIN_USD = 20;
export function marginOf(notional, lv = {}, engine = false) {
  if (!(notional > 0)) return { margin_usd: null, venue_lock_usd: null, lev_used: null };
  const est = !(Number(lv.lev_pick) > 0) && engine && lv.measure && lv.opened_at >= MARGIN_FROM;
  const pick = Number(lv.lev_pick) > 0 ? Number(lv.lev_pick) : est ? Math.max(1, Math.round(notional / MARGIN_USD)) : engine ? 1 : null;
  const set = Number(lv.lev_set) > 0 ? Number(lv.lev_set) : null;
  return { margin_usd: pick ? r2(notional / pick) : null, venue_lock_usd: set ? r2(notional / set) : null, lev_used: pick, ...(est ? { lev_est: true } : {}) };
}
function finish(t, idx, pairs = {}) {
  const qIn = t.entry.reduce((s, x) => s + x.q, 0), qOut = t.exit.reduce((s, x) => s + x.q, 0);
  const pIn = vwap(t.entry), pOut = vwap(t.exit);
  const dir = t.side === 'long' ? 1 : -1;
  const gross = pIn != null && pOut != null ? dir * (pOut - pIn) * qOut : 0;
  const closed = t.closed_at != null;
  const net = gross - t.fees;
  const notional = pIn != null ? pIn * qIn : null;
  const pair = t.kind === 'spot' ? (pairs[t.sym] ?? null) : null;
  const source = t.srcs.has('points') ? 'points' : t.srcs.has('strategy') ? 'strategy' : isStablePair(pair) ? 'convert' : t.srcs.has('test') ? 'test' : 'manual';
  let reason = null, exec_id = null, explore = false, measure = false, engine = 'arb', rules = null;
  if (source === 'strategy') {
    for (const c of t.cids) {
      const m = cidPos(c, idx);
      if (m?.kind === 'u') { reason = 'unwind'; exec_id = m.p?.id ?? exec_id; }
      else if (m?.p) { exec_id = m.p.id; reason = reason ?? m.p.reason ?? null; rules = rules ?? m.p.rules ?? null; }
    }
    const dc = t.dirs.filter((d) => d.kind === 'close').at(-1), dopen = t.dirs.find((d) => d.kind === 'open');
    if (!reason && (dc || dopen)) { reason = closed ? (dc?.reason ?? 'exec') : null; exec_id = dopen?.vid ?? dc?.vid ?? null; explore = !!(dopen?.explore || dc?.explore); measure = !!(dopen?.measure || dc?.measure); engine = 'scalp'; rules = dopen?.rules ?? dc?.rules ?? null; }
    reason = reason ?? (closed ? 'exec' : null);
    // a strategy trip whose closing fills none came from the strategy: closed by hand or by the venue
    if (closed && (reason === 'exec') && t.xsrcs.size && !t.xsrcs.has('strategy')) reason = 'external';
  } else if (source === 'convert') reason = 'convert';
  else if (source === 'test') reason = closed ? 'check' : null;
  else reason = closed ? 'manual' : null;
  // the venue's own fill kind wins for any source: a liquidation or ADL fill closed it
  const fk = (set) => [...set].map(liqReason).find(Boolean) ?? null;
  const forced = t.xkinds.size ? fk(t.xkinds) : fk(t.kinds);
  if (forced && closed) reason = forced;
  const reason_ko = reasonKo(reason, closed ? net : null);
  return {
    trip_id: `${t.venue}:${t.sym}:${t.first_fill}`, venue: t.venue, sym: t.sym, pair, kind: t.kind, side: t.side, source, reason, reason_ko, exec_id,
    // fc-plan item 3: the rule versions the trade ran under (null = recorded before versions were stored)
    ...(source === 'strategy' ? { engine, explore, ...(measure ? { measure } : {}), rules } : {}),
    status: closed ? 'closed' : 'open', opened_at: t.opened_at, closed_at: t.closed_at,
    held_min: closed ? r2((t.closed_at - t.opened_at) / 60_000) : null,
    size: r4(qIn), exit_q: r4(qOut), entry_px: pIn, exit_px: pOut, notional_usd: r2(notional), fills: t.entry.length + t.exit.length,
    gross_usd: r4(gross), fees_usd: r4(t.fees), rebates_usd: r4(t.rebates), net_usd: closed ? r4(net) : null,
    net_bps: closed && notional ? r2((net / notional) * 1e4) : null,
    venue_pnl_usd: t.has_venue_pnl ? r4(t.venue_pnl) : null,
    ...levOf(t),
    ...marginOf(notional, { ...levOf(t), measure, opened_at: t.opened_at }, source === 'strategy'),
  };
}

// ── analysis ────────────────────────────────────────────────
export function analyse(trips) {
  const closed = trips.filter((t) => t.status === 'closed' && t.source !== 'convert');
  const grp = (key) => {
    const m = new Map();
    for (const t of closed) { const k = key(t); (m.get(k) ?? m.set(k, []).get(k)).push(t); }
    return [...m].map(([k, xs]) => {
      const nets = xs.map((x) => x.net_usd ?? 0), bps = xs.map((x) => x.net_bps).filter(Number.isFinite);
      const holds = xs.map((x) => x.held_min).filter(Number.isFinite).sort((a, b) => a - b);
      return { k, n: xs.length, wins: nets.filter((x) => x > 0).length, win_pct: r2((100 * nets.filter((x) => x > 0).length) / xs.length),
        net_usd: r4(nets.reduce((s, x) => s + x, 0)), fees_usd: r4(xs.reduce((s, x) => s + (x.fees_usd || 0), 0)),
        volume_usd: r2(xs.reduce((s, x) => s + (x.notional_usd || 0), 0)), mean_bps: bps.length ? r2(bps.reduce((s, x) => s + x, 0) / bps.length) : null,
        // mean_bps weighs a $20 trip like a $100 one; wavg_bps = net $ / notional $ is what the account actually earned per $ traded
        wavg_bps: xs.reduce((s, x) => s + (x.notional_usd || 0), 0) > 0 ? r2((nets.reduce((s, x) => s + x, 0) / xs.reduce((s, x) => s + (x.notional_usd || 0), 0)) * 1e4) : null,
        median_hold_min: holds.length ? holds[Math.floor(holds.length / 2)] : null, last_at: Math.max(...xs.map((x) => x.closed_at)) };
    }).sort((a, b) => b.n - a.n);
  };
  const day = (t) => new Date(t.closed_at + 9 * 3_600_000).toISOString().slice(0, 10); // KST day
  const opens = trips.filter((t) => t.status === 'open' && t.source !== 'convert').length;
  return { version: FILLS_VERSION, trips: trips.length, closed: closed.length, open: opens, converts: trips.filter((t) => t.source === 'convert').length,
    total: grp(() => 'all')[0] ?? null, by_source: grp((t) => t.source), by_venue: grp((t) => t.venue), by_sym: grp((t) => `${t.venue} ${t.sym}`).slice(0, 20),
    by_reason: grp((t) => t.reason_ko), by_day: grp(day).sort((a, b) => b.k.localeCompare(a.k)).slice(0, 30) };
}

// ── db ──────────────────────────────────────────────────────
export function ensureSchema(db) { db.exec(REAL_SCHEMA); }
export function appendFills(db, fills, ctx, now = new Date().toISOString()) {
  const ins = db.prepare(`INSERT OR IGNORE INTO real_fills (venue, fill_id, order_id, client_id, sym, side, size, px, usd, fee_usd, pnl_usd, is_taker, at, kind, source, raw, synced_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  let added = 0;
  db.exec('BEGIN');
  try {
    for (const f of fills) {
      added += Number(ins.run(f.venue, f.fill_id, f.order_id, f.client_id, f.sym, f.side, f.size, f.px, f.usd, f.fee_usd, f.pnl_usd,
        f.is_taker == null ? null : f.is_taker ? 1 : 0, f.at, f.kind, sourceOf(f, ctx.idx, ctx.windows), JSON.stringify(f), now).changes);
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return added;
}
export function readFills(db) {
  return db.prepare('SELECT venue, fill_id, order_id, client_id, sym, side, size, px, usd, fee_usd, pnl_usd, is_taker, at, kind FROM real_fills ORDER BY at').all()
    .map((f) => ({ ...f, is_taker: f.is_taker == null ? null : !!f.is_taker }));
}
export function appendTrips(db, trips, now = new Date().toISOString()) {
  const ins = db.prepare('INSERT OR IGNORE INTO real_trips (trip_id, venue, sym, side, source, reason, opened_at, closed_at, payload, recorded_at) VALUES (?,?,?,?,?,?,?,?,?,?)');
  let added = 0;
  db.exec('BEGIN');
  try {
    for (const t of trips) if (t.status === 'closed') added += Number(ins.run(t.trip_id, t.venue, t.sym, t.side, t.source, t.reason, t.opened_at, t.closed_at, JSON.stringify(t), now).changes);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return added;
}
// A stored trip is frozen (append only). When a later attribution fix changes who made a trip, one correction row is appended
// (real_trip_fix) and every reader applies the newest one: the stored payload stays as it was, the history of fixes stays visible.
const FIX_KEYS = ['source', 'reason', 'exec_id', 'engine', 'explore', 'measure'];
const fixVal = (t, k) => (k === 'explore' || k === 'measure' ? (t?.[k] ? 1 : 0) : t?.[k] ?? null);
export function readTripFixes(db) {
  try { return db.prepare('SELECT trip_id, source, reason, exec_id, engine, explore, measure, why, fixed_at FROM real_trip_fix ORDER BY fixed_at').all(); }
  catch (e) { if (/no such table/.test(String(e?.message))) return []; throw e; }
}
export function applyFix(t, fx) {
  if (!fx) return t;
  const reason = fx.reason ?? null;
  const out = { ...t, source: fx.source, reason, exec_id: fx.exec_id ?? null, fixed: { why: fx.why, at: fx.fixed_at, was: t.source } };
  if (fx.source === 'strategy') Object.assign(out, { engine: fx.engine ?? 'arb', explore: !!fx.explore, ...(fx.measure ? { measure: true } : {}) });
  else { delete out.engine; delete out.explore; delete out.measure; }
  out.reason_ko = reasonKo(reason, out.net_usd);
  return out;
}
export function appendTripFixes(db, trips, now = new Date().toISOString(), why = FILLS_VERSION) {
  const stored = new Map(db.prepare('SELECT trip_id, payload FROM real_trips').all().map((r) => [r.trip_id, JSON.parse(r.payload)]));
  const last = new Map(readTripFixes(db).map((f) => [f.trip_id, f]));
  const ins = db.prepare('INSERT OR IGNORE INTO real_trip_fix (trip_id, source, reason, exec_id, engine, explore, measure, why, fixed_at) VALUES (?,?,?,?,?,?,?,?,?)');
  let added = 0;
  db.exec('BEGIN');
  try {
    for (const t of trips) {
      const s = stored.get(t.trip_id);
      if (!s || t.status !== 'closed') continue;
      const cur = last.get(t.trip_id) ?? Object.fromEntries(FIX_KEYS.map((k) => [k, fixVal(s, k)]));
      if (FIX_KEYS.every((k) => (cur[k] ?? null) === fixVal(t, k))) continue;
      added += Number(ins.run(t.trip_id, t.source, t.reason ?? null, t.exec_id == null ? null : String(t.exec_id), t.engine ?? null,
        t.explore ? 1 : 0, t.measure ? 1 : 0, `${why}: ${s.source}→${t.source}`, now).changes);
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return added;
}
// the one trip list every screen reads: closed trips from real_trips (newest correction applied), then trips the last sync has not
// stored yet and open trips from the fills (recomputed, marked stored false). A stored trip always wins over its recomputation.
export function ledgerTrips(db, ctx) {
  let stored = [];
  try { stored = db.prepare('SELECT payload FROM real_trips').all().map((r) => JSON.parse(r.payload)); }
  catch (e) { if (!/no such table/.test(String(e?.message))) throw e; }
  const fx = new Map(readTripFixes(db).map((f) => [f.trip_id, f]));
  // trips stored before marginOf existed get the margin columns at read time (same rule, nothing rewritten)
  const withMargin = (t) => (t.margin_usd !== undefined ? t : { ...t, ...marginOf(t.notional_usd, t, t.source === 'strategy') });
  const out = stored.map((t) => withMargin({ ...applyFix(t, fx.get(t.trip_id)), stored: true }));
  const have = new Set(out.map((t) => t.trip_id));
  let fills = [];
  try { fills = readFills(db); } catch (e) { if (!/no such table/.test(String(e?.message))) throw e; }
  for (const t of roundTrips(fills, ctx)) if (!have.has(t.trip_id)) out.push({ ...t, stored: false });
  return { trips: out.sort((a, b) => (b.closed_at ?? b.opened_at) - (a.closed_at ?? a.opened_at)), fills };
}
export const lastFillAt = (db, venue) => db.prepare('SELECT max(at) m FROM real_fills WHERE venue = ?').get(venue)?.m ?? null;

// one sync: read each venue (overlap 1 day so late fills are not missed), append new fills, append newly closed trips.
// call(venue, since_ms) -> {fills} | {error}; one venue failing never stops the others.
export async function syncReal(db, { call, ctx, now = Date.now() }) {
  ensureSchema(db);
  const out = { at: new Date(now).toISOString(), venues: {} };
  for (const v of ['lighter', 'extended', 'hyperliquid', 'binance', 'bybit', 'pacifica', 'ondo']) {
    const last = lastFillAt(db, v);
    const since = last == null ? 0 : last - 86_400_000;
    try {
      const r = await call(v, since);
      if (r?.error) { out.venues[v] = { error: r.error }; continue; }
      const fills = v === 'hyperliquid' ? normHl(r.fills) : normSidecar(v, r.fills);
      out.venues[v] = { read: fills.length, added: appendFills(db, fills, ctx, out.at) };
    } catch (e) { out.venues[v] = { error: String(e?.message || e).slice(0, 200) }; }
  }
  const trips = roundTrips(readFills(db), ctx);
  out.trips_added = appendTrips(db, trips, out.at);
  out.trips_fixed = appendTripFixes(db, trips, out.at);
  out.trips = trips.length;
  return out;
}

// ── the paged view (read only) ──────────────────────────────
export function tripsPage(trips, { page = 1, per = 20, venue = null, source = null, status = null, sym = null, all = false, since = REAL_SINCE } = {}) {
  per = Math.min(100, Math.max(5, Number(per) || 20));
  const wide = all === true || all === '1' || all === 1 || all === 'true';
  const before = wide ? 0 : trips.filter((t) => (t.closed_at ?? t.opened_at) < since).length;
  if (!wide) trips = trips.filter((t) => (t.closed_at ?? t.opened_at) >= since);
  const rows = trips.filter((t) => (!venue || t.venue === venue) && (!source || t.source === source) && (!status || t.status === status)
    && (!sym || String(t.sym).toLowerCase().includes(String(sym).toLowerCase())))
    .sort((a, b) => (b.closed_at ?? b.opened_at ?? 0) - (a.closed_at ?? a.opened_at ?? 0) || (b.status === 'open') - (a.status === 'open'));
  const pages = Math.max(1, Math.ceil(rows.length / per));
  const p = Math.min(pages, Math.max(1, Number(page) || 1));
  return { total: rows.length, page: p, pages, per, since: wide ? null : since, all: wide, hidden_before: before, rows: rows.slice((p - 1) * per, p * per), analysis: analyse(rows),
    facets: { venues: [...new Set(trips.map((t) => t.venue))].sort(), sources: [...new Set(trips.map((t) => t.source))].sort() } };
}

// ── the one profit function (fc-plan stage 1 item 2) ─────────
// Every screen that shows real profit calls this on ledgerTrips(): TUI home, real tab header and history, money tab, 8749 KPI.
//   gross   = price move on the filled quantity at the filled prices (spread and slippage are inside the fill prices, so they are
//             never charged a second time from a model)
//   fees    = what the venue charged, net of maker rebates (rebates shown apart, already inside fees)
//   funding = venue funding rows (journal.db real_funding); strategy scope keeps only funding on a coin while a strategy trip held it
//   net     = gross - fees + funding
// Closed trips only, by closed_at in [since, until). measure trips (fill measurement mode) are counted under their source but
// reported apart so promotion code can leave them out.
export const kstDayStart = (t) => { const k = 9 * 3_600_000; return Math.floor((t + k) / 86_400_000) * 86_400_000 - k; };
export function fundingIn(scope, funding, trips) {
  if (scope !== 'strategy') return funding;
  const spans = trips.filter((t) => t.source === 'strategy').map((t) => ({ v: t.venue, b: baseOf(t.sym), a: t.opened_at, z: t.closed_at ?? Infinity }));
  return funding.filter((f) => spans.some((s) => s.v === f.venue && s.b === baseOf(f.sym) && f.at >= s.a && f.at <= s.z + 60_000));
}
export function realPnl(trips, { since = REAL_SINCE, until = Infinity, source = 'strategy', venue = null, engine = null, funding = [] } = {}) {
  if (source === 'paper') return { source, error: 'paper trades are not real fills (see the paper books)', n: 0 };
  const scope = source === 'strategy' ? 'strategy' : 'account';
  const pick = (t) => t.status === 'closed' && t.source !== 'convert' && (source === 'account' || t.source === source)
    && (!venue || t.venue === venue) && (!engine || (t.engine ?? null) === engine);
  const xs = trips.filter((t) => pick(t) && t.closed_at >= since && t.closed_at < until);
  // funding belongs to the engine whose hold it fell in (open holds count too), so scalp + arb = strategy
  const fund = fundingIn(scope, funding.filter((f) => f.at >= since && f.at < until && (!venue || f.venue === venue)),
    engine ? trips.filter((t) => (t.engine ?? null) === engine) : trips);
  const agg = (ys, fs = []) => {
    const sum = (k) => ys.reduce((a, t) => a + (Number(t[k]) || 0), 0);
    const notional = sum('notional_usd'), fees = sum('fees_usd'), fund_usd = fs.reduce((a, f) => a + f.usd, 0);
    const wins = ys.filter((t) => (t.net_usd ?? 0) > 0).length;
    return { n: ys.length, wins, win_pct: ys.length ? r2((100 * wins) / ys.length) : null, gross_usd: r4(sum('gross_usd')), fees_usd: r4(fees),
      rebates_usd: r4(sum('rebates_usd')), funding_usd: r4(fund_usd), realized_usd: r4(sum('net_usd')), net_usd: r4(sum('net_usd') + fund_usd),
      volume_usd: r2(notional), net_bps: notional > 0 ? r2(((sum('net_usd') + fund_usd) / notional) * 1e4) : null,
      fee_bps: notional > 0 ? r2((fees / (2 * notional)) * 1e4) : null };
  };
  const by = (key) => {
    const m = new Map();
    for (const t of xs) { const k = key(t); (m.get(k) ?? m.set(k, []).get(k)).push(t); }
    return Object.fromEntries([...m].map(([k, ys]) => [k, agg(ys, key === byVenue ? fund.filter((f) => f.venue === k) : [])]).sort((a, b) => b[1].n - a[1].n));
  };
  const byVenue = (t) => t.venue;
  return { version: FILLS_VERSION, source, since, until: Number.isFinite(until) ? until : null, ...agg(xs, fund),
    measure: agg(xs.filter((t) => t.measure)), by_source: by((t) => t.source), by_venue: by(byVenue), by_engine: by((t) => t.engine ?? t.source) };
}

// read only view for the terminal (GET only): opens journal.db readOnly, an absent table means no history yet.
// the dashboard KPI (owner 2026-11-22 "수수료도 감안하고 적용한 실제"): closed strategy trips since REAL_SINCE, filters ignored.
// net = price move minus the fees the venue really charged (fills), funding not included (no funding read yet).
// fee_bps = fees / traded notional per side, next to the engine model (takerOf) so a wrong fee table shows up.
export function headline(trips, since = REAL_SINCE, funding = []) {
  const p = realPnl(trips, { since, source: 'strategy', funding });
  const venues = Object.fromEntries(Object.entries(p.by_venue).map(([k, v]) => [k, { n: v.n, net_usd: v.net_usd, fees_usd: v.fees_usd, fee_bps: v.fee_bps, model_bps: takerOf(k)?.bps ?? null }]));
  const bps = trips.filter((t) => t.status === 'closed' && t.source === 'strategy' && t.closed_at >= since).map((t) => t.net_bps).filter(Number.isFinite);
  return { since, n: p.n, wins: p.wins, win_pct: p.win_pct, net_usd: p.net_usd, realized_usd: p.realized_usd, gross_usd: p.gross_usd, fees_usd: p.fees_usd,
    rebates_usd: p.rebates_usd, funding_usd: p.funding_usd, mean_bps: bps.length ? r2(bps.reduce((a, b) => a + b, 0) / bps.length) : null, funding: 'included', venues };
}
// opts.fcoppDir: where live_bbo lives (marks for open trips). cum = cumulative real profit (lib/fcreal/cum.mjs), strategy and account.
export async function realTradesView(dbPath, ctx, q = {}, { fcoppDir = null, now = Date.now() } = {}) {
  let rows = [], funding = [], trips = [];
  const { readFunding, latestMarks, cumulative } = await import('./cum.mjs');
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try { ({ trips, fills: rows } = ledgerTrips(db, ctx)); funding = readFunding(db); } finally { db.close(); }
  } catch (e) { if (!/no such table/.test(String(e?.message))) return { error: String(e?.message || e).slice(0, 200), ...tripsPage([], q) }; }
  const last = rows.length ? Math.max(...rows.map((f) => f.at)) : null;
  const marks = fcoppDir ? latestMarks(fcoppDir, now) : { at: null, mid: {} };
  const cum = { strategy: cumulative(trips, { funding, marks, now, scope: 'strategy' }), account: cumulative(trips, { funding, marks, now, scope: 'account' }) };
  const pnl = { strategy: realPnl(trips, { funding, source: 'strategy' }), account: realPnl(trips, { funding, source: 'account' }),
    scalp: realPnl(trips, { funding, source: 'strategy', engine: 'scalp' }), arb: realPnl(trips, { funding, source: 'strategy', engine: 'arb' }),
    today: realPnl(trips, { funding, source: 'strategy', since: Math.max(REAL_SINCE, kstDayStart(now)) }) };
  return { version: FILLS_VERSION, fills: rows.length, last_fill_at: last, headline: headline(trips, REAL_SINCE, funding), pnl, cum, ...tripsPage(trips, q) };
}
