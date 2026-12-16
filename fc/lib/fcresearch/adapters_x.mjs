// Adapters for the expansion hypotheses (spot/perp basis, stablecoin pegs, option implied vol, on-chain rates).
// Same contract as adapters.mjs: public endpoints only, no keys, rows start with the event time (ms).
import { getJson } from './http.mjs';
import { HOUR, DAY } from './store.mjs';

const num = (x) => (x === '' || x == null ? NaN : Number(x));

export const KIND_RULES_X = {
  kline: { cols: ['ts', 'o', 'h', 'l', 'c', 'qv', 'tbq'], units: 'price in quote ccy; qv = quote volume; tbq = taker buy quote volume', avail: 'ts + bar length (bar closes)' },
  dvol: { cols: ['ts', 'o', 'h', 'l', 'c'], units: 'Deribit DVOL: 30 day implied volatility index, annualized percent', avail: 'ts + bar length' },
  apy: { cols: ['ts', 'apy', 'apy_base', 'apy_reward', 'tvl_usd'], units: 'pool APY in percent per year (DefiLlama daily snapshot); tvl in USD', avail: 'ts + 1 day (daily snapshot is published after the day)' },
};

export const SPOT_TERMS = 'Binance spot public klines (api.binance.com /api/v3/klines). Free, no key; research use only.';
export const DERIBIT_TERMS = 'Deribit public API get_volatility_index_data. Free, no key; research use only.';
export const LLAMA_TERMS = 'DefiLlama yields API (yields.llama.fi), open data; cite DefiLlama.';

// Binance spot 1h klines (pair = base + quote, e.g. BTCUSDT, FDUSDUSDT)
export async function spotKlines(pair, from, to, res = '1h') {
  const step = res === '1h' ? HOUR : 60_000, rows = [];
  for (let t = from; t < to;) {
    let a;
    try { a = await getJson(`https://api.binance.com/api/v3/klines?symbol=${pair}&interval=${res}&startTime=${t}&endTime=${to - 1}&limit=1000`); }
    catch (e) { if (e.status === 400) return rows; throw e; } // pair not listed
    if (!a.length) { // listed later than `t`: jump to the first bar after t, stop when none
      if (rows.length) break;
      t += 1000 * step;
      continue;
    }
    for (const k of a) rows.push([k[0], num(k[1]), num(k[2]), num(k[3]), num(k[4]), num(k[7]), num(k[10])]);
    t = a.at(-1)[0] + step;
  }
  return rows;
}

// Binance spot trading status per pair ('TRADING', 'BREAK', ... or null when the symbol is unknown). One public call.
export async function spotStatus(pairs) {
  const d = await getJson(`https://api.binance.com/api/v3/exchangeInfo?symbols=${encodeURIComponent(JSON.stringify(pairs))}`);
  const out = Object.fromEntries(pairs.map((p) => [p, null]));
  for (const x of d.symbols || []) out[x.symbol] = x.status;
  return out;
}

// Deribit DVOL (BTC, ETH), 1h resolution, 1000 points per call walking backwards via `continuation`
export async function dvol(cur, from, to) {
  const rows = [];
  let end = to;
  for (let guard = 0; guard < 400; guard++) {
    const j = await getJson(`https://www.deribit.com/api/v2/public/get_volatility_index_data?currency=${cur}&start_timestamp=${from}&end_timestamp=${end}&resolution=3600`);
    const d = j.result?.data || [];
    for (const k of d) rows.push([k[0], num(k[1]), num(k[2]), num(k[3]), num(k[4])]);
    const cont = j.result?.continuation;
    if (!d.length || !cont || cont <= from) break;
    end = cont;
  }
  return rows.filter((r) => r[0] >= from && r[0] < to);
}

// DefiLlama pool history (daily)
export async function poolChart(pool, from, to) {
  const j = await getJson(`https://yields.llama.fi/chart/${pool}`);
  return (j.data || []).map((x) => [Math.floor(Date.parse(x.timestamp) / DAY) * DAY, num(x.apy), num(x.apyBase), num(x.apyReward), num(x.tvlUsd)]).filter((r) => r[0] >= from && r[0] < to);
}

// The pools tracked for the on-chain rate hypothesis (Ethereum mainnet, largest by TVL on 2026-11-18)
export const POOLS = [
  { sym: 'AAVE_USDT', pool: 'f981a304-bb6c-45b8-b0c5-fd2f515ad23a', project: 'aave-v3', asset: 'USDT', chain: 'Ethereum', title: 'Aave v3 USDT supply' },
  { sym: 'AAVE_USDC', pool: 'aa70268e-4b52-42bf-a116-608b370f9501', project: 'aave-v3', asset: 'USDC', chain: 'Ethereum', title: 'Aave v3 USDC supply' },
  { sym: 'SUSDE', pool: '66985a81-9c51-46ca-9977-42b4fe7bc6df', project: 'ethena-usde', asset: 'sUSDe', chain: 'Ethereum', title: 'Ethena sUSDe staking (funding backed)' },
  { sym: 'SUSDS', pool: 'd8c4eff5-c8a9-46fc-a888-057c4c668e72', project: 'sky-lending', asset: 'sUSDS', chain: 'Ethereum', title: 'Sky savings rate (sUSDS, T-bill like)' },
];
export const STABLES = ['USDC', 'FDUSD', 'TUSD', 'USDP', 'USDE'];
