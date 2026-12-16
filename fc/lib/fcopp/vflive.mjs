// vf-3 live carry (owner 2026-11-30 option A "A로 진행해 ... 수수료나 뭐 이런것들을 감안하더라도 약간씩 수익이 나야한다"):
// one hedged pair across Pacifica and Ondo, $100 a leg, opened only when the fee profit gate passes (volfarm.mjs carryGate:
// expected funding over 24h >= maker round trip x margin + basis paid), held for points and funding, closed when the
// funding gap flips or after 24h. Legs are posted maker first (ALO at the touch), unfilled rest is cancelled, the two legs
// are then made equal with a capped IOC; anything left unequal or not flat stops this runner (volfarm_live.STOP).
// `call` = sidecar(req, {live}) injected (tests pass a fake). Nothing here reads keys; the sidecar reads env.
import { VOLFARM3, pairBasisBps } from './volfarm.mjs';
import { takerOf } from './config.mjs';

export const VFLIVE = Object.freeze({
  rest_ms: 25_000,          // how long the maker legs rest before the cancel
  ioc_caps_bps: [15, 30, 60], // equalize / close fallback limits beyond the touch, tried in order
  busy_ms: 180_000,         // busy window written before any order; stepDir skips these keys while it runs
  min_free_frac: 0.25,      // free margin needed per venue as a fraction of leg_usd (venues run >= 4x)
});

// lg-1 (owner 2026-12-01 "델타뉴트럴 진입한 포지션이 한쪽에서 청산이 나면 그 즉시 동일한 포지션도 닫아야한다"):
// a leg whose venue position fell below (1 - lost_frac) of the booked size, or flipped sign, counts as lost
// (liquidated or closed outside this runner). The surviving legs are closed at once with reduce only IOC (no maker rest),
// with the wider liq_caps_bps so a fast market still fills. lost_frac is a detection tolerance, not a trading threshold.
// pl-1 (owner 2026-12-01 option A): pre_frac = close both legs before a liquidation when either leg is closer than 3% of
// the mid to its liquidation (venue liq_px, else the account cushion (equity - mm) over the account notional, which is
// conservative because cross margin shares that cushion). The early close uses the same liq_caps_bps IOC path.
// null turns the early close off.
export const VFGUARD = Object.freeze({ lost_frac: 0.05, liq_caps_bps: [30, 60, 150], pre_frac: 0.03 });

export const vfSym = (venue, coin) => (venue === 'ondo' ? `${coin}-USD.P` : coin);

// common size for both legs: usd / px floored to the coarser step, and a whole multiple of the finer step
export function vfLegSize(usd, px, steps) {
  const st = steps.map(Number).filter((x) => x > 0);
  if (!(px > 0) || !st.length) return 0;
  const big = Math.max(...st), small = Math.min(...st);
  const n = Math.floor(usd / px / big + 1e-9);
  const size = n * big;
  const k = size / small;
  return Math.abs(k - Math.round(k)) < 1e-6 ? Number(size.toFixed(10)) : 0;
}
const dec = (x) => { const s = String(x); return s.includes('.') ? s.split('.')[1].length : 0; };
const fmt = (x, step) => Number(x).toFixed(Math.min(10, dec(step)));
const roundPx = (px, step, dir) => { const s = Number(step) || 0; if (!s) return px; const n = px / s; return (dir > 0 ? Math.ceil(n - 1e-9) : Math.floor(n + 1e-9)) * s; };

export const newLiveBook = (now = Date.now(), mode = 'dry') => ({ version: VOLFARM3.version, mode, started: now, open: null, closed: [], tot: { cycles: 0, vol: 0, fees: 0, basis: 0, funding: 0, net: 0 }, days: {}, busy: null, last: null });

// signed position on venue for sym from a state result
const posOf = (st, sym) => Number(st?.result?.positions?.[sym]?.size ?? 0) || 0;

