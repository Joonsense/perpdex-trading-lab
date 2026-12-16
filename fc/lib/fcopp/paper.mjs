// Independent paper books per opportunity type. A detection at hour T is filled at the next hour's quotes (1 h delay,
// the scan cadence), then closed by the type's fixed exit rule. Fills and P&L come only from recorded quotes here,
// never from a model or an LLM. Pure: the caller passes the snapshot, the book is plain JSON.
import { HOUR, RULES, takerOf, SPOT_TAKER_BPS, ENGINE_VERSION, CONTROL_GROUP } from './config.mjs';
import { summarize, bootstrapCI } from './replay.mjs';
import { tierOf } from './ev.mjs';

export const PAPER_TYPES = ['funding_carry', 'price_gap', 'spot_perp', 'stable_peg', 'shock'];
const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
const MAX_HOLD = { funding_carry: RULES.fc_hold_h, price_gap: RULES.pg_max_hold_h, spot_perp: RULES.sp_hold_h, stable_peg: RULES.st_max_hold_h, shock: RULES.shock_follow_h };
const GRACE_H = 6; // if the exit quote is missing, wait this long, then close at the last mark seen

export function newBook(mode) { return { engine: ENGINE_VERSION, mode, pending: [], open: [], trades: [], skipped: {} }; }

export function quoteIndex(snap) {
  const m = new Map();
  for (const q of snap.quotes) {
    const k = `${q.venue}|${q.c}`, cur = m.get(k);
    if (!cur || (q.oi ?? 0) > (cur.oi ?? 0)) m.set(k, q);
  }
  return m;
}
const stableAt = (snap, sym, T) => { const rows = snap.stables?.[sym]; const r = rows?.at(-1); return r && r[0] + HOUR <= T && r[0] + HOUR > T - 2 * HOUR ? r[1] : null; };

// state needed to mark a position at hour T, or null when a leg has no quote
function legs(p, qi, snap, T) {
  const L = (v) => qi.get(`${v}|${p.c}`);
  switch (p.type) {
    case 'funding_carry': { const a = L(p.long), s = L(p.short); return a?.mark > 0 && s?.mark > 0 ? { a, s } : null; }
    case 'price_gap': { const a = L(p.long), s = L(p.short); return a?.bid > 0 && a?.ask > 0 && s?.bid > 0 && s?.ask > 0 ? { a, s } : null; }
    case 'spot_perp': case 'shock': { const q = L(p.venue); return q?.mark > 0 && (p.type === 'shock' || q.index > 0) ? { q } : null; }
    case 'stable_peg': { const px = stableAt(snap, p.c, T); return px ? { px } : null; }
    default: return null;
  }
}

function openPos(pd, l, T) {
  const p = { ...pd, entry_T: T, accrued_bps: 0, marks: 0, last: null };
  switch (p.type) {
    case 'funding_carry': p.e = { a: l.a.mark, s: l.s.mark }; break;
    case 'price_gap': p.e = { a: l.a.ask, s: l.s.bid }; p.fee = 2 * (takerOf(p.long, l.a.cat).bps + takerOf(p.short, l.s.cat).bps); break;
    case 'spot_perp': p.e = { prem: (l.q.mark / l.q.index - 1) * 1e4 }; break;
    case 'shock': p.e = { m: l.q.mark }; p.fee = 2 * takerOf(p.venue, l.q.cat).bps + (l.q.spread ?? 0); break;
    case 'stable_peg': p.e = { px: l.px }; break;
  }
  return p;
}

