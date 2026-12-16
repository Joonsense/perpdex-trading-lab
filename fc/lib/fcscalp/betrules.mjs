// br-1 bet guard rules, paper forward lock (owner 2026-12-06 "A로 진행해").
// Why: 12-05 live bet -$29.87 on 25 closes, 13 wins. Not the direction: 7 shorts were opened one after another in a single
// 16:57-18:01 rebound and all hit the stop (-$59 after a +$27 run), and long stops ran at about 5x the pot in notional.
// The bet route is off (BET.on false). These three rules are judged on the K paper before any live use:
//   R1 side pause  two losing closes on the same side within pause_win_s -> no new entry on that side for pause_s
//   R2 side cap    at most side_max_open open positions per side (one per coin as before)
//   R3 equal size  every entry the same notional = size_x x pot, longs and shorts alike (usd = bps x notional)
// Baseline = the same K rows with the old book: max_open 3, one per coin, no R1 / R2.
// Pass (guarded book, after locked_at): n >= min_n, days >= min_days, mean bps > 0, day t >= min_t, no worse than the baseline in usd.
// Report only: no order, no HL call. A pass is a candidate owner approves before the bet goes live again.
export const BETRULES = Object.freeze({
  version: 'br-1',
  pattern: /^scalp K (mom|rev) L\d+ z[\d.]+ X(30m|2h|4h) (long|short)$/,
  pause_win_s: 3600, pause_losses: 2, pause_s: 3600,
  side_max_open: 1,
  base_max_open: 3,
  pot_usd: 120, size_x: 2,
  min_n: 30, min_days: 7, min_t: 2,
});

const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
const r1 = (x) => Math.round(x * 10) / 10;
const r2 = (x) => Math.round(x * 100) / 100;

// rows -> K events sorted by entry, one per coin x side x minute (the same signal from several cells is one bet)
export function kEvents(rows, cfg = BETRULES) {
  const seen = new Map();
  for (const r of rows) {
    if (!r || !cfg.pattern.test(r.cell || '') || !Number.isFinite(Number(r.bps)) || !(r.ts_out > r.ts_in)) continue;
    const k = `${r.coin}|${r.side}|${Math.floor(r.ts_in / 60)}`;
    if (!seen.has(k)) seen.set(k, { coin: r.coin, side: r.side, ts_in: r.ts_in, ts_out: r.ts_out, bps: Number(r.bps), cell: r.cell, guard_kind: r.guard_kind ?? null });
  }
  return [...seen.values()].sort((a, b) => a.ts_in - b.ts_in);
}

// walk the events through a book; guarded = R1 + R2, else the old book (max_open, one per coin)
export function book(evs, guarded, cfg = BETRULES) {
  const open = [], closed = [], taken = [];
  const pauseUntil = { 1: 0, '-1': 0 };
  for (const e of evs) {
    const t = e.ts_in;
    for (let i = open.length - 1; i >= 0; i--) if (open[i].ts_out <= t) closed.push(...open.splice(i, 1));
    if (guarded) {
      for (const s of [1, -1]) {
        const losses = closed.filter((c) => c.side === s && c.bps < 0 && c.ts_out > t - cfg.pause_win_s).sort((a, b) => a.ts_out - b.ts_out);
        if (losses.length >= cfg.pause_losses) pauseUntil[s] = Math.max(pauseUntil[s], losses[losses.length - 1].ts_out + cfg.pause_s);
      }
      if (pauseUntil[e.side] > t) continue;
      if (open.filter((o) => o.side === e.side).length >= cfg.side_max_open) continue;
    } else if (open.length >= cfg.base_max_open) continue;
    if (open.some((o) => o.coin === e.coin)) continue;
    open.push(e); taken.push(e);
  }
  return taken;
}

function dayT(evs) {
  const d = new Map();
  for (const e of evs) { const k = Math.floor(e.ts_in / 86400); if (!d.has(k)) d.set(k, []); d.get(k).push(e.bps); }
  const m = [...d.values()].map(mean);
  if (m.length < 2) return { t: 0, days: m.length };
  const mu = mean(m), sd = Math.sqrt(m.reduce((s, x) => s + (x - mu) ** 2, 0) / (m.length - 1));
  return { t: sd > 0 ? r2((mu / sd) * Math.sqrt(m.length)) : 0, days: m.length };
}

function stats(evs, cfg) {
  const notional = cfg.pot_usd * cfg.size_x;
  const { t, days } = dayT(evs);
  const side = (s) => { const x = evs.filter((e) => e.side === s); return { n: x.length, mean_bps: r1(mean(x.map((e) => e.bps))), usd: r2(x.reduce((a, e) => a + e.bps / 1e4 * notional, 0)) }; };
  return { n: evs.length, days, mean_bps: r1(mean(evs.map((e) => e.bps))), win: evs.length ? r2(evs.filter((e) => e.bps > 0).length / evs.length) : null,
    day_t: t, usd: r2(evs.reduce((a, e) => a + e.bps / 1e4 * notional, 0)), long: side(1), short: side(-1) };
}

export function rulesReport(lock, rows) {
  const from = Math.floor(lock.locked_at / 1000);
  const evs = kEvents(rows, lock).filter((e) => e.ts_in >= from);
  const g = stats(book(evs, true, lock), lock), b = stats(book(evs, false, lock), lock);
  let verdict = 'collecting';
  if (g.n >= lock.min_n && g.days >= lock.min_days) verdict = g.mean_bps > 0 && g.day_t >= lock.min_t && g.usd >= b.usd ? 'PASS' : g.mean_bps <= 0 ? 'FAIL' : 'collecting';
  return { version: lock.version, locked_at: new Date(lock.locked_at).toISOString(), notional_usd: lock.pot_usd * lock.size_x, events: evs.length, guarded: g, baseline: b, verdict };
}