// estimated funding since fund_at on the open legs at the rates in quotes (fraction per hour, as readVfQuotes gives it;
// longs pay a positive rate)
export function accrueFunding(open, quotes, now) {
  if (!open) return 0;
  const h = (now - (open.fund_at ?? open.at)) / 3.6e6;
  let inc = 0;
  for (const l of open.legs) {
    const f = quotes?.funding?.[l.venue]?.[open.coin];
    if (!Number.isFinite(f)) return 0;
    inc -= Math.sign(l.size) * f * Math.abs(l.size) * l.px * h;
  }
  open.funding = Math.round(((open.funding || 0) + inc) * 1e4) / 1e4;
  open.fund_at = now;
  return inc;
}

// lg-1: signed venue position per leg venue, or null when any state read fails (a failed read never acts)
// sts (optional {}) receives each venue's state result for vfLiqDist
export async function vfReadPos(open, call, sts = null) {
  const pos = {};
  for (const l of open?.legs || []) {
    const st = await call({ cmd: 'state', venue: l.venue }, { live: false });
    if (!st?.ok) return null;
    pos[l.venue] = posOf(st, l.sym);
    if (sts) sts[l.venue] = st.result;
  }
  return pos;
}

// pl-1: fraction of the mid each leg can move against it before liquidation. {min, by: {venue: frac | null}}.
// A leg with no liq_px and no equity/mm is null (unknown, never acts); min is over the known legs, null when none.
export function vfLiqDist(open, sts, quotes) {
  const by = {};
  for (const l of open?.legs || []) {
    const st = sts?.[l.venue], q = quotes?.[l.venue]?.[open.coin];
    const mid = q?.bid > 0 && q?.ask > 0 ? (q.bid + q.ask) / 2 : null;
    const liq = Number(st?.positions?.[l.sym]?.liq_px);
    let d = null;
    if (mid && liq > 0) d = l.size > 0 ? (mid - liq) / mid : (liq - mid) / mid;
    else if (mid && st?.mm != null && Number(st?.equity) > 0) {
      let notional = 0;
      for (const [sym, p] of Object.entries(st.positions || {})) {
        const px = sym === l.sym ? mid : Number(p.mark_px) || Number(p.entry_px) || 0;
        notional += Math.abs(Number(p.size) || 0) * px;
      }
      if (notional > 0) d = (Number(st.equity) - Number(st.mm)) / notional;
    }
    by[l.venue] = d == null ? null : Math.round(d * 1e4) / 1e4;
  }
  const known = Object.values(by).filter((x) => x != null);
  return { min: known.length ? Math.min(...known) : null, by };
}
// lg-1: {ok, lost: [venue], have: {venue: same side size}}. ok = every leg still holds its booked size.
export function vfLegCheck(open, pos, G = VFGUARD) {
  const lost = [], have = {};
  for (const l of open?.legs || []) {
    const p = Number(pos?.[l.venue]) || 0, want = Math.abs(Number(l.size) || 0);
    have[l.venue] = Math.sign(p) === Math.sign(l.size) ? Math.min(Math.abs(p), want) : 0;
    if (want > 0 && have[l.venue] < want * (1 - G.lost_frac)) lost.push(l.venue);
  }
  return { ok: lost.length === 0, lost, have };
}

