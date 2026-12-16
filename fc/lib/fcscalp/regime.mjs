// rf-1 regime follow paper (owner 2026-12-07 "C 그리고 페이퍼를 더 많이 자주 다양하게 해봐라").
// No fixed cell wins every week: the crash week shorts that passed the 7 d check turned to -57..-508bp in a day once the
// market bounced. rf-1 follows whatever is winning now: every hour it selects the cell x side keys whose recent paper is
// strong, and takes their next paper events as its own trades. Selection at hour h reads only paper trades that CLOSED
// before h (ts_out < h), so the walk forward never sees an outcome it could not have known.
// 24 selection variants run side by side on paper (look back 6/12/24/72 h x t 1.5/2/3 x 3 day mean > 0 on/off).
// 12-07 11:50 KST walk forward (7 d, before any forward record): every follow variant lost (the owner's C rule L24 t2 d3: 732
// trades -59bp t -6.1), loser variants lost too, and fading recent winners won: fade L24 t3 d3 464 trades +50bp raw t 2.33
// with a hard stop at 3x the cell stop (6 of 8 days up). Picked out of 72 variants on one week, so the main is fixed now,
// before its forward record starts, and goes live only on that forward record: 24 h, n >= 10, mean > 0 (raw and clipped),
// then $25 at 1x, one open at a time; 3 losses in a row or a -$3 KST day pauses it for 24 h. The other 71 are research.
// Fade exits mirror the paper cell: take profit at the cell's stop distance, stop at the cell's take profit distance
// capped at fade_stop_k x the cell stop, same time exit, no trail.
import { pvKey } from './proven.mjs';

export const RF = Object.freeze({
  version: 'rf-1',
  start_at: Date.parse('2026-12-07T03:00:00Z'),   // 12:00 KST: forward paper counts from here
  clip_bps: 400,                         // stats use bps clipped to +-400 so one pump cannot make a key look good
  min_n: Object.freeze({ 6: 5, 12: 6, 24: 8, 72: 15 }),
  looks: Object.freeze([6, 12, 24, 72]),
  ts: Object.freeze([1.5, 2, 3]),
  modes: Object.freeze(['follow', 'loser', 'fade']),
  main: 'fade L24 t3 d3',
  fade_stop_k: 3,
  promote: Object.freeze({ min_n: 10, min_h: 24 }),
  live: Object.freeze({ usd: 25, lev: 1, max_open: 1, loss_run: 3, day_loss_usd: 3, pause_ms: 24 * 3600e3 }),
  walk_d: 7,
});

const sec = (x) => (Number(x) > 1e12 ? Number(x) / 1000 : Number(x));
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
const tstat = (a) => {
  if (a.length < 2) return 0;
  const m = mean(a), sd = Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1));
  return sd > 0 ? (m / sd) * Math.sqrt(a.length) : 0;
};
const r1 = (x) => Math.round(x * 10) / 10, r2 = (x) => Math.round(x * 100) / 100;
const clip = (x, c = RF.clip_bps) => Math.max(-c, Math.min(c, x));

// modes: follow = take recent winners' next trades; loser = take recent losers' next trades (cell performance reverts);
// fade = the opposite side of recent winners' next trades, priced as -gross - cost (an approximation: the mirrored exits
// are not the same stop and take profit, so fade is research only)
export const rfVariants = (R = RF) => R.modes.flatMap((mode) => R.looks.flatMap((L) => R.ts.flatMap((t) => [true, false].map((d3) => ({
  id: `${mode === 'follow' ? '' : mode + ' '}L${L} t${t}${d3 ? ' d3' : ''}`, mode, look_h: L, t, d3, min_n: R.min_n[L] ?? 8 })))));

