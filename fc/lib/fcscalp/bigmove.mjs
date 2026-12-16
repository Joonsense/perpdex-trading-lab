// Big move and big win recorder (owner 2026-11-22 "큰수익을 위한 인사이트나 데이터는 계속 무조건적으로 필수로 챙기라").
// REFERENCE ONLY: the owner's lock "과거 데이터는 참고만" stands, and this never promotes a cell, never sizes, never blocks.
// It keeps, for every big move and every big win, the state of the market just before it, so the question "what did the
// minutes before a +300bp move look like" is answered from data instead of memory, and a new cell can be pre registered
// from a feature that really precedes big moves (then it still has to pass the forward paper gate like every cell).
//   move   a coin minute whose next win_m minutes reach |high or low vs the close| >= move_bps. One record per move: after a
//          move the coin is quiet for cool_m minutes (one +500bp run is one move, not 15).
//   win    a closed paper or live trade with bps >= win_bps (the VVV +398bp kind).
//   feats  the same features for both, computed from 1 minute bars up to and including the minute of the move or entry:
//          ret5 / ret60 (bp), vol60 (stdev of 1m returns, bp), volx (last 5m notional / mean 5m notional over 60m),
//          imb5 (taker buy minus sell over 5m, -1..1), big5 (prints >= $100k in 5m), spr (bp), btc15 / btc60 (bp), hour (UTC).
//   lift   over every coin minute: P(big move next win_m | feature bucket) / P(big move), with n, the up share of the big
//          moves and ret_w = the mean signed close win_m minutes later (bp, before cost: a direction lean, not an edge).
export const BIG = Object.freeze({ move_bps: 300, win_m: 15, cool_m: 60, win_bps: 150, need_m: 60 });

const r1 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10) / 10);
const r3 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 1000) / 1000);
const bp = (a, b) => (a > 0 && b > 0 ? (b / a - 1) * 1e4 : null);

// minute rows {t, c:{COIN:[o,h,l,c,spr,buy,sell,n,big]}} -> {coin: [{t,o,h,l,c,spr,buy,sell,big}]} in time order, gaps kept
export function seriesOf(rows) {
  const out = {};
  for (const r of [...rows].sort((a, b) => a.t - b.t)) {
    for (const [coin, b] of Object.entries(r.c || {})) {
      if (!b || !(b[3] > 0)) continue;
      (out[coin] ||= []).push({ t: r.t, o: b[0], h: b[1], l: b[2], c: b[3], spr: b[4], buy: b[5] || 0, sell: b[6] || 0, big: b[8] || 0 });
    }
  }
  return out;
}

// index of the last bar with t <= ts (binary search), -1 if none
export function idxAt(a, ts) {
  let lo = 0, hi = a.length - 1, k = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (a[m].t <= ts) { k = m; lo = m + 1; } else hi = m - 1; }
  return k;
}

// the bar exactly n minutes before bar i (by time, not index, so a gap is not a minute), or null
function back(a, i, n) {
  const k = idxAt(a, a[i].t - n * 60);
  return k >= 0 && a[i].t - a[k].t <= n * 60 + 30 && a[i].t - a[k].t >= n * 60 - 30 ? a[k] : null;
}

// features at bar i of series a (and BTC series btc), null when the 60 minutes before are not there
export function featsAt(a, i, btc, x = BIG) {
  const b = a[i];
  const k60 = idxAt(a, b.t - x.need_m * 60);
  if (k60 < 0 || b.t - a[k60].t < x.need_m * 60 - 30) return null;
  const win = a.slice(k60, i + 1);
  const rets = [];
  for (let j = 1; j < win.length; j++) { const v = bp(win[j - 1].c, win[j].c); if (v != null) rets.push(v); }
  const mu = rets.reduce((s, v) => s + v, 0) / (rets.length || 1);
  const vol = rets.length > 2 ? Math.sqrt(rets.reduce((s, v) => s + (v - mu) ** 2, 0) / (rets.length - 1)) : null;
  const last5 = win.filter((w) => w.t > b.t - 300);
  const n5 = (w) => w.reduce((s, y) => s + y.buy + y.sell, 0);
  const tot = n5(win), five = n5(last5);
  const meanFive = tot / Math.max(1, win.length / 5);
  const buy5 = last5.reduce((s, y) => s + y.buy, 0), sell5 = last5.reduce((s, y) => s + y.sell, 0);
  const p5 = back(a, i, 5), p60 = back(a, i, 60);
  let btc15 = null, btc60 = null;
  if (btc?.length) {
    const j = idxAt(btc, b.t);
    if (j >= 0 && b.t - btc[j].t <= 90) { btc15 = bp(back(btc, j, 15)?.c, btc[j].c); btc60 = bp(back(btc, j, 60)?.c, btc[j].c); }
  }
  return {
    ret5: r1(bp(p5?.c, b.c)), ret60: r1(bp(p60?.c, b.c)), vol60: r1(vol),
    volx: meanFive > 0 ? r3(five / meanFive) : null,
    imb5: buy5 + sell5 > 0 ? r3((buy5 - sell5) / (buy5 + sell5)) : null,
    big5: last5.reduce((s, y) => s + y.big, 0), spr: b.spr == null ? null : r1(b.spr),
    btc15: r1(btc15), btc60: r1(btc60), hour: new Date(b.t * 1000).getUTCHours(),
  };
}

