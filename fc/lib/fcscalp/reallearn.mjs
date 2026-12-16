// Real outcome learning (owner 2026-11-22 "포지션을 손절이나 익절할때마다 계속해서 학습 ... 반드시 적용").
// Until now the cells learned only from paper (explore picks and evolve read paper forward trades). Every real close
// (stop, take profit, trail, time, liquidation) in the live dir ledger now feeds back, deterministically:
//   1. cell x venue cooldown: REAL.pair_n closes with a mean net below 0, or REAL.stop_run stops in a row, blocks that
//      cell on that venue for REAL.pair_cool_h. Counting restarts after the cooldown (a fresh sample, not the old one).
//   2. cell cooldown: REAL.cell_n closes on all venues with a mean below 0 blocks the cell everywhere for REAL.cell_cool_h.
//   3. pick score: real closes weigh REAL.w paper events each in the explore pick average (real beats paper).
//   4. venue cooldown (rl-2, owner 2026-11-22 "이익을 더 잘낼수있도록"): REAL.venue_n closes on one venue (all cells) with a
//      mean net below 0 blocks every real scalp entry on that venue for REAL.venue_cool_h. The fees differ per venue
//      (HL about 8.6bp a round trip on $12 vs Extended 4.5bp, journal.db fills), so a venue that loses across cells is
//      a venue problem, not a cell one. Counting restarts after the cooldown.
// Rules only tighten entries; caps and sizes are unchanged. State: FCOPP_DIR/scalp/reallearn.json, each close one line
// in scalp/reallearn.jsonl (shown in the TUI).
const HOUR = 3600e3;

export const REAL = Object.freeze({
  version: 'rl-2',
  pair_n: 3, pair_cool_h: 24,
  stop_run: 2,
  cell_n: 5, cell_cool_h: 48,
  w: 5,
  venue_n: 8, venue_cool_h: 48,
  since: Date.parse('2026-11-20T00:00:00Z'),
});
const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100 + 0);
const STOPS = new Set(['cell_stop', 'stop', 'liquidation', 'adl']);

// net bp of one ledger close row (fees in): net_bps when written, else pnl / notional
export function closeBps(r) {
  if (Number.isFinite(r.net_bps)) return r.net_bps;
  const n = Number(r.size) * Number(r.entry);
  return Number.isFinite(r.pnl_usd) && n > 0 ? r2(r.pnl_usd / n * 1e4) : null;
}

// real scalp closes from the live ledger, oldest first
export function realCloses(rows, x = REAL) {
  // owner 2026-11-24 "거래가 진행될수록 고치고": since 11-22 13:19Z every live close was a measurement close (60 of 60), so
  // excluding them froze this learning for 34 hours. Measurement closes now teach the pick score and the rests too.
  // Promotion still ignores them (explore.mjs proof uses explore && !measure), and a rest still never blocks a
  // measurement entry (run.mjs tryLive, owner 2026-11-23 "막힌곳을 모두 다 뚫어라"): it only steers which cell gets picked.
  return rows.filter((r) => r.kind === 'close' && r.mode !== 'dry' && r.vid && r.venue && (r.at ?? 0) >= x.since)
    .map((r) => ({ at: r.at, cell: r.vid, venue: r.venue, reason: r.reason, bps: closeBps(r), pnl_usd: r.pnl_usd ?? null }))
    .filter((c) => c.bps != null)
    .sort((a, b) => a.at - b.at);
}

const mean = (xs) => (xs.length ? xs.reduce((s, v) => s + v, 0) / xs.length : null);

