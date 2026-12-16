// vg-1 volatility gate (owner 2026-11-29 "A 랑 C 둘 다 진행 ... 이익창출은 반드시 필요"). On 11-29 (Sunday) the BTC 2 h range
// fell to 16..47bp, time exits rose to 54% of closes, their move to 48bp (69 before) and the 13.8bp round trip turned small
// wins into losses. Rule, fixed before any forward result:
//   range  = BTC (HL 1 minute rollup) high minus low over the last 2 h, in bp of the low
//   ref    = median of that 2 h range, sampled every minute over the last 7 days (at least 1 day of rows)
//   ratio  = range / ref. ratio < min_ratio = NEW live entries pause. Paper, maker paper, open live positions and their
//            exits are untouched, so the paper keeps measuring what the pause skipped (every paper entry carries vr).
// min_ratio 0.75, not the 0.5 first proposed: 169 real trips 11-22..11-29 (journal.db real_trips, ratio at open):
//   < 0.5  18 trips -$3.31 -29.7bp | 0.5..0.75 34 trips -$5.81 -27.8bp | 0.75..1 43 trips -$2.29 +3.2bp | >= 1 74 +$4.25 +16.3bp
//   Split at 11-24 04:10 UTC: early half the < 0.75 trips were flat (13, +$0.23),
//   late half they lost (39, -$9.35); 0.5 would have cut 14 of them (-$3.25). The threshold was read off these trips, so
//   it is a fit to 8 days, kept reversible in this one constant and re-judged on the vr split of forward paper.
// No reference yet (fresh start, data hole) = no pause: the gate only removes entries, it never invents them.
export const VOL_GATE = Object.freeze({ on: true, version: 'vg-1', coin: 'BTC', win_s: 7200, ref_s: 7 * 86400, min_ref_n: 1440, min_ratio: 0.75 });

const r2 = (x) => Math.round(x * 100) / 100;
const median = (xs) => { const a = [...xs].sort((x, y) => x - y), m = a.length >> 1; return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; };

// rows {t, h, l} one per minute, ascending. -> 2 h range in bp at each row (null until the window holds 2 h of rows)
export function ranges(rows, winS = VOL_GATE.win_s) {
  const out = [];
  const hi = [], lo = [];   // monotonic deques of indices
  let start = 0;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    while (hi.length && rows[hi.at(-1)].h <= r.h) hi.pop(); hi.push(i);
    while (lo.length && rows[lo.at(-1)].l >= r.l) lo.pop(); lo.push(i);
    while (rows[start].t <= r.t - winS) start++;
    while (hi[0] < start) hi.shift();
    while (lo[0] < start) lo.shift();
    const full = r.t - rows[0].t >= winS - 60;
    const l = rows[lo[0]].l;
    out.push({ t: r.t, bps: full && l > 0 ? (rows[hi[0]].h - l) / l * 1e4 : null });
  }
  return out;
}

// pure verdict at nowS from minute rows -> {range_bps, ref_bps, ratio, n_ref, pause, why}
export function volGate(rows, nowS, G = VOL_GATE) {
  const rs = ranges(rows.filter((r) => r.t > nowS - G.ref_s - G.win_s && r.t <= nowS), G.win_s);
  const last = rs.at(-1);
  const ref = rs.filter((x) => x.bps != null && x.t > nowS - G.ref_s).map((x) => x.bps);
  const base = { version: G.version, min_ratio: G.min_ratio, n_ref: ref.length };
  if (!G.on) return { ...base, pause: false, why: 'off' };
  if (!last || last.bps == null || nowS - last.t > 300) return { ...base, range_bps: null, pause: false, why: 'no recent 2h range' };
  if (ref.length < G.min_ref_n) return { ...base, range_bps: r2(last.bps), pause: false, why: `reference ${ref.length} < ${G.min_ref_n} minutes` };
  const refBps = median(ref), ratio = refBps > 0 ? last.bps / refBps : null;
  const pause = ratio != null && ratio < G.min_ratio;
  return { ...base, range_bps: r2(last.bps), ref_bps: r2(refBps), ratio: ratio == null ? null : r2(ratio), pause,
    why: pause ? `BTC 2h range ${r2(last.bps)}bp = ${Math.round(ratio * 100)}% of 7d median ${r2(refBps)}bp < ${G.min_ratio * 100}%` : null };
}

// rolling holder for run.mjs: minute rows of one coin, trimmed to ref + window, verdict cached per minute
export function makeVolGate(G = VOL_GATE) {
  let rows = [], at = -1, last = null;
  function push(t, h, l) {
    if (!(h > 0) || !(l > 0)) return;
    if (rows.length && t <= rows.at(-1).t) return;
    rows.push({ t, h, l });
    const cut = t - G.ref_s - G.win_s;
    if (rows[0].t < cut) rows = rows.filter((r) => r.t >= cut);
  }
  function state(nowS) {
    const m = Math.floor(nowS / 60);
    if (m !== at || !last) { at = m; last = volGate(rows, nowS, G); }
    return last;
  }
  return { push, state, size: () => rows.length };
}