// what happened in the win_m minutes after bar i: max up / max down vs the close (bp), the close win_m and 60 later
export function outcomeAt(a, i, x = BIG) {
  const b = a[i];
  const end = idxAt(a, b.t + x.win_m * 60);
  if (end <= i || a[end].t - b.t < x.win_m * 60 - 30) return null;
  let up = -Infinity, dn = Infinity, tUp = null, tDn = null;
  for (let j = i + 1; j <= end; j++) {
    const u = bp(b.c, a[j].h), d = bp(b.c, a[j].l);
    if (u > up) { up = u; tUp = a[j].t; }
    if (d < dn) { dn = d; tDn = a[j].t; }
  }
  const k60 = idxAt(a, b.t + 3600);
  return {
    up: r1(up), dn: r1(dn), ret_w: r1(bp(b.c, a[end].c)),
    ret60: k60 > i && a[k60].t - b.t >= 3600 - 30 ? r1(bp(b.c, a[k60].c)) : null,
    min_to: Math.round(((Math.abs(up) >= Math.abs(dn) ? tUp : tDn) - b.t) / 60),
  };
}

export const isBig = (o, x = BIG) => !!o && Math.max(o.up, -o.dn) >= x.move_bps;
export const dirOf = (o) => (o.up >= -o.dn ? 1 : -1);

// scan a coin series for big moves in [from, to] (bar t), one per cool_m; also feeds every scanned minute to onMinute
export function scanCoin(coin, a, btc, { from = -Infinity, to = Infinity, x = BIG, onMinute, quietUntil = -Infinity } = {}) {
  const moves = [];
  for (let i = 0; i < a.length; i++) {
    const t = a[i].t;
    if (t < from || t > to) continue;
    const o = outcomeAt(a, i, x);
    if (!o) continue;
    const f = featsAt(a, i, btc, x);
    if (!f) continue;
    const big = isBig(o, x);
    onMinute?.(f, big, big ? dirOf(o) : 0, o.ret_w);
    if (!big || t < quietUntil) continue;
    moves.push({ kind: 'move', coin, t, px: a[i].c, dir: dirOf(o), ...o, f });
    quietUntil = t + x.cool_m * 60;
  }
  return moves;
}

// big wins from closed trades (paper rows {cell, coin, side, ts_in, bps} or live closes {coin, side, at, bps, held_h, vid})
export function bigWins(trades, series, x = BIG) {
  const btc = series.BTC;
  const out = [], byKey = new Map();
  for (const tr of [...trades].sort((p, q) => (q.bps ?? 0) - (p.bps ?? 0))) {
    if (!(tr.bps >= x.win_bps)) continue;
    const a = series[tr.coin];
    const tin = tr.ts_in ?? (tr.at != null && tr.held_h != null ? Math.round(tr.at / 1000 - tr.held_h * 3600) : null);
    if (!a || tin == null) continue;
    // many paper cells take the same entry: one record per source, coin, minute and side, the cells listed
    const src = tr.ts_in != null ? 'paper' : 'live', key = `${src}|${tr.coin}|${Math.floor(tin / 60)}|${tr.side}`;
    const had = byKey.get(key);
    if (had) { had.cells.push(tr.cell ?? tr.vid ?? null); continue; }
    const i = idxAt(a, tin);
    const f = i >= 0 && tin - a[i].t <= 90 ? featsAt(a, i, btc, x) : null;
    const w = { kind: 'win', src, coin: tr.coin, t: Math.floor(tin / 60) * 60, side: tr.side, bps: r1(tr.bps), cell: tr.cell ?? tr.vid ?? null, cells: [tr.cell ?? tr.vid ?? null], why: tr.why ?? tr.reason ?? null, f };
    byKey.set(key, w); out.push(w);
  }
  return out.sort((p, q) => p.t - q.t);
}