// rows: { key, coin, ts_in, ts_out, bps } one per key x coin x entry hour, sorted by ts_out
export function fadeBps(t, k = RF.fade_stop_k) {
  const gross = Number(t.gross_bps), bps = Number(t.bps), sl = Number(t.sl_bps), mfe = Number(t.mfe_bps);
  if (!Number.isFinite(gross) || !Number.isFinite(bps)) return null;
  const cost = gross - bps;
  const stopAt = Math.min(Number.isFinite(Number(t.tp_bps)) && t.tp_bps != null ? Number(t.tp_bps) : Infinity, Number.isFinite(sl) && sl > 0 ? k * sl : Infinity);
  const g = Number.isFinite(mfe) && mfe >= stopAt ? -stopAt : -gross;   // the cell's best excursion is the fade's worst
  return g - cost;
}
// live mirror of an opened paper position p (side, sl_bps, tp_bps, exit_at)
export function fadePos(p, k = RF.fade_stop_k) {
  const stop = Math.min(p.tp_bps != null && Number.isFinite(Number(p.tp_bps)) ? Number(p.tp_bps) : Infinity, k * Number(p.sl_bps));
  return { ...p, cell: `rf ${p.cell}`, side: -p.side, tp_bps: Number(p.sl_bps), sl_bps: Math.round(stop * 100) / 100, trail_act: 0, trail_give: 0, trail_frac: 0, be_act: 0, be_bps: 0, rf: true };
}
export function rfRows(trades = []) {
  const seen = new Set(), out = [];
  for (const t of trades) {
    if (!t?.cell || !(t.side === 1 || t.side === -1)) continue;
    const ts = sec(t.ts_in), to = sec(t.ts_out), bps = Number(t.bps), gross = Number(t.gross_bps);
    if (!Number.isFinite(ts) || !Number.isFinite(to) || !Number.isFinite(bps)) continue;
    const key = pvKey(t.cell, t.side), k = `${key}|${t.coin}|${Math.floor(ts / 3600)}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ key, coin: t.coin, side: t.side, ts_in: ts, ts_out: to, bps, fade_bps: fadeBps(t) });
  }
  return out.sort((a, b) => a.ts_out - b.ts_out);
}

// per key stats at atS from rows closed in [atS - 72 h, atS): sums per look back, one pass (rows sorted by ts_out)
function lowerBound(rows, x) { let lo = 0, hi = rows.length; while (lo < hi) { const m = (lo + hi) >> 1; if (rows[m].ts_out < x) lo = m + 1; else hi = m; } return lo; }
export function rfStatsAt(rows, atS, R = RF) {
  const acc = new Map();
  for (let i = lowerBound(rows, atS - 72 * 3600); i < rows.length && rows[i].ts_out < atS; i++) {
    const r = rows[i], b = clip(r.bps, R.clip_bps);
    let a = acc.get(r.key);
    if (!a) { a = { d3: [0, 0, 0], L: Object.fromEntries(R.looks.map((L) => [L, [0, 0, 0]])) }; acc.set(r.key, a); }
    a.d3[0]++; a.d3[1] += b; a.d3[2] += b * b;
    for (const L of R.looks) if (r.ts_out >= atS - L * 3600) { const s = a.L[L]; s[0]++; s[1] += b; s[2] += b * b; }
  }
  return acc;
}
const tOf = ([n, s, q]) => { if (n < 2) return 0; const m = s / n, v = (q - n * m * m) / (n - 1); return v > 0 ? (m / Math.sqrt(v)) * Math.sqrt(n) : 0; };
export function rfPick(acc, v) {
  const sel = new Set();
  for (const [key, a] of acc) {
    const s = a.L[v.look_h];
    if (!s || s[0] < v.min_n) continue;
    if (v.mode === 'loser') { if (s[1] >= 0 || tOf(s) > -v.t || (v.d3 && !(a.d3[1] < 0))) continue; }
    else if (s[1] <= 0 || tOf(s) < v.t || (v.d3 && !(a.d3[1] > 0))) continue;
    sel.add(key);
  }
  return sel;
}
export const rfSelect = (rows, atS, v) => rfPick(rfStatsAt(rows, atS), v);

function stats(tr) {
  const b = tr.map((x) => x.bps), c = b.map((x) => clip(x)), n = b.length;
  const days = new Map();
  for (const x of tr) { const d = Math.floor((x.ts_in + 9 * 3600) / 86400); days.set(d, (days.get(d) || 0) + x.bps); }
  const dv = [...days.values()];
  return { n, mean_bps: r1(mean(b)), clip_bps: r1(mean(c)), t: r2(tstat(c)), win_pct: n ? Math.round(100 * b.filter((x) => x > 0).length / n) : 0,
    days: dv.length, days_pos: dv.filter((x) => x > 0).length };
}

// walk forward: hour by hour, select from closed rows, take the selected keys' events entered in that hour, one per
// coin x hour (the first entry). All variants in one pass: Map variant id -> meta trades.
export function rfWalkAll(rows, variants, fromS, toS) {
  const byIn = [...rows].sort((a, b) => a.ts_in - b.ts_in);
  const out = new Map(variants.map((v) => [v.id, []]));
  let i = 0;
  for (let h = Math.floor(fromS / 3600) * 3600; h < toS; h += 3600) {
    while (i < byIn.length && byIn[i].ts_in < h) i++;
    let j = i;
    const inHour = [];
    while (j < byIn.length && byIn[j].ts_in < h + 3600) inHour.push(byIn[j++]);
    if (!inHour.length) continue;
    const acc = rfStatsAt(rows, h);
    for (const v of variants) {
      const sel = rfPick(acc, v);
      if (!sel.size) continue;
      const coins = new Set(), tr = out.get(v.id);
      for (const r of inHour) {
        if (!sel.has(r.key) || coins.has(r.coin) || r.ts_out > toS) continue;
        if (v.mode === 'fade') { if (r.fade_bps == null) continue; coins.add(r.coin); tr.push({ ...r, side: -r.side, bps: r.fade_bps }); continue; }
        coins.add(r.coin);
        tr.push(r);
      }
    }
  }
  return out;
}
export const rfWalk = (rows, v, fromS, toS) => rfWalkAll(rows, [v], fromS, toS).get(v.id);

// every variant: walk over the last walk_d days, plus the forward part (ts_in >= start_at) and the last 24 h
export function rfReport(trades, now = Date.now(), R = RF) {
  const rows = rfRows(trades), nowS = now / 1000, fromS = nowS - R.walk_d * 86400, startS = R.start_at / 1000;
  const out = [];
  const all = rfWalkAll(rows, rfVariants(R), fromS, nowS);
  for (const v of rfVariants(R)) {
    const tr = all.get(v.id);
    out.push({ id: v.id, main: v.id === R.main, walk: stats(tr), fwd: stats(tr.filter((x) => x.ts_in >= startS)), d1: stats(tr.filter((x) => x.ts_in >= nowS - 86400)) });
  }
  const mainV = rfVariants(R).find((v) => v.id === R.main);
  const sel = [...rfSelect(rows, Math.floor(nowS / 3600) * 3600, mainV)];
  const m = out.find((x) => x.main);
  const P = R.promote;
  const hours = (now - R.start_at) / 3600e3;
  const promoted = hours >= P.min_h && m.fwd.n >= P.min_n && m.fwd.mean_bps > 0 && m.fwd.clip_bps > 0;
  const missing = [hours >= P.min_h ? null : `${Math.floor(hours)}/${P.min_h}h`, m.fwd.n >= P.min_n ? null : `n ${m.fwd.n}/${P.min_n}`, m.fwd.mean_bps > 0 && m.fwd.clip_bps > 0 ? null : 'mean'].filter(Boolean);
  return { version: R.version, at: now, start_at: R.start_at, main: R.main, promoted, missing, sel_keys: sel, variants: out.sort((a, b) => (b.main - a.main) || (b.walk.clip_bps - a.walk.clip_bps)) };
}

// live guard from the live ledger closes of rf sends (sends: [{ vid, coin, side, at }])
export function rfLiveState(ledger = [], sends = [], now = Date.now(), L = RF.live) {
  const kstDay = (t) => new Date(t + 9 * 3600e3).toISOString().slice(0, 10);
  const closes = [];
  for (const s of sends) {
    const c = ledger.find((r) => r?.kind === 'close' && r.mode !== 'dry' && r.vid === s.vid && r.coin === s.coin && r.side === s.side && r.at >= s.at);
    if (c) closes.push({ at: c.at, pnl: Number(c.pnl_usd) || 0 });
  }
  closes.sort((a, b) => a.at - b.at);
  let run = 0, runAt = 0;
  for (const c of closes) { if (c.pnl < 0) { run++; runAt = c.at; } else run = 0; }
  const day = closes.filter((c) => kstDay(c.at) === kstDay(now)).reduce((s, c) => s + c.pnl, 0);
  const open = sends.length - closes.length;
  let why = null;
  if (run >= L.loss_run && now - runAt < L.pause_ms) why = `${run} losses in a row, paused until ${new Date(runAt + L.pause_ms + 9 * 3600e3).toISOString().slice(5, 16)} KST`;
  else if (day <= -L.day_loss_usd) why = `day ${r2(day)} <= -$${L.day_loss_usd}`;
  return { closes: closes.length, wins: closes.filter((c) => c.pnl > 0).length, pnl_usd: r2(closes.reduce((s, c) => s + c.pnl, 0)), day_usd: r2(day), open, run, why, room: !why && open < L.max_open };
}

export function rfLine(rep, st = null) {
  if (!rep?.variants?.length) return null;
  const m = rep.variants.find((v) => v.main);
  const best = rep.variants.filter((v) => !v.main).sort((a, b) => b.walk.clip_bps - a.walk.clip_bps)[0];
  const f = (s) => `${s.n}건 ${s.mean_bps}bp`;
  const live = rep.promoted ? `실거래 켜짐${st ? ` (${st.closes}건 ${st.pnl_usd >= 0 ? '+' : '−'}$${Math.abs(st.pnl_usd).toFixed(2)}${st.why ? `, 멈춤 ${st.why}` : ''})` : ''}` : `페이퍼 (${rep.missing.join(', ')})`;
  return `흐름 역추종 ${rep.version} ${m.id}: 전진 ${f(m.fwd)} · 7일 ${f(m.walk)} · ${live} · 지금 고른 칸 ${rep.sel_keys.length} · 변형 72개 중 7일 최고 ${best.id} ${f(best.walk)}`;
}
