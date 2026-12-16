// Wallet entry follow (owner 2026-11-18): copy only the ENTRY of a cohort wallet's new position, and leave by an exit
// rule owner sets (take profit, stop loss, time stop). Small edge, quick exit; no high leverage, no wallet exit copy.
// Paper only: nothing here can place an order, sign or move funds.
//
// Entries: hl_cohort_entries (a cohort wallet's new position of ENTRY_MIN_USD or more, first seen in our hourly read)
// and hl_cohort_runs.finished_at (when that read finished). We can act only after the read: the paper entry is the
// first full minute after finished_at (+ an optional extra lag). The wallet itself entered up to an hour earlier.
// Price path: Binance USD-M 1m candles as the price proxy for the Hyperliquid coin (est.: basis between the two is
// not modelled), from the research store when it has them, else the public fapi klines. Funding: Hyperliquid hourly
// rate from venue_market_hourly (est., long pays when positive).
//
// build() (DB + network, writes FCOPP_DIR/follow/) stores, per entry, the 1m path in bps relative to the entry
// minute's open (high, low, close, Int16, up to PATH_MIN minutes) plus walk-forward context (the wallet's and the
// cohort's own 24h hit rate from outcomes known BEFORE the entry, i.e. the label reliability as of then).
// simulate() is pure and fast, so the terminal can rerun any rule on request without a DB.
import fs from 'node:fs';
import { HOUR, DAY } from './config.mjs';
import { fp, readJ, writeJ } from './store.mjs';
import { dayClusterCI } from '../cluster-ci.mjs';

export const PATH_MIN = 24 * 60;     // longest hold the stored path supports
export const MIN = 60_000;
export const FEE_SIDE_BPS = 4.5;     // Hyperliquid base taker (lib/fees.mjs HL_BASE_TAKER_BPS), both sides
export const SLIP_SIDE_BPS = 1.0;    // ASSUMED per side for a $1k order; stop fills add the 1m gap (see simulate)
export const MAKER_SIDE_BPS = 1.5;   // Hyperliquid base maker, used for the take profit leg when tp_maker is on
export const MAJORS = ['BTC', 'ETH', 'SOL', 'HYPE'];
export const DEFAULT_RULE = Object.freeze({ tp_bps: 30, sl_bps: 40, hold_min: 240, lag_min: 0, tp_maker: false });
export const GRID = Object.freeze({ tp: [15, 25, 40, 60, 100], sl: [15, 25, 40, 60, 100] });
const MIN_HIT_N = 30;                // same gate as the cohort reliability table
// Market regime (owner 2026-11-19, hypothesis from 2025-01-02: in a bull market a quick take profit after a smart wallet's
// entry works). PRE-REGISTERED before looking at results: bull = BTC's last fully closed UTC daily close above its 50 day
// mean AND above its close 7 days before. Only daily bars closed before t0 count (no lookahead). btc_fund24 (Hyperliquid
// BTC mean hourly funding over the 24h before t0, bps) is stored as context only, it is not part of the bull test.
export const REGIME_MA = 50, REGIME_RET_D = 7;

// Hyperliquid coin -> Binance USD-M base (k prefix = 1000 units)
export function binanceBase(coin) {
  if (/^k[A-Z]/.test(coin)) return '1000' + coin.slice(1);
  return coin;
}

// ---------- build (DB, network) ----------

