// hc-1 / hf-1: the funding hour (owner 2026-11-30 "펀딩피랑 복합적으로 이익창출 ... 계속해서 적용될수있어야한다").
// HL, Lighter and Extended pay funding to whoever holds at the UTC hour, not pro rata. Measured 11-21..11-30 on HL 10 s bars
// (coins with |funding| >= 1bp/h, 130 hour boundaries, 8 coins), mean move in the PAYING direction:
//   :20..:29 +6.8bp   :35..:44 +5.6bp   :45..:59 -39.0bp   :00..:09 +15.3bp
// The crowded side trends, unwinds into the hour (it does not want to pay), and comes back after it. Entering only to
// collect one payment does not pay (the price moves by about the funding, net -15bp after the 18.8bp taker trip).
//
// hc-1 HOUR CYCLE GRID H, PRE REGISTERED 2026-11-30. 9 cells, one entry per coin per hour, never held across an hour so no
//   funding is ever paid or received:
//     pre45 / pre50  enter at :45 / :50 on the RECEIVING side (short when funding > 0), exit at :59:00
//     post           enter at :00 on the PAYING side, exit at :09:00
//   each at |funding| >= 0.5, 1, 3 bp/h (HL rate of the last live_bbo snapshot, funding_hl.json). No tp; protective stop
//   max(40bp, 5 sigma of the hold). They are ordinary paper cells: their taker and maker twins and every promotion route
//   (gate, sp-1, explore pick) judge them like any cell, so they go live only on their own forward proof. The evolver
//   neither retires nor mutates them. A live H position is never extended past its exit (te-1 skipped).
//
// hf-1 FUNDING AWARE TIME EXIT. A scalp position whose time exit falls near the hour:
//   receiving and the exit is in the last win_s before the hour  -> hold to the hour + after_s (collect one payment)
//   paying and the exit is in the first win_s after the hour     -> close at :59 instead (skip the payment)
//   No extra fill either way. The paper twin (makeHourTwin) records both counterfactuals on every HL paper time exit;
//   the hourly judge (scripts/fcscalp/hourfix.mjs) turns a case on for live only when its delta is positive over at least
//   min_n twins and in both halves, and off again when it stops being so. Stops, tp and trails keep running while held.
export const HOUR_CYCLE = Object.freeze({
  version: 'hc-1',
  phases: Object.freeze({
    pre45: { from_m: 45, to_m: 47, exit_m: 59, side: 'receive' },
    pre50: { from_m: 50, to_m: 52, exit_m: 59, side: 'receive' },
    post: { from_m: 0, to_m: 2, exit_m: 9, side: 'pay' },
  }),
  f_min: Object.freeze([0.5, 1, 3]),
  sl_min_bps: 40, sl_sigma: 5,
  fund_max_age_s: 3 * 3600,   // a funding snapshot older than this = no H entry
});
export const HOUR_FIX = Object.freeze({
  version: 'hf-1',
  win_s: 300, after_s: 10, pre_s: 60,
  f_min: 0.5,                 // bp/h: below this the payment is noise
  min_n: 30, days: 14,
  fund_max_age_s: 3 * 3600,
});

export const hourId = (c) => `scalp H ${c.phase} f${c.f}`;
export function hourCells() {
  const out = [];
  for (const phase of Object.keys(HOUR_CYCLE.phases)) for (const f of HOUR_CYCLE.f_min) {
    const c = { fam: 'hour', phase, f, L: 6, X: 'H', R: 'none', H: true };
    out.push({ ...c, id: hourId(c) });
  }
  return out;
}
export const isHourCell = (id) => String(id || '').startsWith('scalp H ');

// funding bp/h for a coin (positive = longs pay) -> side for the cell at bar time t (s), or 0
export function hourSide(cell, t, f) {
  const ph = HOUR_CYCLE.phases[cell.phase];
  if (!ph || !Number.isFinite(f) || Math.abs(f) < cell.f) return 0;
  const m = Math.floor((t % 3600) / 60);
  if (m < ph.from_m || m >= ph.to_m) return 0;
  const pay = f > 0 ? 1 : -1;
  return ph.side === 'pay' ? pay : -pay;
}
// exit at the phase's exit minute of the same hour; protective stop from the coin's 10 s vol
export function hourExit(cell, t, vol) {
  const ph = HOUR_CYCLE.phases[cell.phase];
  if (!ph) return null;
  const hold_s = Math.floor(t / 3600) * 3600 + ph.exit_m * 60 - t;
  if (!(hold_s > 0)) return null;
  const sigma = (vol || 0) * Math.sqrt(hold_s / 10);
  return { tp_bps: null, sl_bps: Math.max(HOUR_CYCLE.sl_min_bps, HOUR_CYCLE.sl_sigma * sigma), hold_s };
}

