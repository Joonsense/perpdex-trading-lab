// Shared Hyperliquid info weight ledger, Node client.
//
// Canonical description and the Python client: ~/hl-trader-stats/collector/hlstats/ledger.py.
// Both clients read and write the same files, so change the protocol in both places.
//
// Every process on this Mac mini shares one IP and HL's 1,200 weight/min. Priority is
// SWAN > web > collector. SWAN (engine + swan-collector) and stack-or-rekt do not call the
// ledger (their code is not ours to change here), so their spend is reserved up front:
//   pool          = cap_per_min (1,100) - SWAN reserve - other reserve
//   web cap       = pool * factor, plus a burst of up to web_burst out of the collector's
//                   share of the window (1,100 leaves 100 under HL's 1,200)
//   collector cap = (pool - web_headroom) * factor - web demand, counting web spend too.
//                   Web demand = weight of web requests refused in the last 60s (one entry
//                   per request), so a busy page makes the collector yield at once.
// Collector requests that are refused take a ticket and are served oldest first, so a
// 120-weight fill page cannot starve behind a stream of 20-weight calls. A ticket that
// is not renewed expires wait + 5s after its last try. Web never queues behind tickets.
// Priority (2026-10-01, owner option C): a ticket may carry prio 1 (hourly cohort job). Urgent
// tickets go first: prio 1, or prio 0 that has waited PRIO_MAX_WAIT_MS; oldest first within
// each group. Tickets written without prio count as 0. Same rule as ledger.py _line().
// A 429 halves factor at once (min 0.1, once per 10s); after 5 quiet minutes it climbs
// back 0.05 per minute.
//
// Files in $HL_LEDGER_DIR (default ~/.perpdex-lab/hl-ledger):
//   state.lock  O_EXCL lock file holding the pid, stale after 3s
//   state.json  { v:1, events:[[t_ms, cls, weight]], f429, t429, halved_ms, swan_collector, tradexyz,
//                 q:[[ticket, cls, weight, since_ms, expires_ms, prio]], wd:[[t_ms, weight, ticket]] }
//   config.json optional overrides of DEFAULTS
//   events.log  one JSON line per 429 / factor change

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DIR = process.env.HL_LEDGER_DIR || path.join(os.homedir(), '.perpdex-lab', 'hl-ledger');
const WINDOW_MS = Number(process.env.HL_LEDGER_WINDOW_MS) || 60_000; // env override for tests only
const LOCK_STALE_MS = 3_000;
const LOG_MAX = 256_000;
const FACTOR_MIN = 0.1;
const HALVE_DEBOUNCE_MS = 10_000;
const QUIET_MS = 5 * 60_000;
const RECOVER_PER_MIN = 0.05;
const SWAN_REFRESH_MS = 60_000;
const SWAN_OBSERVED_MAX_AGE_MS = 30 * 60_000;
const TICKET_GRACE_MS = 5_000;
const NOT_HEAD_MIN_WAIT_MS = 250;
// a prio 0 ticket that waited this long is served like prio 1 (env override for tests only)
const PRIO_MAX_WAIT_MS = Number(process.env.HL_LEDGER_PRIO_MAX_WAIT_MS) || 20_000;

const DEFAULTS = {
  cap_per_min: 1100,
  swan_engine: 600,
  swan_tradexyz: 300,
  swan_collector_default: 150,
  other: 100, // stack-or-rekt after HIP-3 moved to 5 min (2026-09-28); keep equal to hl-trader-stats ledger.py
  web_headroom: 60,
  web_burst: 60,
  swan_db: path.join(os.homedir(), 'swan', 'var', 'swan.db'),
  swan_collector_db: path.join(os.homedir(), 'swan', 'var', 'collector', 'collector.db'),
};

export const CLASSES = ['web', 'collector'];
const LIGHT = new Set(['l2Book', 'allMids', 'clearinghouseState', 'orderStatus', 'spotClearinghouseState', 'exchangeStatus']);
const PER_ITEM = new Set(['userFills', 'userFillsByTime', 'userFunding', 'userNonFundingLedgerUpdates', 'fundingHistory']);

export function weight(type) {
  return LIGHT.has(type) ? 2 : 20;
}

export function extraWeight(type, data) {
  return PER_ITEM.has(type) && Array.isArray(data) ? Math.floor(data.length / 20) : 0;
}

function loadConfig() {
  try {
    return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(path.join(DIR, 'config.json'), 'utf8')) };
  } catch {
    return { ...DEFAULTS };
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// The critical section is a few file ops (well under 1ms), so a short synchronous spin is fine.
function withLock(fn) {
  fs.mkdirSync(DIR, { recursive: true });
  const lock = path.join(DIR, 'state.lock');
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      const fd = fs.openSync(lock, 'wx', 0o600);
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) {
          fs.rmSync(lock, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() > deadline) throw new Error(`ledger lock busy: ${lock}`);
      sleepSync(10);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

function readState() {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(DIR, 'state.json'), 'utf8'));
    if (s.v === 1) return s;
  } catch {}
  return { v: 1, events: [], f429: 1.0, t429: 0, halved_ms: 0, swan_collector: null, tradexyz: null };
}