// windows: [[from, to)], merged per coin so a sparse coin costs one request per entry, not one per day of history
async function candles1m(coin, windows) {
  const base = binanceBase(coin);
  const rows = [];
  const lo = windows[0][0], hi = windows.at(-1)[1];
  const { readSeries } = await import('../fcresearch/store.mjs');
  const s = readSeries('binance', base, 'kline', '1m');
  let storeEnd = -Infinity;
  if (s) for (let i = 0; i < s.n; i++) { const t = s.col.ts[i]; if (t >= lo && t < hi) { rows.push([t, s.col.o[i], s.col.h[i], s.col.l[i], s.col.c[i]]); storeEnd = t; } }
  const { getJson } = await import('../fcresearch/http.mjs');
  for (const [from, to] of windows) {
    let t = Math.max(from, storeEnd + MIN);
    while (t < to) {
      let a;
      try { a = await getJson(`https://fapi.binance.com/fapi/v1/klines?symbol=${base}USDT&interval=1m&startTime=${t}&endTime=${to - 1}&limit=1500`); }
      catch (e) { if (e.status === 400) return rows.length ? sortRows(rows) : null; throw e; }
      await new Promise((r) => setTimeout(r, 250)); // stay far under the public weight limit
      if (!a.length) break;
      for (const k of a) if (k[6] < Date.now() && k[0] > storeEnd) rows.push([k[0], +k[1], +k[2], +k[3], +k[4]]); // closed candles only
      t = a.at(-1)[0] + MIN;
      if (a.length < 1500) break;
    }
  }
  return sortRows(rows);
}
// daily: [[openTime, close], ...] ascending. Returns null when fewer than REGIME_MA closed days precede t0.
export function regimeAt(daily, t0) {
  let k = -1;
  for (let i = 0; i < daily.length; i++) { if (daily[i][0] + DAY <= t0) k = i; else break; }
  if (k + 1 < Math.max(REGIME_MA, REGIME_RET_D + 1)) return null;
  let sum = 0;
  for (let i = k - REGIME_MA + 1; i <= k; i++) sum += daily[i][1];
  const c = daily[k][1], ma = sum / REGIME_MA, c7 = daily[k - REGIME_RET_D][1];
  const above = c > ma, ret = (c / c7 - 1) * 1e4;
  return { bull: above && ret > 0, above_ma50: above, ret7d_bps: Math.round(ret), ma50_gap_bps: Math.round((c / ma - 1) * 1e4), day: daily[k][0] };
}
async function btcDaily(from) {
  const { getJson } = await import('../fcresearch/http.mjs');
  const a = await getJson(`https://fapi.binance.com/fapi/v1/klines?symbol=BTCUSDT&interval=1d&startTime=${from}&limit=1500`);
  return a.filter((k) => k[6] < Date.now()).map((k) => [k[0], +k[4]]);
}
function sortRows(rows) {
  rows.sort((x, y) => x[0] - y[0]);
  return rows.filter((r, i) => i === 0 || r[0] !== rows[i - 1][0]);
}
export function mergeWindows(ws) {
  const out = [];
  for (const w of [...ws].sort((x, y) => x[0] - y[0])) { const l = out.at(-1); if (l && w[0] <= l[1]) l[1] = Math.max(l[1], w[1]); else out.push([...w]); }
  return out;
}

const clamp16 = (x) => Math.max(-32000, Math.min(32000, Math.round(x)));

// path of one entry: minutes from t0, bps vs the open of minute t0
function pathOf(rows, t0) {
  let i = lowerBound(rows, t0);
  if (i >= rows.length || rows[i][0] !== t0) return null;
  const o = rows[i][1];
  const hi = [], lo = [], cl = [];
  for (let m = 0; m < PATH_MIN && i < rows.length; m++, i++) {
    if (rows[i][0] !== t0 + m * MIN) break; // a gap ends the usable path
    hi.push(clamp16((rows[i][2] / o - 1) * 1e4)); lo.push(clamp16((rows[i][3] / o - 1) * 1e4)); cl.push(clamp16((rows[i][4] / o - 1) * 1e4));
  }
  return { px: o, hi, lo, cl };
}
function lowerBound(rows, t) { let a = 0, b = rows.length; while (a < b) { const m = (a + b) >> 1; if (rows[m][0] < t) a = m + 1; else b = m; } return a; }

// walk forward: for each entry, the wallet's and each cohort's 24h hit rate from outcomes resolved before its hour
function priorStats(entries) {
  const resolved = entries.filter((e) => e.r24h != null).map((e) => ({ at: e.hour + DAY, address: e.address, labels: e.labels, win: e.r24h > 0 })).sort((a, b) => a.at - b.at);
  const w = new Map(), c = new Map();
  let j = 0;
  for (const e of [...entries].sort((a, b) => a.hour - b.hour)) {
    for (; j < resolved.length && resolved[j].at <= e.hour; j++) {
      const r = resolved[j];
      const ws = w.get(r.address) || { n: 0, w: 0 }; ws.n++; ws.w += r.win; w.set(r.address, ws);
      for (const l of r.labels) { const cs = c.get(l) || { n: 0, w: 0 }; cs.n++; cs.w += r.win; c.set(l, cs); }
    }
    const ws = w.get(e.address);
    e.wallet_prior = ws ? { n: ws.n, hit: ws.w / ws.n } : { n: 0, hit: null };
    e.cohort_prior = Object.fromEntries(e.labels.map((l) => { const cs = c.get(l); return [l, cs ? { n: cs.n, hit: cs.w / cs.n } : { n: 0, hit: null }]; }));
  }
}

