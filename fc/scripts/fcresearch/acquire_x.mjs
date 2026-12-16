#!/usr/bin/env node
// Public data for the expansion hypotheses. No keys, no orders. Skips series already stored (--force refetches).
//   node scripts/fcresearch/acquire_x.mjs [--only spot,stables,dvol,apy] [--force]
import fs from 'node:fs';
import { writeSeries, seriesPath } from '../../lib/fcresearch/store.mjs';
import { KIND_RULES_X, SPOT_TERMS, DERIBIT_TERMS, LLAMA_TERMS, spotKlines, dvol, poolChart, POOLS, STABLES } from '../../lib/fcresearch/adapters_x.mjs';
import { stats } from '../../lib/fcresearch/http.mjs';
import { RES_MS, DAY } from '../../lib/fcresearch/store.mjs';
import { STUDY_END } from '../../lib/fcresearch/period.mjs';

const UNIVERSE = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'BNB', 'LINK', 'AVAX', 'SUI', 'HYPE'];
const from = Date.UTC(2023, 5, 1), end = STUDY_END;
const args = process.argv.slice(2);
const force = args.includes('--force');
const only = (args[args.indexOf('--only') + 1] || '').split(',').filter((x) => x && !x.startsWith('--'));
const want = (k) => !only.length || only.includes(k);
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const fetchedAt = new Date().toISOString();
const failures = [];

async function job(label, meta, fn) {
  if (!force && fs.existsSync(seriesPath(meta.venue, meta.symbol, meta.kind, meta.res) + '.json')) return log('skip', label);
  try {
    const rows = await fn();
    if (!rows.length) { log('empty', label); failures.push({ label, error: 'no rows (not listed)' }); return; }
    const rule = KIND_RULES_X[meta.kind];
    const m = writeSeries({ cols: rule.cols, units: rule.units, availability_rule: rule.avail, normalized_units: rule.units, fetched_at: fetchedAt, merge: force, step_ms: meta.res === '1d' ? DAY : RES_MS[meta.res], ...meta }, rows);
    log('ok', label, m.rows, m.dq.grade, m.dq.missing_frac ?? '');
  } catch (e) { log('FAIL', label, e.message); failures.push({ label, error: e.message }); }
}

if (want('spot')) for (const s of UNIVERSE)
  await job(`spot ${s}USDT 1h`, { venue: 'binance_spot', symbol: s, kind: 'kline', res: '1h', venue_symbol: `${s}USDT`, contract: 'spot', base: s, quote: 'USDT', settle: 'spot', source: 'binance_spot', asset_class: 'crypto_spot', license: SPOT_TERMS }, () => spotKlines(`${s}USDT`, from, end));
if (want('stables')) for (const s of STABLES)
  await job(`spot ${s}USDT 1h`, { venue: 'binance_spot', symbol: s, kind: 'kline', res: '1h', venue_symbol: `${s}USDT`, contract: 'spot stablecoin pair', base: s, quote: 'USDT', settle: 'spot', source: 'binance_spot', asset_class: 'stablecoin', license: SPOT_TERMS }, () => spotKlines(`${s}USDT`, from, end));
if (want('dvol')) for (const c of ['BTC', 'ETH'])
  await job(`deribit ${c} DVOL 1h`, { venue: 'deribit', symbol: c, kind: 'dvol', res: '1h', venue_symbol: `${c} DVOL`, contract: 'volatility index (not tradable itself)', source: 'deribit', asset_class: 'crypto_option_iv', license: DERIBIT_TERMS }, () => dvol(c, from, end));
if (want('apy')) for (const P of POOLS)
  await job(`llama ${P.sym} apy 1d`, { venue: 'defillama', symbol: P.sym, kind: 'apy', res: '1d', venue_symbol: P.pool, contract: P.title, project: P.project, chain: P.chain, base: P.asset, source: 'defillama', asset_class: 'onchain_rate', license: LLAMA_TERMS }, () => poolChart(P.pool, from, end));
log('done', stats.requests, 'requests', failures.length, 'failures', JSON.stringify(failures));
