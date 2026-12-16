// Tardis free samples (first day of each month, no key). We stream only the head of each file and keep
// derived statistics (spread, cost to walk the book for given sizes). Raw rows are not stored or
// redistributed. This is the only order book evidence we have outside Binance bookDepth, and it is a
// sample of a few minutes per month, not a continuous record.

import { spawn } from 'node:child_process';
import { assertPublic } from './http.mjs';

const TARDIS_EX = { binance: ['binance-futures', (s) => `${s}USDT`], bybit: ['bybit', (s) => `${s}USDT`], hyperliquid: ['hyperliquid', (s) => s] };

function streamHead(url, maxLines, onLine) {
  assertPublic(url);
  return new Promise((resolve) => {
    const sh = spawn('sh', ['-c', 'curl -sL -m 180 "$0" | gunzip 2>/dev/null', url]);
    let buf = '', n = 0, done = false;
    const finish = () => { if (!done) { done = true; sh.kill('SIGTERM'); resolve(n); } };
    sh.stdout.on('data', (d) => {
      if (done) return;
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        onLine(line, n++);
        if (n >= maxLines) return finish();
      }
    });
    sh.on('close', finish);
  });
}

// cost (bps vs mid) of a taker market order of `usd` notional on one side
function walk(levels, mid, usd) {
  let left = usd, cost = 0;
  for (const [px, sz] of levels) {
    const take = Math.min(left, px * sz);
    cost += take * Math.abs(px - mid) / mid;
    left -= take;
    if (left <= 1e-9) return (cost / usd) * 1e4;
  }
  return null; // not enough depth in 25 levels
}

const q = (a, f) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return +s[Math.min(s.length - 1, Math.floor(f * s.length))].toFixed(3); };

export async function tardisBookSample(venue, sym, ymd, { maxLines = 300_000, every = 50, sizes = [1_000, 10_000, 100_000] } = {}) {
  const [ex, f] = TARDIS_EX[venue];
  const [y, m, d] = ymd.split('-');
  const url = `https://datasets.tardis.dev/v1/${ex}/book_snapshot_25/${y}/${m}/${d}/${f(sym)}.csv.gz`;
  const spread = [], cost = Object.fromEntries(sizes.map((s) => [s, []]));
  let t0 = null, t1 = null, cols = null, used = 0;
  const lines = await streamHead(url, maxLines, (line, i) => {
    if (i === 0) { cols = line.split(','); return; }
    if (i % every) return;
    const a = line.split(',');
    const ts = Number(a[2]) / 1000;
    t0 ??= ts; t1 = ts;
    const asks = [], bids = [];
    for (let k = 0; k < 25; k++) {
      const ai = cols.indexOf(`asks[${k}].price`), bi = cols.indexOf(`bids[${k}].price`);
      if (ai > 0 && a[ai]) asks.push([Number(a[ai]), Number(a[ai + 1])]);
      if (bi > 0 && a[bi]) bids.push([Number(a[bi]), Number(a[bi + 1])]);
    }
    if (!asks.length || !bids.length) return;
    const mid = (asks[0][0] + bids[0][0]) / 2;
    spread.push(((asks[0][0] - bids[0][0]) / mid) * 1e4);
    for (const s of sizes) { const c = walk(asks, mid, s); if (c != null) cost[s].push(c); }
    used++;
  });
  return {
    venue, symbol: sym, day: ymd, source: url, lines_read: lines, snapshots_used: used,
    window: t0 ? [new Date(t0).toISOString(), new Date(t1).toISOString()] : null,
    spread_bps: { p50: q(spread, 0.5), p90: q(spread, 0.9), p99: q(spread, 0.99) },
    taker_cost_bps_vs_mid: Object.fromEntries(sizes.map((s) => [s, { p50: q(cost[s], 0.5), p90: q(cost[s], 0.9), n: cost[s].length }])),
    terms: 'Tardis.dev free sample (first day of month). Evaluation use; derived stats only kept, raw not redistributed.',
  };
}
