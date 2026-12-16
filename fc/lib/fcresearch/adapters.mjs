// Data adapters. Each adapter maps one public source to normalized series with full metadata.
// The registry carries asset_class so later adapters (TradFi, tokenized assets/RWA, on-chain perps)
// plug in with the same contract:
//   { id, asset_class, venue, terms, instrument(sym) -> {...}, fetch<Kind>(sym, from, to, res) -> rows }
// Rows are arrays whose first element is the market event time (ms). The availability rule for each
// kind is stated in KIND_RULES and copied into every series' metadata.

import path from 'node:path';
import { getJson, postInfo, getZipCsv, pool } from './http.mjs';
import { MIN, HOUR, DAY, p, RES_MS } from './store.mjs';

export { RES_MS }; // defined in store.mjs so read-only modules do not pull in network code

// When may a decision use a row? (avail_ts = rule applied to event ts)
export const KIND_RULES = {
  kline: { cols: ['ts', 'o', 'h', 'l', 'c', 'qv', 'tbq'], units: 'price in quote ccy; qv = quote volume; tbq = taker buy quote volume (NaN where the venue does not publish it)', avail: 'ts + bar length (bar closes)' },
  premium: { cols: ['ts', 'o', 'h', 'l', 'c'], units: 'premium index as a fraction ((impact mid - index)/index)', avail: 'ts + bar length' },
  funding: { cols: ['ts', 'rate'], units: 'settled rate per interval as a fraction of position notional; positive = long pays short', avail: 'ts (settlement time; rate is final then)' },
  hlfunding: { cols: ['ts', 'rate', 'premium'], units: 'hourly settled rate (fraction) and the premium used; ts floored to the hour (raw ts has ms jitter)', avail: 'ts' },
  depth: { cols: ['ts', 'bid02', 'ask02', 'bid1', 'ask1', 'bid2', 'ask2'], units: 'notional (quote ccy) resting within ±0.2/1/2 % of mid; last snapshot inside each minute', avail: 'ts + 1 min' },
};

const BIN_TERMS = 'Binance public market data (data.binance.vision, fapi public endpoints). Free to download; redistribution not granted, research use only.';
const BYB_TERMS = 'Bybit V5 public market endpoints. Free, no key; redistribution not granted, research use only.';
const HL_TERMS = 'Hyperliquid public info endpoint. Free, no key. candleSnapshot returns only the latest 5000 candles per interval.';

const num = (x) => (x === '' || x == null ? NaN : Number(x));
const rawDir = (...a) => p('raw', ...a);