export async function build(sql, { log = () => {}, now = Date.now() } = {}) {
  const t0 = Date.now();
  const raw = await sql`select e.hour, e.address, e.coin, e.dir, e.ntl, e.labels, e.px0, e.r24h, r.finished_at
    from hl_cohort_entries e left join hl_cohort_runs r on r.hour = e.hour order by e.hour, e.address, e.coin`;
  const entries = raw.map((r) => {
    const hour = new Date(r.hour).getTime();
    const seen = r.finished_at ? new Date(r.finished_at).getTime() : hour + 20 * MIN; // fallback: the :20 read
    return { id: `${hour / 1000}:${r.address.slice(0, 10)}:${r.coin}:${r.dir}`, hour, address: r.address, coin: r.coin, dir: r.dir, ntl: r.ntl, labels: r.labels || [],
      r24h: r.r24h, seen_at: seen, t0: Math.ceil((seen + 1) / MIN) * MIN };
  });
  priorStats(entries);
  // reuse finished paths (an entry whose PATH_MIN window ended before the last build never changes)
  const prev = readJ(fp('follow', 'entries.json'));
  const prevBin = prev ? safeRead(fp('follow', 'paths.bin')) : null;
  const old = new Map();
  if (prev && prevBin) for (const e of prev.entries) if (e.len === PATH_MIN) old.set(e.id, { px: e.px, buf: prevBin.subarray(e.off * 2, (e.off + 3 * e.len) * 2) });
  const byCoin = new Map();
  for (const e of entries) if (!old.has(e.id)) (byCoin.get(e.coin) || byCoin.set(e.coin, []).get(e.coin)).push(e);
  const paths = new Map(), noPrice = new Set();
  let fetched = 0;
  const nowMin = Math.floor(now / MIN) * MIN;
  for (const [coin, es] of byCoin) {
    const windows = mergeWindows(es.filter((e) => e.t0 < nowMin).map((e) => [e.t0, Math.min(nowMin, e.t0 + PATH_MIN * MIN)]));
    if (!windows.length) continue;
    let rows;
    try { rows = await candles1m(coin, windows); } catch (e) { log(`follow: ${coin} candles failed: ${e.message}`); continue; }
    fetched++;
    if (!rows) { noPrice.add(coin); continue; }
    for (const e of es) { const p = pathOf(rows, e.t0); if (p) paths.set(e.id, p); }
  }
  // funding: Hyperliquid hourly rate per coin over the entries' windows
  const fund = new Map();
  const fr = await sql`select venue_symbol as coin, ts, funding_1h from venue_market_hourly where venue = 'hyperliquid'
    and ts >= ${new Date(Math.min(...entries.map((e) => e.t0)) - DAY - HOUR)} and funding_1h is not null`;
  for (const r of fr) (fund.get(r.coin) || fund.set(r.coin, new Map()).get(r.coin)).set(new Date(r.ts).getTime(), Number(r.funding_1h));
  // regime: BTC daily closes (free public klines), computed per entry from bars closed before t0
  let daily = null;
  if (entries.length) {
    try { daily = await btcDaily(Math.min(...entries.map((e) => e.t0)) - (REGIME_MA + 10) * DAY); } catch (err) { log(`follow: BTC daily failed: ${err.message}`); }
  }
  const btcF = fund.get('BTC');
  const regimeOf = (e) => {
    const r = daily ? regimeAt(daily, e.t0) : null;
    if (!r) return null;
    let s = 0, n = 0;
    if (btcF) for (let h = Math.floor(e.t0 / HOUR) * HOUR - 23 * HOUR; h <= Math.floor(e.t0 / HOUR) * HOUR; h += HOUR) if (btcF.has(h)) { s += btcF.get(h); n++; }
    return { ...r, btc_fund24: n ? Math.round((s / n) * 1e6) / 100 : null };
  };
  // write: index json + one Int16 buffer [hi..., lo..., cl...] per entry
  const parts = [], index = [];
  let off = 0;
  for (const e of entries) {
    let px = null, len = 0, buf = null;
    const o = old.get(e.id), p = paths.get(e.id);
    if (o) { px = o.px; len = PATH_MIN; buf = o.buf; }
    else if (p) { px = p.px; len = p.hi.length; buf = Buffer.from(Int16Array.from([...p.hi, ...p.lo, ...p.cl]).buffer); }
    const fm = fund.get(e.coin);
    const f = []; // hourly funding (bps) for the hours the hold can span
    if (fm) for (let h = Math.floor(e.t0 / HOUR) * HOUR + HOUR; h <= e.t0 + PATH_MIN * MIN; h += HOUR) f.push(fm.has(h) ? Math.round(fm.get(h) * 1e6) / 100 : null);
    index.push({ id: e.id, hour: e.hour, t0: e.t0, seen_at: e.seen_at, address: e.address, coin: e.coin, dir: e.dir, ntl: Math.round(e.ntl), labels: e.labels,
      wallet_prior: e.wallet_prior, cohort_prior: e.cohort_prior, regime: regimeOf(e), px, off, len, f, no_price: noPrice.has(e.coin) || undefined });
    if (buf) { parts.push(buf); off += 3 * len; }
  }
  fs.mkdirSync(fp('follow'), { recursive: true });
  const bin = Buffer.concat(parts);
  const tmp = fp('follow', `paths.bin.${process.pid}.tmp`);
  fs.writeFileSync(tmp, bin); fs.renameSync(tmp, fp('follow', 'paths.bin'));
  const meta = { built_at: new Date().toISOString(), ms: Date.now() - t0, entries: index.length, with_path: index.filter((e) => e.len).length,
    full_path: index.filter((e) => e.len === PATH_MIN).length, no_price_coins: [...noPrice].sort(), coins_fetched: fetched,
    since: index.length ? new Date(index[0].hour).toISOString() : null, regime_days: daily ? daily.length : 0, path_min: PATH_MIN, price_source: 'binance_usdm_1m', bytes: bin.length };
  writeJ(fp('follow', 'entries.json'), { ...meta, entries: index });
  return meta;
}
function safeRead(f) { try { return fs.readFileSync(f); } catch { return null; } }

