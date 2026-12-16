// es-1 entry condition scan (owner 2026-11-30 "2번 진행해": E 칸 신호를 비용 넘게 만드는 진입 조건 페이퍼 탐색).
// ek-1 took the non K cells off live: E paper earns about +1bp per trade at 3bp cost and loses at 8bp. This scan asks
// whether a subset of the E entries, picked by what was known at entry (side, BTC 1h trend, |z|, book imbalance, spread,
// range ratio, hour, signal type), clears the cost out of sample. Report only: nothing here sends or blocks an order.
// A condition that passes goes live only through a commit owner approves (thresholds), and still through sp-1.
//
// Method, built against data mining:
//   1. rows = E paper trades (not K). Gross = the cell's own paper exit, before cost.
//   2. dedupe: cells fire together on the same coin and minute, so rows are averaged per (coin, side, 5 min) key inside
//      each condition. n counts these keys, not cells.
//   3. time split: the first train_frac of the period finds, the rest tests. A condition passes only when the test part
//      alone has n >= test_n and mean gross - cost > 0, and the train part too, at every cost in costs.
//   4. every single feature value and every pair of two features is tested; the report states how many were tested.
const r2 = (x) => Math.round(x * 100) / 100;

export const ES_JUDGE = Object.freeze({ version: 'es-1', costs: [3, 8], train_frac: 0.6, train_n: 200, test_n: 100, key_s: 300 });

export const isECell = (cell) => /^scalp /.test(cell || '') && !/^scalp K /.test(cell || '');

// features known at entry. null when the paper row has no value.
export function esFeatures(t) {
  const s = t.side, f = {};
  f.side = s > 0 ? 'long' : 'short';
  f.sig = /\brev\b/.test(t.cell) ? 'rev' : /\bmom\b/.test(t.cell) ? 'mom' : 'other';
  f.trend = t.b1h == null || t.b1h === 0 ? null : s * t.b1h > 0 ? 'with' : 'counter';
  const az = Math.abs(Number(t.z));
  f.z = !Number.isFinite(az) ? null : az < 3.5 ? 'z<3.5' : az < 5 ? 'z3.5-5' : 'z>=5';
  const ia = Number.isFinite(t.imb) ? s * t.imb : null;
  f.imb = ia == null ? null : ia > 0.2 ? 'imb with' : ia < -0.2 ? 'imb against' : 'imb flat';
  f.spr = !Number.isFinite(t.spr) ? null : t.spr < 2 ? 'spr<2' : t.spr < 5 ? 'spr2-5' : 'spr>=5';
  f.vr = !Number.isFinite(t.vr) ? null : t.vr < 0.75 ? 'vr<0.75' : t.vr < 1.5 ? 'vr0.75-1.5' : 'vr>=1.5';
  const h = new Date(t.ts_in * 1000).getUTCHours();
  f.hour = `h${String(Math.floor(h / 6) * 6).padStart(2, '0')}`;
  return f;
}

// conditions: every [feature, value] and every pair of two different features
export function esConditions(rows) {
  const vals = {};
  for (const r of rows) for (const [k, v] of Object.entries(r.f)) if (v != null) (vals[k] ||= new Set()).add(v);
  const singles = Object.entries(vals).flatMap(([k, s]) => [...s].sort().map((v) => [[k, v]]));
  const out = [...singles];
  for (let i = 0; i < singles.length; i++) for (let j = i + 1; j < singles.length; j++) {
    if (singles[i][0][0] !== singles[j][0][0]) out.push([singles[i][0], singles[j][0]]);
  }
  return out;
}
export const esLabel = (cond) => cond.map(([k, v]) => (k === 'side' || k === 'sig' || k === 'trend' ? `${k}=${v}` : v)).join(' & ');

// mean gross per dedupe key, keys in [from, to)
function keyMeans(rows, J) {
  const m = new Map();
  for (const r of rows) {
    const k = `${r.coin}|${r.side}|${Math.floor(r.ts_in / J.key_s)}`;
    const a = m.get(k) || { s: 0, n: 0, ts: r.ts_in }; a.s += r.gross; a.n++; m.set(k, a);
  }
  return [...m.values()].map((a) => ({ ts: a.ts, g: a.s / a.n }));
}
const stat = (xs) => (xs.length ? { n: xs.length, mean: r2(xs.reduce((a, b) => a + b, 0) / xs.length) } : { n: 0, mean: null });

// rows: [{coin, side, ts_in, gross, f}]. Returns {split_at, tested, base, passed: [...], top: [...]}
export function esScan(rows, J = ES_JUDGE) {
  const ts = rows.map((r) => r.ts_in).sort((a, b) => a - b);
  const split = ts.length ? ts[0] + (ts.at(-1) - ts[0]) * J.train_frac : 0;
  const conds = esConditions(rows);
  const judge = (sel) => {
    const km = keyMeans(sel, J);
    const tr = stat(km.filter((x) => x.ts < split).map((x) => x.g)), te = stat(km.filter((x) => x.ts >= split).map((x) => x.g));
    const on = tr.n >= J.train_n && te.n >= J.test_n && J.costs.every((c) => tr.mean - c > 0 && te.mean - c > 0);
    return { train: tr, test: te, on };
  };
  const base = judge(rows);
  const res = conds.map((c) => ({ cond: esLabel(c), c, ...judge(rows.filter((r) => c.every(([k, v]) => r.f[k] === v))) }));
  const ok = res.filter((x) => x.train.n >= J.train_n && x.test.n >= J.test_n);
  return {
    split_at: Math.round(split), tested: conds.length, enough_n: ok.length, base,
    passed: res.filter((x) => x.on).sort((a, b) => b.test.mean - a.test.mean),
    // the best by train mean, with how they did on test: how much a train pick holds up
    top_train: ok.sort((a, b) => b.train.mean - a.train.mean).slice(0, 15),
  };
}

// forward record: a condition that passed is fixed with the time it was found, and judged again only on entries after
// that time (never seen by the scan that picked it). fwd_on = n >= test_n and mean gross - cost > 0 at every cost.
// watch: [{cond, c, found_at}] -> the same with fwd {n, mean} and fwd_on
export function esForward(rows, watch, J = ES_JUDGE) {
  return (watch || []).map((w) => {
    const sel = rows.filter((r) => r.ts_in > w.found_at && w.c.every(([k, v]) => r.f[k] === v));
    const fwd = stat(keyMeans(sel, J).map((x) => x.g));
    return { ...w, fwd, fwd_on: fwd.n >= J.test_n && J.costs.every((c) => fwd.mean - c > 0) };
  });
}
// adds the newly passed conditions to the watch list (found_at = now), keeps the old ones as they are
export function esWatch(prev, passed, nowS) {
  const have = new Set((prev || []).map((w) => w.cond));
  return [...(prev || []).map(({ cond, c, found_at }) => ({ cond, c, found_at })),
    ...passed.filter((x) => !have.has(x.cond)).map((x) => ({ cond: x.cond, c: x.c, found_at: Math.round(nowS) }))];
}