function writeState(s) {
  const tmp = path.join(DIR, `state.json.${process.pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(s));
  fs.renameSync(tmp, path.join(DIR, 'state.json'));
}

function logEvent(event) {
  const file = path.join(DIR, 'events.log');
  try {
    if (fs.existsSync(file) && fs.statSync(file).size > LOG_MAX) fs.renameSync(file, `${file}.1`);
    fs.appendFileSync(file, JSON.stringify({ t: new Date().toISOString(), ...event }) + '\n');
  } catch {}
}

export function factor(s, now) {
  const f = s.f429 ?? 1;
  if (f >= 1) return 1;
  const quiet = now - (s.t429 || 0) - QUIET_MS;
  return quiet <= 0 ? f : Math.min(1, f + (RECOVER_PER_MIN * quiet) / 60_000);
}

function halve(s, now, who) {
  if (now - (s.halved_ms || 0) < HALVE_DEBOUNCE_MS) {
    s.t429 = now;
    return;
  }
  const before = factor(s, now);
  s.f429 = Math.max(FACTOR_MIN, before * 0.5);
  s.t429 = s.halved_ms = now;
  logEvent({ event: '429', by: who, factor_before: Math.round(before * 1000) / 1000, factor: s.f429 });
}

let sqliteMod;
async function loadSqlite() {
  if (sqliteMod === undefined) {
    try {
      sqliteMod = await import('node:sqlite');
    } catch {
      sqliteMod = null;
    }
  }
  return sqliteMod;
}
// Warm the import so the synchronous ledger path can use it.
loadSqlite();

function readOnlyQuery(file, query) {
  if (!sqliteMod) return undefined;
  const db = new sqliteMod.DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(query).get();
  } finally {
    db.close();
  }
}

function swanCollectorBudget(cfg, s, now) {
  const obs = s.swan_collector;
  if (obs && now - (obs.at || 0) < SWAN_REFRESH_MS) return obs.budget;
  let raw;
  try {
    raw = readOnlyQuery(cfg.swan_collector_db, "SELECT value FROM meta WHERE key='budget.hyperliquid'")?.value;
  } catch {
    raw = undefined;
  }
  if (raw === undefined) {
    return obs && now - (obs.at || 0) < SWAN_OBSERVED_MAX_AGE_MS ? obs.budget : cfg.swan_collector_default;
  }
  raw = String(raw ?? '');
  const n = parseInt(raw, 10);
  const budget = Number.isFinite(n) ? Math.max(0, n) : cfg.swan_collector_default;
  if (obs && obs.raw !== raw && (raw.includes('429') || (budget > 0 && budget * 2 <= obs.budget && obs.budget < 400))) {
    halve(s, now, 'swan-collector');
  }
  s.swan_collector = { budget, raw, at: now };
  return budget;
}

function tradexyzActive(cfg) {
  try {
    const row = readOnlyQuery(cfg.swan_db, "SELECT status FROM venues WHERE id='tradexyz'");
    if (row === undefined && !sqliteMod) return true;
    return Boolean(row && row.status === 'ACTIVE');
  } catch {
    return true;
  }
}

function caps(cfg, s, now) {
  if (!s.tradexyz || now - (s.tradexyz.at || 0) > 10 * 60_000) {
    s.tradexyz = { active: tradexyzActive(cfg), at: now };
  }
  const swan = cfg.swan_engine + (s.tradexyz.active ? cfg.swan_tradexyz : 0) + swanCollectorBudget(cfg, s, now);
  const pool = Math.max(0, cfg.cap_per_min - swan - cfg.other);
  const f = factor(s, now);
  return {
    swan, other: cfg.other, pool, factor: Math.round(f * 1000) / 1000,
    web: Math.floor(pool * f),
    collector: Math.floor(Math.max(0, pool - cfg.web_headroom) * f),
  };
}

function used(s, now) {
  s.events = s.events.filter((e) => now - e[0] < WINDOW_MS);
  const u = { web: 0, collector: 0 };
  for (const [, c, w] of s.events) u[c] = (u[c] || 0) + w;
  return u;
}

function webDemand(s, now) {
  s.wd = (s.wd || []).filter((e) => now - e[0] < WINDOW_MS);
  return s.wd.reduce((a, e) => a + e[1], 0);
}

function queue(s, now) {
  s.q = (s.q || []).filter((t) => t[4] > now);
  return s.q;
}

// Collector tickets in serving order: urgent first (prio > 0 or waited PRIO_MAX_WAIT_MS), then oldest.
export function line(q, cls, now) {
  const urgent = (t) => (t[5] || 0) > 0 || now - t[3] >= PRIO_MAX_WAIT_MS;
  return q.filter((t) => t[1] === cls).sort((a, b) =>
    (urgent(b) - urgent(a)) || (a[3] - b[3]) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

function waitUntilFits(s, total, w, cap, now) {
  const need = total + w - cap;
  let wait = WINDOW_MS;
  if (cap > 0) {
    let freed = 0;
    for (const [t, , ew] of s.events) {
      freed += ew;
      if (freed >= need) {
        wait = t + WINDOW_MS - now;
        break;
      }
    }
  }
  return Math.max(200, wait);
}

// Returns 0 when granted, otherwise ms to wait before retrying. Pass the same ticket on
// every retry of one request (reserve() does) to keep a collector's place in line.
// prio 1 puts the ticket ahead of prio 0 tickets that have not yet waited PRIO_MAX_WAIT_MS.
export function tryReserve(cls, w, ticket = null, prio = 0) {
  if (!CLASSES.includes(cls)) throw new Error(`unknown ledger class ${cls}`);
  const cfg = loadConfig();
  return withLock(() => {
    const now = Date.now();
    const s = readState();
    const u = used(s, now);
    const c = caps(cfg, s, now);
    const total = u.web + u.collector;
    const demand = webDemand(s, now);
    const q = queue(s, now);
    let wait = 0;
    if (cls === 'web') {
      const cap = c.web;
      w = Math.min(w, Math.max(cap, 1));
      const burst = Math.min(cfg.web_burst || 0, Math.max(0, u.collector));
      if (total + w <= cap + burst || (total === 0 && cap > 0)) {
        s.events.push([now, cls, w]);
      } else {
        s.wd = s.wd.filter((e) => !(ticket && e[2] === ticket));
        s.wd.push(ticket ? [now, w, ticket] : [now, w]);
        wait = waitUntilFits(s, total, w, cap + burst, now);
      }
    } else {
      const base = c.collector;
      const cap = Math.max(0, base - demand);
      w = Math.min(w, Math.max(base, 1));
      let mine = ticket ? q.find((t) => t[0] === ticket) : undefined;
      if (ticket && !mine) { // a new ticket competes for the head on its first try
        mine = [ticket, cls, w, now, now + TICKET_GRACE_MS, prio];
        q.push(mine);
      }
      const head = line(q, cls, now)[0] || null;
      const first = !head || head[0] === ticket;
      const fits = total + w <= cap || (total === 0 && cap > 0);
      if (first && fits) {
        s.events.push([now, cls, w]);
        s.q = q.filter((t) => t[0] !== ticket);
      } else {
        wait = first ? waitUntilFits(s, total, w, cap, now)
          : Math.max(NOT_HEAD_MIN_WAIT_MS, Math.min(waitUntilFits(s, total, head[2], cap, now), 5_000));
        if (mine) mine[4] = now + wait + TICKET_GRACE_MS;
      }
    }
    writeState(s);
    return wait;
  });
}

let ticketSeq = 0;
export function newTicket() {
  ticketSeq += 1;
  return `js${process.pid}-${ticketSeq}`;
}

function dropTicket(ticket) {
  withLock(() => {
    const s = readState();
    s.q = (s.q || []).filter((t) => t[0] !== ticket);
    writeState(s);
  });
}

export class LedgerBusyError extends Error {
  constructor(cls, waitedMs) {
    super(`HL weight budget busy for ${cls} (waited ${waitedMs}ms)`);
    this.name = 'LedgerBusyError';
    this.code = 'HL_BUDGET_BUSY';
  }
}

export async function reserve(cls, w, maxWaitMs = 4000, prio = 0) {
  await loadSqlite();
  const start = Date.now();
  const ticket = newTicket();
  for (;;) {
    const wait = tryReserve(cls, w, ticket, prio);
    if (!wait) return;
    if (Date.now() + wait - start > maxWaitMs) {
      if (cls === 'collector') dropTicket(ticket);
      throw new LedgerBusyError(cls, Date.now() - start);
    }
    await new Promise((r) => setTimeout(r, wait));
  }
}

export function charge(cls, w) {
  if (!(w > 0)) return;
  withLock(() => {
    const s = readState();
    s.events.push([Date.now(), cls, Math.floor(w)]);
    writeState(s);
  });
}

export function report429(who) {
  withLock(() => {
    const s = readState();
    halve(s, Date.now(), who);
    writeState(s);
  });
}

export async function status() {
  await loadSqlite();
  const cfg = loadConfig();
  return withLock(() => {
    const now = Date.now();
    const s = readState();
    const u = used(s, now);
    const c = caps(cfg, s, now);
    const demand = webDemand(s, now);
    const q = queue(s, now);
    writeState(s);
    return { caps: c, used_last_60s: u, web_refused_last_60s: demand,
      collector_queue: line(q, 'collector', now).map((t) => ({ ticket: t[0], weight: t[2], prio: t[5] || 0, waiting_s: Math.round((now - t[3]) / 100) / 10 })), swan_collector: s.swan_collector, tradexyz_reserved: s.tradexyz.active, dir: DIR };
  });
}