// ---------- Binance USD-M ----------
const binance = {
  id: 'binance', venue: 'binance', asset_class: 'crypto_perp', terms: BIN_TERMS,
  instrument: (s) => ({ venue_symbol: `${s}USDT`, contract: 'USDT-margined linear perpetual (USDⓈ-M)', base: s, quote: 'USDT', settle: 'USDT', funding_default_h: 8 }),
  async klinesApi(s, from, to, res) {
    const step = RES_MS[res], rows = [];
    for (let t = from; t < to;) {
      const a = await getJson(`https://fapi.binance.com/fapi/v1/klines?symbol=${s}USDT&interval=${res}&startTime=${t}&endTime=${to - 1}&limit=1500`);
      if (!a.length) break;
      for (const k of a) rows.push([k[0], num(k[1]), num(k[2]), num(k[3]), num(k[4]), num(k[7]), num(k[10])]);
      t = a.at(-1)[0] + step;
    }
    return rows;
  },
  // full months from data.binance.vision zips, the open month from the API
  async klines1m(s, from, to) {
    const months = [];
    for (let d = new Date(from); d.getTime() < to; d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1))) months.push(d);
    const rows = [];
    const parts = await pool(months, 3, async (d) => {
      const y = d.getUTCFullYear(), m = String(d.getUTCMonth() + 1).padStart(2, '0');
      const monthEnd = Date.UTC(y, d.getUTCMonth() + 1, 1);
      if (monthEnd > to) return this.klinesApi(s, d.getTime(), to, '1m');
      const txt = await getZipCsv(`https://data.binance.vision/data/futures/um/monthly/klines/${s}USDT/1m/${s}USDT-1m-${y}-${m}.zip`, rawDir('binance', 'klines1m', s));
      if (!txt) return this.klinesApi(s, d.getTime(), monthEnd, '1m'); // listing month or missing archive
      const out = [];
      for (const line of txt.split('\n')) {
        if (!line || line.startsWith('open_time')) continue;
        const k = line.split(',');
        out.push([Number(k[0]), num(k[1]), num(k[2]), num(k[3]), num(k[4]), num(k[7]), num(k[10])]);
      }
      return out;
    });
    for (const part of parts) if (Array.isArray(part)) rows.push(...part); else if (part?.error) throw new Error(part.error);
    return rows.filter((r) => r[0] >= from && r[0] < to);
  },
  async premium(s, from, to, res) {
    const step = RES_MS[res], rows = [];
    for (let t = from; t < to;) {
      const a = await getJson(`https://fapi.binance.com/fapi/v1/premiumIndexKlines?symbol=${s}USDT&interval=${res}&startTime=${t}&endTime=${to - 1}&limit=1500`);
      if (!a.length) break;
      for (const k of a) rows.push([k[0], num(k[1]), num(k[2]), num(k[3]), num(k[4])]);
      t = a.at(-1)[0] + step;
    }
    return rows;
  },
  async funding(s, from, to) {
    const rows = [];
    for (let t = from; t < to;) {
      const a = await getJson(`https://fapi.binance.com/fapi/v1/fundingRate?symbol=${s}USDT&startTime=${t}&endTime=${to - 1}&limit=1000`);
      if (!a.length) break;
      for (const f of a) rows.push([Math.round(f.fundingTime / 1000) * 1000, num(f.fundingRate)]);
      t = a.at(-1).fundingTime + 1;
      if (a.length < 1000) break;
    }
    return rows;
  },
  // bookDepth daily archive -> one row per minute (last snapshot in that minute)
  async depth(s, days) {
    const rows = [];
    const parts = await pool(days, 4, async (d) => {
      const ds = new Date(d).toISOString().slice(0, 10);
      const txt = await getZipCsv(`https://data.binance.vision/data/futures/um/daily/bookDepth/${s}USDT/${s}USDT-bookDepth-${ds}.zip`, rawDir('binance', 'bookDepth', s));
      if (!txt) return [];
      const snaps = new Map(); // snapshot ts -> {pct: notional}
      for (const line of txt.split('\n')) {
        if (!line || line.startsWith('timestamp')) continue;
        const [ts, pct, , notional] = line.split(',');
        const t = Date.parse(ts.replace(' ', 'T') + 'Z');
        let r = snaps.get(t);
        if (!r) snaps.set(t, (r = {}));
        r[pct] = Number(notional);
      }
      const byMin = new Map();
      for (const t of [...snaps.keys()].sort((a, b) => a - b)) byMin.set(Math.floor(t / MIN) * MIN, snaps.get(t)); // last snapshot wins
      return [...byMin.entries()].map(([m, r]) => [m, r['-0.20'], r['0.20'], r['-1.00'], r['1.00'], r['-2.00'], r['2.00']]);
    });
    for (const part of parts) if (Array.isArray(part)) rows.push(...part);
    return rows;
  },
};

// USDC/USDT conversion (spot) so USDC-settled Hyperliquid prices compare with USDT perps.
export async function usdcUsdt1h(from, to) {
  const rows = [];
  for (let t = from; t < to;) {
    const a = await getJson(`https://api.binance.com/api/v3/klines?symbol=USDCUSDT&interval=1h&startTime=${t}&endTime=${to - 1}&limit=1000`);
    if (!a.length) break;
    for (const k of a) rows.push([k[0], num(k[1]), num(k[2]), num(k[3]), num(k[4]), num(k[7]), num(k[10])]);
    t = a.at(-1)[0] + HOUR;
  }
  return rows;
}

