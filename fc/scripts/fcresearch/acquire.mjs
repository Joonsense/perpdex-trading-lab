#!/usr/bin/env node
// Historical data acquisition for fcresearch. Public, free sources only; no keys; no Postgres writes.
//   node scripts/fcresearch/acquire.mjs [--only binance,bybit,hyperliquid,tardis,depth] [--force]
// Resumable: a series already on disk is skipped unless --force. Failures are logged and skipped
// (no endless retries), and appear in catalog.json under failures.

import fs from 'node:fs';
import { ADAPTERS, KIND_RULES, RES_MS, usdcUsdt1h } from '../../lib/fcresearch/adapters.mjs';
import { writeSeries, seriesPath, writeJson, readJson, p, DAY, HOUR } from '../../lib/fcresearch/store.mjs';
import { stats, pool } from '../../lib/fcresearch/http.mjs';
import { tardisBookSample } from '../../lib/fcresearch/samples.mjs';
import { buildCatalog } from '../../lib/fcresearch/catalog.mjs';
import { STUDY_END } from '../../lib/fcresearch/period.mjs';

export const UNIVERSE = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'BNB', 'LINK', 'AVAX', 'SUI', 'HYPE'];
export const PERIOD = {
  h1_from: Date.UTC(2023, 5, 1),   // 1h tier: Binance/Bybit klines, premium, funding; HL funding
  m1_from: Date.UTC(2025, 10, 1),  // 1m tier: Binance (archives) + Bybit (API)
  depth_days: 45,                   // Binance bookDepth daily archives
  end: STUDY_END,                   // exclusive, today 00:00Z unless FC_END pins it
};

const args = process.argv.slice(2);
const force = args.includes('--force');
const only = (args[args.indexOf('--only') + 1] || '').split(',').filter(Boolean);
const want = (k) => !only.length || only.includes(k);
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

const fetchedAt = new Date().toISOString();
function save(adapter, sym, kind, res, rows, extra = {}) {
  const rule = KIND_RULES[kind];
  const inst = adapter.instrument ? adapter.instrument(sym) : {};
  return writeSeries({
    venue: adapter.venue, symbol: sym, kind, res, cols: rule.cols, step_ms: res === 'event' ? null : RES_MS[res],
    merge: force, ...inst, source: adapter.id, asset_class: adapter.asset_class, units: rule.units, normalized_units: rule.units,
    availability_rule: rule.avail, license: adapter.terms, fetched_at: fetchedAt, ...extra,
  }, rows);
}
const have = (venue, sym, kind, res) => !force && fs.existsSync(seriesPath(venue, sym, kind, res) + '.json');

async function job(label, venue, sym, kind, res, fn, extra) {
  if (have(venue, sym, kind, res)) return log('skip', label);
  try {
    const rows = await fn();
    const m = save(ADAPTERS[venue] || extra.adapter, sym, kind, res, rows, extra?.meta);
    log('ok', label, m.rows, m.dq.grade, m.dq.missing_frac ?? '');
  } catch (e) { log('FAIL', label, e.message); failures.push({ label, error: e.message }); }
}
const failures = [];

const { h1_from, m1_from, end } = PERIOD;
const tasks = [];

if (want('binance')) tasks.push(async () => {
  const b = ADAPTERS.binance;
  for (const s of UNIVERSE) {
    await job(`binance ${s} kline 1h`, 'binance', s, 'kline', '1h', () => b.klinesApi(s, h1_from, end, '1h'));
    await job(`binance ${s} premium 1h`, 'binance', s, 'premium', '1h', () => b.premium(s, h1_from, end, '1h'));
    await job(`binance ${s} funding`, 'binance', s, 'funding', 'event', () => b.funding(s, h1_from, end));
    await job(`binance ${s} kline 1m`, 'binance', s, 'kline', '1m', () => b.klines1m(s, m1_from, end));
  }
  await job('binance USDC kline 1h (spot USDCUSDT)', 'binance', 'USDC', 'kline', '1h', () => usdcUsdt1h(h1_from, end), { meta: { venue_symbol: 'USDCUSDT', contract: 'spot', base: 'USDC', quote: 'USDT', settle: 'spot' } });
});

if (want('bybit')) tasks.push(async () => {
  const y = ADAPTERS.bybit;
  for (const s of UNIVERSE) {
    await job(`bybit ${s} kline 1h`, 'bybit', s, 'kline', '1h', () => y.klines(s, h1_from, end, '1h'));
    await job(`bybit ${s} premium 1h`, 'bybit', s, 'premium', '1h', () => y.premium(s, h1_from, end, '1h'));
    await job(`bybit ${s} funding`, 'bybit', s, 'funding', 'event', () => y.funding(s, h1_from, end));
    await job(`bybit ${s} kline 1m`, 'bybit', s, 'kline', '1m', () => y.klines(s, m1_from, end, '1m', 6));
  }
});

if (want('hyperliquid')) tasks.push(async () => {
  const h = ADAPTERS.hyperliquid;
  for (const s of UNIVERSE) {
    await job(`hl ${s} funding`, 'hyperliquid', s, 'hlfunding', 'event', () => h.funding(s, h1_from, end));
    await job(`hl ${s} kline 1h`, 'hyperliquid', s, 'kline', '1h', async () => (await h.klines(s, '1h')).filter((r) => r[0] < end), { meta: { coverage_note: 'API keeps only the latest 5000 candles' } });
    await job(`hl ${s} kline 1m`, 'hyperliquid', s, 'kline', '1m', async () => (await h.klines(s, '1m')).filter((r) => r[0] < end), { meta: { coverage_note: 'API keeps only the latest 5000 candles (~3.5 days)' } });
  }
});

if (want('depth')) tasks.push(async () => {
  const b = ADAPTERS.binance;
  const days = [];
  for (let d = end - PERIOD.depth_days * DAY; d < end - DAY; d += DAY) days.push(d);
  for (const s of UNIVERSE) await job(`binance ${s} depth 1m`, 'binance', s, 'depth', '1m', () => b.depth(s, days), { meta: { coverage_note: `bookDepth daily archives, ${PERIOD.depth_days} days` } });
});

if (want('tardis')) tasks.push(async () => {
  const file = p('samples', 'tardis_book.json');
  const prev = force ? [] : readJson(file, []);
  const done = new Set(prev.map((r) => `${r.venue}|${r.symbol}|${r.day}`));
  const plan = [];
  for (const day of ['2026-06-01', '2026-08-01', '2026-10-01', '2026-11-01'])
    for (const venue of ['binance', 'bybit', 'hyperliquid'])
      for (const s of ['BTC', 'ETH', 'SOL', 'DOGE', 'HYPE']) if (!done.has(`${venue}|${s}|${day}`)) plan.push({ venue, s, day });
  const res = await pool(plan, 3, async ({ venue, s, day }) => {
    const r = await tardisBookSample(venue, s, day);
    log('tardis', venue, s, day, r.snapshots_used, r.spread_bps.p50);
    return r;
  });
  writeJson(file, [...prev, ...res.filter((r) => r && !r.error && r.snapshots_used > 0)]);
});

// Only acquire when run directly; importing UNIVERSE / PERIOD must never touch the network.
if (import.meta.url === `file://${process.argv[1]}`) {
  log('start', tasks.length, 'source groups');
  await Promise.all(tasks.map((t) => t()));
  const cat = buildCatalog({ failures, http: { requests: stats.requests, retries: stats.retries, failures: stats.failures.slice(0, 50) }, period: PERIOD, universe: UNIVERSE });
  log('catalog', cat.series.length, 'series;', failures.length, 'failures;', stats.requests, 'requests');
}