// One open: returns {ok, open?, events, stop?}. gate = carryGate row (coin, long, short).
export async function vfOpen(gate, quotes, { call, live, sleep, now = Date.now(), V = VOLFARM3, L = VFLIVE, tag = now }) {
  const ev = [], coin = gate.coin;
  const legs = [{ venue: gate.long, side: 1 }, { venue: gate.short, side: -1 }].map((l) => ({ ...l, sym: vfSym(l.venue, coin) }));
  const mk = {}, before = {};
  for (const l of legs) {
    const m = await call({ cmd: 'markets', venue: l.venue, syms: [l.sym] }, { live: false });
    const r = m?.result?.[l.sym];
    if (!m?.ok || !r) return { ok: false, events: [{ kind: 'skip', why: `${l.venue} markets: ${m?.error || 'no row'}` }] };
    mk[l.venue] = r;
    const st = await call({ cmd: 'state', venue: l.venue }, { live: false });
    if (!st?.ok) return { ok: false, events: [{ kind: 'skip', why: `${l.venue} state: ${st?.error || 'not ok'}` }] };
    const free = Number(st.result?.free ?? st.result?.available ?? st.result?.equity);
    if (Number.isFinite(free) && free < V.leg_usd * L.min_free_frac) return { ok: false, events: [{ kind: 'skip', why: `${l.venue} free $${free} < $${V.leg_usd * L.min_free_frac}` }] };
    before[l.venue] = posOf(st, l.sym);
  }
  const q = (v) => quotes[v][coin];
  const midPx = (q(gate.long).bid + q(gate.long).ask + q(gate.short).bid + q(gate.short).ask) / 4;
  const size = vfLegSize(V.leg_usd, midPx, legs.map((l) => mk[l.venue].size_step));
  if (!(size > 0)) return { ok: false, events: [{ kind: 'skip', why: `size 0 at $${V.leg_usd} (steps ${legs.map((l) => mk[l.venue].size_step).join('/')})` }] };
  // maker legs at the touch: buy rests at the bid, sell rests at the ask
  for (const l of legs) {
    l.px = l.side > 0 ? q(l.venue).bid : q(l.venue).ask;
    l.cid = `vf${tag}${l.venue[0]}o`;
    const r = await call({ cmd: 'order', venue: l.venue, orders: [{ sym: l.sym, side: l.side > 0 ? 'buy' : 'sell', size: fmt(size, mk[l.venue].size_step), limit_px: String(l.px), reduce_only: false, client_id: l.cid, tif: 'ALO' }] }, { live });
    ev.push({ kind: 'post', venue: l.venue, side: l.side, size, px: l.px, status: r?.result?.[0]?.status ?? r?.error });
  }
  if (!live) return { ok: true, dry: true, events: ev, open: { coin, at: now, fund_at: now, long: gate.long, short: gate.short, legs: legs.map((l) => ({ venue: l.venue, sym: l.sym, size: l.side * size, px: l.px })), funding: 0, fee_in: feeIn(legs, size, V), gate } };
  await sleep(L.rest_ms);
  for (const l of legs) await call({ cmd: 'cancel', venue: l.venue, orders: [{ sym: l.sym, client_id: l.cid }] }, { live });
  const got = {};
  const readGot = async () => { for (const l of legs) { const st = await call({ cmd: 'state', venue: l.venue }, { live: false }); if (!st?.ok) return false; got[l.venue] = (posOf(st, l.sym) - before[l.venue]) * l.side; } return true; };
  if (!(await readGot())) return { ok: false, stop: 'state read failed after the maker legs', events: ev };
  ev.push({ kind: 'maker_fill', got: { ...got } });
  // equalize: top up the short side with a capped IOC, then trim any excess reduce only
  const eq = await equalize(legs, got, mk, quotes, coin, { call, live, tag, L, readGot, ev });
  if (!eq) return { ok: false, stop: `legs not equal after IOC: ${JSON.stringify(got)}`, events: ev };
  const filled = Math.min(...legs.map((l) => got[l.venue]));
  if (!(filled > 0)) return { ok: false, events: [...ev, { kind: 'no_fill', why: 'maker legs did not fill, nothing held' }] };
  return { ok: true, events: ev, open: { coin, at: now, fund_at: now, long: gate.long, short: gate.short, legs: legs.map((l) => ({ venue: l.venue, sym: l.sym, size: l.side * filled, px: l.px })), funding: 0, fee_in: feeIn(legs, filled, V), gate } };
}
const feeIn = (legs, size, V) => Math.round(legs.reduce((a, l) => a + size * l.px * (V.maker_bps[l.venue] ?? 0) / 1e4, 0) * 1e4) / 1e4;