// ---------- Bybit linear ----------
const BYB_IV = { '1m': '1', '1h': '60' };
const bybit = {
  id: 'bybit', venue: 'bybit', asset_class: 'crypto_perp', terms: BYB_TERMS,
  instrument: (s) => ({ venue_symbol: `${s}USDT`, contract: 'USDT linear perpetual (LinearPerpetual)', base: s, quote: 'USDT', settle: 'USDT', funding_default_h: 8 }),
  async klines(s, from, to, res, conc = 4) {
    const step = RES_MS[res], win = 1000 * step, wins = [];
    for (let t = from; t < to; t += win) wins.push(t);
    const parts = await pool(wins, conc, async (t) => {
      const end = Math.min(t + win, to) - 1;
      let j;
      for (let k = 0; k < 5; k++) { // retCode errors arrive with HTTP 200 (server busy): back off a few times, then give up
        j = await getJson(`https://api.bybit.com/v5/market/kline?category=linear&symbol=${s}USDT&interval=${BYB_IV[res]}&start=${t}&end=${end}&limit=1000`);
        if (j.retCode === 0) break;
        await new Promise((r) => setTimeout(r, 1000 * 2 ** k));
      }
      if (j.retCode !== 0) throw new Error(`bybit ${j.retMsg}`);
      return j.result.list.map((k) => [Number(k[0]), num(k[1]), num(k[2]), num(k[3]), num(k[4]), num(k[6]), NaN]);
    });
    const rows = [];
    for (const part of parts) if (Array.isArray(part)) rows.push(...part); else throw new Error(part.error);
    return rows;
  },
  async premium(s, from, to, res) {
    const step = RES_MS[res], win = 1000 * step, rows = [];
    for (let t = from; t < to; t += win) {
      const j = await getJson(`https://api.bybit.com/v5/market/premium-index-price-kline?category=linear&symbol=${s}USDT&interval=${BYB_IV[res]}&start=${t}&end=${Math.min(t + win, to) - 1}&limit=1000`);
      if (j.retCode !== 0) throw new Error(`bybit ${j.retMsg}`);
      for (const k of j.result.list) rows.push([Number(k[0]), num(k[1]), num(k[2]), num(k[3]), num(k[4])]);
    }
    return rows;
  },
  async funding(s, from, to) {
    const rows = [];
    let end = to - 1;
    for (let guard = 0; guard < 2000; guard++) {
      const j = await getJson(`https://api.bybit.com/v5/market/funding/history?category=linear&symbol=${s}USDT&startTime=${from}&endTime=${end}&limit=200`);
      const l = j.result?.list || [];
      if (!l.length) break;
      for (const f of l) rows.push([Number(f.fundingRateTimestamp), num(f.fundingRate)]);
      const oldest = Math.min(...l.map((f) => Number(f.fundingRateTimestamp)));
      if (oldest <= from || l.length < 200) break;
      end = oldest - 1;
    }
    return rows;
  },
};

// ---------- Hyperliquid ----------
const hyperliquid = {
  id: 'hyperliquid', venue: 'hyperliquid', asset_class: 'crypto_perp', terms: HL_TERMS,
  instrument: (s) => ({ venue_symbol: s, contract: 'USDC-margined perpetual (on-chain order book)', base: s, quote: 'USD (USDC collateral)', settle: 'USDC', funding_default_h: 1 }),
  async funding(s, from, to) {
    const rows = [];
    for (let t = from; t < to;) {
      const a = await postInfo({ type: 'fundingHistory', coin: s, startTime: t, endTime: to });
      if (!a.length) break;
      for (const f of a) rows.push([Math.floor(f.time / HOUR) * HOUR, num(f.fundingRate), num(f.premium)]);
      const next = a.at(-1).time + 1;
      if (next <= t || a.length < 2) break;
      t = next;
      await new Promise((r) => setTimeout(r, 250));
    }
    return rows;
  },
  async klines(s, res) {
    const a = await postInfo({ type: 'candleSnapshot', req: { coin: s, interval: res, startTime: 0, endTime: Date.now() } });
    return a.map((k) => [k.t, num(k.o), num(k.h), num(k.l), num(k.c), num(k.v) * num(k.c), NaN]);
  },
};

export const ADAPTERS = { binance, bybit, hyperliquid };

// Placeholder contract for later asset classes. Registering one only needs the same shape;
// nothing below is fetched today.
export const FUTURE_ADAPTERS = [
  { id: 'tradfi_futures', asset_class: 'tradfi', status: 'interface_only', note: 'CME style dated futures: needs roll calendar + contract multiplier in instrument()' },
  { id: 'tokenized_rwa', asset_class: 'rwa', status: 'interface_only', note: 'tokenized treasuries / equities: NAV time + market price; availability = NAV publish time' },
  { id: 'onchain_perp', asset_class: 'onchain_perp', status: 'interface_only', note: 'other on-chain perps (Lighter, Extended, ...): SWAN Postgres venue_market_hourly is the existing hourly source' },
];

export { rawDir, path };
