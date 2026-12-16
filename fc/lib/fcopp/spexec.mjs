// Bybit spot vs perp carry executor (owner 2026-11-22 "승리할수있는것은 계속 진행 ... 수익낼수있는것은 계속 진행").
// The only group that keeps winning is spot_perp_real with a signal of 100bp or more (paper n14, 12 wins, mean +410bp,
// ex top 3 +216bp as of 11-22). This module follows that paper book (paper_real.json) one to one on the real account:
// when the paper book opens a 100bp+ position this hour, open the same two legs on Bybit (perp + spot margin, same base
// qty); when the paper twin closes (24h hold), close both legs. One leg filled and the other not = unwind at once.
//
// Modes (FCOPP_DIR/spexec.json): off (default), dry (sidecar rounds the orders against live markets, nothing is sent,
// the book records the trade at the touch). FCOPP_DIR/spexec.STOP forces off. live is refused in this version: it needs
// (1) the forward gate below, (2) the owner's written approval, (3) the scalp runner's Bybit reconcile counting this book so a
// carry perp position does not read as a scalp mismatch and stop Bybit. All three come in a later change.
import fs from 'node:fs';
import { HOUR } from './config.mjs';
import { fp, readJ, writeJ, appendL } from './store.mjs';
import { REAL_TYPE, REAL_RULES } from './spreal.mjs';

export const SPX = Object.freeze({
  version: 'spx-1',
  min_edge_bps: 100,      // the winning tier
  usd: 25,                // per leg; Bybit equity ~$107 on 11-22 (agent proposed)
  max_open: 2,
  max_day_loss_usd: 5,
  fresh_ms: 2 * HOUR,     // follow only paper positions opened this recent (never jump into an old one)
  cap_bps: 15,            // entry and exit limit: touch +- cap, IOC
  unwind_cap_bps: 60,     // one leg failed: close the filled leg with this wider cap
  fill_tol: 0.02,
  gate: Object.freeze({ n: 30, ex_top: 3 }),
});
const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100 + 0);

export const newSpBook = () => ({ version: SPX.version, open: [], closed: [], days: {} });

export function readSpMode(dir = fp) {
  const m = readJ(dir('spexec.json'), {}) || {};
  const stopped = fs.existsSync(dir('spexec.STOP'));
  const mode = stopped ? 'off' : m.mode === 'dry' ? 'dry' : 'off';
  return { mode, stopped, set_mode: m.mode ?? 'off', refused: m.mode === 'live' ? 'live not built in spx-1' : null };
}
export function setSpMode(mode, note = '') {
  if (!['off', 'dry'].includes(mode)) throw new Error(`spexec mode must be off or dry in ${SPX.version}, got ${mode}`);
  writeJ(fp('spexec.json'), { mode, at: new Date().toISOString(), note });
  if (mode !== 'off') try { fs.rmSync(fp('spexec.STOP'), { force: true }); } catch { /* none */ }
  appendL(fp('spexec.jsonl'), { at: Date.now(), kind: 'mode', to: mode, note });
}

// forward gate on the winning tier: n clean paper trades with edge >= min, mean after dropping the top ex_top above 0
export function spGate(trades, lim = SPX) {
  const xs = trades.filter((t) => t.type === REAL_TYPE && t.tier === 'clean' && (t.edge_bps ?? -1) >= lim.min_edge_bps).map((t) => t.pnl_bps).filter(Number.isFinite);
  const n = xs.length, mean = n ? xs.reduce((a, b) => a + b, 0) / n : null;
  const rest = [...xs].sort((a, b) => b - a).slice(lim.gate.ex_top);
  const exTop = rest.length ? rest.reduce((a, b) => a + b, 0) / rest.length : null;
  const wins = xs.filter((x) => x > 0).length;
  return { n, need: lim.gate.n, wins, mean_bps: r2(mean), ex_top_bps: r2(exTop), pass: n >= lim.gate.n && exTop > 0 };
}

const dayOf = (t) => new Date(t).toISOString().slice(0, 10);

// what to open and close this step. paper = paper_real.json, mkt = fetchBybit() view.
export function planSp({ paper, book, mkt, now, lim = SPX }) {
  const twins = new Set((paper.open || []).map((p) => p.id));
  const exits = book.open.filter((b) => !twins.has(b.paper_id) || now >= b.entry_at + (REAL_RULES.hold_h + REAL_RULES.grace_h) * HOUR)
    .map((b) => ({ b, why: twins.has(b.paper_id) ? 'overdue' : 'paper_closed' }));
  const entries = [], skipped = {};
  const no = (k) => { skipped[k] = (skipped[k] || 0) + 1; };
  if ((book.days?.[dayOf(now)]?.pnl_usd ?? 0) <= -lim.max_day_loss_usd) return { exits, entries, skipped: { day_loss_cap: 1 } };
  const busy = new Set(book.open.map((b) => b.c));
  let room = lim.max_open - book.open.length + exits.length;
  for (const p of paper.open || []) {
    if (busy.has(p.c)) continue;
    if (!((p.edge_bps ?? -1) >= lim.min_edge_bps)) { no('edge_below_tier'); continue; }
    if (now - p.entry_at > lim.fresh_ms) { no('paper_not_fresh'); continue; }
    if (room <= 0) { no('max_open'); continue; }
    const pq = mkt.perp[p.sym], sq = mkt.spot[p.sym];
    if (!pq || !sq) { no('no_quote'); continue; }
    if (p.side > 0 && !mkt.borrow[p.c]?.ok) { no('not_borrowable'); continue; }
    entries.push({ p, pq, sq }); busy.add(p.c); room--;
  }
  return { exits, entries, skipped };
}