async function equalize(legs, got, mk, quotes, coin, { call, live, tag, L, readGot, ev }) {
  const tol = (v) => Number(mk[v].size_step) / 2;
  for (let i = 0; i < L.ioc_caps_bps.length; i++) {
    const [a, b] = legs;
    const d = got[a.venue] - got[b.venue];
    if (Math.abs(d) <= Math.max(tol(a.venue), tol(b.venue))) return true;
    const lo = d > 0 ? b : a, hi = d > 0 ? a : b, cap = L.ioc_caps_bps[i] / 1e4;
    // top up the smaller leg only up to the bigger one; on the last try trim the bigger leg instead
    const trim = i === L.ioc_caps_bps.length - 1;
    const l = trim ? hi : lo, add = trim ? -1 : 1, qty = Math.abs(d);
    const side = l.side * add; // +1 = buy
    const qq = quotes[l.venue][coin];
    const px = roundPx(side > 0 ? qq.ask * (1 + cap) : qq.bid * (1 - cap), mk[l.venue].px_step, side);
    const r = await call({ cmd: 'order', venue: l.venue, orders: [{ sym: l.sym, side: side > 0 ? 'buy' : 'sell', size: fmt(qty, mk[l.venue].size_step), limit_px: String(px), reduce_only: trim, client_id: `vf${tag}${l.venue[0]}e${i}` }] }, { live });
    ev.push({ kind: trim ? 'trim' : 'topup', venue: l.venue, qty, px, status: r?.result?.[0]?.status ?? r?.error });
    if (!(await readGot())) return false;
  }
  const [a, b] = legs;
  return Math.abs(got[a.venue] - got[b.venue]) <= Math.max(tol(a.venue), tol(b.venue));
}

