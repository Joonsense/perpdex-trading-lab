// dir2 data (owner 2026-11-21 "과거 paper 트레이딩이나 실제 있었던 데이터들에서 전략을 세워서 포지션 진입"):
// universe = HL perps, top N by 24h notional volume, refreshed daily. History = Binance USDT-M 1h klines (long, 2023-01 on,
// public REST) where the coin trades there, plus HL candleSnapshot 1h (last ~5000 bars, the venue we trade on).
// Bars are stored per coin as JSON arrays [t_ms, o, h, l, c, v] in FCOPP_DIR/dir2/bars/<src>/<coin>.json.
import fs from 'node:fs';
import path from 'node:path';
import { fp, readJ, writeJ } from '../fcopp/store.mjs';
import { hlInfo } from '../hl-info.mjs';

export const DIR2 = fp('dir2');
export const HOUR_MS = 3600_000;
export const UNIVERSE_N = 15;
// HL name -> Binance USDT-M symbol (k prefix = 1000 units on HL)
export const binanceSym = (coin) => (coin.startsWith('k') ? `1000${coin.slice(1)}USDT` : `${coin}USDT`);
const barsFile = (src, coin) => path.join(DIR2, 'bars', src, `${coin}.json`);
export const readBars = (src, coin) => readJ(barsFile(src, coin), []) || [];
const writeBars = (src, coin, bars) => { fs.mkdirSync(path.dirname(barsFile(src, coin)), { recursive: true }); writeJ(barsFile(src, coin), bars); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// pure: HL metaAndAssetCtxs -> top n live perps by 24h notional volume
export function pickUniverse(meta, ctx, n = UNIVERSE_N) {
  return meta.universe.map((u, i) => ({ coin: u.name, vol_usd: Number(ctx[i]?.dayNtlVlm) || 0, max_lev: u.maxLeverage, sz_dec: u.szDecimals, delisted: !!u.isDelisted }))
    .filter((r) => !r.delisted && r.vol_usd > 0).sort((a, b) => b.vol_usd - a.vol_usd).slice(0, n);
}

export async function refreshUniverse({ n = UNIVERSE_N } = {}) {
  const [meta, ctx] = await hlInfo({ type: 'metaAndAssetCtxs' }, { cls: 'collector', maxWaitMs: 120_000 });
  const u = { at: Date.now(), n, coins: pickUniverse(meta, ctx, n) };
  writeJ(path.join(DIR2, 'universe.json'), u);
  return u;
}
export const readUniverse = () => readJ(path.join(DIR2, 'universe.json'), null);

// merge new bars into old by open time; the last (possibly unfinished) bar is replaced
export function mergeBars(old, add) {
  const m = new Map(old.map((b) => [b[0], b]));
  for (const b of add) m.set(b[0], b);
  return [...m.values()].sort((a, b) => a[0] - b[0]);
}
// only closed bars: open time + 1h <= now
export const closedOnly = (bars, now = Date.now()) => bars.filter((b) => b[0] + HOUR_MS <= now);

// history start (2026-11-21 round: 2023-01 -> 2020-01 so the IS covers the 2021 top and the 2022 bear, not only the 2023~25 rise)
export const BN_FROM = Date.UTC(2020, 0, 1);
export async function binanceHistory(coin, { from = BN_FROM, now = Date.now(), gapMs = 450 } = {}) {
  const sym = binanceSym(coin);
  let bars = readBars('bn', coin);
  // backfill once when the file starts after `from` (a coin listed later just returns nothing older)
  if (bars.length && bars[0][0] > from + 24 * HOUR_MS && !readJ(barsFile('bn', `${coin}.from`), null)) {
    const first = bars[0][0];
    let s = from;
    for (let guard = 0; guard < 60 && s < first; guard++) {
      const r = await fetch(`https://fapi.binance.com/fapi/v1/klines?symbol=${sym}&interval=1h&startTime=${s}&endTime=${first - 1}&limit=1500`);
      if (r.status === 429 || r.status === 418) throw new Error(`binance ${r.status}, stop`);
      if (!r.ok) break;
      const k = await r.json();
      if (!k.length) break;
      bars = mergeBars(bars, k.map((x) => [x[0], +x[1], +x[2], +x[3], +x[4], +x[7]]));
      const last = k[k.length - 1][0];
      if (last <= s) break;
      s = last + HOUR_MS;
      await sleep(gapMs);
    }
    writeJ(barsFile('bn', `${coin}.from`), { from, at: now });
  }
  let start = bars.length ? bars[bars.length - 1][0] : from;
  for (let guard = 0; guard < 60 && start < now - HOUR_MS; guard++) {
    const u = `https://fapi.binance.com/fapi/v1/klines?symbol=${sym}&interval=1h&startTime=${start}&limit=1500`;
    const r = await fetch(u);
    if (r.status === 400) return { coin, sym, missing: true, bars: bars.length };
    if (r.status === 429 || r.status === 418) throw new Error(`binance ${r.status}, stop`);
    if (!r.ok) throw new Error(`binance ${sym} ${r.status}`);
    const k = await r.json();
    if (!k.length) break;
    bars = mergeBars(bars, k.map((x) => [x[0], +x[1], +x[2], +x[3], +x[4], +x[7]]));
    const last = k[k.length - 1][0];
    if (last <= start) break;
    start = last;
    await sleep(gapMs);
  }
  bars = closedOnly(bars, now);
  writeBars('bn', coin, bars);
  return { coin, sym, bars: bars.length, first: bars[0]?.[0], last: bars.at(-1)?.[0] };
}

// HL keeps the last 5000 candles; fetch only what is new after the first fill
export async function hlHistory(coin, { now = Date.now(), maxWaitMs = 120_000 } = {}) {
  let bars = readBars('hl', coin);
  const start = bars.length ? bars[bars.length - 1][0] : now - 5000 * HOUR_MS;
  const k = await hlInfo({ type: 'candleSnapshot', req: { coin, interval: '1h', startTime: start, endTime: now } }, { cls: 'collector', maxWaitMs });
  bars = closedOnly(mergeBars(bars, (k || []).map((x) => [x.t, +x.o, +x.h, +x.l, +x.c, +x.v * +x.c])), now);
  writeBars('hl', coin, bars);
  return { coin, bars: bars.length, first: bars[0]?.[0], last: bars.at(-1)?.[0] };
}

// Binance USDT-M funding settlements [[t_ms, rate, interval_h]] (public, free). Crowding signal for the funding family and the
// carry a held position pays or receives. interval_h from the gap to the previous settlement (8 before 2023, 4 or 8 after).
const fundFile = (coin) => path.join(DIR2, 'funding', 'bn', `${coin}.json`);
export const readFunding = (coin) => readJ(fundFile(coin), []) || [];
export function withIntervals(rows) {
  const out = [];
  for (let i = 0; i < rows.length; i++) {
    const gap = i ? Math.round((rows[i][0] - rows[i - 1][0]) / HOUR_MS) : 8;
    out.push([rows[i][0], rows[i][1], gap >= 1 && gap <= 8 ? gap : 8]);
  }
  return out;
}
export async function binanceFunding(coin, { from = BN_FROM, now = Date.now(), gapMs = 450 } = {}) {
  const sym = binanceSym(coin);
  let rows = readFunding(coin).map((r) => [r[0], r[1]]);
  let start = rows.length ? rows.at(-1)[0] + 1 : from;
  for (let guard = 0; guard < 40 && start < now; guard++) {
    const r = await fetch(`https://fapi.binance.com/fapi/v1/fundingRate?symbol=${sym}&startTime=${start}&limit=1000`);
    if (r.status === 400) return { coin, sym, missing: true, n: rows.length };
    if (r.status === 429 || r.status === 418) throw new Error(`binance ${r.status}, stop`);
    if (!r.ok) throw new Error(`binance funding ${sym} ${r.status}`);
    const k = await r.json();
    if (!k.length) break;
    const m = new Map(rows.map((x) => [x[0], x]));
    // settlement times drift by a few ms; round to the minute
    for (const x of k) { const t = Math.round(x.fundingTime / 60_000) * 60_000; m.set(t, [t, +x.fundingRate]); }
    rows = [...m.values()].sort((a, b) => a[0] - b[0]);
    start = k.at(-1).fundingTime + 1;
    if (k.length < 1000) break;
    await sleep(gapMs);
  }
  rows = withIntervals(rows);
  fs.mkdirSync(path.dirname(fundFile(coin)), { recursive: true });
  writeJ(fundFile(coin), rows);
  return { coin, sym, n: rows.length, first: rows[0]?.[0], last: rows.at(-1)?.[0] };
}