// ---------- simulate (pure) ----------

// rule: { tp_bps, sl_bps, hold_min, lag_min, tp_maker }. Long: TP when the 1m high reaches +tp, SL when the low reaches
// -sl; short the mirror. Both inside one candle: the stop is assumed first (conservative). A stop is filled at the
// trigger, or (est.) at the middle of the minute when that whole minute traded past it. Time stop: the close of the last minute.
// Costs: taker on entry, taker (or maker for tp_maker) on exit, SLIP_SIDE_BPS per side, funding per started hour held.
export function tradeOf(e, P, rule) {
  const L = rule.lag_min || 0, need = L + rule.hold_min;
  if (!e.len || e.len < Math.min(need, PATH_MIN)) return null;          // path not long enough yet (or none)
  const sgn = e.dir === 'long' ? 1 : -1;
  const ref = L > 0 ? P.cl[L - 1] : 0;                                  // entry = close of the minute before (~ open of L)
  const rel = (x) => ((1 + x / 1e4) / (1 + ref / 1e4) - 1) * 1e4;      // bps vs our entry
  let exit = null, reason = 'time', m = L;
  for (; m < Math.min(need, e.len); m++) {
    const up = rel(P.hi[m]), dn = rel(P.lo[m]);
    const fav = sgn > 0 ? up : -dn, adv = sgn > 0 ? -dn : up;          // favourable / adverse excursion this minute
    if (adv >= rule.sl_bps) {
      // the whole minute traded past the stop (a jump): the fill is somewhere in that minute, est. at its middle
      exit = -fav >= rule.sl_bps ? Math.min(-rule.sl_bps, (-adv + fav) / 2) : -rule.sl_bps; reason = 'sl'; break;
    }
    if (fav >= rule.tp_bps) { exit = rule.tp_bps; reason = 'tp'; break; }
  }
  if (exit == null) { m = Math.min(need, e.len) - 1; exit = sgn * rel(P.cl[m]); }
  const held = m - L + 1;
  let funding = 0;
  const h0 = Math.floor(e.t0 / HOUR) * HOUR, tin = e.t0 + L * MIN, tout = e.t0 + (m + 1) * MIN;
  for (let i = 0; i < (e.f || []).length; i++) { const h = h0 + (i + 1) * HOUR; if (h > tin && h <= tout && e.f[i] != null) funding -= sgn * e.f[i]; }
  const exitFee = reason === 'tp' && rule.tp_maker ? MAKER_SIDE_BPS : FEE_SIDE_BPS + SLIP_SIDE_BPS;
  const cost = FEE_SIDE_BPS + SLIP_SIDE_BPS + exitFee;
  const net = exit + funding - cost;
  return { id: e.id, coin: e.coin, dir: e.dir, labels: e.labels, address: e.address, t_in: tin, t_out: tout, held_min: held, reason,
    gross_bps: r1(exit), funding_bps: r1(funding), cost_bps: r1(cost), net_bps: r1(net) };
}
const r1 = (x) => Math.round(x * 10) / 10;

