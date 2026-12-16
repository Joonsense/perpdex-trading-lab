#!/usr/bin/env node
// Broad universe acquisition for the cross section studies: every Binance USDT-M perpetual that has a monthly
// archive (delisted contracts included, so no survivorship bias), daily klines and settled funding.
// Public data.binance.vision archives and its bucket listing only. No keys, no orders, no Postgres.
//   node scripts/fcresearch/breadth_acquire.mjs [--limit N] [--only SOL,ETH] [--from 2019-09 --to 2023-06 --out sym_pre]
// Resumable: an extracted month CSV on disk is never downloaded again.
import fs from 'node:fs';
import { getText, getZipCsv, pool, stats } from '../../lib/fcresearch/http.mjs';
import { p, writeJson } from '../../lib/fcresearch/store.mjs';
import { BREADTH } from '../../lib/fcresearch/breadth.mjs';

const args = process.argv.slice(2);
const arg = (k) => (args.includes(k) ? args[args.indexOf(k) + 1] : null);
const limit = Number(arg('--limit')) || Infinity;
const only = (arg('--only') || '').split(',').filter(Boolean).map((s) => `${s}USDT`);
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const LIST = 'https://s3-ap-northeast-1.amazonaws.com/data.binance.vision?delimiter=/&prefix=data/futures/um/monthly/';

async function listAll(prefix, tag) {
  const out = [];
  let marker = '';
  for (let i = 0; i < 50; i++) {
    const xml = await getText(`${LIST}${prefix}${marker ? `&marker=${marker}` : ''}`);
    const re = new RegExp(`<${tag}>([^<]*)</${tag}>`, 'g');
    for (const m of xml.matchAll(re)) out.push(m[1]);
    const next = xml.match(/<NextMarker>([^<]*)<\/NextMarker>/)?.[1];
    if (!/<IsTruncated>true/.test(xml) || !next) break;
    marker = encodeURIComponent(next).replace(/%2F/g, '/');
  }
  return out;
}

const monthKey = (t) => new Date(t).toISOString().slice(0, 7);
const winFrom = arg('--from') || monthKey(BREADTH.data_from), winTo = arg('--to') || monthKey(BREADTH.data_to);
const outDir = arg('--out') || 'sym';
if (!/^[a-z_]+$/.test(outDir)) throw new Error('--out must be a plain directory name');
const inWindow = (ym) => ym >= winFrom && ym < winTo;

async function symbolData(sym) {
  const kKeys = (await listAll(`klines/${sym}/1d/`, 'Key')).filter((k) => k.endsWith('.zip'));
  const fKeys = (await listAll(`fundingRate/${sym}/`, 'Key')).filter((k) => k.endsWith('.zip'));
  const months = (keys) => keys.map((k) => k.match(/(\d{4}-\d{2})\.zip$/)?.[1]).filter((m) => m && inWindow(m));
  const k = [], f = [];
  for (const ym of months(kKeys)) {
    const txt = await getZipCsv(`https://data.binance.vision/data/futures/um/monthly/klines/${sym}/1d/${sym}-1d-${ym}.zip`, p('raw', 'bv', 'klines1d', sym));
    for (const line of (txt || '').split('\n')) {
      const c = line.split(',');
      if (!/^\d{12,}$/.test(c[0])) continue; // header or blank (old archives have no header)
      k.push([+c[0], +c[1], +c[2], +c[3], +c[4], +c[7]]);
    }
  }
  for (const ym of months(fKeys)) {
    const txt = await getZipCsv(`https://data.binance.vision/data/futures/um/monthly/fundingRate/${sym}/${sym}-fundingRate-${ym}.zip`, p('raw', 'bv', 'funding', sym));
    for (const line of (txt || '').split('\n')) {
      const c = line.split(',');
      if (!/^\d{12,}$/.test(c[0])) continue;
      f.push([+c[0], +c[2]]);
    }
  }
  k.sort((a, b) => a[0] - b[0]); f.sort((a, b) => a[0] - b[0]);
  // first archived month start = earliest kline we hold; a listing is only "known" if it is after data_from
  const firstArchived = kKeys.map((x) => x.match(/(\d{4}-\d{2})\.zip$/)?.[1]).filter(Boolean).sort()[0] || null;
  return { sym, first_archived_month: firstArchived, k, f };
}

const t0 = Date.now();
const all = (await listAll('klines/', 'Prefix')).map((x) => x.split('/').at(-2));
let syms = all.filter((s) => /^[A-Z0-9]+USDT$/.test(s));
if (only.length) syms = syms.filter((s) => only.includes(s));
syms = syms.slice(0, limit);
log(`symbols ${syms.length} (of ${all.length} archive prefixes)`);
fs.mkdirSync(p('breadth', outDir), { recursive: true });
let done = 0, empty = 0;
const res = await pool(syms, 12, async (sym) => {
  const d = await symbolData(sym);
  if (d.k.length) writeJson(p('breadth', outDir, `${sym}.json`), { ...d, fetched_at: new Date().toISOString() });
  else empty++;
  if (++done % 50 === 0) log(`${done}/${syms.length} requests ${stats.requests} retries ${stats.retries}`);
  return d.k.length;
});
const errors = res.map((r, i) => (r?.error ? { sym: syms[i], error: r.error } : null)).filter(Boolean);
writeJson(p('breadth', outDir === 'sym' ? 'acquire.json' : `acquire_${outDir}.json`), {
  at: new Date().toISOString(), from: winFrom, to: winTo, symbols: syms.length, empty, errors,
  requests: stats.requests, retries: stats.retries, seconds: Math.round((Date.now() - t0) / 1000),
  source: 'data.binance.vision monthly klines 1d + fundingRate, USDT-M perpetuals incl. delisted. Research use only.',
});
log(`done ${syms.length} symbols, empty ${empty}, errors ${errors.length}, ${Math.round((Date.now() - t0) / 1000)}s`);