// replay every close in order: the state after the last one. Pure, so the same ledger always gives the same blocks.
export function learn(closes, now, x = REAL) {
  const pair = {}, cell = {}, venue = {}, events = [];
  for (const c of closes) {
    const pk = `${c.cell}|${c.venue}`;
    const p = (pair[pk] ||= { cell: c.cell, venue: c.venue, n: 0, sum: 0, all_n: 0, all_sum: 0, stops: 0, until: 0, cools: 0 });
    const q = (cell[c.cell] ||= { cell: c.cell, n: 0, sum: 0, all_n: 0, all_sum: 0, until: 0, cools: 0 });
    const w = (venue[c.venue] ||= { venue: c.venue, n: 0, sum: 0, all_n: 0, all_sum: 0, until: 0, cools: 0 });
    if (w.until && c.at >= w.until) { w.n = 0; w.sum = 0; w.until = 0; }
    w.n++; w.sum += c.bps; w.all_n++; w.all_sum += c.bps;
    // a cooldown that ended before this close starts a fresh count
    if (p.until && c.at >= p.until) { p.n = 0; p.sum = 0; p.stops = 0; p.until = 0; }
    if (q.until && c.at >= q.until) { q.n = 0; q.sum = 0; q.until = 0; }
    p.n++; p.sum += c.bps; p.all_n++; p.all_sum += c.bps;
    q.n++; q.sum += c.bps; q.all_n++; q.all_sum += c.bps;
    p.stops = STOPS.has(c.reason) ? p.stops + 1 : 0;
    let action = null;
    if (!p.until && p.stops >= x.stop_run) { p.until = c.at + x.pair_cool_h * HOUR; p.cools++; action = `${c.venue} 에서 이 칸 ${x.pair_cool_h}시간 쉼 (손절 ${p.stops}번 연속)`; }
    else if (!p.until && p.n >= x.pair_n && p.sum / p.n < 0) { p.until = c.at + x.pair_cool_h * HOUR; p.cools++; action = `${c.venue} 에서 이 칸 ${x.pair_cool_h}시간 쉼 (최근 ${p.n}건 평균 ${r2(p.sum / p.n)}bp)`; }
    if (!q.until && q.n >= x.cell_n && q.sum / q.n < 0) { q.until = c.at + x.cell_cool_h * HOUR; q.cools++; action = `${action ? action + ' · ' : ''}모든 거래소에서 이 칸 ${x.cell_cool_h}시간 쉼 (최근 ${q.n}건 평균 ${r2(q.sum / q.n)}bp)`; }
    if (!w.until && w.n >= x.venue_n && w.sum / w.n < 0) { w.until = c.at + x.venue_cool_h * HOUR; w.cools++; action = `${action ? action + ' · ' : ''}${c.venue} 실거래 전체 ${x.venue_cool_h}시간 쉼 (최근 ${w.n}건 평균 ${r2(w.sum / w.n)}bp)`; }
    events.push({ at: c.at, cell: c.cell, venue: c.venue, reason: c.reason, bps: c.bps, pnl_usd: c.pnl_usd,
      pair_n: p.n, pair_mean: r2(p.sum / p.n), cell_n: q.n, cell_mean: r2(q.sum / q.n), venue_n: w.n, venue_mean: r2(w.sum / w.n), action: action ?? '유지' });
  }
  const out = (o) => ({ ...o, mean_bps: o.n ? r2(o.sum / o.n) : null, all_mean_bps: o.all_n ? r2(o.all_sum / o.all_n) : null, blocked: o.until > now, sum: undefined, all_sum: undefined });
  return {
    version: x.version, at: now,
    pairs: Object.fromEntries(Object.entries(pair).map(([k, v]) => [k, out(v)])),
    cells: Object.fromEntries(Object.entries(cell).map(([k, v]) => [k, out(v)])),
    venues: Object.fromEntries(Object.entries(venue).map(([k, v]) => [k, out(v)])),
    events,
  };
}

// is this cell blocked on this venue (or everywhere) now
export function realBlocked(state, cell, venue, now) {
  if (!state) return null;
  const c = state.cells?.[cell];
  if (c && c.until > now) return `실거래 학습: 칸 쉼 ${new Date(c.until).toISOString().slice(5, 16)} 까지`;
  const w = venue ? state.venues?.[venue] : null;
  if (w && w.until > now) return `실거래 학습: ${venue} 전체 쉼 ${new Date(w.until).toISOString().slice(5, 16)} 까지 (최근 ${w.n}건 평균 ${w.mean_bps}bp)`;
  const p = venue ? state.pairs?.[`${cell}|${venue}`] : null;
  if (p && p.until > now) return `실거래 학습: ${venue} 쉼 ${new Date(p.until).toISOString().slice(5, 16)} 까지`;
  return null;
}

// explore pick average with real closes weighted x.w paper events each (all venues, all time since x.since)
export function blendAvg(paperAvg, paperN, cellState, x = REAL) {
  if (!cellState?.all_n) return paperAvg;
  const wn = cellState.all_n * x.w;
  return r2((paperAvg * paperN + cellState.all_mean_bps * wn) / (paperN + wn));
}