export function pathAt(e, bin) {
  if (!e.len) return null;
  const a = new Int16Array(bin.buffer, bin.byteOffset + e.off * 2, 3 * e.len);
  return { hi: a.subarray(0, e.len), lo: a.subarray(e.len, 2 * e.len), cl: a.subarray(2 * e.len) };
}

// filters: { cohorts:[...], dir, majors, min_ntl, w_min_n, w_min_hit, c_min_hit, from, to, regime: 'bull'|'notbull'|'all' }
export function selectEntries(entries, f = {}) {
  return entries.filter((e) => {
    if (f.cohorts?.length && !e.labels.some((l) => f.cohorts.includes(l))) return false;
    if (f.dir && f.dir !== 'all' && e.dir !== f.dir) return false;
    if (f.majors && !MAJORS.includes(e.coin)) return false;
    if (f.min_ntl && e.ntl < f.min_ntl) return false;
    if (f.from && e.t0 < f.from) return false;
    if (f.to && e.t0 >= f.to) return false;
    if (f.regime === 'bull' && e.regime?.bull !== true) return false;
    if (f.regime === 'notbull' && e.regime?.bull !== false) return false;
    if (f.w_min_n && !(e.wallet_prior?.n >= f.w_min_n)) return false;
    if (f.w_min_hit != null && f.w_min_hit > 0 && !(e.wallet_prior?.n >= 1 && e.wallet_prior.hit >= f.w_min_hit)) return false;
    if (f.c_min_hit != null && f.c_min_hit > 0) {
      // label reliability as of the entry: at least one of its cohorts with MIN_HIT_N resolved outcomes at or above the bar
      const ok = e.labels.some((l) => { const c = e.cohort_prior?.[l]; return c && c.n >= MIN_HIT_N && c.hit >= f.c_min_hit && (!f.cohorts?.length || f.cohorts.includes(l)); });
      if (!ok) return false;
    }
    return true;
  });
}

// one trade per wallet, coin and direction at a time is already how entries are defined (a new position). Several
// wallets entering the same coin and side in the same hour are kept apart; `dedupe` keeps the first per coin+side+hour.
export function runSim(entries, bin, rule, f = {}, { dedupe = true, mirror = false } = {}) {
  const pick = selectEntries(entries, f);
  const trades = [], seen = new Set();
  let pending = 0, noPath = 0;
  for (const e of pick) {
    if (dedupe) { const k = `${e.coin}|${e.dir}|${e.hour}`; if (seen.has(k)) continue; seen.add(k); }
    const P = pathAt(e, bin);
    if (!P) { noPath++; continue; }
    const t = tradeOf(mirror ? { ...e, dir: e.dir === 'long' ? 'short' : 'long' } : e, P, rule);
    if (!t) { pending++; continue; }
    trades.push(t);
  }
  return { trades, pending, no_path: noPath, selected: pick.length };
}

