// Unified trade journal: one append-only SQLite file for every paper book (owner 2026-11-19 "통합 거래 일지 (모든 장부 공통,
// append-only SQLite ~/.perpdex-lab/journal.db)"). Paper only: nothing here orders, signs or moves money.
//
// Shape: an insert-only `events` table. Each trade has one `open` row (signal, entry, inputs snapshot, predicted edge, expected
// cost, fill) and at most one `close` row (exit time, reason TP/SL/TIME/MANUAL, realized bp). Memos are extra rows. UPDATE and
// DELETE raise. The `trades` view joins them into one row per trade with realized/predicted.
//
// Books write here through adapters (fromX below) run by `node scripts/fcjournal.mjs sync` (launchd fcjournal-sync, hourly :35).
// The books stay the source of truth for their own engines; the journal is the common record. An adapter turns a book into
// rows with deterministic trade ids, so re-running sync never duplicates (INSERT OR IGNORE on the unique open/close index).
import os from 'node:os';
import path from 'node:path';

export const JOURNAL_DB = process.env.JOURNAL_DB || path.join(os.homedir(), '.perpdex-lab', 'journal.db');
export const DB_VERSION = 'jdb-1';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  trade_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('open','close','memo')),
  at TEXT,
  payload TEXT NOT NULL,
  recorded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS events_once ON events(trade_id, kind) WHERE kind IN ('open','close');
CREATE INDEX IF NOT EXISTS events_trade ON events(trade_id);
CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT, 'journal is append-only'); END;
CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT, 'journal is append-only'); END;
CREATE VIEW IF NOT EXISTS trades AS
SELECT o.trade_id,
  json_extract(o.payload,'$.ledger') AS ledger,
  json_extract(o.payload,'$.strategy') AS strategy,
  json_extract(o.payload,'$.version') AS version,
  json_extract(o.payload,'$.group') AS grp,
  json_extract(o.payload,'$.signal_at') AS signal_at,
  json_extract(o.payload,'$.entry_at') AS entry_at,
  json_extract(o.payload,'$.venue') AS venue,
  json_extract(o.payload,'$.coin') AS coin,
  json_extract(o.payload,'$.side') AS side,
  json_extract(o.payload,'$.inputs') AS inputs,
  json_extract(o.payload,'$.pred_edge_bp') AS pred_edge_bp,
  json_extract(o.payload,'$.exp_cost_bp') AS exp_cost_bp,
  json_extract(o.payload,'$.entry_px') AS entry_px,
  json_extract(o.payload,'$.entry_slip_bp') AS entry_slip_bp,
  json_extract(o.payload,'$.notional_usd') AS notional_usd,
  json_extract(c.payload,'$.exit_at') AS exit_at,
  json_extract(c.payload,'$.reason') AS exit_reason,
  json_extract(c.payload,'$.reason_raw') AS exit_reason_raw,
  json_extract(c.payload,'$.exit_px') AS exit_px,
  json_extract(c.payload,'$.exit_slip_bp') AS exit_slip_bp,
  json_extract(c.payload,'$.realized_bp') AS realized_bp,
  json_extract(c.payload,'$.pnl_usd') AS pnl_usd,
  CASE WHEN c.seq IS NOT NULL AND json_extract(o.payload,'$.pred_edge_bp') > 0
    THEN round(1.0 * json_extract(c.payload,'$.realized_bp') / json_extract(o.payload,'$.pred_edge_bp'), 3) END AS realized_over_pred,
  CASE WHEN c.seq IS NULL THEN 'open' ELSE 'closed' END AS status,
  (SELECT group_concat(json_extract(m.payload,'$.text'), ' | ') FROM events m WHERE m.trade_id = o.trade_id AND m.kind = 'memo') AS memo
