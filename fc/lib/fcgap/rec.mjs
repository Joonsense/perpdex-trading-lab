// Real-fill price gap recorder, pure logic (owner 2026-11-20 "그 묶음 실제 체결가로 다시 재봐 ... 인사이트를 계속해서 획득").
// The discover bucket price_gap|clean|ge10|venue=extended>lighter was found on hourly snapshot mids. The hourly simultaneous
// replay (live_bbo, 2026-11-19~20) gave n 6, mean -12.2bp. This keeps measuring it on live books every 10 s:
//   entry  = same detector rule as lib/fcopp/detect.mjs (gap = (B bid - A ask)/mid, cost = 2*(takerA+takerB) + half spreads,
//            enter when gap - cost >= excess_bp and gap < suspect_bp), but priced at $notional VWAP of the real book;
//   delay  = a signal at sample t fills at sample t+1 prices (10 s later, covers Lighter's 300 ms taker delay with margin);
//   exit   = close executable (B ask <= A bid at VWAP) or max hold, again filled one sample later;
//   pnl    = price move at VWAP - round trip taker fees + hourly funding (short f1h - long f1h, from live_bbo when present).
// Deterministic, no orders, no keys.
export const GAPREC = Object.freeze({
  version: 'gaprec-1',
  notional_usd: 100,
  excess_bp: 10,      // bucket ge10
  suspect_bp: 300,    // RULES.pg_suspect_bps
  max_hold_h: 24,     // RULES.pg_max_hold_h
  sample_ms: 10_000,
  stale_ms: 60_000,   // a side with no message for this long is not priced (connection health, not book age)
});

// Quick take profit variants (owner 2026-11-20 "빠르게 이익을 취하고 나오는것 ... 순차적으로 거래를 해서 기회를 계속").
// Each runs its own state next to the baseline, so an early exit frees the coin and the next signal can enter again:
// many small sequential trades are measured, not a shadow of the one baseline position. tp_bps = exit as soon as the
// executable net (VWAP close - round trip fees + funding so far) reaches it; max_hold_h caps the wait.
export const VARIANTS = Object.freeze({
  tp2_4h: { tp_bps: 2, max_hold_h: 4 },
  tp5_24h: { tp_bps: 5, max_hold_h: 24 },
  close_1h: { max_hold_h: 1 },
  tp2_1h: { tp_bps: 2, max_hold_h: 1 },
});
export const variantLim = (name) => ({ ...GAPREC, ...VARIANTS[name], version: `${GAPREC.version}:${name}` });

const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);

// levels best first: [{px, sz}] ; VWAP for usd notional or null when the book is thinner than that
export function vwap(levels, usd) {
  let need = usd, qty = 0, spent = 0;
  for (const { px, sz } of levels || []) {
    if (!(px > 0) || !(sz > 0)) continue;
    const take = Math.min(sz * px, need);
    spent += take; qty += take / px; need -= take;
    if (need <= 1e-9) return spent / qty;
  }
  return null;
}

// one venue book -> priced quote: touch, VWAP for both sides, spread in bp
export function quote(book, usd = GAPREC.notional_usd) {
  if (!book?.bids?.length || !book?.asks?.length) return null;
  const bid = book.bids[0].px, ask = book.asks[0].px;
  if (!(bid > 0) || !(ask > 0) || bid >= ask) return null;
  return { bid, ask, vbid: vwap(book.bids, usd), vask: vwap(book.asks, usd), spr: ((ask - bid) / ((ask + bid) / 2)) * 1e4 };
}

// long A at A ask, short B at B bid; returns the detector view at touch plus fillable VWAP prices
export function gapOf(a, b, feeA, feeB, lim = GAPREC) {
  if (!a || !b) return null;
  const mid = (a.bid + a.ask + b.bid + b.ask) / 4;
  const gap = ((b.bid - a.ask) / mid) * 1e4;
  const cost = 2 * (feeA + feeB) + (a.spr + b.spr) / 2;
  return { gap, cost, excess: gap - cost, signal: gap - cost >= lim.excess_bp && gap < lim.suspect_bp, fillable: a.vask != null && b.vbid != null };
}

// close is executable when buying B back at VWAP costs no more than selling A at VWAP
export const closable = (a, b) => a?.vbid != null && b?.vask != null && b.vask <= a.vbid;

export const markBps = (p, a, b) => ((a.vbid / p.e.a - 1) - (b.vask / p.e.b - 1)) * 1e4;

