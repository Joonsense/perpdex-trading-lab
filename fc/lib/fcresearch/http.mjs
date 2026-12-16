// Public HTTP only. No API keys, no auth headers, no signing, no order endpoints.
// getJson / postInfo refuse any URL that is not a known public market data path (checked in tests).

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ALLOWED = [
  /^https:\/\/fapi\.binance\.com\/fapi\/v1\/(klines|premiumIndexKlines|premiumIndex|fundingRate|exchangeInfo|fundingInfo)\b/,
  /^https:\/\/api\.binance\.com\/api\/v3\/(klines|exchangeInfo)\b/,
  /^https:\/\/data\.binance\.vision\/data\//,
  // public bucket listing of the same archive (symbol and month discovery, delisted contracts included)
  /^https:\/\/s3-ap-northeast-1\.amazonaws\.com\/data\.binance\.vision\?delimiter=\/&prefix=data\/futures\/um\/monthly\/(klines|fundingRate)\/[A-Z0-9]*\/?(1d\/)?(&marker=[\w%\/.-]*)?$/,
  /^https:\/\/api\.bybit\.com\/v5\/market\/(kline|premium-index-price-kline|funding\/history|instruments-info)\b/,
  /^https:\/\/api\.hyperliquid\.xyz\/info$/,
  /^https:\/\/datasets\.tardis\.dev\/v1\//,
  /^https:\/\/www\.deribit\.com\/api\/v2\/public\/get_volatility_index_data\?/,
  /^https:\/\/yields\.llama\.fi\/chart\/[0-9a-f-]{36}$/,
  // token unlock schedules (free dataset bucket) and token symbol lookup (free)
  /^https:\/\/defillama-datasets\.llama\.fi\/(emissionsProtocolsList|emissions\/[a-z0-9._-]+)$/,
  /^https:\/\/coins\.llama\.fi\/prices\/current\/[\w:.,-]+$/,
];
// Hyperliquid /info is shared by account queries; only these market data types may be posted.
const HL_TYPES = new Set(['fundingHistory', 'candleSnapshot', 'meta', 'metaAndAssetCtxs']);

export function assertPublic(url) {
  if (!ALLOWED.some((re) => re.test(url))) throw new Error(`blocked non-public url ${url}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const stats = { requests: 0, retries: 0, failures: [] };

async function withRetry(label, fn, tries = 5) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { stats.requests++; return await fn(); } catch (e) {
      last = e;
      if (e.status && e.status < 500 && e.status !== 429 && e.status !== 418) break; // 4xx other than rate limit: do not retry
      if ((e.status === 429 || e.status === 418) && process.env.FC_STOP_ON_429 === '1') {
        // unattended refresh shares the IP limit with the live collectors: stop the whole run on the first rate limit
        console.error(`STOP rate limited ${e.status} ${label}`);
        process.exit(75);
      }
      stats.retries++;
      await sleep(Math.min(30_000, 800 * 2 ** i));
    }
  }
  stats.failures.push({ label, error: String(last?.message || last) });
  throw last;
}

export async function getJson(url) {
  assertPublic(url);
  return withRetry(url, async () => {
    const r = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    if (!r.ok) { const e = new Error(`${r.status} ${url}`); e.status = r.status; throw e; }
    return r.json();
  });
}

export async function getText(url) {
  assertPublic(url);
  return withRetry(url, async () => {
    const r = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    if (!r.ok) { const e = new Error(`${r.status} ${url}`); e.status = r.status; throw e; }
    return r.text();
  });
}

export async function postInfo(body) {
  const url = 'https://api.hyperliquid.xyz/info';
  assertPublic(url);
  if (!HL_TYPES.has(body.type)) throw new Error(`blocked hyperliquid info type ${body.type}`);
  return withRetry(`hl:${body.type}:${body.coin || body.req?.coin}`, async () => {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
    if (!r.ok) { const e = new Error(`${r.status} hl ${body.type}`); e.status = r.status; throw e; }
    return r.json();
  });
}

// Downloads a zip into its own directory, unzips there, returns the extracted CSV text (or null on 404).
export async function getZipCsv(url, dir) {
  assertPublic(url);
  fs.mkdirSync(dir, { recursive: true });
  const name = path.basename(url);
  const zip = path.join(dir, name);
  const csvName = name.replace(/\.zip$/, '.csv');
  const csv = path.join(dir, csvName);
  if (!fs.existsSync(csv)) {
    try {
      await withRetry(url, async () => {
        const r = await fetch(url, { signal: AbortSignal.timeout(120_000) });
        if (!r.ok) { const e = new Error(`${r.status} ${url}`); e.status = r.status; throw e; }
        fs.writeFileSync(zip, Buffer.from(await r.arrayBuffer()));
      }, 3);
    } catch (e) { if (e.status === 404) return null; throw e; }
    execFileSync('unzip', ['-o', '-q', zip, '-d', dir]);
    fs.unlinkSync(zip);
  }
  return fs.existsSync(csv) ? fs.readFileSync(csv, 'utf8') : null;
}

// Tiny promise pool.
export async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < items.length) { const k = i++; try { out[k] = await fn(items[k], k); } catch (e) { out[k] = { error: String(e.message || e) }; } }
  }));
  return out;
}
