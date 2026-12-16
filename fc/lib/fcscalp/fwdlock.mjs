// fl-1 crash short forward lock (owner 2026-12-05 "B로 진행해").
// On 2026-12-05 BTC fell 24.5 % in 7 days and two short cells looked strong inside that regime (dn-hi) on 8~10 events.
// That is not proof. This locks the two cells and the pass rule BEFORE the next crash, so the next dn-hi stretch is
// judged out of sample. Report only: it never opens, sizes or routes an order. A pass makes the cell a candidate that
// owner approves; the live gate (fp-2 short min_n 120, t 3) is not lowered by this.
//
// Counting:
//   only paper trades of a locked cell, entered at or after locked_at, with rgk in the locked regimes
//   one event per cell × coin × entry hour (repeat signals on the same coin in the same hour are one bet). Coins that
//   dump together in one crash are still correlated, so independent crashes are counted separately as episodes
//   episode = run of counted trades with no gap longer than episode_gap_h
//   the crash running at lock time is the one the cells were picked on: post lock events that continue it (no gap longer
//   than episode_gap_h back to the last in-sample event) are excluded and shown as skipped_running
// Pass (all of): n >= min_n, episodes >= min_episodes, mean > 0, t >= min_t, mean without the best 3 > 0,
//   every episode with >= min_episode_n events has mean > 0
// Fail: n >= min_n and mean <= 0. Otherwise collecting.

export const FWDLOCK = Object.freeze({
  version: 'fl-1',
  cells: Object.freeze(['scalp E rev L6 z3 X4h none short', 'scalp E rev L6 z3 X4h none short hold']),
  regimes: Object.freeze(['dn-hi']),
  min_n: 30,
  min_t: 2,
  min_episodes: 2,
  min_episode_n: 5,
  episode_gap_h: 48,
});

const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
const tstat = (a) => {
  if (a.length < 2) return 0;
  const m = mean(a);
  const sd = Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1));
  return sd > 0 ? (m / sd) * Math.sqrt(a.length) : 0;
};
const r1 = (x) => Math.round(x * 10) / 10;

// trades: paper trade rows of trades-YYYY-MM.jsonl. Returns events per cell, deduped, sorted by ts_in.
export function eventsOf(trades, { cell, regimes = FWDLOCK.regimes, from_s = 0, to_s = Infinity } = {}) {
  const seen = new Map();
  for (const t of trades) {
    if (t?.cell !== cell || !regimes.includes(t.rgk)) continue;
    const ts = Number(t.ts_in), bps = Number(t.bps);
    if (!Number.isFinite(ts) || !Number.isFinite(bps) || ts < from_s || ts >= to_s) continue;
    const k = `${t.coin}|${Math.floor(ts / 3600)}`;
    if (!seen.has(k)) seen.set(k, { ts_in: ts, coin: t.coin, bps, why: t.why ?? null });
  }
  return [...seen.values()].sort((a, b) => a.ts_in - b.ts_in);
}

export function episodesOf(events, gapH = FWDLOCK.episode_gap_h) {
  const eps = [];
  for (const e of events) {
    const last = eps[eps.length - 1];
    if (last && e.ts_in - last.end_s <= gapH * 3600) { last.bps.push(e.bps); last.end_s = e.ts_in; }
    else eps.push({ start_s: e.ts_in, end_s: e.ts_in, bps: [e.bps] });
  }
  return eps.map((p) => ({ start: new Date(p.start_s * 1000).toISOString().slice(0, 13), end: new Date(p.end_s * 1000).toISOString().slice(0, 13), n: p.bps.length, mean_bps: r1(mean(p.bps)) }));
}

export function judge(events, rule = FWDLOCK) {
  const b = events.map((e) => e.bps);
  const n = b.length, m = mean(b), t = tstat(b);
  const exTop = n > 3 ? mean([...b].sort((x, y) => x - y).slice(0, n - 3)) : null;
  const eps = episodesOf(events, rule.episode_gap_h);
  const big = eps.filter((e) => e.n >= rule.min_episode_n);
  const checks = {
    n: n >= rule.min_n,
    episodes: big.length >= rule.min_episodes,
    mean: m > 0,
    t: t >= rule.min_t,
    ex_top3: exTop != null && exTop > 0,
    each_episode: big.length > 0 && big.every((e) => e.mean_bps > 0),
  };
  let verdict = 'collecting';
  if (Object.values(checks).every(Boolean)) verdict = 'pass';
  else if (n >= rule.min_n && m <= 0) verdict = 'fail';
  const missing = Object.entries(checks).filter(([, ok]) => !ok).map(([k]) => k);
  return { n, mean_bps: r1(m), t: Math.round(t * 100) / 100, ex_top3_bps: exTop == null ? null : r1(exTop), episodes: eps, checks, missing, verdict };
}

// lock: { version, locked_at (ms), cells, regimes, rule }. trades: all paper trade rows.
export function fwdReport(lock, trades, now = Date.now()) {
  const from_s = Math.floor(Number(lock.locked_at) / 1000);
  const rule = { ...FWDLOCK, ...(lock.rule || {}) };
  const cells = {};
  for (const cell of lock.cells) {
    const pre = eventsOf(trades, { cell, regimes: lock.regimes, to_s: from_s });
    const post = eventsOf(trades, { cell, regimes: lock.regimes, from_s });
    let prev = pre.length ? pre[pre.length - 1].ts_in : -Infinity, skip = 0;
    while (skip < post.length && post[skip].ts_in - prev <= rule.episode_gap_h * 3600) { prev = post[skip].ts_in; skip++; }
    const fwd = judge(post.slice(skip), rule);
    const before = judge(pre, rule); // in sample, never counted
    cells[cell] = { forward: { ...fwd, skipped_running: skip }, in_sample: { n: before.n, mean_bps: before.mean_bps, t: before.t, episodes: before.episodes.length } };
  }
  return { at: now, version: lock.version, locked_at: lock.locked_at, regimes: lock.regimes, cells };
}
