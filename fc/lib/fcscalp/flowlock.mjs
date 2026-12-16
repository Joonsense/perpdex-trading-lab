// fo-1 flow forward lock (owner 2026-12-06 "ㄱㄱ A로 가고 ... 새전략을 찾고 ... 이익낼수있는것이면 무엇이든 좋다").
// Paper only grid on hourly market rows we already store (venue_market_hourly, ext_market_hourly binance): funding level,
// open interest change, mark vs index premium, mark vs Binance gap. No new collection, no HL call, no order.
//
// Why: 2026-12-06 scans showed price only signals (1 m bars, 6 families, 20 variants, and 257k paper rows split by
// imbalance, spread, vr, regime) lose about the taker round trip, so entries carry no information. These four use data
// the scalp engine never read. In sample (HL 60 days, minus the same hour basket of all coins): funding top 5 % short 24 h
// +37bp (day t 2.21) and OI up + price up fade 8 h +16.6bp (day t 2.81), but neither held on Lighter or Bybit. So the grid
// below is fixed now and judged only on hours after locked_at.
//
// Counting:
//   every hour t, per venue, coins with oi_usd >= min_oi_usd. Signals:
//     F1 top|bot  funding_1h in the top|bottom fund_pct of that venue's coins (crowded long|short)
//     O1 OIup|OIdn _Pup|Pdn  OI change over oi_win_h >= oi_pct % and price change >= px_bp
//     P1 hi|lo    mark / index premium beyond prem_bp
//     P2 hi|lo    mark / Binance mark beyond gap_bp
//   each signal is paper traded both ways: follow (with the crowd or move) and fade (against it), for every hold in holds.
//   bps = side x price move - side x funding paid over the hold - 2 x venue taker - spread_bps at entry.
//   ex  = bps - side x the same hour equal weight move of that venue's coins (strips the market drift).
//   one position per venue x cell x coin: a new signal while one is open is skipped (like a real book).
// Pass, per signal x way x hold pooled over venues (64 cells, so min_t is 3): n >= min_n, days >= min_days, mean bps > 0,
//   mean ex > 0, day t of ex >= min_t, mean ex without the best coin > 0, ex > 0 on at least min_venues venues.
// Report only. A pass is a candidate owner approves before any live use.
export const FLOWLOCK = Object.freeze({
  version: 'fo-1',
  venues: Object.freeze(['hyperliquid', 'lighter', 'extended', 'pacifica', 'bybit']),
  holds: Object.freeze([1, 4, 8, 24]),
  min_oi_usd: 1e6,
  fund_pct: 0.05,
  oi_win_h: 4, oi_pct: 10, px_bp: 100,
  prem_bp: 15,
  gap_bp: 20,
  min_basket: 20, // coins needed for a funding rank (OI floor) and for the basket (no floor)
  min_n: 30, min_days: 7, min_t: 3, min_venues: 2,
});

const H = 3600;
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
const r1 = (x) => Math.round(x * 10) / 10;
const r2 = (x) => Math.round(x * 100) / 100;

// rows: { venue, c, t (hour start, s), m, i, f, oi, s }. Returns Map venue -> Map coin -> Map t -> row (last row wins).
export function buildSeries(rows) {
  const out = new Map();
  for (const r of rows) {
    const t = Number(r.t);
    if (!Number.isFinite(t)) continue;
    if (!out.has(r.venue)) out.set(r.venue, new Map());
    const v = out.get(r.venue);
    if (!v.has(r.c)) v.set(r.c, new Map());
    v.get(r.c).set(t, r);
  }
  return out;
}

// signals of one venue at hour t: [{ sig, coin, dir }], dir = the crowd or move direction (+1 long side, -1 short side)
export function signalsAt(series, venue, t, cfg = FLOWLOCK) {
  const V = series.get(venue), B = series.get('binance');
  if (!V) return [];
  const out = [];
  const live = [];
  for (const [coin, s] of V) {
    const r = s.get(t);
    if (r && Number(r.oi) >= cfg.min_oi_usd && Number(r.m) > 0) live.push([coin, s, r]);
  }
  const fz = live.filter(([, , r]) => Number.isFinite(Number(r.f)) && r.f !== null).sort((a, b) => a[2].f - b[2].f);
  if (fz.length >= cfg.min_basket) {
    const k = Math.max(1, Math.floor(fz.length * cfg.fund_pct));
    for (const [coin] of fz.slice(-k)) out.push({ sig: 'F1 top', coin, dir: 1 });
    for (const [coin] of fz.slice(0, k)) out.push({ sig: 'F1 bot', coin, dir: -1 });
  }
  for (const [coin, s, r] of live) {
    const o = s.get(t - cfg.oi_win_h * H);
    if (o && Number(o.oi) > 0 && Number(o.m) > 0) {
      const dOi = (r.oi / o.oi - 1) * 100, dPx = (r.m / o.m - 1) * 1e4;
      if (Math.abs(dOi) >= cfg.oi_pct && Math.abs(dPx) >= cfg.px_bp) {
        out.push({ sig: `O1 ${dOi > 0 ? 'OIup' : 'OIdn'}_${dPx > 0 ? 'Pup' : 'Pdn'}`, coin, dir: dPx > 0 ? 1 : -1 });
      }
    }
    if (Number(r.i) > 0) {
      const p = (r.m / r.i - 1) * 1e4;
      if (Math.abs(p) >= cfg.prem_bp) out.push({ sig: `P1 ${p > 0 ? 'hi' : 'lo'}`, coin, dir: p > 0 ? 1 : -1 });
    }
    const b = venue !== 'binance' && B?.get(coin)?.get(t);
    if (b && Number(b.m) > 0) {
      const g = (r.m / b.m - 1) * 1e4;
      if (Math.abs(g) >= cfg.gap_bp) out.push({ sig: `P2 ${g > 0 ? 'hi' : 'lo'}`, coin, dir: g > 0 ? 1 : -1 });
    }
  }
  return out;
}

