// mk-1 maker paper (owner 2026-11-29 "수익이 적더라도 기회를 매우 자주 진입"): small, frequent profits only work when the
// round trip is smaller than the signal's edge. The taker papers pay 18 to 22bp a round trip (approved conservative value),
// a small fixed tp turned every venue negative (7 day replay). This book shadows every taker paper entry with a post only
// order at the touch and measures what the maker route would really have earned:
//   entry  long posts at the bid, short at the ask, at the signal bar's close. Filled only when the opposite side
//          reaches the price (ask <= a long's price). mk-2: our own level vanishing (bid below a long's price) no longer
//          counts, on Lighter and HL that is mostly market makers cancelling, mk-1 filled 100% at 0s that way.
//          Not filled within wait_in_s = missed (the taker trade's result is kept next to it, so missed winners show).
//   exit   when the taker twin exits (same mid based tp, trail, time), a post only exit at the touch (long at the ask).
//          Not filled within wait_out_s = taker exit at the far touch with slip. A stop exits taker at once.
//   drift  mid move drift_s after the fill, signed for the position: negative = filled because the price ran over us.
// Paper only: nothing here places an order or feeds a live gate. Pure; run.mjs feeds quotes and writes the rows.
export const MAKER_PAPER = Object.freeze({ on: true, wait_in_s: 20, wait_out_s: 20, drift_s: 30, max_hold_s: 6 * 3600,
  gate: { n: 200, fill_min: 0.35, t: 2 }, version: 'mk-2' });

const r2 = (x) => Math.round(x * 100) / 100;
const keyOf = (p) => `${p.cell}|${p.coin}|${p.ts_in}`;

export function makeMakerPaper({ venue, makerBps = 0, takerBps = 5, slip = 1, W = MAKER_PAPER } = {}) {
  const pend = new Map();     // posted entry, not filled
  const held = new Map();     // filled, waiting for the taker twin's exit
  const exiting = new Map();  // exit posted
  const missed = new Map();   // entry expired, waiting for the taker twin's result
  const base = (p) => ({ venue, cell: p.cell, coin: p.coin, side: p.side, ts_in: p.ts_in, ...(p.rgk ? { rgk: p.rgk } : {}), mk: W.version });

  function post(p, q, nowS) {
    if (!W.on || !q || !(q.bid > 0) || !(q.ask > 0) || p.guard) return false;
    const k = keyOf(p);
    if (pend.has(k) || held.has(k)) return false;
    pend.set(k, { ...base(p), ts_post: nowS, px: p.side === 1 ? q.bid : q.ask, spr_bps: r2((q.ask - q.bid) / ((q.ask + q.bid) / 2) * 1e4) });
    return true;
  }

  const close = (h, px, nowS, kind, why, taker_bps) => {
    const gross = h.side * (px - h.px) / h.px * 1e4;
    const fee = makerBps + (kind === 'maker' ? makerBps : takerBps);
    return { ...h, status: 'filled', ts_out: nowS, px_out: px, exit_kind: kind, why, gross_bps: r2(gross), fee_bps: r2(fee), bps: r2(gross - fee), taker_bps: taker_bps ?? null, hold_s: nowS - h.ts_fill };
  };

  // the taker twin closed: cancel or start the exit. -> rows
  function exitSignal(tr, q, nowS) {
    const k = keyOf(tr), out = [];
    if (pend.has(k)) { const p = pend.get(k); pend.delete(k); out.push({ ...p, status: 'miss', why: 'twin exited first', taker_bps: tr.bps ?? null, taker_why: tr.why }); }
    else if (missed.has(k)) { const p = missed.get(k); missed.delete(k); out.push({ ...p, status: 'miss', taker_bps: tr.bps ?? null, taker_why: tr.why }); }
    else if (held.has(k)) {
      const h = held.get(k); held.delete(k);
      if (!q || !(q.bid > 0) || !(q.ask > 0)) return out;   // no quote: kept nowhere, restart safe (rare)
      if (tr.why === 'sl') out.push(close(h, h.side === 1 ? q.bid * (1 - slip / 1e4) : q.ask * (1 + slip / 1e4), nowS, 'taker_sl', tr.why, tr.bps));
      else exiting.set(k, { ...h, ts_exit_post: nowS, px_exit: h.side === 1 ? q.ask : q.bid, why: tr.why, taker_bps: tr.bps ?? null });
    }
    return out;
  }

  // one quote of a coin: fills, drift, exit fills, timeouts. -> rows
  function onQuote(coin, bid, ask, nowS) {
    const out = [];
    if (!(bid > 0) || !(ask > 0)) return out;
    const mid = (bid + ask) / 2;
    for (const [k, p] of pend) {
      if (p.coin !== coin) continue;
      const hit = p.side === 1 ? ask <= p.px : bid >= p.px;
      if (hit) { pend.delete(k); held.set(k, { ...p, ts_fill: nowS, wait_in_s: nowS - p.ts_post, mid_fill: mid }); }
      else if (nowS - p.ts_post > W.wait_in_s) { pend.delete(k); missed.set(k, { ...p, why: 'not filled' }); }
    }
    for (const [k, h] of held) {
      if (h.coin !== coin) continue;
      if (h.drift_bps == null && nowS >= h.ts_fill + W.drift_s) h.drift_bps = r2(h.side * (mid - h.px) / h.px * 1e4);
      if (nowS - h.ts_fill > W.max_hold_s) { held.delete(k); out.push(close(h, h.side === 1 ? bid * (1 - slip / 1e4) : ask * (1 + slip / 1e4), nowS, 'taker_wait', 'no twin exit', null)); }
    }
    for (const [k, e] of exiting) {
      if (e.coin !== coin) continue;
      if (e.drift_bps == null && nowS >= e.ts_fill + W.drift_s) e.drift_bps = r2(e.side * (mid - e.px) / e.px * 1e4);
      const hit = e.side === 1 ? bid >= e.px_exit : ask <= e.px_exit;
      if (hit) { exiting.delete(k); out.push(close(e, e.px_exit, nowS, 'maker', e.why, e.taker_bps)); }
      else if (nowS - e.ts_exit_post > W.wait_out_s) { exiting.delete(k); out.push(close(e, e.side === 1 ? bid * (1 - slip / 1e4) : ask * (1 + slip / 1e4), nowS, 'taker_wait', e.why, e.taker_bps)); }
    }
    // a miss whose twin result never comes (twin lost on restart) is dropped after max_hold_s
    for (const [k, m] of missed) if (m.coin === coin && nowS - m.ts_post > W.max_hold_s) { missed.delete(k); out.push({ ...m, status: 'miss', taker_bps: null }); }
    return out;
  }

  // timeouts on coins that stopped quoting: last known quote per coin
  function sweep(nowS, quote) {
    const out = [];
    const coins = new Set([...pend.values(), ...exiting.values(), ...held.values()].map((p) => p.coin));
    for (const c of coins) { const q = quote(c); if (q) out.push(...onQuote(c, q.bid, q.ask, nowS)); }
    return out;
  }

  const snapshot = () => ({ pend: [...pend.values()], held: [...held.values()], exiting: [...exiting.values()], missed: [...missed.values()] });
  function restore(s) {
    for (const [m, list] of [[pend, s?.pend], [held, s?.held], [exiting, s?.exiting], [missed, s?.missed]]) for (const p of list || []) m.set(keyOf(p), p);
  }
  const counts = () => ({ pend: pend.size, held: held.size, exiting: exiting.size, missed: missed.size });
  return { post, exitSignal, onQuote, sweep, snapshot, restore, counts };
}