// One close: maker reduce only first, then capped IOC steps. Returns {ok, row?, events, stop?}.
// lg-1: lost = [venue] switches to the liquidation path: no maker post, the lost legs are marked at the mid (estimate,
// row.est = true), the rest are closed by reduce only IOC at once with VFGUARD.liq_caps_bps.
// pl-1: fast = true takes the same IOC path with no lost legs (the early close before a liquidation).
export async function vfClose(open, quotes, why, { call, live, sleep, now = Date.now(), V = VOLFARM3, L = VFLIVE, tag = now, lost = null, G = VFGUARD, fast = false }) {
  const ev = [], coin = open.coin, mk = {};
  for (const l of open.legs) {
    const m = await call({ cmd: 'markets', venue: l.venue, syms: [l.sym] }, { live: false });
    if (!m?.ok || !m.result?.[l.sym]) return { ok: false, events: [{ kind: 'wait', why: `${l.venue} markets: ${m?.error || 'no row'}, close later` }] };
    mk[l.venue] = m.result[l.sym];
  }
  const outPx = {};
  if (!live) {
    for (const l of open.legs) { const q = quotes[l.venue][coin]; outPx[l.venue] = l.size > 0 ? q.ask : q.bid; }
    return { ok: true, dry: true, events: [{ kind: 'close_dry', why }], row: withBasis(closeRow(open, outPx, now, why, V, 0), open, quotes) };
  }
  const left = {};
  const readLeft = async () => { for (const l of open.legs) { const st = await call({ cmd: 'state', venue: l.venue }, { live: false }); if (!st?.ok) return false; const p = posOf(st, l.sym); left[l.venue] = Math.sign(p) === Math.sign(l.size) ? Math.min(Math.abs(p), Math.abs(l.size)) : 0; } return true; };
  const liq = Array.isArray(lost) && lost.length > 0, quick = liq || fast;
  if (quick) {
    for (const l of open.legs) { const q = quotes[l.venue][coin]; outPx[l.venue] = (q.bid + q.ask) / 2; }
    if (!(await readLeft())) return { ok: false, events: [{ kind: 'wait', why: `state read failed before the ${liq ? 'liquidation' : 'early'} close, retry` }] };
    ev.push({ kind: liq ? 'liq_seen' : 'pre_close', lost, left: { ...left } });
  }
  for (const l of quick ? [] : open.legs) {
    const q = quotes[l.venue][coin], sell = l.size > 0;
    l._cid = `vf${tag}${l.venue[0]}c`;
    outPx[l.venue] = sell ? q.ask : q.bid;
    const r = await call({ cmd: 'order', venue: l.venue, orders: [{ sym: l.sym, side: sell ? 'sell' : 'buy', size: fmt(Math.abs(l.size), mk[l.venue].size_step), limit_px: String(outPx[l.venue]), reduce_only: true, client_id: l._cid, tif: 'ALO' }] }, { live });
    ev.push({ kind: 'post_close', venue: l.venue, px: outPx[l.venue], status: r?.result?.[0]?.status ?? r?.error });
  }
  if (!quick) {
    await sleep(L.rest_ms);
    for (const l of open.legs) await call({ cmd: 'cancel', venue: l.venue, orders: [{ sym: l.sym, client_id: l._cid }] }, { live });
    if (!(await readLeft())) return { ok: false, stop: 'state read failed after the maker close', events: ev };
  }
  let taker = 0;
  const caps = quick ? G.liq_caps_bps : L.ioc_caps_bps;
  for (let i = 0; i < caps.length; i++) {
    const rest = open.legs.filter((l) => left[l.venue] > Number(mk[l.venue].size_step) / 2);
    if (!rest.length) break;
    const cap = caps[i] / 1e4;
    for (const l of rest) {
      const q = quotes[l.venue][coin], sell = l.size > 0;
      const px = roundPx(sell ? q.bid * (1 - cap) : q.ask * (1 + cap), mk[l.venue].px_step, sell ? -1 : 1);
      const r = await call({ cmd: 'order', venue: l.venue, orders: [{ sym: l.sym, side: sell ? 'sell' : 'buy', size: fmt(left[l.venue], mk[l.venue].size_step), limit_px: String(px), reduce_only: true, client_id: `vf${tag}${l.venue[0]}x${i}` }] }, { live });
      const res = r?.result?.[0];
      const fillPx = Number(res?.avg_px) > 0 ? Number(res.avg_px) : px;
      const share = left[l.venue] / Math.abs(l.size);
      outPx[l.venue] = outPx[l.venue] * (1 - share) + fillPx * share;
      taker += left[l.venue] * fillPx * ((takerOf(l.venue).bps ?? 5) - (V.maker_bps[l.venue] ?? 0)) / 1e4;
      ev.push({ kind: 'ioc_close', venue: l.venue, qty: left[l.venue], px, status: res?.status ?? r?.error });
    }
    if (!(await readLeft())) return { ok: false, stop: 'state read failed after the IOC close', events: ev };
  }
  const still = open.legs.filter((l) => left[l.venue] > Number(mk[l.venue].size_step) / 2);
  if (still.length) return { ok: false, stop: `not flat after ${liq ? 'liquidation ' : fast ? 'early ' : ''}close: ${JSON.stringify(left)}`, events: ev };
  const row = withBasis(closeRow(open, outPx, now, why, V, taker), open, quotes);
  return { ok: true, events: ev, row: liq ? { ...row, liq: lost, est: true } : fast ? { ...row, pre: true } : row };
}

// bc-1: entry basis (from the gate at open) and exit basis (mids at the close decision), to measure how much of a
// favorable entry gap really comes back before any gate credit is proposed
function withBasis(row, open, quotes) {
  return { ...row, basis_in_bps: open.gate?.basis_bps ?? null, basis_out_bps: pairBasisBps(quotes, open.coin, open.long, open.short) };
}