export function summarizeTrades(trades) {
  const n = trades.length;
  if (!n) return { n: 0 };
  const xs = trades.map((t) => t.net_bps), mean = xs.reduce((a, b) => a + b, 0) / n;
  const sorted = [...xs].sort((a, b) => a - b);
  const days = new Map();
  for (const t of trades) { const d = Math.floor(t.t_in / DAY); const c = days.get(d) || { n: 0, sum: 0 }; c.n++; c.sum += t.net_bps; days.set(d, c); }
  const ci = dayClusterCI(mean, [...days.values()]);
  const reasons = {};
  for (const t of trades) reasons[t.reason] = (reasons[t.reason] || 0) + 1;
  const wins = xs.filter((x) => x > 0), losses = xs.filter((x) => x <= 0);
  // worst run of consecutive losses and the deepest fall of the cumulative bps curve, in time order
  let run = 0, worstRun = 0, cum = 0, peak = 0, dd = 0;
  for (const t of [...trades].sort((a, b) => a.t_out - b.t_out)) {
    run = t.net_bps <= 0 ? run + 1 : 0; worstRun = Math.max(worstRun, run);
    cum += t.net_bps; peak = Math.max(peak, cum); dd = Math.min(dd, cum - peak);
  }
  return { n, mean: r1(mean), median: r1(sorted[Math.floor(n / 2)]), win: wins.length / n, avg_win: wins.length ? r1(wins.reduce((a, b) => a + b, 0) / wins.length) : null,
    avg_loss: losses.length ? r1(losses.reduce((a, b) => a + b, 0) / losses.length) : null, sum: r1(cum), ci: ci ? ci.ci.map(r1) : null, days: days.size,
    reasons, avg_hold_min: Math.round(trades.reduce((a, t) => a + t.held_min, 0) / n), worst_loss_run: worstRun, max_dd_bps: r1(dd),
    gross_mean: r1(trades.reduce((a, t) => a + t.gross_bps, 0) / n), cost_mean: r1(trades.reduce((a, t) => a + t.cost_bps, 0) / n),
    funding_mean: r1(trades.reduce((a, t) => a + t.funding_bps, 0) / n) };
}

// a verdict that never says "works" from in-sample numbers: only the locked forward record can pass
export function verdictOf(s, { forward = false } = {}) {
  if (!s.n) return 'no_trades';
  if (s.n < 30 || s.days < 10) return 'insufficient';
  if (s.ci && s.ci[1] < 0) return 'loses';
  if (s.ci && s.ci[0] > 0) return forward ? 'passes' : 'in_sample_only';
  return 'not_distinguishable';
}

export function sanitizeRule(q) {
  const num = (k, d, lo, hi) => { const v = Number(q[k]); return Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d; };
  return { tp_bps: num('tp', DEFAULT_RULE.tp_bps, 5, 2000), sl_bps: num('sl', DEFAULT_RULE.sl_bps, 5, 2000),
    hold_min: Math.round(num('hold', DEFAULT_RULE.hold_min, 1, PATH_MIN)), lag_min: Math.round(num('lag', 0, 0, 120)),
    tp_maker: q.maker === '1' || q.maker === true };
}

// ---------- files ----------

export function loadFollow() {
  const idx = readJ(fp('follow', 'entries.json'));
  if (!idx) return null;
  const bin = safeRead(fp('follow', 'paths.bin')) || Buffer.alloc(0);
  return { idx, bin };
}

// A locked rule is the only thing that can ever earn "passes": its record counts entries seen AFTER locked_at only.
// Relocking starts a new forward record (the old one stays in history).
export function readLock() { return readJ(fp('follow', 'locked.json')); }
export function writeLock(rule, filters = {}, note = '', now = Date.now()) {
  const prev = readLock();
  const history = prev ? [...(prev.history || []), { locked_at: prev.locked_at, rule: prev.rule, filters: prev.filters, note: prev.note, replaced_at: now }] : [];
  const rec = { locked_at: now, rule, filters, note, history };
  writeJ(fp('follow', 'locked.json'), rec);
  return rec;
}

export function parseFilters(q) {
  const list = (v) => (v ? String(v).split(',').map((s) => s.trim()).filter(Boolean).slice(0, 20) : []);
  const n = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
  return { cohorts: list(q.cohorts), dir: ['long', 'short'].includes(q.dir) ? q.dir : 'all', majors: q.majors === '1' || q.majors === true,
    min_ntl: n(q.min_ntl), w_min_n: n(q.w_min_n), w_min_hit: n(q.w_min_hit), c_min_hit: n(q.c_min_hit),
    regime: ['bull', 'notbull'].includes(q.regime) ? q.regime : 'all' };
}