const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
const tOf = (a) => {
  if (a.length < 3) return null;
  const m = mean(a), sd = Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1));
  return sd > 0 ? m / (sd / Math.sqrt(a.length)) : null;
};
const rN = (x) => (x == null ? null : r2(x));

// one venue's (or one cell's) maker rows -> summary and the mk-1 verdict (reported only, never a live switch)
export function judgeMaker(rows, G = MAKER_PAPER.gate) {
  rows = rows.filter((r) => r.mk === MAKER_PAPER.version);   // earlier fill rules are not mixed in
  const filled = rows.filter((r) => r.status === 'filled'), miss = rows.filter((r) => r.status === 'miss');
  const bps = filled.map((r) => r.bps), twin = filled.filter((r) => r.taker_bps != null).map((r) => r.taker_bps);
  const missT = miss.filter((r) => r.taker_bps != null).map((r) => r.taker_bps);
  const drift = filled.filter((r) => r.drift_bps != null).map((r) => r.drift_bps);
  const n = rows.length, fill = n ? filled.length / n : null, t = tOf(bps), m = mean(bps);
  const why = filled.length < G.n ? `filled ${filled.length} < ${G.n}` : fill < G.fill_min ? `fill ${Math.round(fill * 100)}% < ${G.fill_min * 100}%`
    : !(m > 0) ? `mean ${rN(m)}bp <= 0` : !(t >= G.t) ? `t ${rN(t)} < ${G.t}` : null;
  return { n_post: n, n_fill: filled.length, fill_pct: fill == null ? null : Math.round(fill * 1000) / 10, mean_bps: rN(m), t: rN(t),
    win_pct: filled.length ? Math.round(filled.filter((r) => r.bps > 0).length / filled.length * 1000) / 10 : null,
    twin_bps: rN(mean(twin)), miss_twin_bps: rN(mean(missT)), drift_bps: rN(mean(drift)),
    maker_exit_pct: filled.length ? Math.round(filled.filter((r) => r.exit_kind === 'maker').length / filled.length * 1000) / 10 : null,
    pass: !why, why };
}