// funding_hl.json: {at, bp} = HL (ms of the snapshot, coin -> bp per hour) plus v = {venue: {at, bp}} for the other venues
// that pay hourly. live_bbo lines do not all carry every venue (HL rows come about every 3rd hour, 2026-11-30: 08:20 had
// none and the file went to 0 coins), so each venue keeps its own newest snapshot that had rows (foldFunding).
export const HOURLY_VENUES = Object.freeze(['hyperliquid', 'lighter', 'extended']);
export function fundingByVenue(line) {
  const r = JSON.parse(line); const by = {};
  for (const [v, c, , , , fu] of r.rows || []) {
    if (!HOURLY_VENUES.includes(v) || fu === null || fu === '' || !Number.isFinite(Number(fu))) continue;
    (by[v] ||= {})[c] = Math.round(Number(fu) * 1e4 * 1e4) / 1e4;
  }
  return { at: r.at, by };
}
export function fundingFromBbo(line) { const x = fundingByVenue(line); return { at: x.at, bp: x.by.hyperliquid || {} }; }
// fold live_bbo lines (any order) into {at, bp, v}: per venue the newest line with at least one rate
export function foldFunding(lines, prev = null) {
  const v = {};
  for (const [k, x] of Object.entries(prev?.v || {})) v[k] = x;
  if (prev?.bp && Object.keys(prev.bp).length) v.hyperliquid = { at: prev.at, bp: prev.bp };
  for (const l of lines) {
    if (!l) continue; let x; try { x = fundingByVenue(l); } catch { continue; }
    for (const [ven, bp] of Object.entries(x.by)) if (Object.keys(bp).length && (!v[ven] || x.at > v[ven].at)) v[ven] = { at: x.at, bp };
  }
  const hl = v.hyperliquid; delete v.hyperliquid;
  return { at: hl?.at ?? null, bp: hl?.bp ?? {}, v };
}
// venue = whose payment it is (hf-1 uses the position's venue). H cell ENTRIES use HL (the crowd that unwinds into the hour
// trades there; an H position never holds across the hour, so the venue's own rate is never paid or received).
export const fundOf = (fund, coin, nowMs, maxAge = HOUR_CYCLE.fund_max_age_s, venue = 'hyperliquid') => {
  const s = !venue || venue === 'hyperliquid' ? fund : fund?.v?.[venue];
  return s && s.at != null && nowMs - s.at <= maxAge * 1000 ? s.bp?.[coin] : undefined;
};

// ── hf-1 paper twin ───────────────────────────────────────────────────────
// side 1 long; f > 0 longs pay. receive = the position is paid at the hour.
const receives = (side, f) => side * f < 0;
// a closed paper trade (tr: side, mid_in, ts_out, why, m59 = mid at :59 of the hour it crossed, if it was open then)
// -> pending R twin {until}, a finished P twin row, or null. midOut = mid at the close.
export function twinOnClose(tr, f, midOut, rule = HOUR_FIX) {
  if (isHourCell(tr.cell) || tr.why !== 'time' || !Number.isFinite(f) || Math.abs(f) < rule.f_min || !(tr.mid_in > 0) || !(midOut > 0)) return null;
  const hourEnd = Math.ceil(tr.ts_out / 3600) * 3600, hourStart = Math.floor(tr.ts_out / 3600) * 3600;
  const g = (m) => tr.side * (m - tr.mid_in) / tr.mid_in * 1e4;
  if (receives(tr.side, f) && hourEnd - tr.ts_out <= rule.win_s && hourEnd > tr.ts_out) {
    return { pending: { case: 'R', coin: tr.coin, cell: tr.cell, side: tr.side, f, mid_in: tr.mid_in, ts_out: tr.ts_out, orig_g: g(midOut), until: hourEnd + rule.after_s } };
  }
  if (!receives(tr.side, f) && tr.ts_out > hourStart && tr.ts_out - hourStart <= rule.win_s && tr.m59 > 0 && tr.m59_h === hourStart) {
    // orig held across the hour: paid |f|. alt closed at :59 at m59, paid nothing
    const orig = g(midOut) - Math.abs(f), alt = g(tr.m59);
    return { row: { case: 'P', coin: tr.coin, cell: tr.cell, side: tr.side, f, at: tr.ts_out, orig_bps: r2(orig), alt_bps: r2(alt), delta_bps: r2(alt - orig) } };
  }
  return null;
}
// a pending R twin at time nowS with the coin's mid -> finished row or null
export function twinResolve(p, nowS, mid) {
  if (nowS < p.until || !(mid > 0)) return null;
  const alt = p.side * (mid - p.mid_in) / p.mid_in * 1e4 + Math.abs(p.f);
  return { case: 'R', coin: p.coin, cell: p.cell, side: p.side, f: p.f, at: p.ts_out, orig_bps: r2(p.orig_g), alt_bps: r2(alt), delta_bps: r2(alt - p.orig_g) };
}
export function makeHourTwin(rule = HOUR_FIX) {
  let pend = [];
  return {
    onClose(tr, f, midOut) { const x = twinOnClose(tr, f, midOut, rule); if (!x) return null; if (x.pending) { pend.push(x.pending); return null; } return x.row; },
    tick(nowS, mid) {   // mid(coin) -> number
      const out = [], keep = [];
      for (const p of pend) { const r = twinResolve(p, nowS, mid(p.coin)); if (r) out.push(r); else if (nowS < p.until + 600) keep.push(p); }
      pend = keep; return out;
    },
    pending: () => pend.length,
  };
}
// mark mid at :59 on every open paper position once per hour (bar time t)
export function mark59(positions, t, mid) {
  const h = Math.floor(t / 3600) * 3600;
  if (t - h < 3540) return 0;
  let n = 0;
  for (const p of positions) { if (p.m59_h === h + 3600) continue; const m = mid(p.coin); if (m > 0) { p.m59 = m; p.m59_h = h + 3600; n++; } }
  return n;
}