// equal weight raw move (bp) of every coin of the venue from t to t + h hours (no OI floor: Extended and Pacifica have
// under 20 coins above $1M OI), or null
export function basketMove(series, venue, t, h, cfg = FLOWLOCK) {
  const V = series.get(venue);
  if (!V) return null;
  const v = [];
  for (const s of V.values()) {
    const a = s.get(t), b = s.get(t + h * H);
    if (a && b && a.m > 0 && b.m > 0) v.push((b.m / a.m - 1) * 1e4);
  }
  return v.length >= cfg.min_basket ? mean(v) : null;
}

// one closed paper trade or null (no exit price yet)
export function tradeOf(series, venue, coin, t, h, side, takerBps) {
  const s = series.get(venue)?.get(coin);
  const a = s?.get(t), b = s?.get(t + h * H);
  if (!a || !b || !(a.m > 0) || !(b.m > 0)) return null;
  let fund = 0;
  for (let i = 0; i < h; i++) fund += Number(s.get(t + i * H)?.f) || 0;
  const spr = Number.isFinite(Number(a.s)) && a.s !== null ? Number(a.s) : 3;
  return side * (b.m / a.m - 1) * 1e4 - side * fund * 1e4 - 2 * takerBps - spr;
}

// paper trades for hours [fromT, toT] of the venues; taker: venue -> bp
export function simulate(series, fromT, toT, taker, cfg = FLOWLOCK) {
  const trades = [];
  for (const venue of cfg.venues) {
    const V = series.get(venue);
    if (!V) continue;
    const ts = new Set();
    for (const s of V.values()) for (const t of s.keys()) if (t >= fromT && t <= toT) ts.add(t);
    const openUntil = new Map();
    const bk = new Map();
    for (const t of [...ts].sort((a, b) => a - b)) {
      for (const { sig, coin, dir } of signalsAt(series, venue, t, cfg)) {
        for (const [way, side] of [['follow', dir], ['fade', -dir]]) {
          for (const h of cfg.holds) {
            const cell = `${sig} ${way} h${h}`;
            const key = `${cell}|${coin}`;
            if ((openUntil.get(key) || 0) > t) continue;
            const bps = tradeOf(series, venue, coin, t, h, side, taker[venue] ?? 5);
            if (bps == null) continue;
            const bkKey = `${t}|${h}`;
            if (!bk.has(bkKey)) bk.set(bkKey, basketMove(series, venue, t, h, cfg));
            const m = bk.get(bkKey);
            if (m == null) continue;
            openUntil.set(key, t + h * H);
            trades.push({ venue, cell, coin, side, ts_in: t, hold_h: h, bps: r2(bps), ex: r2(bps - side * m) });
          }
        }
      }
    }
  }
  return trades;
}

function dayT(evs, k) {
  const d = new Map();
  for (const e of evs) { const day = Math.floor(e.ts_in / 86400); if (!d.has(day)) d.set(day, []); d.get(day).push(e[k]); }
  const m = [...d.values()].map(mean);
  if (m.length < 2) return { t: 0, days: m.length };
  const mu = mean(m), sd = Math.sqrt(m.reduce((s, x) => s + (x - mu) ** 2, 0) / (m.length - 1));
  return { t: sd > 0 ? r2((mu / sd) * Math.sqrt(m.length)) : 0, days: m.length };
}

export function flowReport(lock, trades) {
  const from = Math.floor(lock.locked_at / 1000);
  const by = new Map();
  for (const e of trades) {
    if (e.ts_in < from) continue;
    if (!by.has(e.cell)) by.set(e.cell, []);
    by.get(e.cell).push(e);
  }
  const cells = [];
  for (const [cell, evs] of by) {
    const { t, days } = dayT(evs, 'ex');
    const byCoin = new Map();
    for (const e of evs) byCoin.set(e.coin, (byCoin.get(e.coin) || 0) + e.ex);
    const best = [...byCoin.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    const rest = evs.filter((e) => e.coin !== best).map((e) => e.ex);
    const vens = {};
    for (const v of new Set(evs.map((e) => e.venue))) {
      const x = evs.filter((e) => e.venue === v);
      vens[v] = { n: x.length, ex: r1(mean(x.map((e) => e.ex))) };
    }
    const vPos = Object.values(vens).filter((v) => v.n >= 5 && v.ex > 0).length;
    const mb = mean(evs.map((e) => e.bps)), me = mean(evs.map((e) => e.ex));
    let verdict = 'collecting';
    if (evs.length >= lock.min_n && days >= lock.min_days) {
      if (mb > 0 && me > 0 && t >= lock.min_t && mean(rest) > 0 && vPos >= lock.min_venues) verdict = 'PASS';
      else if (me <= 0 || mb <= 0) verdict = 'FAIL';
    }
    cells.push({ cell, n: evs.length, days, coins: byCoin.size, mean_bps: r1(mb), mean_ex: r1(me), win: r2(evs.filter((e) => e.bps > 0).length / evs.length), day_t_ex: t, without_best_coin: best ? { coin: best, mean_ex: r1(mean(rest)) } : null, venues: vens, venues_pos: vPos, verdict });
  }
  cells.sort((a, b) => b.day_t_ex - a.day_t_ex);
  const count = (v) => cells.filter((c) => c.verdict === v).length;
  return { version: lock.version, locked_at: new Date(lock.locked_at).toISOString(), trades: cells.reduce((s, c) => s + c.n, 0), pass: count('PASS'), fail: count('FAIL'), collecting: count('collecting'), cells };
}