// one sample step. state = {open: {key: pos}, pending: {key: {kind, at}}, counts}. books: {key: {a, b, feeA, feeB, cat}}
// returns closed trades. A key is `${coin}:${A}>${B}`.
export function step(state, books, T, lim = GAPREC) {
  const out = [];
  state.open ??= {}; state.pending ??= {}; state.counts ??= { samples: 0, signals: 0, thin: 0, entries: 0, missed: 0 };
  state.counts.samples++;
  // 1) fill what was decided one sample ago
  for (const [key, pd] of Object.entries(state.pending)) {
    const x = books[key];
    delete state.pending[key];
    if (pd.kind === 'enter') {
      if (!x?.a || !x?.b || x.a.vask == null || x.b.vbid == null) { state.counts.missed++; continue; }
      state.open[key] = { key, c: key.split(':')[0], cat: x.cat ?? null, signal_T: pd.at, entry_T: T, e: { a: x.a.vask, b: x.b.vbid },
        sig: pd.sig, fee: 2 * (x.feeA + x.feeB), funding_bps: 0, funding_h: 0 };
      state.counts.entries++;
    } else if (pd.kind === 'exit') {
      const p = state.open[key];
      if (!p) continue;
      if (!x?.a || !x?.b || x.a.vbid == null || x.b.vask == null) { state.pending[key] = { ...pd }; continue; } // try again next sample
      const mark = markBps(p, x.a, x.b);
      out.push({ v: lim.version, key, c: p.c, cat: p.cat, dir: key.split(':')[1], signal_T: p.signal_T, entry_T: p.entry_T, exit_T: T,
        held_h: r2((T - p.entry_T) / 3_600_000), sig_gap: r2(p.sig.gap), sig_excess: r2(p.sig.excess), mark_bps: r2(mark),
        fee_bps: r2(p.fee), funding_bps: r2(p.funding_bps), pnl_bps: r2(mark - p.fee + p.funding_bps), reason: pd.reason });
      delete state.open[key];
    }
  }
  // 2) decide on this sample's books
  for (const [key, x] of Object.entries(books)) {
    if (state.pending[key]) continue;
    const p = state.open[key];
    if (p) {
      if ((T - p.entry_T) / 3_600_000 >= lim.max_hold_h) state.pending[key] = { kind: 'exit', at: T, reason: 'max_hold' };
      else if (closable(x.a, x.b)) state.pending[key] = { kind: 'exit', at: T, reason: 'gap_closed' };
      else if (lim.tp_bps != null && x.a?.vbid != null && x.b?.vask != null && markBps(p, x.a, x.b) - p.fee + p.funding_bps >= lim.tp_bps) state.pending[key] = { kind: 'exit', at: T, reason: 'take_profit' };
      continue;
    }
    const g = gapOf(x.a, x.b, x.feeA, x.feeB, lim);
    if (!g?.signal) continue;
    state.counts.signals++;
    if (!g.fillable) { state.counts.thin++; continue; }
    state.pending[key] = { kind: 'enter', at: T, sig: { gap: g.gap, excess: g.excess, cost: g.cost } };
  }
  return out;
}

// hourly funding accrual for open positions: rows = live_bbo rows [venue, coin, bid, ask, mark, funding, age]
export function accrueFunding(state, rows, hourT) {
  const f = new Map();
  for (const r of rows || []) if (Number.isFinite(r[5])) f.set(`${r[0]}:${r[1]}`, r[5]);
  for (const p of Object.values(state.open || {})) {
    if (p.last_fund_T === hourT || hourT <= p.entry_T) continue;
    const [A, B] = p.key.split(':')[1].split('>');
    const fa = f.get(`${A}:${p.c}`), fb = f.get(`${B}:${p.c}`);
    if (fa == null || fb == null) continue;
    p.funding_bps += (fb - fa) * 1e4; p.funding_h++; p.last_fund_T = hourT;
  }
}

const med = (xs) => { const s = [...xs].sort((a, b) => a - b), n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : null; };
export function summarize(trades, by = (t) => t.dir) {
  const g = new Map();
  for (const t of trades) { const k = by(t); (g.get(k) ?? g.set(k, []).get(k)).push(t); }
  return [...g].map(([k, ts]) => {
    const p = ts.map((t) => t.pnl_bps);
    return { k, n: ts.length, mean: r2(p.reduce((s, x) => s + x, 0) / ts.length), median: r2(med(p)), win: r2((100 * p.filter((x) => x > 0).length) / ts.length),
      worst: r2(Math.min(...p)), best: r2(Math.max(...p)), held_h: r2(med(ts.map((t) => t.held_h))), closed_pct: r2((100 * ts.filter((t) => t.reason === 'gap_closed' || t.reason === 'take_profit').length) / ts.length),
      usd: r2(p.reduce((s, x) => s + x, 0) / 1e4 * GAPREC.notional_usd) };
  }).sort((a, b) => b.n - a.n || String(a.k).localeCompare(String(b.k)));
}
