// L2 books for fcarb: one store per (venue, coin), snapshot or delta fed, sorted levels built lazily on read.
// Pure: no sockets here (scripts/fcarb/run.mjs feeds it).
const DEPTH = 25;

export function makeBook() {
  return { bids: new Map(), asks: new Map(), ts: 0, exch_ts: null, dirty: true, cache: null, msgs: 0 };
}

// replace the whole book; levels = [[px, sz], ...]
export function snapshot(b, bids, asks, now, exchTs = null) {
  b.bids.clear(); b.asks.clear();
  for (const [p, s] of bids) if (p > 0 && s > 0) b.bids.set(p, s);
  for (const [p, s] of asks) if (p > 0 && s > 0) b.asks.set(p, s);
  touch(b, now, exchTs);
}

// absolute size deltas: size 0 removes the level
export function delta(b, bids, asks, now, exchTs = null) {
  for (const [p, s] of bids) { if (!(p > 0)) continue; if (s > 0) b.bids.set(p, s); else b.bids.delete(p); }
  for (const [p, s] of asks) { if (!(p > 0)) continue; if (s > 0) b.asks.set(p, s); else b.asks.delete(p); }
  touch(b, now, exchTs);
}

function touch(b, now, exchTs) { b.ts = now; if (exchTs != null) b.exch_ts = exchTs; b.dirty = true; b.msgs++; }

// sorted best first, top DEPTH; a crossed book (stale delta) is trimmed from the side that is older: we drop the
// crossing levels on both sides, which is the conservative read (less liquidity, never more)
export function levels(b) {
  if (!b.dirty && b.cache) return b.cache;
  const bids = [...b.bids].sort((x, y) => y[0] - x[0]);
  const asks = [...b.asks].sort((x, y) => x[0] - y[0]);
  let i = 0, j = 0;
  while (i < bids.length && j < asks.length && bids[i][0] >= asks[j][0]) { i++; j++; }
  b.cache = { bids: bids.slice(i, i + DEPTH), asks: asks.slice(j, j + DEPTH), crossed: i > 0 };
  b.dirty = false;
  // keep the maps bounded: far levels beyond 4x depth are dropped (Lighter/Extended full books grow without bound)
  if (bids.length > DEPTH * 4) for (const [p] of bids.slice(DEPTH * 4)) b.bids.delete(p);
  if (asks.length > DEPTH * 4) for (const [p] of asks.slice(DEPTH * 4)) b.asks.delete(p);
  return b.cache;
}

// VWAP to fill usd notional against levels ([[px, sz]] best first); null when the book is thinner
export function vwap(lv, usd) {
  let need = usd, qty = 0, spent = 0;
  for (const [px, sz] of lv) {
    const take = Math.min(px * sz, need);
    spent += take; qty += take / px; need -= take;
    if (need <= 1e-9) return spent / qty;
  }
  return null;
}

// priced view of one book: touch, mid, VWAP both ways at usd, spread bp, impact bp (VWAP vs touch), age
export function view(b, usd, now) {
  if (!b) return null;
  const { bids, asks, crossed } = levels(b);
  if (!bids.length || !asks.length) return null;
  const bid = bids[0][0], ask = asks[0][0];
  const mid = (bid + ask) / 2;
  const vbuy = vwap(asks, usd), vsell = vwap(bids, usd);
  return {
    bid, ask, mid, bidSz: bids[0][1], askSz: asks[0][1],
    vbuy, vsell, spr: ((ask - bid) / mid) * 1e4,
    impBuy: vbuy == null ? null : ((vbuy - ask) / mid) * 1e4, impSell: vsell == null ? null : ((bid - vsell) / mid) * 1e4,
    age: now - b.ts, crossed, tick: tickOf(bids, asks),
    depthUsd: Math.min(notional(bids, 10), notional(asks, 10)),
  };
}

const notional = (lv, n) => { let s = 0; for (let i = 0; i < Math.min(n, lv.length); i++) s += lv[i][0] * lv[i][1]; return s; };

// smallest price step seen in the top levels (fallback 1e-4 of the price)
function tickOf(bids, asks) {
  let t = Infinity;
  for (const lv of [bids, asks]) for (let i = 1; i < Math.min(lv.length, 8); i++) { const d = Math.abs(lv[i][0] - lv[i - 1][0]); if (d > 0 && d < t) t = d; }
  return Number.isFinite(t) ? t : (bids[0]?.[0] || 1) * 1e-4;
}

// rolling median of venue clock lag (receive − exchange timestamp) from the last N messages
export function makeLag(n = 200) {
  const xs = [];
  return {
    add(ms) { if (Number.isFinite(ms)) { xs.push(ms); if (xs.length > n) xs.shift(); } },
    median() { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[s.length >> 1]; },
    n: () => xs.length,
  };
}
