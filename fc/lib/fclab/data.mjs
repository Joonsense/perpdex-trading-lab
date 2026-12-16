// fclab data (owner 2026-11-30 "다른 전략을 계속해서 만들어야 한다"). The scalp engine only has 9 days of HL minute bars,
// too short to tell an edge from one week's weather. Binance USDT-M 1 minute klines are public, free and go back years,
// and carry the taker buy volume, so order flow families can be tested too. History here = the last LAB_DAYS days per
// coin, stored as [t_s, o, h, l, c, vol, taker_buy_vol] rows in FCOPP_DIR/lab/k1m/<coin>.json, fetched incrementally.
import { fp, readJ, writeJ } from '../fcopp/store.mjs';
import { binanceSym } from '../fcdir2/data.mjs';

export const LAB_DIR = fp('lab');
export const LAB_DAYS = 120;
// the HL coins the scalp engine trades (scalp/b1m universe), WLFI etc. included when Binance lists them
export const LAB_COINS = ['BTC', 'ETH', 'SOL', 'XRP', 'HYPE', 'ZEC', 'NEAR', 'WLFI', 'LIT', 'PUMP', 'TRUMP', 'UNI', 'kPEPE', 'LINK', 'XMR'];
const file = (coin) => fp('lab', 'k1m', `${coin}.json`);
export const readK = (coin) => readJ(file(coin), []) || [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// pure: Binance kline rows -> lab rows (only closed bars)
export const toRows = (k, nowMs) => k.filter((x) => x[6] < nowMs).map((x) => [Math.floor(x[0] / 1000), +x[1], +x[2], +x[3], +x[4], +x[5], +x[9]]);

// pure: merge new rows into old (ascending, unique t), keep the last `days`
export function mergeRows(old, add, nowS, days = LAB_DAYS) {
  const m = new Map(old.map((r) => [r[0], r]));
  for (const r of add) m.set(r[0], r);
  const cut = nowS - days * 86400;
  return [...m.values()].filter((r) => r[0] >= cut).sort((a, b) => a[0] - b[0]);
}

export async function fetchCoin(coin, { days = LAB_DAYS, now = Date.now(), gapMs = 260, log = () => {} } = {}) {
  const sym = binanceSym(coin);
  let rows = readK(coin);
  const from = now - days * 86400_000;
  let start = rows.length && rows.at(-1)[0] * 1000 > from ? rows.at(-1)[0] * 1000 + 60_000 : from;
  let calls = 0;
  for (let guard = 0; guard < 400 && start < now - 60_000; guard++) {
    const r = await fetch(`https://fapi.binance.com/fapi/v1/klines?symbol=${sym}&interval=1m&startTime=${start}&limit=1500`);
    calls++;
    if (r.status === 400) return { coin, sym, missing: true, rows: rows.length, calls };
    if (r.status === 429 || r.status === 418) throw new Error(`binance ${r.status}, stop`);
    if (!r.ok) throw new Error(`binance ${sym} ${r.status}`);
    const k = await r.json();
    if (!k.length) break;
    rows = mergeRows(rows, toRows(k, now), Math.floor(now / 1000), days);
    const last = k.at(-1)[0];
    if (last < start) break;
    start = last + 60_000;
    if (calls % 20 === 0) log(`${coin} ${new Date(start).toISOString().slice(0, 16)} rows ${rows.length}`);
    await sleep(gapMs);
  }
  writeJ(file(coin), rows);
  return { coin, sym, rows: rows.length, calls, first: rows[0]?.[0], last: rows.at(-1)?.[0] };
}