// fixed buckets per feature (fixed, not quantiles, so two reports compare)
export const BUCKETS = Object.freeze({
  ret5: [-100, -30, 30, 100], ret60: [-300, -100, 100, 300], vol60: [5, 10, 20, 40], volx: [0.5, 1, 2, 4],
  imb5: [-0.5, -0.2, 0.2, 0.5], big5: [1, 3, 10], spr: [1, 2, 5], btc15: [-50, -15, 15, 50], btc60: [-150, -50, 50, 150],
  hour: [4, 8, 12, 16, 20],
});
export const bucketOf = (cuts, v) => { if (v == null) return null; let k = 0; while (k < cuts.length && v >= cuts[k]) k++; return k; };
export const bucketLabel = (cuts, k) => (k === 0 ? `< ${cuts[0]}` : k === cuts.length ? `>= ${cuts.at(-1)}` : `${cuts[k - 1]}..${cuts[k]}`);

// lift tally (optionally continuing a saved dump): add(f, big, dir) per coin minute; table() -> rows sorted by lift
export function makeLift(dump = null) {
  const cnt = dump ? JSON.parse(JSON.stringify(dump.cnt || {})) : {};
  let n = dump?.n || 0, nb = dump?.nb || 0;
  const sum = { ...(dump?.sum || {}) }, sn = { ...(dump?.sn || {}) };   // feature sums over every minute (the base means)
  return {
    add(f, big, dir, ret = null) {
      n++; if (big) nb++;
      for (const k of Object.keys(BUCKETS)) if (f[k] != null) { sum[k] = (sum[k] || 0) + f[k]; sn[k] = (sn[k] || 0) + 1; }
      for (const [k, cuts] of Object.entries(BUCKETS)) {
        const b = bucketOf(cuts, f[k]);
        if (b == null) continue;
        const c = ((cnt[k] ||= {})[b] ||= { n: 0, big: 0, up: 0 });
        c.n++; if (big) { c.big++; if (dir > 0) c.up++; }
        if (ret != null) { c.rs = (c.rs || 0) + ret; c.rn = (c.rn || 0) + 1; }   // the close win_m later, signed (bp)
      }
    },
    table({ minN = 200 } = {}) {
      const base = n ? nb / n : 0;
      const rows = [];
      for (const [k, by] of Object.entries(cnt)) for (const [b, c] of Object.entries(by)) {
        if (c.n < minN) continue;
        const p = c.big / c.n;
        rows.push({ feat: k, bucket: bucketLabel(BUCKETS[k], Number(b)), n: c.n, big: c.big, p_pct: r3(100 * p), lift: base ? r3(p / base) : null, up_pct: c.big ? Math.round(100 * c.up / c.big) : null, ret_w: c.rn ? r1(c.rs / c.rn) : null });
      }
      rows.sort((a, b) => (b.lift ?? 0) - (a.lift ?? 0) || b.n - a.n);
      const means = { n };
      for (const k of Object.keys(BUCKETS)) means[k] = sn[k] ? r1(sum[k] / sn[k]) : null;
      return { minutes: n, big: nb, base_pct: r3(100 * base), rows, means };
    },
    dump: () => ({ n, nb, cnt, sum, sn }),
  };
}

// one line for the daily brief: today's big moves and wins, the top lift feature (reference)
export function bigLine(st) {
  if (!st) return null;
  const top = (st.lift_top || [])[0];
  const mv = st.today?.moves ?? 0, wn = st.today?.wins ?? 0;
  const best = st.today?.best ? ` 최대 ${st.today.best.coin} ${st.today.best.dir > 0 ? '+' : '−'}${Math.round(Math.max(st.today.best.up, -st.today.best.dn))}bp` : '';
  const lf = top ? ` · 앞선 신호 1위 ${top.feat} ${top.bucket} ×${top.lift} (n ${top.n})` : '';
  return `큰 움직임 오늘 ${mv}건${best} · 큰 익절 ${wn}건 · 누적 움직임 ${st.counts?.moves ?? 0} 익절 ${st.counts?.wins ?? 0}${lf} (참고만)`;
}
