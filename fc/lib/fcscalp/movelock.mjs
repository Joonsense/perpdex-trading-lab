// ml-1 big move forward lock (owner 2026-12-06 "이 매수 매도 흐름을 보고 트레이딩 학습법에 적용해라", fomo STRK 5x long replay).
// The replay: one trader longed STRK 12-03..12-06, bought the flush wick, trimmed into spikes, never shorted. One coin and a
// multi day hold, so it is a hypothesis, not a rule (11-21 lock: holds of seconds..24 h only).
// Tested on our own paper (HL, 11-20..12-06, about 241k trades, coin move over the 6 h before entry from b1m):
//   6 h move < -15 %: long  n640 +122bp win 63% day t 1.52 (10 days, 15 coins), short n569 -211bp win 30% day t -2.44
//   6 h move > +15 %: long n612 +198bp but -92bp once STRK is left out (t -2.74), short n442 -630bp (STRK heavy)
// So "keep longing the pump" did not survive leaving STRK out. "Do not short a flush, buy it" is the part that held, but
// it was picked after looking. This locks the window, the threshold and the pass rule now, so later trades judge it.
// Report only: it never opens, sizes, blocks or routes an order. A pass is a candidate gate owner approves.
//
// Counting:
//   paper rows of every venue entered at or after locked_at, coin move = close at entry minute / close win_s earlier
//   (HL 1 minute rollup), group = dn|up × long|short when |move| > th_bps
//   one event per venue × coin × side × entry hour = the mean of every cell's row in it (repeat cells are one bet)
// Pass (all of): n >= min_n, days >= min_days, mean > 0 (for the side the hypothesis expects to win), day t >= min_t,
//   mean without the best coin > 0. For an expected loser the same rule runs on -bps (a pass = it reliably loses).
export const MOVELOCK = Object.freeze({
  version: 'ml-1',
  win_s: 6 * 3600,
  th_bps: 1500,
  expect: Object.freeze({ dn_long: 'win', dn_short: 'lose', up_long: 'open', up_short: 'open' }),
  min_n: 30,
  min_days: 7,
  min_t: 2,
});

const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
const r1 = (x) => Math.round(x * 10) / 10;
const r2 = (x) => Math.round(x * 100) / 100;

// closes: Map coin -> { ts: sorted minute starts, px: Map ts -> close }. Return in bps or null when a minute is missing.
export function moveBps(closes, coin, t, win_s = MOVELOCK.win_s) {
  const c = closes.get(coin);
  if (!c) return null;
  const at = (s) => {
    let lo = 0, hi = c.ts.length - 1, k = -1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (c.ts[m] <= s) { k = m; lo = m + 1; } else hi = m - 1; }
    return k >= 0 && s - c.ts[k] <= 600 ? c.px.get(c.ts[k]) : null;
  };
  const a = at(t), b = at(t - win_s);
  return a > 0 && b > 0 ? (a / b - 1) * 1e4 : null;
}

export function groupOf(move, side, th = MOVELOCK.th_bps) {
  if (move == null || Math.abs(move) <= th) return null;
  return `${move < 0 ? 'dn' : 'up'}_${side > 0 ? 'long' : 'short'}`;
}

export function dayT(evs) {
  const d = new Map();
  for (const e of evs) { const k = Math.floor(e.ts_in / 86400); if (!d.has(k)) d.set(k, []); d.get(k).push(e.bps); }
  const m = [...d.values()].map(mean);
  if (m.length < 2) return { t: 0, days: m.length };
  const mu = mean(m), sd = Math.sqrt(m.reduce((s, x) => s + (x - mu) ** 2, 0) / (m.length - 1));
  return { t: sd > 0 ? r2((mu / sd) * Math.sqrt(m.length)) : 0, days: m.length };
}

// rows: { venue, coin, side, ts_in, bps }. Returns per group stats and a verdict against lock.expect.
export function moveReport(lock, rows, closes) {
  const from = Math.floor(lock.locked_at / 1000);
  const seen = new Map();
  for (const r of rows) {
    const ts = Number(r.ts_in), bps = Number(r.bps);
    if (!Number.isFinite(ts) || !Number.isFinite(bps) || ts < from) continue;
    const g = groupOf(moveBps(closes, r.coin, ts, lock.win_s), r.side, lock.th_bps);
    if (!g) continue;
    const k = `${g}|${r.venue}|${r.coin}|${Math.floor(ts / 3600)}`;
    const e = seen.get(k);
    if (e) { e.sum += bps; e.k += 1; e.bps = e.sum / e.k; } else seen.set(k, { g, ts_in: ts, coin: r.coin, venue: r.venue, bps, sum: bps, k: 1 });
  }
  const out = {};
  for (const g of Object.keys(lock.expect)) {
    const evs = [...seen.values()].filter((e) => e.g === g);
    const sign = lock.expect[g] === 'lose' ? -1 : 1;
    const s = evs.map((e) => ({ ...e, bps: e.bps * sign }));
    const { t, days } = dayT(s);
    const byCoin = new Map();
    for (const e of s) byCoin.set(e.coin, (byCoin.get(e.coin) || 0) + e.bps);
    const best = [...byCoin.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    const rest = s.filter((e) => e.coin !== best).map((e) => e.bps);
    const m = mean(s.map((e) => e.bps));
    let verdict = 'collecting';
    if (lock.expect[g] !== 'open' && s.length >= lock.min_n && days >= lock.min_days) {
      verdict = m > 0 && t >= lock.min_t && mean(rest) > 0 ? 'PASS' : m <= 0 ? 'FAIL' : 'collecting';
    }
    out[g] = { expect: lock.expect[g], n: s.length, days, coins: byCoin.size, mean_bps: r1(mean(evs.map((e) => e.bps))), win: s.length ? r2(evs.filter((e) => e.bps > 0).length / s.length) : null, day_t: r2(t * sign), without_best_coin: best ? { coin: best, mean_bps: r1(sign * mean(rest)) } : null, verdict };
  }
  return { version: lock.version, locked_at: new Date(lock.locked_at).toISOString(), win_h: lock.win_s / 3600, th_pct: lock.th_bps / 100, groups: out };
}