// ── hf-1 judge: twin rows -> per case verdict ─────────────────────────────
export function judgeHourFix(rows, nowS, rule = HOUR_FIX) {
  const cut = nowS - rule.days * 86400, out = {};
  for (const k of ['R', 'P']) {
    const xs = rows.filter((r) => r.case === k && r.at >= cut).sort((a, b) => a.at - b.at);
    const n = xs.length, m = (a) => (a.length ? r2(a.reduce((s, r) => s + r.delta_bps, 0) / a.length) : null);
    const h1 = m(xs.slice(0, Math.floor(n / 2))), h2 = m(xs.slice(Math.floor(n / 2))), mean = m(xs);
    const on = n >= rule.min_n && mean > 0 && h1 > 0 && h2 > 0;
    out[k] = { n, mean_bps: mean, h1, h2, win_pct: n ? Math.round(100 * xs.filter((r) => r.delta_bps > 0).length / n) : null, on,
      why: on ? `delta ${mean}bp over ${n}, both halves > 0` : n < rule.min_n ? `${n} of ${rule.min_n} twins` : `delta ${mean}bp, halves ${h1} / ${h2}` };
  }
  return out;
}

// ── hf-1 live: what dirwatch does with a scalp position near the hour ──────
// st = {apply: {R, P}, fund: {at, bp}} (null = off). -> {close, reason} | {hold: true} | null (no change)
export function hourFixAct(pos, now, st, rule = HOUR_FIX) {
  if (!pos?.exit_at || pos.fam !== 'scalp') return null;
  if (isHourCell(pos.vid)) return now >= pos.exit_at ? { close: true, reason: 'time' } : null;   // hc-1: never extended
  if (!st?.apply) return null;
  const f = fundOf(st.fund, pos.coin, now, rule.fund_max_age_s, pos.venue || 'hyperliquid');
  if (!Number.isFinite(f) || Math.abs(f) < rule.f_min) return null;
  const exitS = pos.exit_at / 1000, nowS = now / 1000;
  if (receives(pos.side, f) && st.apply.R) {
    const hourEnd = Math.ceil(exitS / 3600) * 3600;
    if (hourEnd > exitS && hourEnd - exitS <= rule.win_s && nowS >= exitS) return nowS >= hourEnd + rule.after_s ? { close: true, reason: 'time_hour' } : { hold: true };
  }
  if (!receives(pos.side, f) && st.apply.P) {
    const hourStart = Math.floor(exitS / 3600) * 3600;
    if (exitS > hourStart && exitS - hourStart <= rule.win_s && nowS >= hourStart - rule.pre_s && nowS < hourStart) return { close: true, reason: 'time_hour_pre' };
  }
  return null;
}
const r2 = (x) => Math.round(x * 100) / 100 + 0;   // + 0 turns -0 into 0