// the two legs of one entry or exit. side +1: long perp + short spot (margin sell); -1: short perp + long spot.
export function legOrders({ c, sym, side, qty, pq, sq, close = false, cap_bps, id }) {
  const k = 1 + cap_bps / 1e4, j = 1 - cap_bps / 1e4;
  const perpBuy = close ? side < 0 : side > 0;
  const spotBuy = !perpBuy;
  return [
    { category: 'linear', sym, side: perpBuy ? 'buy' : 'sell', size: String(qty), limit_px: String(perpBuy ? pq.ask * k : pq.bid * j), reduce_only: close, client_id: `spx-${id}-p${close ? 'x' : 'e'}` },
    { category: 'spot', sym, side: spotBuy ? 'buy' : 'sell', size: String(qty), limit_px: String(spotBuy ? sq.ask * k : sq.bid * j), margin: side > 0, client_id: `spx-${id}-s${close ? 'x' : 'e'}`, coin: c },
  ];
}

// one dry step: sidecar rounds the orders (send=false), the book records fills at the touch. Never throws on venue error.
export async function stepSp({ paper, mkt, now = mkt.at, call, lim = SPX, dir = fp }) {
  const m = readSpMode(dir);
  if (m.mode === 'off') return { mode: 'off', stopped: m.stopped };
  const book = readJ(dir('spexec_book.json'), null) || newSpBook();
  const { exits, entries, skipped } = planSp({ paper, book, mkt, now, lim });
  const ev = { mode: m.mode, opened: 0, closed: 0, errors: [], skipped };
  for (const { b, why } of exits) {
    const pq = mkt.perp[b.sym], sq = mkt.spot[b.sym];
    if (!pq || !sq) { ev.errors.push(`${b.c} exit no quote`); continue; }
    const perpX = b.side > 0 ? pq.bid : pq.ask, spotX = b.side > 0 ? sq.ask : sq.bid;
    const pnl = b.side * (perpX / b.e.perp - 1) - b.side * (spotX / b.e.spot - 1);
    const t = { ...b, exit_at: now, why, x: { perp: perpX, spot: spotX }, price_bps: r2(pnl * 1e4), pnl_usd_ex_fund: r2(pnl * b.qty * b.e.perp), note: 'dry: funding, borrow and fees come from the paper twin' };
    book.closed.push(t); book.open = book.open.filter((o) => o.id !== b.id);
    const d = dayOf(now); book.days[d] = { pnl_usd: r2((book.days[d]?.pnl_usd ?? 0) + (t.pnl_usd_ex_fund ?? 0)) };
    appendL(dir('spexec.jsonl'), { at: now, kind: 'close', mode: m.mode, id: b.id, why, price_bps: t.price_bps });
    ev.closed++;
  }
  for (const { p, pq, sq } of entries) {
    const qty = lim.usd / pq.ask;
    const id = `${p.c}-${now}`;
    const orders = legOrders({ c: p.c, sym: p.sym, side: p.side, qty, pq, sq, cap_bps: lim.cap_bps, id });
    const r = await call({ cmd: 'order', venue: 'bybit', orders });
    const rows = r?.ok ? r.result : null;
    const bad = rows ? rows.filter((x) => x.error) : [{ error: r?.error || 'sidecar failed' }];
    if (bad.length) { ev.errors.push(`${p.c} ${bad.map((x) => x.error).join('; ')}`.slice(0, 200)); continue; }
    const q = Math.min(...rows.map((x) => +x.size)); // both legs the same base qty (coarser step wins)
    book.open.push({ id, paper_id: p.id, c: p.c, sym: p.sym, side: p.side, qty: q, entry_at: now, edge_bps: p.edge_bps, e: { perp: p.side > 0 ? pq.ask : pq.bid, spot: p.side > 0 ? sq.bid : sq.ask }, orders: rows });
    appendL(dir('spexec.jsonl'), { at: now, kind: 'open', mode: m.mode, id, c: p.c, qty: q, edge_bps: p.edge_bps });
    ev.opened++;
  }
  book.last_at = now;
  writeJ(dir('spexec_book.json'), book);
  return ev;
}

export function spStatus(dir = fp) {
  const book = readJ(dir('spexec_book.json'), null) || newSpBook();
  const paper = readJ(dir('paper_real.json'), null) || { trades: [] };
  return { ...readSpMode(dir), gate: spGate(paper.trades || []), open: book.open.length, closed: book.closed.length, last_at: book.last_at ?? null };
}
