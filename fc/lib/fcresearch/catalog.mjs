// Catalog of every stored series + cross-venue instrument identity checks.

import fs from 'node:fs';
import path from 'node:path';
import { p, readJson, writeJson, readSeries } from './store.mjs';

export function listSeries() {
  const out = [];
  const root = p('series');
  if (!fs.existsSync(root)) return out;
  for (const v of fs.readdirSync(root)) for (const s of fs.readdirSync(path.join(root, v))) {
    for (const f of fs.readdirSync(path.join(root, v, s))) if (f.endsWith('.json')) {
      const m = readJson(path.join(root, v, s, f));
      if (m) { const { largest_gaps, ...dq } = m.dq || {}; out.push({ ...m, dq: { ...dq, largest_gaps } }); }
    }
  }
  return out;
}

export function buildCatalog(extra = {}) {
  const prev = readJson(p('catalog.json'), {});
  const series = listSeries();
  const cat = { built_at: new Date().toISOString(), ...prev, ...extra, series, instruments: verifyInstruments(), samples: { tardis_book: readJson(p('samples', 'tardis_book.json'), []).length } };
  cat.built_at = new Date().toISOString();
  writeJson(p('catalog.json'), cat);
  return cat;
}

// Is BTCUSDT on Binance the same thing as BTCUSDT on Bybit and BTC on Hyperliquid?
// Checks on overlapping 1h closes: median price gap (after USDC->USDT for Hyperliquid) and hourly return correlation.
export function verifyInstruments() {
  const res = [];
  const syms = new Set(listSeriesNames('binance'));
  const usdc = readSeries('binance', 'USDC', 'kline', '1h');
  const usdcAt = new Map();
  if (usdc) for (let i = 0; i < usdc.n; i++) usdcAt.set(usdc.col.ts[i], usdc.col.c[i]);
  for (const s of syms) {
    if (s === 'USDC') continue;
    const a = readSeries('binance', s, 'kline', '1h');
    if (!a) continue;
    const at = new Map(); for (let i = 0; i < a.n; i++) at.set(a.col.ts[i], a.col.c[i]);
    for (const v of ['bybit', 'hyperliquid']) {
      const b = readSeries(v, s, 'kline', '1h');
      if (!b) { res.push({ symbol: s, a: 'binance', b: v, status: 'no_data' }); continue; }
      const gaps = [], ra = [], rb = [];
      let prevA = null, prevB = null;
      for (let i = 0; i < b.n; i++) {
        const t = b.col.ts[i], pa = at.get(t);
        let pb = b.col.c[i];
        if (v === 'hyperliquid') { const u = usdcAt.get(t); if (u) pb *= u; else { prevA = prevB = null; continue; } }
        if (!pa || !pb) { prevA = prevB = null; continue; }
        gaps.push(((pb - pa) / pa) * 1e4);
        if (prevA) { ra.push(Math.log(pa / prevA)); rb.push(Math.log(pb / prevB)); }
        prevA = pa; prevB = pb;
      }
      const med = median(gaps.map(Math.abs)), corr = pearson(ra, rb);
      const ok = gaps.length > 100 && med < 30 && corr > 0.95;
      res.push({ symbol: s, a: 'binance', b: v, overlap_h: gaps.length, median_abs_gap_bps: +med.toFixed(2), median_gap_bps: +median(gaps).toFixed(2), ret_corr: +corr.toFixed(4), status: ok ? 'same_underlying' : 'check_failed', note: v === 'hyperliquid' ? 'HL quoted in USD/USDC; converted with Binance spot USDCUSDT' : 'both USDT linear' });
    }
  }
  writeJson(p('instruments.json'), res);
  return res;
}

function listSeriesNames(venue) {
  try { return fs.readdirSync(p('series', venue)); } catch { return []; }
}
export function median(a) { if (!a.length) return NaN; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; }
export function pearson(x, y) {
  const n = x.length; if (n < 3) return NaN;
  let mx = 0, my = 0; for (let i = 0; i < n; i++) { mx += x[i]; my += y[i]; } mx /= n; my /= n;
  let sxy = 0, sxx = 0, syy = 0; for (let i = 0; i < n; i++) { const a = x[i] - mx, b = y[i] - my; sxy += a * b; sxx += a * a; syy += b * b; }
  return sxy / Math.sqrt(sxx * syy);
}