// mark to market in bps at hour T (excluding funding, which accrues hour by hour)
function markBps(p, l) {
  switch (p.type) {
    case 'funding_carry': return ((l.a.mark / p.e.a - 1) - (l.s.mark / p.e.s - 1)) * 1e4;
    case 'price_gap': return ((l.a.bid / p.e.a - 1) - (l.s.ask / p.e.s - 1)) * 1e4;
    case 'spot_perp': return p.side * (p.e.prem - (l.q.mark / l.q.index - 1) * 1e4);
    case 'shock': return -p.dir * (l.q.mark / p.e.m - 1) * 1e4;
    case 'stable_peg': return p.side * (l.px - p.e.px) * 1e4;
    default: return 0;
  }
}
function hourFunding(p, l) {
  if (p.type === 'funding_carry' || p.type === 'price_gap') return ((l.s.f1h ?? 0) - (l.a.f1h ?? 0)) * 1e4;
  if (p.type === 'spot_perp') return p.side * (l.q.f1h ?? 0) * 1e4;
  return 0;
}
function cost(p) {
  if (p.type === 'price_gap' || p.type === 'shock') return p.fee;
  if (p.type === 'stable_peg') return 2 * SPOT_TAKER_BPS;
  return p.cost_bps ?? 0;
}
// rule tag for shock positions queued after the stop loss went in; older ones keep no tag and no stop
export const SHOCK_RULE = 'shock_stop50';
function exitNow(p, l, T) {
  const held = (T - p.entry_T) / HOUR;
  if (p.type === 'shock' && p.rule === SHOCK_RULE && markBps(p, l) <= -RULES.shock_stop_bps) return 'stop_loss';
  if (held >= MAX_HOLD[p.type]) return 'max_hold';
  if (p.type === 'price_gap') { const mid = (l.a.bid + l.a.ask + l.s.bid + l.s.ask) / 4; if ((l.s.ask - l.a.bid) / mid <= 0) return 'gap_closed'; }
  if (p.type === 'stable_peg' && Math.abs(l.px - 1) * 1e4 <= RULES.st_threshold_bps / 4) return 'repegged';
  return null;
}

function close(book, p, T, reason, markV) {
  const pnl = markV + p.accrued_bps - cost(p);
  book.trades.push({ id: p.id, key: p.key, type: p.type, c: p.c, signal_T: p.signal_T, entry_T: p.entry_T, exit_T: T, held_h: (T - p.entry_T) / HOUR,
    mark_bps: r2(markV), funding_bps: r2(p.accrued_bps), cost_bps: r2(cost(p)), pnl_bps: r2(pnl), pnl_usd: r2((pnl / 1e4) * RULES.notional_usd),
    reason, rule: p.rule ?? null, group: p.group ?? groupOf(p.type, book.mode), flags: p.flags, edge_bps: p.edge_bps ?? null, tier: p.tier ?? tierOf(p.flags), funding_estimated: p.type === 'funding_carry' || p.type === 'price_gap' || p.type === 'spot_perp' });
}

// '대조군' for rejected snapshot families (CONTROL_GROUP), null otherwise
// Only the hourly snapshot forward book (mode 'forward', paper.json) is a control group; the live-quote book and replay keep
// their own rules.
export const groupOf = (type, mode = 'forward') => (mode === 'forward' && CONTROL_GROUP.types[type] ? CONTROL_GROUP.label : null);

function pendingFromOpp(o, T) {
  if (!PAPER_TYPES.includes(o.type) || !o.quality.fresh || o.quality.flags.includes('suspect_gap')) return null;
  const base = { id: o.id, key: o.key, type: o.type, c: o.c, signal_T: T, open_at: T + HOUR, flags: o.quality.flags, cost_bps: o.cost_bps, edge_bps: o.net_bps ?? null, tier: tierOf(o.quality.flags) };
  const i = o.instruments;
  switch (o.type) {
    case 'funding_carry': case 'price_gap': return { ...base, long: i[0].venue, short: i[1].venue };
    case 'spot_perp': return { ...base, venue: i[0].venue, side: o.metrics.side };
    case 'shock': return { ...base, venue: i[0].venue, dir: o.metrics.d_px_pct >= 0 ? 1 : -1, rule: SHOCK_RULE };
    case 'stable_peg': return { ...base, side: i[0].side === 'long' ? 1 : -1 };
  }
  return null;
}