function closeRow(open, outPx, now, why, V, takerExtra) {
  const r4 = (x) => Math.round(x * 1e4) / 1e4;
  let basis = 0, feeOut = 0, vol = 0;
  for (const l of open.legs) {
    basis += l.size * (outPx[l.venue] - l.px);
    feeOut += Math.abs(l.size) * outPx[l.venue] * (V.maker_bps[l.venue] ?? 0) / 1e4;
    vol += Math.abs(l.size) * (l.px + outPx[l.venue]);
  }
  const fees = r4(open.fee_in + feeOut + takerExtra);
  return { coin: open.coin, at: open.at, out: now, long: open.long, funding: open.funding || 0, basis: r4(basis), fees, vol: Math.round(vol * 100) / 100, net: r4((open.funding || 0) + basis - fees), why };
}

// book totals after a closed row
export function bookClose(book, row, now) {
  const D = (book.days[new Date(now).toISOString().slice(0, 10)] ||= { cycles: 0, vol: 0, fees: 0, basis: 0, funding: 0, net: 0 });
  const r4 = (x) => Math.round(x * 1e4) / 1e4;
  for (const t of [book.tot, D]) {
    t.cycles++;
    for (const k of ['fees', 'basis', 'funding', 'net']) t[k] = r4((t[k] || 0) + row[k]);
    t.vol = typeof t.vol === 'number' ? r4(t.vol + row.vol) : row.vol;
  }
  book.closed.push(row);
  if (book.closed.length > 200) book.closed.splice(0, book.closed.length - 200);
}

// lg-1 one guard check on a live book. Never acts on a failed read. Returns
//   {act:'none'} | {act:'ok', have, dist} | {act:'wait', why} | {act:'closed', lost, row, events, pre?, dist?}
//   | {act:'stop', lost, stop, events, pre?}
// pl-1: with both legs held, a leg closer than G.pre_frac to its liquidation closes the pair early (pre: true, lost []).
// The caller writes the book, the STOP file (new entries pause until owner checks) and the Telegram alert.
export async function vfGuardStep(book, { call, readQuotes, live = true, sleep, now = Date.now(), G = VFGUARD }) {
  const open = book?.open;
  if (!open?.legs?.length || book.mode !== 'live') return { act: 'none' };
  if (book.busy?.until > now) return { act: 'wait', why: 'pair busy (open or close in progress)' };
  const sts = {};
  const pos = await vfReadPos(open, call, sts);
  if (!pos) return { act: 'wait', why: 'state read failed, no action' };
  const c = vfLegCheck(open, pos, G);
  if (c.ok) {
    if (G.pre_frac == null) return { act: 'ok', have: c.have };
    const q = await readQuotes([open.coin]);
    const dist = vfLiqDist(open, sts, q);
    if (dist.min == null || dist.min >= G.pre_frac || !open.legs.every((l) => q?.[l.venue]?.[open.coin]?.bid > 0)) return { act: 'ok', have: c.have, dist };
    const why = `early close: liquidation distance ${Math.round(dist.min * 1e4) / 100}% < ${G.pre_frac * 100}% (${JSON.stringify(dist.by)})`;
    const r = await vfClose(open, q, why, { call, live, sleep, now, tag: now, G, fast: true });
    if (r.ok) return { act: 'closed', pre: true, lost: [], row: r.row, events: r.events, dist };
    if (r.stop) return { act: 'stop', pre: true, lost: [], stop: r.stop, events: r.events, dist };
    return { act: 'wait', why: r.events?.[0]?.why || 'early close not done, retry', dist };
  }
  const quotes = await readQuotes([open.coin]);
  if (!open.legs.every((l) => quotes?.[l.venue]?.[open.coin]?.bid > 0)) return { act: 'wait', why: `leg lost on ${c.lost.join(',')} but no quotes, retry`, lost: c.lost };
  const why = `liquidation guard: ${c.lost.join(',')} leg lost (${JSON.stringify(pos)})`;
  const r = await vfClose(open, quotes, why, { call, live, sleep, now, tag: now, lost: c.lost, G });
  if (r.ok) return { act: 'closed', lost: c.lost, row: r.row, events: r.events };
  if (r.stop) return { act: 'stop', lost: c.lost, stop: r.stop, events: r.events };
  return { act: 'wait', why: r.events?.[0]?.why || 'close not done, retry', lost: c.lost };
}
