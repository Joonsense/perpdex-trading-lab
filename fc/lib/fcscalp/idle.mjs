// Idle capital: how much of each venue's balance was actually tied up as margin by live fcscalp trades.
// Pure functions over dir_trades.jsonl rows (mode live, kind open/close) and the current venue balances.
// Read only: nothing here changes sizing or rules. CLI: scripts/fcscalp/idle.mjs

const HOUR = 3600e3;
const KST = 9 * HOUR;

// Pair each live open with its close (same venue, coin, side, first open first). Still open trades end at `now`.
export function liveIntervals(rows, now) {
  const open = new Map();
  const out = [];
  for (const r of [...rows].filter((r) => r && r.mode === 'live').sort((a, b) => a.at - b.at)) {
    const k = `${r.venue}|${r.coin}|${r.side}`;
    if (r.kind === 'open') {
      const lev = Math.max(1, Number(r.lev_pick) || 1);
      const margin = Number(r.margin_usd) || (Number(r.usd) || 0) / lev;
      const notional = Number(r.usd) || (Number(r.size) || 0) * (Number(r.px) || 0);
      open.set(k, { venue: r.venue, start: r.at, margin, notional });
    } else if (r.kind === 'close' && open.has(k)) {
      const o = open.get(k);
      open.delete(k);
      out.push({ ...o, end: r.at, pnl: Number(r.pnl_usd) || 0 });
    }
  }
  for (const o of open.values()) out.push({ ...o, end: now, pnl: 0, open: true });
  return out;
}

// Per venue over [now - days, now]: share of time with any position, average margin locked, margin / balance.
export function idleByVenue(intervals, balances, { now, days }) {
  const t0 = now - days * 24 * HOUR;
  const span = now - t0;
  const venues = [...new Set([...intervals.map((i) => i.venue), ...Object.keys(balances)])].sort();
  return venues.map((venue) => {
    const iv = intervals.filter((i) => i.venue === venue && i.end > t0 && i.start < now);
    const segs = iv.map((i) => [Math.max(i.start, t0), Math.min(i.end, now)]).sort((a, b) => a[0] - b[0]);
    let busy = 0;
    let cur = null;
    for (const [a, b] of segs) {
      if (cur && a <= cur[1]) cur[1] = Math.max(cur[1], b);
      else { if (cur) busy += cur[1] - cur[0]; cur = [a, b]; }
    }
    if (cur) busy += cur[1] - cur[0];
    let mt = 0; let nt = 0; let pnl = 0;
    for (const i of iv) {
      const d = Math.min(i.end, now) - Math.max(i.start, t0);
      mt += i.margin * d; nt += i.notional * d; pnl += i.pnl;
    }
    const eq = Number(balances[venue]) || 0;
    const margin = mt / span;
    return {
      venue, equity: eq, trades: iv.length, busy_pct: (busy / span) * 100, margin_usd: margin,
      margin_pct: eq > 0 ? (margin / eq) * 100 : null, notional_usd: nt / span, pnl_usd: pnl,
      idle_usd: Math.max(0, eq - margin),
    };
  });
}

// Average margin locked by KST hour of day (0..23) per venue, over the window. Each hour slot counts days in window.
export function marginByKstHour(intervals, { now, days }) {
  const t0 = now - days * 24 * HOUR;
  const acc = {};
  for (const i of intervals) {
    let a = Math.max(i.start, t0);
    const b = Math.min(i.end, now);
    while (a < b) {
      const next = Math.min(b, Math.floor((a + KST) / HOUR) * HOUR + HOUR - KST);
      const h = new Date(a + KST).getUTCHours();
      (acc[i.venue] ||= new Array(24).fill(0))[h] += i.margin * (next - a);
      a = next;
    }
  }
  const out = {};
  for (const [v, arr] of Object.entries(acc)) out[v] = arr.map((x) => x / (days * HOUR));
  return out;
}