// One hourly step: fill pending (signals from earlier hours), mark and close open positions, queue new signals.
export function stepPaper(book, T, snap, opps) {
  const qi = quoteIndex(snap);
  const ev = { opened: 0, closed: 0, queued: 0, cancelled: 0 };
  const skip = (k) => { book.skipped[k] = (book.skipped[k] || 0) + 1; ev.cancelled++; };
  // 1. marks and exits for open positions
  const still = [];
  for (const p of book.open) {
    if (T <= p.entry_T) { still.push(p); continue; }
    const l = legs(p, qi, snap, T);
    if (l) {
      p.accrued_bps += hourFunding(p, l); p.marks++;
      p.last = { T, mark: markBps(p, l) };
      const why = exitNow(p, l, T);
      if (why) { close(book, p, T, why, p.last.mark); ev.closed++; continue; }
    } else if ((T - p.entry_T) / HOUR >= MAX_HOLD[p.type] + GRACE_H) {
      if (p.last) { close(book, p, T, 'exit_quote_missing', p.last.mark); ev.closed++; } else skip('never_marked');
      continue;
    }
    still.push(p);
  }
  book.open = still;
  // 2. fill pending signals whose delay has elapsed
  const busy = new Set(book.open.map((p) => p.key));
  const waiting = [];
  for (const pd of book.pending) {
    if (T < pd.open_at) { waiting.push(pd); continue; }
    if (busy.has(pd.key)) { skip('already_open'); continue; }
    if (T > pd.open_at + HOUR) { skip('entry_window_missed'); continue; }
    const l = legs(pd, qi, snap, T);
    if (!l) { skip('no_quote_at_entry'); continue; }
    book.open.push(openPos(pd, l, T)); busy.add(pd.key); ev.opened++;
  }
  book.pending = waiting;
  // 3. queue new signals from this hour's detections (one live position or pending per key)
  const queued = new Set(book.pending.map((p) => p.key));
  // control groups: count live + pending per type, and new queues this hour
  const live = {}, fresh = {};
  for (const p of [...book.open, ...book.pending]) live[p.type] = (live[p.type] || 0) + 1;
  for (const o of opps) {
    if (busy.has(o.key) || queued.has(o.key)) continue;
    const pd = pendingFromOpp(o, T);
    if (!pd) continue;
    const cg = groupOf(pd.type, book.mode) ? CONTROL_GROUP.types[pd.type] : null;
    if (cg && ((fresh[pd.type] || 0) >= cg.new_per_hour || (live[pd.type] || 0) >= cg.max_open)) { book.skipped.control_cap = (book.skipped.control_cap || 0) + 1; ev.control_capped = (ev.control_capped || 0) + 1; continue; }
    if (cg) pd.group = CONTROL_GROUP.label;
    book.pending.push(pd); queued.add(o.key); ev.queued++;
    fresh[pd.type] = (fresh[pd.type] || 0) + 1; live[pd.type] = (live[pd.type] || 0) + 1;
  }
  book.last_T = T;
  return ev;
}

// Per type paper record: the validation bar uses delay 1h fills with costs on.
export function paperStats(...books) {
  const out = {};
  for (const t of PAPER_TYPES) {
    const tr = books.flatMap((b) => (b?.trades || []).filter((x) => x.type === t));
    const xs = tr.map((x) => x.pnl_bps);
    const s = summarize(xs);
    out[t] = { trades: tr.length, episodes: new Set(tr.map((x) => x.key)).size, ...s, ci: bootstrapCI(xs), open: books.reduce((a, b) => a + (b?.open || []).filter((p) => p.type === t).length, 0),
      by_mode: Object.fromEntries(books.filter(Boolean).map((b) => [b.mode, summarize((b.trades || []).filter((x) => x.type === t).map((x) => x.pnl_bps))])) };
    if (t === 'shock') {
      const by = (r) => tr.filter((x) => (x.rule ?? 'before') === r);
      out[t].by_rule = Object.fromEntries(['before', SHOCK_RULE].map((r) => { const xs2 = by(r).map((x) => x.pnl_bps); return [r, { trades: xs2.length, ...summarize(xs2), stops: by(r).filter((x) => x.reason === 'stop_loss').length }]; }));
    }
  }
  return out;
}