FROM events o LEFT JOIN events c ON c.trade_id = o.trade_id AND c.kind = 'close'
WHERE o.kind = 'open';
-- why-1 (2026-11-20): per trade entry context, exit with MFE/MAE, pnl split + cause tags. Insert only, like events.
CREATE TABLE IF NOT EXISTS entries (
  trade_id TEXT PRIMARY KEY, strategy TEXT, version TEXT, signal TEXT, ctx TEXT,
  pred_edge_bp REAL, exp_cost_bp REAL, intended_usd REAL, actual_usd REAL,
  recorded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS exits (
  trade_id TEXT PRIMARY KEY, reason TEXT NOT NULL CHECK (reason IN ('TP','SL','TIME','MANUAL','REJECT')), reject_code TEXT,
  mfe_bp REAL, mae_bp REAL, ctx TEXT,
  recorded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS attribution (
  trade_id TEXT NOT NULL, rules_version TEXT NOT NULL, realized_bp REAL, signal_bp REAL, fee_bp REAL, slip_bp REAL, funding_bp REAL, timing_bp REAL,
  tags TEXT NOT NULL,
  recorded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (trade_id, rules_version)
);
CREATE TRIGGER IF NOT EXISTS entries_no_update BEFORE UPDATE ON entries BEGIN SELECT RAISE(ABORT, 'journal is append-only'); END;
CREATE TRIGGER IF NOT EXISTS entries_no_delete BEFORE DELETE ON entries BEGIN SELECT RAISE(ABORT, 'journal is append-only'); END;
CREATE TRIGGER IF NOT EXISTS exits_no_update BEFORE UPDATE ON exits BEGIN SELECT RAISE(ABORT, 'journal is append-only'); END;
CREATE TRIGGER IF NOT EXISTS exits_no_delete BEFORE DELETE ON exits BEGIN SELECT RAISE(ABORT, 'journal is append-only'); END;
CREATE TRIGGER IF NOT EXISTS attribution_no_update BEFORE UPDATE ON attribution BEGIN SELECT RAISE(ABORT, 'journal is append-only'); END;
CREATE TRIGGER IF NOT EXISTS attribution_no_delete BEFORE DELETE ON attribution BEGIN SELECT RAISE(ABORT, 'journal is append-only'); END;
-- issues-1 (2026-11-20): venue problems seen on real orders (reject code, slippage vs expected, partial fill, slow reply). Insert only.
CREATE TABLE IF NOT EXISTS issues (
  issue_id TEXT PRIMARY KEY, venue TEXT NOT NULL, at TEXT, mode TEXT, kind TEXT NOT NULL CHECK (kind IN ('reject','slippage','partial','latency')),
  code TEXT, sym TEXT, side TEXT, phase TEXT, trade_key TEXT, expected REAL, actual REAL, bp REAL, ms REAL, detail TEXT,
  recorded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS issues_venue_at ON issues(venue, at);
CREATE TRIGGER IF NOT EXISTS issues_no_update BEFORE UPDATE ON issues BEGIN SELECT RAISE(ABORT, 'journal is append-only'); END;
CREATE TRIGGER IF NOT EXISTS issues_no_delete BEFORE DELETE ON issues BEGIN SELECT RAISE(ABORT, 'journal is append-only'); END;
`;

export async function openDb(file = JOURNAL_DB) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  return db;
}

const iso = (t) => (t == null || t === '' ? null : Number.isFinite(Number(t)) && typeof t !== 'string' ? new Date(Number(t)).toISOString() : new Date(t).toISOString());
const n2 = (x) => (x == null || !Number.isFinite(Number(x)) ? null : Math.round(Number(x) * 100) / 100);
const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && !(Array.isArray(v) && !v.length)));

// exit reasons from every book onto the four owner asked for; the raw word is kept next to it
export function reasonOf(raw) {
  const r = String(raw ?? '').toLowerCase();
  if (!r) return null;
  if (/manual|수동|owner/.test(r)) return 'MANUAL';
  if (/stop|^sl$|liquid|loss/.test(r)) return 'SL';
  if (/hold|time|expire|due|max_|horizon|ev_day|exit_ts|window/.test(r)) return 'TIME';
  if (/tp|target|take|gap_closed|close|converge|revert|flip|profit/.test(r)) return 'TP';
  return 'TIME';
}

const openRow = (trade_id, p) => ({ trade_id, kind: 'open', at: p.entry_at, payload: clean(p) });
const closeRow = (trade_id, p) => ({ trade_id, kind: 'close', at: p.exit_at, payload: clean({ ...p, reason: reasonOf(p.reason_raw) }) });

// ── fcopp books (paper.json forward snapshot, paper_live.json, paper_real.json)
const sideOf = (t) => {
  if ((t.long && t.short) || String(t.type ?? t.id ?? '').startsWith('spot_perp') || t.e?.perp != null) return 'pair';
  return t.dir === 1 ? 'long' : t.dir === -1 ? 'short' : 'pair';
};
const venueOf = (t) => t.venue ?? (t.long && t.short ? `${t.long}>${t.short}` : (t.key || '').split(':').slice(1).join(':') || null);
export function fromFcopp(book, ledger, version = null) {
  if (!book) return [];
  const rows = [];
  const one = (t, closed) => {
    const entryT = t.entry_T ?? t.entry_at ?? t.open_at;
    const id = `${ledger}:${t.id}@${entryT}`;
    const notional = closed && t.pnl_usd != null && t.pnl_bps ? n2(Math.abs((t.pnl_usd * 1e4) / t.pnl_bps)) : null;
    rows.push(openRow(id, { ledger, strategy: t.type ?? (t.id || '').split(':')[0], version: version ?? book.version ?? book.mode ?? null, group: t.group ?? null,
      signal_at: iso(t.signal_T), entry_at: iso(entryT), venue: venueOf(t), coin: t.c ?? null, side: sideOf(t),
      inputs: clean({ key: t.key, tier: t.tier, flags: t.flags, edge_bps: t.edge_bps, rule: t.rule, entry_marks: t.e, last_rate: t.last_rate, funding_estimated: t.funding_estimated }),
      pred_edge_bp: n2(t.edge_bps), exp_cost_bp: n2(t.cost_bps ?? t.fee), entry_px: t.e?.m ?? null, notional_usd: notional }));
    if (closed) rows.push(closeRow(id, { exit_at: iso(t.exit_T), reason_raw: t.reason, realized_bp: n2(t.pnl_bps), pnl_usd: n2(t.pnl_usd),
      held_h: t.held_h, parts: clean({ mark_bps: t.mark_bps, funding_bps: t.funding_bps, perp_bps: t.perp_bps, spot_bps: t.spot_bps, borrow_bps: t.borrow_bps, cost_bps: t.cost_bps }) }));
  };
  for (const t of book.trades || []) one(t, true);
  for (const t of book.open || []) one(t, false);
  return rows;
}

// exec_book.json, real money only (mode live; dry entries are signed locally and never sent). owner 2026-11-20 "실거래 데이터가 모두 쌓이게".
// realized_bp = realized_usd (fills - fees on both legs) over the long leg notional at entry; the entry basis rides along in inputs.
export function fromExec(book) {
  if (!book) return [];
  const rows = [];
  const one = (p, closed) => {
    const id = `fcopp_exec:${p.id}@${p.opened_at}`;
    const notional = p.long?.size0 && p.long?.px ? p.long.size0 * p.long.px : null;
    rows.push(openRow(id, { ledger: 'fcopp_exec', strategy: p.basis?.strategy ?? 'price_gap', version: p.basis?.rule ?? null, signal_at: iso(p.basis?.signal?.seen_at ?? null),
      entry_at: iso(p.opened_at), venue: p.long && p.short ? `${p.long.venue}>${p.short.venue}` : null, coin: p.c ?? null, side: 'pair',
      inputs: clean({ key: p.key, basis: p.basis, long: p.long, short: p.short }), pred_edge_bp: n2(p.entry_net_bps), entry_px: p.long?.px ?? null, notional_usd: n2(notional) }));
    if (closed) rows.push(closeRow(id, { exit_at: iso(p.closed_at), reason_raw: p.reason, pnl_usd: n2(p.realized_usd),
      realized_bp: notional ? n2((p.realized_usd / notional) * 1e4) : null, held_h: n2((p.closed_at - p.opened_at) / 3_600_000) }));
  };
  for (const p of (book.closed || []).filter((x) => x.mode === 'live')) one(p, true);
  for (const p of (book.open || []).filter((x) => x.mode === 'live')) one(p, false);
  return rows;
}

// desk.jsonl (paper desk, two legs at quote prices)
export function fromDesk(events) {
  const rows = [], open = {};
  for (const ev of events || []) {
    if (ev.kind === 'open') {
      open[ev.id] = ev;
      const legs = ev.legs || [];
      rows.push(openRow(`fcopp_desk:${ev.id}`, { ledger: 'fcopp_desk', strategy: ev.type, version: ev.src ?? null, signal_at: null, entry_at: iso(ev.at),
        venue: legs.map((l) => l.venue).join('>'), coin: ev.c, side: 'pair', inputs: clean({ key: ev.key, src: ev.src, edge_bps: ev.edge_bps, legs }),
        pred_edge_bp: n2(ev.edge_bps), entry_px: legs[0]?.px ?? null, notional_usd: legs[0]?.notional ?? null }));
    }
    if (ev.kind === 'close' && open[ev.id]) { rows.push(closeRow(`fcopp_desk:${ev.id}`, { exit_at: iso(ev.at), reason_raw: ev.reason, realized_bp: n2(ev.pnl_bps), pnl_usd: n2(ev.pnl_usd), held_h: ev.held_h })); delete open[ev.id]; }
    // A desk reset (the owner's size change) archives the old book: positions still open then never get a close event and stayed
    // "open" in the journal forever (one price_gap row since 2026-11-19). Close them at the reset, no result recorded.
    if (ev.kind === 'reset') {
      for (const id of Object.keys(open)) {
        rows.push(closeRow(`fcopp_desk:${id}`, { exit_at: iso(ev.at), reason_raw: 'manual desk reset', held_h: Math.round(((Date.parse(ev.at) - Date.parse(open[id].at)) / 3.6e6) * 10) / 10 }));
        delete open[id];
      }
    }
  }
  return rows;
}

// fcgrid forward.json: honest grid bots, quote fills with slippage
export function fromFcgrid(fwd) {
  const rows = [];
  for (const [botId, b] of Object.entries(fwd?.bots || {})) {
    const base = { ledger: 'fcgrid_forward', strategy: b.strategy, version: fwd.v != null ? `fcgrid-v${fwd.v}` : null, venue: b.venue, coin: b.coin };
    const sideW = (d) => (d === 1 || d === 'long' ? 'long' : d === -1 || d === 'short' ? 'short' : String(d ?? ''));
    for (const t of b.trades || []) {
      const id = `fcgrid:${botId}@${t.entry_ts}`;
      rows.push(openRow(id, { ...base, signal_at: iso(t.signal?.ts ?? null), entry_at: iso(t.entry_ts), side: sideW(t.side), inputs: clean({ ...(t.signal || {}), entry_mid: t.entry_mid, entry_liq: t.entry_liq }),
        pred_edge_bp: n2(t.signal?.edge_bp ?? t.signal?.edge_bps), exp_cost_bp: null, entry_px: t.entry_px, entry_slip_bp: n2(t.entry_slip_bp), notional_usd: n2(t.notional) }));
      rows.push(closeRow(id, { exit_at: iso(t.exit_ts), reason_raw: t.reason, exit_px: t.exit_px, exit_slip_bp: n2(t.exit_slip_bp), realized_bp: n2(t.net_bp), pnl_usd: n2(t.net_usd),
        parts: clean({ fee_usd: t.fee_usd, funding_usd: t.funding_usd, slippage_usd: t.slippage_usd, mae_bp: t.mae_bp, mfe_bp: t.mfe_bp }) }));
    }
    const p = b.pos;
    if (p) rows.push(openRow(`fcgrid:${botId}@${p.ts}`, { ...base, signal_at: iso(p.signal?.ts ?? null), entry_at: iso(p.ts), side: sideW(p.dir), inputs: clean({ ...(p.signal || {}), entry_mid: p.mid }),
      pred_edge_bp: n2(p.signal?.edge_bp ?? p.signal?.edge_bps), entry_px: p.px, entry_slip_bp: n2(p.entry_fill?.slip_bp), notional_usd: n2(p.notional) }));
  }
  return rows;
}

// obs_prem.json: HL vs Binance premium spread observation book
export function fromObsPrem(book) {
  if (!book) return [];
  const rows = [], base = { ledger: 'obs_prem', strategy: book.id, version: book.version };
  const sideW = (d) => (d === 1 ? 'long' : d === -1 ? 'short' : null);
  const slip = (px, mid, d) => (px && mid ? n2((d === 1 ? px / mid - 1 : 1 - px / mid) * 1e4) : null);
  for (const t of book.trades || []) {
    const id = `obs_prem:${t.coin}@${iso(t.entry_at)}`;
    rows.push(openRow(id, { ...base, signal_at: iso(t.sig_ts), entry_at: iso(t.entry_at), venue: t.venue, coin: t.coin, side: sideW(t.dir), inputs: clean({ z: t.z, entry_mid: t.entry_mid }),
      pred_edge_bp: null, exp_cost_bp: n2(t.cost_bp), entry_px: t.entry_px ?? null, entry_slip_bp: slip(t.entry_px, t.entry_mid, t.dir) }));
    rows.push(closeRow(id, { exit_at: iso(t.exit_at), reason_raw: t.reason ?? 'time', exit_px: t.exit_px ?? null, realized_bp: n2(t.net_bp), parts: clean({ gross_bp: t.gross_bp, cost_bp: t.cost_bp, exit_mid: t.exit_mid }) }));
  }
  for (const [coin, c] of Object.entries(book.coins || {})) {
    const p = c.pos;
    if (!p) continue;
    rows.push(openRow(`obs_prem:${coin}@${iso(p.at)}`, { ...base, signal_at: iso(p.sig_ts), entry_at: iso(p.at), venue: p.venue, coin, side: sideW(p.dir), inputs: clean({ z: p.z, entry_mid: p.entry_mid, exit_due: iso(p.exit_due) }),
      exp_cost_bp: n2(p.entry_fee_bp != null ? 2 * p.entry_fee_bp : null), entry_px: p.entry_px, entry_slip_bp: slip(p.entry_px, p.entry_mid, p.dir) }));
  }
  return rows;
}

// fcunlock book.json: short the unlocking token against an alt basket
export function fromUnlock(book) {
  if (!book) return [];
  const rows = [], base = { ledger: 'fcunlock', strategy: 'unlock_hedge', version: book.version, side: 'short', venue: 'bybit' };
  const inputs = (e) => clean({ name: e.name, ev_day: iso(e.ev_day), frac: e.frac, funding_bp: e.funding_bp, entry_delay_ms: e.entry_delay_ms });
  for (const e of Object.values(book.open || {})) {
    rows.push(openRow(`fcunlock:${e.id}`, { ...base, coin: e.symbol ?? e.sym, signal_at: iso(e.registered_at), entry_at: iso(e.entry_at ?? e.entry_ts), inputs: inputs(e), entry_px: e.entry_px ?? null }));
  }
  for (const e of book.closed || []) {
    const id = `fcunlock:${e.id}`;
    rows.push(openRow(id, { ...base, coin: e.symbol ?? e.sym, signal_at: iso(e.registered_at), entry_at: iso(e.entry_ts), inputs: inputs(e), exp_cost_bp: n2(e.cost_bp) }));
    rows.push(closeRow(id, { exit_at: iso(e.exit_ts), reason_raw: 'time', realized_bp: n2(e.net_bp), pnl_usd: n2(e.net_usd),
      parts: clean({ token_ret: e.token_ret, basket_ret: e.basket_ret, price_bp: e.price_bp, funding_bp_est: e.funding_bp_est, cost_bp: e.cost_bp }) }));
  }
  return rows;
}

// fcvault vault_park.json: idle money parked in venue vaults
export function fromVault(park) {
  if (!park) return [];
  const rows = [];
  const one = (p, closed) => {
    const id = `fcvault:${p.venue}:${p.vault}@${iso(p.opened)}`;
    rows.push(openRow(id, { ledger: 'fcvault', strategy: `vault_park:${p.vault}`, version: park.v != null ? `vault-v${park.v}` : null, signal_at: null, entry_at: iso(p.opened),
      venue: p.venue, coin: 'USDC', side: 'long', inputs: clean({ vault: p.vault, entry_index: p.entry_index, split: p.split }), exp_cost_bp: p.cost_usd ? n2((p.move_paid || 0) / p.cost_usd * 1e4) : null,
      entry_px: p.entry_index ?? null, notional_usd: n2(p.cost_usd) }));
    if (closed) rows.push(closeRow(id, { exit_at: iso(p.closed), reason_raw: p.reason ?? 'manual', exit_px: p.last_index ?? null,
      realized_bp: p.cost_usd ? n2((p.pnl_usd / p.cost_usd) * 1e4) : null, pnl_usd: n2(p.pnl_usd) }));
  };
  for (const p of Object.values(park.positions || {})) one(p, false);
  for (const p of park.closed || []) one(p, true);
  return rows;
}

// Open journal rows whose trade is no longer in the book at all (neither open nor in trades): the book dropped them
// without a close record (book rebuild). Close them MANUAL with no realized bp, so open counts match the book. Only rows
// older than minAgeH (48h): a row the book still holds is always in rows, so the age only guards a sync that reads a book mid write.
export function orphanCloses(db, ledger, rows, now = Date.now(), minAgeH = 48) {
  const known = new Set(rows.map((r) => r.trade_id));
  const open = db.prepare("SELECT o.trade_id, o.at FROM events o WHERE o.kind = 'open' AND o.trade_id LIKE ? AND NOT EXISTS (SELECT 1 FROM events c WHERE c.trade_id = o.trade_id AND c.kind = 'close')").all(`${ledger}:%`);
  const out = [];
  for (const o of open) {
    if (known.has(o.trade_id)) continue;
    const t0 = Date.parse(o.at);
    if (!Number.isFinite(t0) || now - t0 < minAgeH * 3.6e6) continue;
    out.push(closeRow(o.trade_id, { exit_at: new Date(now).toISOString(), reason_raw: 'manual: gone from book', held_h: Math.round(((now - t0) / 3.6e6) * 10) / 10 }));
  }
  return out;
}

// insert rows; returns how many were new. Never updates: an open row written once stays as first seen.
export function append(db, rows) {
  const ins = db.prepare('INSERT OR IGNORE INTO events (trade_id, kind, at, payload) VALUES (?, ?, ?, ?)');
  let added = 0;
  db.exec('BEGIN');
  try {
    for (const r of rows) added += Number(ins.run(r.trade_id, r.kind, r.at ?? null, JSON.stringify(r.payload)).changes);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return added;
}

export function memo(db, tradeId, text) {
  if (!db.prepare("SELECT 1 FROM events WHERE trade_id = ? AND kind = 'open'").get(tradeId)) throw new Error(`${tradeId}: no such trade`);
  return db.prepare("INSERT INTO events (trade_id, kind, at, payload) VALUES (?, 'memo', ?, ?)").run(tradeId, new Date().toISOString(), JSON.stringify({ text: String(text) })).changes;
}

// per ledger and strategy: n, open, closed, win%, mean realized bp, mean realized/predicted
export function summary(db) {
  return db.prepare(`SELECT ledger, strategy, grp, count(*) n, sum(status='open') open, sum(status='closed') closed,
    round(100.0 * sum(realized_bp > 0) / nullif(sum(status='closed'),0), 1) win_pct, round(avg(realized_bp), 2) mean_bp,
    round(avg(realized_over_pred), 3) mean_rp, max(entry_at) last_entry
    FROM trades GROUP BY ledger, strategy, grp ORDER BY ledger, n DESC`).all();
}

export function recent(db, n = 30) {
  return db.prepare('SELECT * FROM trades ORDER BY coalesce(exit_at, entry_at) DESC LIMIT ?').all(n);
}

// ── why-1 tables (lib/fcjournal/why.mjs makes the rows)
// trades still missing an entries row, or closed and missing an exits / attribution row for this rules version
export function whyPending(db, rulesVersion) {
  return db.prepare(`SELECT t.*, json_extract(c.payload,'$.parts') AS parts FROM trades t
    LEFT JOIN events c ON c.trade_id = t.trade_id AND c.kind = 'close'
    WHERE t.trade_id NOT IN (SELECT trade_id FROM entries)
       OR (t.status = 'closed' AND (t.trade_id NOT IN (SELECT trade_id FROM exits)
           OR t.trade_id NOT IN (SELECT trade_id FROM attribution WHERE rules_version = ?)))`).all(rulesVersion)
    .map((t) => ({ ...t, parts: t.parts ? JSON.parse(t.parts) : null }));
}
const js = (x) => (x == null ? null : JSON.stringify(x));
// rows: [{ entry, exit, attribution }] (any may be null). Returns counts of new rows per table.
export function appendWhy(db, rows) {
  const e = db.prepare('INSERT OR IGNORE INTO entries (trade_id, strategy, version, signal, ctx, pred_edge_bp, exp_cost_bp, intended_usd, actual_usd) VALUES (?,?,?,?,?,?,?,?,?)');
  const x = db.prepare('INSERT OR IGNORE INTO exits (trade_id, reason, reject_code, mfe_bp, mae_bp, ctx) VALUES (?,?,?,?,?,?)');
  const a = db.prepare('INSERT OR IGNORE INTO attribution (trade_id, rules_version, realized_bp, signal_bp, fee_bp, slip_bp, funding_bp, timing_bp, tags) VALUES (?,?,?,?,?,?,?,?,?)');
  const n = { entries: 0, exits: 0, attribution: 0 };
  db.exec('BEGIN');
  try {
    for (const r of rows) {
      if (r.entry) { const q = r.entry; n.entries += Number(e.run(q.trade_id, q.strategy ?? null, q.version ?? null, js(q.signal), js(q.ctx), q.pred_edge_bp ?? null, q.exp_cost_bp ?? null, q.intended_usd ?? null, q.actual_usd ?? null).changes); }
      if (r.exit) { const q = r.exit; n.exits += Number(x.run(q.trade_id, q.reason, q.reject_code ?? null, q.mfe_bp ?? null, q.mae_bp ?? null, js(q.ctx)).changes); }
      if (r.attribution) { const q = r.attribution; n.attribution += Number(a.run(q.trade_id, q.rules_version, q.realized_bp, q.signal_bp, q.fee_bp, q.slip_bp, q.funding_bp, q.timing_bp, js(q.tags)).changes); }
    }
    db.exec('COMMIT');
  } catch (err) { db.exec('ROLLBACK'); throw err; }
  return n;
}
// one row per analysed trade (latest rules version), for the weekly report and the screen
export function whyRows(db) {
  return db.prepare(`SELECT t.trade_id, t.ledger, t.strategy, t.version, t.grp, t.coin, t.venue, t.side, t.entry_at, t.exit_at, t.inputs, t.pred_edge_bp, t.exp_cost_bp,
      n.ctx AS entry_ctx, n.signal, x.reason, x.reject_code, x.mfe_bp, x.mae_bp, x.ctx AS exit_ctx,
      a.rules_version, a.realized_bp, a.signal_bp, a.fee_bp, a.slip_bp, a.funding_bp, a.timing_bp, a.tags
    FROM attribution a JOIN exits x ON x.trade_id = a.trade_id LEFT JOIN entries n ON n.trade_id = a.trade_id LEFT JOIN trades t ON t.trade_id = a.trade_id
    WHERE a.rules_version = (SELECT max(rules_version) FROM attribution b WHERE b.trade_id = a.trade_id)
    ORDER BY t.exit_at`).all().map((r) => ({ ...r, tags: JSON.parse(r.tags), entry_ctx: r.entry_ctx ? JSON.parse(r.entry_ctx) : null, exit_ctx: r.exit_ctx ? JSON.parse(r.exit_ctx) : null,
      signal: r.signal ? JSON.parse(r.signal) : null, inputs: r.inputs ? JSON.parse(r.inputs) : null }));
}
export function rejectRows(db) {
  return db.prepare(`SELECT x.trade_id, x.reject_code, x.ctx, n.signal, n.intended_usd, n.strategy, x.recorded_at FROM exits x LEFT JOIN entries n ON n.trade_id = x.trade_id
    WHERE x.reason = 'REJECT' ORDER BY x.recorded_at DESC`).all().map((r) => ({ ...r, ctx: r.ctx ? JSON.parse(r.ctx) : null, signal: r.signal ? JSON.parse(r.signal) : null }));
}
// issues (lib/fcjournal/issues.mjs issuesFromExec rows). Returns the number of new rows.
export function appendIssues(db, rows) {
  const q = db.prepare('INSERT OR IGNORE INTO issues (issue_id, venue, at, mode, kind, code, sym, side, phase, trade_key, expected, actual, bp, ms, detail) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  let n = 0;
  db.exec('BEGIN');
  try {
    for (const r of rows) n += Number(q.run(r.issue_id, r.venue, r.at ?? null, r.mode ?? null, r.kind, r.code ?? null, r.sym ?? null, r.side ?? null, r.phase ?? null, r.key ?? null,
      r.expected ?? null, r.actual ?? null, r.bp ?? null, r.ms ?? null, r.detail ?? null).changes);
    db.exec('COMMIT');
  } catch (err) { db.exec('ROLLBACK'); throw err; }
  return n;
}
// rows since an ISO time (null = all), shaped like issuesFromExec rows so topIssues can group them
export function issueRows(db, sinceIso = null) {
  return db.prepare(`SELECT issue_id, venue, at, mode, kind, code, sym, side, phase, trade_key AS key, expected, actual, bp, ms, detail FROM issues
    WHERE (? IS NULL OR at >= ?) ORDER BY at`).all(sinceIso, sinceIso);
}
export function tagCounts(db) {
  return db.prepare(`SELECT j.value AS tag, count(*) n, round(avg(a.realized_bp),2) mean_bp FROM attribution a, json_each(a.tags) j WHERE a.rules_version = (SELECT max(rules_version) FROM attribution b WHERE b.trade_id = a.trade_id) GROUP BY j.value ORDER BY n DESC`).all();
}

// read only, for screens (fctui 8 일지): null when the file is not there yet
export async function readJournal(file = JOURNAL_DB, n = 40) {
  const fs = await import('node:fs');
  if (!fs.existsSync(file)) return null;
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const has = (t) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t);
    const why = has('attribution') ? whyRows(db).slice(-n).reverse() : [];
    return { file, summary: summary(db), recent: recent(db, n), total: db.prepare('SELECT count(*) n FROM events').get().n, why,
      rejects: has('exits') ? rejectRows(db).slice(0, 20) : [], tags: has('attribution') ? tagCounts(db) : [], issues: has('issues') ? issueRows(db).slice(-50).reverse() : [] };
  } finally { db.close(); }
}
