#!/usr/bin/env node
// fcarb paper runner (owner 2026-11-25). Engine and rules: lib/fcarb/*.mjs. Paper only: no keys are read, no order is sent.
//   node scripts/fcarb/run.mjs              run (launchd com.perpdexlab.fcarb, KeepAlive)
//   node scripts/fcarb/run.mjs --for 300    run 300 s then exit (test)
//   node scripts/fcarb/run.mjs --show       record summary per bucket and the top census rows (no network)
// Feeds, all public WebSocket L2 books: Hyperliquid l2Book, Lighter order_book (+ market_stats for funding), Extended one
// stream for every market (full depth, SNAPSHOT + DELTA with cumulative size c), Pacifica book, Binance USDC-M
// depth20@100ms, Bybit orderbook.50. Funding from public REST every 10 min (Lighter from its stream), normalised to bp/h.
// Spot (fcarb-2, owner 2026-11-25 "현물차익도"): Binance spot depth20@100ms, Bybit spot orderbook.50, Hyperliquid spot
// l2Book (UBTC, UETH, USOL, HYPE ...), Upbit KRW orderbook priced in USDT through KRW-USDT (tracking only).
// Pair classes: crypto / rwa (perp x perp), basis (spot x perp, spot is long only), spot_x (spot x spot, assumes
// inventory on both venues, rebalance cost not modelled), krw (Upbit vs a USDT reference, census only).
// Writes ARB_DIR/{state.json, census.json, trades.jsonl, feeds.json, carry.json, carry_hist.jsonl, opps.jsonl, live.json (2 s)}.
import fs from 'node:fs';
import path from 'node:path';
import { ARB_DIR, P, VERSION, VENUE_KIND, kTo1000 } from '../../lib/fcarb/config.mjs';
import { fee } from '../../lib/fcarb/edge.mjs';
import { makeBook, snapshot, delta, view, makeLag } from '../../lib/fcarb/book.mjs';
import { createEngine } from '../../lib/fcarb/engine.mjs';
import { readTrades, summarize, byMode } from '../../lib/fcarb/stats.mjs';

const argv = process.argv.slice(2);
const UA = { headers: { 'user-agent': 'swan-fcarb/1' } };
const log = (...a) => console.log(new Date().toISOString(), ...a);
const num = (x) => { const n = Number(x); return Number.isFinite(n) ? n : null; };
const writeJSON = (f, v) => { const t = `${f}.tmp`; fs.writeFileSync(t, JSON.stringify(v)); fs.renameSync(t, f); };
const getJ = async (u, o = {}) => { const r = await fetch(u, { ...UA, ...o, signal: AbortSignal.timeout(20_000) }); if (!r.ok) throw new Error(`${u} HTTP ${r.status}`); return r.json(); };
const HL_INFO = 'https://api.hyperliquid.xyz/info';
const hlPost = (body) => getJ(HL_INFO, { method: 'POST', headers: { 'content-type': 'application/json', ...UA.headers }, body: JSON.stringify(body) });
const TOP_HL = Number(process.env.FCARB_TOP || 60);

if (argv.includes('--show')) { show(); process.exit(0); }
const forS = argv.includes('--for') ? Number(argv[argv.indexOf('--for') + 1]) : null;

// single instance (a second runner would double every paper trade; dev.to post-mortem: two overlapping runs)
fs.mkdirSync(ARB_DIR, { recursive: true });
const LOCK = path.join(ARB_DIR, 'run.lock');
try {
  const old = Number(fs.readFileSync(LOCK, 'utf8'));
  if (old && old !== process.pid) { try { process.kill(old, 0); console.error(`fcarb already running (pid ${old})`); process.exit(1); } catch {} }
} catch {}
fs.writeFileSync(LOCK, String(process.pid));
const unlock = () => { try { if (Number(fs.readFileSync(LOCK, 'utf8')) === process.pid) fs.unlinkSync(LOCK); } catch {} };
process.on('exit', unlock);
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => process.exit(0));

// ---------------- universe
const books = new Map();         // `${venue}|${coin}` → book
const lags = {};                 // venue → rolling lag
const fund = new Map();          // `${venue}|${coin}` → bp per hour
const offHrs = new Map();        // `${venue}|${coin}` → bool
const feedSeen = {};             // venue → last message ms
const bookOf = (v, c) => { const k = `${v}|${c}`; let b = books.get(k); if (!b) { b = makeBook(); books.set(k, b); } return b; };
const lagOf = (v) => (lags[v] ||= makeLag(300));
const noteLag = (v, exchTs, now) => { if (exchTs == null) return; const d = now - exchTs; if (Math.abs(d) < 120_000) lagOf(v).add(d); };

const U = { hyperliquid: new Map(), lighter: new Map(), extended: new Map(), pacifica: new Map(), binance: new Map(), bybit: new Map(),
  binance_spot: new Map(), bybit_spot: new Map(), hl_spot: new Map(), upbit: new Map() };                                  // venue → coin → raw symbol / id
const RAW = { lighter: new Map(), extended: new Map(), pacifica: new Map(), binance: new Map(), bybit: new Map(),
  binance_spot: new Map(), bybit_spot: new Map(), hl_spot: new Map(), upbit: new Map() };                                  // venue → raw → coin
const SCALE = new Map();         // `${venue}|${coin}` → price multiplier: spot PEPE vs perp 1000PEPE is 1000
const fx = { usdtKrw: null, t: 0 };
const PERPS = Object.keys(VENUE_KIND).filter((v) => VENUE_KIND[v] === 'perp');
const SPOTS = Object.keys(VENUE_KIND).filter((v) => VENUE_KIND[v] === 'spot');
let COINS = [];
const meta = { bybitInterval: new Map(), binanceInterval: new Map(), extCat: new Map() };
const RWA = new Set();

async function universe() {
  const [m, ctx] = await hlPost({ type: 'metaAndAssetCtxs' });
  const hl = m.universe.map((u, i) => ({ raw: u.name, c: kTo1000(u.name), vol: Number(ctx[i].dayNtlVlm), del: u.isDelisted })).filter((x) => !x.del).sort((a, b) => b.vol - a.vol);
  const lit = ((await getJ('https://mainnet.zklighter.elliot.ai/api/v1/orderBooks')).order_books || []).filter((o) => o.market_type === 'perp' && o.status === 'active');
  const ext = ((await getJ('https://api.starknet.extended.exchange/api/v1/info/markets')).data || []).filter((x) => x.active && x.status === 'ACTIVE' && !x.isRfq && x.type === 'PERPETUAL');
  const pac = ((await getJ('https://api.pacifica.fi/api/v1/info')).data || []).filter((s) => (s.instrument_type || 'perpetual') === 'perpetual');
  const bn = ((await getJ('https://fapi.binance.com/fapi/v1/exchangeInfo')).symbols || []).filter((s) => s.quoteAsset === 'USDC' && s.contractType === 'PERPETUAL' && s.status === 'TRADING');
  const by = ((await getJ('https://api.bybit.com/v5/market/instruments-info?category=linear&limit=1000')).result?.list || []).filter((s) => s.status === 'Trading' && s.quoteCoin === 'USDT');
  const litM = new Map(lit.map((o) => [o.symbol, o.market_id]));
  const extM = new Map();
  for (const x of ext) {
    const h = /^([A-Z0-9]+)(_24_5)?-USD$/.exec(x.name); if (!h) continue;
    if (!extM.has(h[1]) || !h[2]) extM.set(h[1], x.name);   // the plain market wins over the 24/5 session one
    meta.extCat.set(h[1], x.category);
  }
  const pacM = new Map(pac.map((s) => [kTo1000(s.symbol), s.symbol]));
  const bnM = new Map(bn.map((s) => [s.symbol.replace(/USDC$/, ''), s.symbol]));
  const byM = new Map(by.map((s) => [s.symbol.replace(/USDT$/, ''), s.symbol]));
  for (const s of by) meta.bybitInterval.set(s.symbol, (Number(s.fundingInterval) || 480) / 60);
  const coins = new Set(hl.slice(0, TOP_HL).map((x) => x.c));
  // RWA / equities: Extended x Lighter markets that HL main dex does not list (fcgap-rec: the only positive buckets)
  for (const c of extM.keys()) if (litM.has(c) && !hl.find((x) => x.c === c)) { coins.add(c); RWA.add(c); }
  for (const c of extM.keys()) if (/^(RWA|EQUIT|COMMOD|FX|INDEX)/i.test(meta.extCat.get(c) || '') && litM.has(c)) { coins.add(c); RWA.add(c); }
  const hlRaw = new Map(hl.map((x) => [x.c, x.raw]));
  for (const c of coins) {
    if (hlRaw.has(c)) U.hyperliquid.set(c, hlRaw.get(c));
    if (litM.has(c)) U.lighter.set(c, litM.get(c));
    if (extM.has(c)) U.extended.set(c, extM.get(c));
    if (pacM.has(c)) U.pacifica.set(c, pacM.get(c));
    if (bnM.has(c)) U.binance.set(c, bnM.get(c));
    if (byM.has(c)) U.bybit.set(c, byM.get(c));
  }
  await spotUniverse(coins);
  for (const v of Object.keys(RAW)) for (const [c, r] of U[v]) RAW[v].set(r, c);
  COINS = [...coins];
  const pairs = [];
  for (const c of coins) {
    const vs = Object.keys(U).filter((v) => U[v].has(c) && VENUE_KIND[v] !== 'track');
    const rwa = RWA.has(c);
    for (let i = 0; i < vs.length; i++) for (let j = i + 1; j < vs.length; j++) {
      const [a, b] = [vs[i], vs[j]], ka = VENUE_KIND[a], kb = VENUE_KIND[b];
      if (ka === 'perp' && kb === 'perp') pairs.push([c, a, b, rwa ? 'rwa' : 'crypto', { rwa }]);
      else if (ka === 'spot' && kb === 'spot') pairs.push([c, a, b, 'spot_x', { rwa }]);
      else pairs.push([c, a, b, 'basis', { rwa, noShort: [ka === 'spot' ? a : b] }]);
    }
    // KRW premium: Upbit against one USDT reference, spot first (same asset form), census only
    const ref = ['binance_spot', 'bybit_spot', 'hl_spot', 'hyperliquid'].find((v) => U[v].has(c));
    if (U.upbit.has(c) && ref) pairs.push([c, 'upbit', ref, 'krw', { track: true }]);
  }
  return pairs;
}

// spot base → our coin: exact name, or the perp's 1000x unit (PEPE → 1000PEPE, price x1000); HL wraps U-prefixed
function spotCoin(base, coins) {
  if (coins.has(base)) return [base, 1];
  for (const k of [1000, 1000000]) if (coins.has(`${k}${base}`)) return [`${k}${base}`, k];
  return null;
}
const HL_WRAP = { UBTC: 'BTC', UETH: 'ETH', USOL: 'SOL', UFART: 'FARTCOIN', UPUMP: 'PUMP', UENA: 'ENA', UXPL: 'XPL', UZEC: 'ZEC', UMON: 'MON', XAUT0: 'XAU', LINK0: 'LINK' };
const SPOT_MIN_VOL = Number(process.env.FCARB_SPOT_MIN_VOL || 1_000_000);   // USD per day; HL spot uses 1/5 of it
async function spotUniverse(coins) {
  const put = (v, raw, base) => { const m = spotCoin(base, coins); if (!m || U[v].has(m[0])) return; U[v].set(m[0], raw); if (m[1] !== 1) SCALE.set(`${v}|${m[0]}`, m[1]); };
  const jobs = {
    binance_spot: async () => {
      for (const t of await getJ('https://api.binance.com/api/v3/ticker/24hr?type=MINI')) {
        if (!t.symbol.endsWith('USDT') || Number(t.quoteVolume) < SPOT_MIN_VOL) continue;
        put('binance_spot', t.symbol, t.symbol.slice(0, -4));
      }
    },
    bybit_spot: async () => {
      for (const t of (await getJ('https://api.bybit.com/v5/market/tickers?category=spot')).result?.list || []) {
        if (!t.symbol.endsWith('USDT') || Number(t.turnover24h) < SPOT_MIN_VOL) continue;
        put('bybit_spot', t.symbol, t.symbol.slice(0, -4));
      }
    },
    hl_spot: async () => {
      const [m, ctx] = await hlPost({ type: 'spotMetaAndAssetCtxs' });
      const tok = new Map(m.tokens.map((t) => [t.index, t.name]));
      const cx = new Map(ctx.map((c) => [c.coin, c]));
      for (const u of m.universe) {
        const [b, q] = u.tokens; if (tok.get(q) !== 'USDC') continue;
        if (Number(cx.get(u.name)?.dayNtlVlm || 0) < SPOT_MIN_VOL / 5) continue;
        const n = tok.get(b); put('hl_spot', u.name, HL_WRAP[n] || n);
      }
    },
    upbit: async () => {
      for (const x of await getJ('https://api.upbit.com/v1/market/all')) if (x.market.startsWith('KRW-')) put('upbit', x.market, x.market.slice(4));
    },
  };
  for (const [v, f] of Object.entries(jobs)) { try { await f(); } catch (e) { log(`spot universe ${v}: ${e.message}`); } }
}
// spot book in our coin's unit (and USDT for Upbit): price x scale (/ KRW per USDT), size / scale
function spotRows(v, c, rows, krw = false) {
  const k = SCALE.get(`${v}|${c}`) || 1, d = krw ? fx.usdtKrw : 1;
  return rows.map(([p, s]) => [(p * k) / d, s / k]);
}

// ---------------- sockets (each reconnects itself when closed or silent, fcgap-rec watchdog pattern)
const SILENT_MS = 30_000;
function sock(name, url, { onopen, onmsg, ping }) {
  let ws, last = Date.now(), dead = false;
  const open = () => {
    dead = false; last = Date.now();
    try { ws = new WebSocket(url, UA); ws.binaryType = 'arraybuffer'; } catch (e) { log(`${name} ${e.message}`); return setTimeout(open, 5000); }
    ws.onopen = () => { last = Date.now(); onopen?.(ws); };
    ws.onmessage = (e) => { last = Date.now(); feedSeen[name.split(':')[0]] = last; let d; try { d = JSON.parse(typeof e.data === 'string' ? e.data : Buffer.from(e.data).toString('utf8')); } catch { return; } onmsg(d, ws); };
    ws.onerror = () => {};
    ws.onclose = () => again('closed');
  };
  const again = (why) => { if (dead) return; dead = true; log(`${name} ${why}, reconnect in 5 s`); try { ws.close(); } catch {} setTimeout(open, 5000); };
  setInterval(() => { if (Date.now() - last > SILENT_MS) again('silent'); else if (ping && ws?.readyState === 1) try { ws.send(ping); } catch {} }, 15_000).unref?.();
  setInterval(() => again('resnapshot'), 30 * 60_000 + Math.random() * 60_000).unref?.(); // deltas drift: fresh snapshot every ~30 min
  open();
}
const chunk = (xs, n) => { const out = []; for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n)); return out; };
const lv = (rows, p, s) => (rows || []).map((r) => [num(r[p]), num(r[s])]);

function feeds() {
  // Hyperliquid: l2Book is a full 20 level snapshot per update; fast: true sends about every 0.5 s (default is ~7 s)
  const hlCoins = [...U.hyperliquid];
  for (const part of chunk(hlCoins, 40)) sock('hyperliquid', 'wss://api.hyperliquid.xyz/ws', {
    ping: JSON.stringify({ method: 'ping' }),
    onopen: (ws) => { for (const [, raw] of part) ws.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'l2Book', coin: raw, fast: true } })); },
    onmsg: (d) => {
      if (d.channel !== 'l2Book') return;
      const c = kTo1000(d.data.coin), now = Date.now();
      const [b, a] = d.data.levels;
      snapshot(bookOf('hyperliquid', c), lv(b, 'px', 'sz'), lv(a, 'px', 'sz'), now, d.data.time);
      noteLag('hyperliquid', d.data.time, now);
    },
  });
  // Lighter: order_book/{id} deltas (absolute sizes), first message is the snapshot; market_stats/all for funding (% per h)
  const litIds = [...U.lighter.values()];
  const litCoin = new Map([...U.lighter].map(([c, id]) => [id, c]));
  // Lighter closes a socket after 120 s without a client frame (measured 11-25), so send our own ping every 15 s
  const litPing = JSON.stringify({ type: 'ping' });
  for (const part of chunk(litIds, 40)) sock('lighter', 'wss://mainnet.zklighter.elliot.ai/stream', {
    ping: litPing,
    onopen: (ws) => { for (const id of part) ws.send(JSON.stringify({ type: 'subscribe', channel: `order_book/${id}` })); },
    onmsg: (d, ws) => {
      if (d.type === 'ping') { ws.send(JSON.stringify({ type: 'pong' })); return; }
      if (!/order_book/.test(d.type || '')) return;
      const c = litCoin.get(Number(String(d.channel || '').split(':')[1])); if (!c) return;
      const now = Date.now(), bk = bookOf('lighter', c), ob = d.order_book || {};
      const f = d.type.startsWith('subscribed') ? snapshot : delta;
      f(bk, lv(ob.bids, 'price', 'size'), lv(ob.asks, 'price', 'size'), now, num(d.timestamp));
      noteLag('lighter', num(d.timestamp), now);
    },
  });
  sock('lighter:stats', 'wss://mainnet.zklighter.elliot.ai/stream', {
    ping: litPing,
    onopen: (ws) => ws.send(JSON.stringify({ type: 'subscribe', channel: 'market_stats/all' })),
    onmsg: (d, ws) => {
      if (d.type === 'ping') { ws.send(JSON.stringify({ type: 'pong' })); return; }
      for (const s of Object.values(d.market_stats || {})) {
        const c = litCoin.get(s.market_id); const r = num(s.current_funding_rate ?? s.funding_rate);
        if (c && r != null) fund.set(`lighter|${c}`, r * 100);   // percent per hour → bp per hour
      }
    },
  });
  // Extended: one stream, every market, full depth; DELTA rows carry c = new cumulative size at the level
  sock('extended', 'wss://api.starknet.extended.exchange/stream.extended.exchange/v1/orderbooks', {
    onmsg: (d) => {
      const c = RAW.extended.get(d.data?.m); if (!c) return;
      const now = Date.now(), bk = bookOf('extended', c);
      if (d.type === 'SNAPSHOT') snapshot(bk, lv(d.data.b, 'p', 'q'), lv(d.data.a, 'p', 'q'), now, num(d.ts));
      else delta(bk, lv(d.data.b, 'p', 'c'), lv(d.data.a, 'p', 'c'), now, num(d.ts));
      noteLag('extended', num(d.ts), now);
    },
  });
  // Pacifica: book snapshot per symbol
  const pac = [...U.pacifica];
  if (pac.length) sock('pacifica', 'wss://ws.pacifica.fi/ws', {
    ping: JSON.stringify({ method: 'ping' }),
    onopen: (ws) => { for (const [, raw] of pac) ws.send(JSON.stringify({ method: 'subscribe', params: { source: 'book', symbol: raw, agg_level: 1 } })); },
    onmsg: (d) => {
      if (d.channel !== 'book') return;
      const c = RAW.pacifica.get(d.data?.s); if (!c) return;
      const now = Date.now();
      snapshot(bookOf('pacifica', c), lv(d.data.l?.[0], 'p', 'a'), lv(d.data.l?.[1], 'p', 'a'), now, num(d.data.t));
      noteLag('pacifica', num(d.data.t), now);
    },
  });
  // Binance USDC-M: partial book 20 levels every 100 ms
  const bn = [...U.binance.values()];
  for (const part of chunk(bn, 40)) if (part.length) sock('binance', `wss://fstream.binance.com/stream?streams=${part.map((s) => `${s.toLowerCase()}@depth20@100ms`).join('/')}`, {
    onmsg: (d) => {
      const x = d.data; if (!x?.s) return;
      const c = RAW.binance.get(x.s); if (!c) return;
      const now = Date.now();
      snapshot(bookOf('binance', c), (x.b || []).map(([p, s]) => [num(p), num(s)]), (x.a || []).map(([p, s]) => [num(p), num(s)]), now, x.E);
      noteLag('binance', x.E, now);
    },
  });
  // Bybit linear: orderbook.50 snapshot then deltas (absolute sizes)
  const by = [...U.bybit.values()];
  for (const part of chunk(by, 40)) if (part.length) sock('bybit', 'wss://stream.bybit.com/v5/public/linear', {
    ping: JSON.stringify({ op: 'ping' }),
    onopen: (ws) => { for (const args of chunk(part.map((s) => `orderbook.50.${s}`), 10)) ws.send(JSON.stringify({ op: 'subscribe', args })); },
    onmsg: (d) => {
      if (!String(d.topic || '').startsWith('orderbook.')) return;
      const c = RAW.bybit.get(d.data?.s); if (!c) return;
      const now = Date.now(), bk = bookOf('bybit', c);
      const f = d.type === 'snapshot' ? snapshot : delta;
      f(bk, (d.data.b || []).map(([p, s]) => [num(p), num(s)]), (d.data.a || []).map(([p, s]) => [num(p), num(s)]), now, d.ts);
      noteLag('bybit', d.ts, now);
    },
  });
}

function spotFeeds() {
  const pv = (rows) => (rows || []).map(([p, s]) => [num(p), num(s)]);
  // Binance spot partial book (no exchange time in the payload, so no lag sample)
  const bs = [...U.binance_spot.values()];
  for (const part of chunk(bs, 40)) if (part.length) sock('binance_spot', `wss://stream.binance.com:9443/stream?streams=${part.map((s) => `${s.toLowerCase()}@depth20@100ms`).join('/')}`, {
    onmsg: (d) => {
      const sym = String(d.stream || '').split('@')[0].toUpperCase();
      const c = RAW.binance_spot.get(sym); if (!c || !d.data) return;
      snapshot(bookOf('binance_spot', c), spotRows('binance_spot', c, pv(d.data.bids)), spotRows('binance_spot', c, pv(d.data.asks)), Date.now());
    },
  });
  const ys = [...U.bybit_spot.values()];
  for (const part of chunk(ys, 40)) if (part.length) sock('bybit_spot', 'wss://stream.bybit.com/v5/public/spot', {
    ping: JSON.stringify({ op: 'ping' }),
    onopen: (ws) => { for (const args of chunk(part.map((s) => `orderbook.50.${s}`), 10)) ws.send(JSON.stringify({ op: 'subscribe', args })); },
    onmsg: (d) => {
      if (!String(d.topic || '').startsWith('orderbook.')) return;
      const c = RAW.bybit_spot.get(d.data?.s); if (!c) return;
      const now = Date.now(), f = d.type === 'snapshot' ? snapshot : delta;
      f(bookOf('bybit_spot', c), spotRows('bybit_spot', c, pv(d.data.b)), spotRows('bybit_spot', c, pv(d.data.a)), now, d.ts);
      noteLag('bybit_spot', d.ts, now);
    },
  });
  const hs = [...U.hl_spot];
  if (hs.length) sock('hl_spot', 'wss://api.hyperliquid.xyz/ws', {
    ping: JSON.stringify({ method: 'ping' }),
    onopen: (ws) => { for (const [, raw] of hs) ws.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'l2Book', coin: raw, fast: true } })); },
    onmsg: (d) => {
      if (d.channel !== 'l2Book') return;
      const c = RAW.hl_spot.get(d.data.coin); if (!c) return;
      const now = Date.now(), [b, a] = d.data.levels;
      snapshot(bookOf('hl_spot', c), spotRows('hl_spot', c, lv(b, 'px', 'sz')), spotRows('hl_spot', c, lv(a, 'px', 'sz')), now, d.data.time);
      noteLag('hl_spot', d.data.time, now);
    },
  });
  // Upbit KRW: binary JSON frames, 15 levels each; KRW-USDT sets the conversion and is not a pair itself
  const up = [...U.upbit.values()];
  if (up.length) sock('upbit', 'wss://api.upbit.com/websocket/v1', {
    ping: 'PING',
    onopen: (ws) => ws.send(JSON.stringify([{ ticket: `fcarb-${process.pid}` }, { type: 'orderbook', codes: ['KRW-USDT', ...up] }, { format: 'DEFAULT' }])),
    onmsg: (d) => {
      if (d.type !== 'orderbook') return;
      const u = d.orderbook_units || [], now = Date.now();
      if (d.code === 'KRW-USDT') { const b = num(u[0]?.bid_price), a = num(u[0]?.ask_price); if (b && a) { fx.usdtKrw = (a + b) / 2; fx.t = now; } return; }
      const c = RAW.upbit.get(d.code); if (!c || !fx.usdtKrw) return;
      snapshot(bookOf('upbit', c), spotRows('upbit', c, u.map((x) => [num(x.bid_price), num(x.bid_size)]), true),
        spotRows('upbit', c, u.map((x) => [num(x.ask_price), num(x.ask_size)]), true), now, num(d.timestamp));
      noteLag('upbit', num(d.timestamp), now);
    },
  });
}

// ---------------- funding carry census (every funding poll): what a hold to collect the funding spread would earn,
// what the 4 taker legs cost, and the payback hours (hummingbot v2_funding_rate_arb, vooi 12..96 h holds). Tracking:
// fcarb does not trade carry; carry_hist.jsonl accumulates so persistence can be measured before anyone does.
const CARRY_HIST = path.join(ARB_DIR, 'carry_hist.jsonl');
function carry(now) {
  const rows = [];
  for (const c of COINS) {
    const perps = PERPS.filter((v) => U[v].has(c) && fund.has(`${v}|${c}`)).map((v) => ({ v, f: fund.get(`${v}|${c}`) })).sort((a, b) => a.f - b.f);
    const add = (kind, L, S, bph) => {
      const cost = 2 * fee(L, 'taker') + 2 * fee(S, 'taker');
      rows.push({ coin: c, kind, L, S, bp_h: +bph.toFixed(4), apr_pct: +(bph * 24 * 365 / 100).toFixed(1), cost_bp: +cost.toFixed(1), payback_h: bph > 0 ? +(cost / bph).toFixed(1) : null });
    };
    if (perps.length >= 2) add('perp_perp', perps[0].v, perps.at(-1).v, perps.at(-1).f - perps[0].f);   // long the lowest payer, short the highest
    const spot = SPOTS.filter((v) => U[v].has(c)).sort((a, b) => fee(a, 'taker') - fee(b, 'taker'))[0];
    if (spot && perps.length && perps.at(-1).f > 0) add('spot_perp', spot, perps.at(-1).v, perps.at(-1).f);   // cash and carry
  }
  rows.sort((a, b) => (a.payback_h ?? 1e9) - (b.payback_h ?? 1e9));
  writeJSON(path.join(ARB_DIR, 'carry.json'), { t: now, rows });
  fs.appendFileSync(CARRY_HIST, `${JSON.stringify({ t: now, rows: rows.slice(0, 80).map((r) => [r.coin, r.kind, r.L, r.S, r.bp_h]) })}\n`);
}

// ---------------- funding (bp per hour, positive = long pays)
async function pollFunding() {
  const jobs = {
    hyperliquid: async () => { const [m, ctx] = await hlPost({ type: 'metaAndAssetCtxs' }); m.universe.forEach((u, i) => fund.set(`hyperliquid|${kTo1000(u.name)}`, Number(ctx[i].funding) * 1e4)); },
    extended: async () => {
      for (const x of (await getJ('https://api.starknet.extended.exchange/api/v1/info/markets')).data || []) {
        const c = RAW.extended.get(x.name); if (!c) continue;
        const r = num(x.marketStats?.fundingRate); if (r != null) fund.set(`extended|${c}`, r * 1e4);
        offHrs.set(`extended|${c}`, !!x.isOffHours);
      }
    },
    pacifica: async () => { for (const x of (await getJ('https://api.pacifica.fi/api/v1/info/prices')).data || []) { const c = RAW.pacifica.get(x.symbol); const r = num(x.funding); if (c && r != null) fund.set(`pacifica|${c}`, r * 1e4); } },
    binance: async () => {
      for (const f of await getJ('https://fapi.binance.com/fapi/v1/fundingInfo')) meta.binanceInterval.set(f.symbol, f.fundingIntervalHours);
      for (const x of await getJ('https://fapi.binance.com/fapi/v1/premiumIndex')) {
        const c = RAW.binance.get(x.symbol); const r = num(x.lastFundingRate); if (!c || r == null) continue;
        fund.set(`binance|${c}`, (r * 1e4) / (meta.binanceInterval.get(x.symbol) || 8));
      }
    },
    bybit: async () => {
      for (const x of (await getJ('https://api.bybit.com/v5/market/tickers?category=linear')).result?.list || []) {
        const c = RAW.bybit.get(x.symbol); const r = num(x.fundingRate); if (!c || r == null) continue;
        fund.set(`bybit|${c}`, (r * 1e4) / (num(x.fundingIntervalHour) || meta.bybitInterval.get(x.symbol) || 8));
      }
    },
  };
  for (const [v, f] of Object.entries(jobs)) { try { await f(); } catch (e) { log(`funding ${v}: ${e.message}`); } }
  try { carry(Date.now()); } catch (e) { log(`carry: ${e.message}`); }
}

// ---------------- main
const TRADES = path.join(ARB_DIR, 'trades.jsonl');
const QUIET_MS = 60_000;
const market = {
  // age: a quiet book on a live socket is current (Binance / Lighter / Extended only send changes), so age counts from
  // the later of the book's own update and the venue's last message; a book silent for QUIET_MS is dropped anyway
  view: (v, c, now) => {
    const b = books.get(`${v}|${c}`);
    if (!b || !b.msgs || now - b.ts > QUIET_MS) return null;
    const x = view(b, P.notional_usd, now);
    if (x) x.age = now - Math.max(b.ts, feedSeen[v] || 0);
    return x;
  },
  lag: (v) => lags[v]?.median() ?? null,
  funding: (v, c) => fund.get(`${v}|${c}`) ?? null,
  offHours: (v, c) => offHrs.get(`${v}|${c}`) === true,
  kind: (v) => VENUE_KIND[v],
};
const OPPS = path.join(ARB_DIR, 'opps.jsonl');
const eng = createEngine({
  market,
  onTrade: (t) => { fs.appendFileSync(TRADES, `${JSON.stringify(t)}\n`); log(`trade ${t.mode} ${t.coin} ${t.L}/${t.S} ${t.reason} ${t.pnl_bp}bp hold ${t.hold_s}s`); },
  // every episode where an entry would have cleared every cost; the screen and report.mjs judge them by persistence
  onOpp: (o) => { fs.appendFileSync(OPPS, `${JSON.stringify(o)}\n`); if (o.kind === 'TT' && !o.track && o.dur_s >= 3) log(`opp ${o.kind} ${o.key} ${o.L}/${o.S} peak ${o.peak_bp}bp ${o.dur_s}s depth $${o.depth_usd}`); },
});

const pairs = await universe();
for (const [c, a, b, cls, opts] of pairs) eng.addPair(c, a, b, cls, opts);
log(`${VERSION} start: ${pairs.length} pairs, coins ${new Set(pairs.map((x) => x[0])).size}, venues ${Object.entries(U).map(([v, m]) => `${v} ${m.size}`).join(', ')}, rwa ${[...RWA].join(' ')}, classes ${JSON.stringify(pairs.reduce((o, x) => ((o[x[3]] = (o[x[3]] || 0) + 1), o), {}))}`);
feeds();
spotFeeds();
await pollFunding();
setInterval(() => pollFunding().catch(() => {}), 10 * 60_000).unref?.();

const started = Date.now();
let lastSample = 0, lastWrite = 0, lastLive = 0;
// the universe is fixed at start: leave once a day so launchd (KeepAlive) restarts with new listings and delistings
const REFRESH_MS = Number(process.env.FCARB_REFRESH_H || 24) * 3600_000;
setInterval(() => {
  const now = Date.now();
  try {
    if (now - lastSample >= P.sample_ms) { eng.sample(now); lastSample = now; }
    eng.step(now);
    if (now - lastWrite >= 30_000) { lastWrite = now; persist(now); }
    if (now - lastLive >= 2_000) { lastLive = now; writeJSON(path.join(ARB_DIR, 'live.json'), { ...eng.live(now), positions: eng.snapshot(now).positions }); }
    if (!forS && now - started >= REFRESH_MS) { persist(now); log('daily universe refresh: exit for launchd restart'); process.exit(0); }
  } catch (e) { log(`step error: ${e.stack || e.message}`); }
  if (forS && now - started >= forS * 1000) { persist(now); log('done'); process.exit(0); }
}, P.tick_ms);

function persist(now) {
  const fresh = {};
  for (const [k, b] of books) { const v = k.split('|')[0]; (fresh[v] ||= { books: 0, fresh: 0 }).books++; const c = k.slice(v.length + 1); const x = market.view(v, c, now); if (x && x.age <= P.max_book_age_ms) fresh[v].fresh++; }
  const feedsOut = Object.fromEntries(Object.keys(U).map((v) => [v, { coins: U[v].size, ...fresh[v], lag_ms: lags[v]?.median() ?? null, last_msg_s: feedSeen[v] ? Math.round((now - feedSeen[v]) / 1000) : null,
    funding_n: [...fund.keys()].filter((k) => k.startsWith(`${v}|`)).length }]));
  writeJSON(path.join(ARB_DIR, 'feeds.json'), { t: now, feeds: feedsOut, usdt_krw: fx.usdtKrw });
  writeJSON(path.join(ARB_DIR, 'state.json'), { ...eng.snapshot(now), started_at: new Date(started).toISOString() });
  writeJSON(path.join(ARB_DIR, 'census.json'), { t: now, rows: eng.census() });
}

function show() {
  const trades = readTrades(ARB_DIR);
  console.log(`${VERSION} trades ${trades.length}`);
  console.log('by mode', JSON.stringify(byMode(trades)));
  for (const r of summarize(trades).slice(0, 30)) console.log(`${r.verdict.padEnd(9)} ${r.bucket.padEnd(36)} n ${String(r.n).padStart(4)} mean ${r.mean_bp}bp med ${r.median_bp} win ${r.win} P ${r.p_boot} h ${r.half1}/${r.half2} hold ${r.hold_s}s naked ${r.naked_ms}ms ${JSON.stringify(r.reasons)}`);
  let cen = null; try { cen = JSON.parse(fs.readFileSync(path.join(ARB_DIR, 'census.json'), 'utf8')); } catch {}
  if (cen) {
    const rows = cen.rows.filter((r) => r.ready > 0);
    console.log(`\ncensus ${cen.rows.length} pairs, ready ${rows.length}`);
    const top = rows.sort((a, b) => (b.tt_pos ?? 0) - (a.tt_pos ?? 0) || (a.mt_gap_bp ?? 99) - (b.mt_gap_bp ?? 99)).slice(0, 20);
    for (const r of top) console.log(`${r.key.padEnd(32)} ${r.cls} mu ${r.mu} sd ${r.sigma} tau ${r.tau_s}s zhit ${r.z_hit} TT>0 ${r.tt_pos} best ${r.tt_best} MT inside ${r.mt_inside} gap ${r.mt_gap_bp}bp`);
  }
  let fd = null; try { fd = JSON.parse(fs.readFileSync(path.join(ARB_DIR, 'feeds.json'), 'utf8')); } catch {}
  if (fd) console.log('\nfeeds', JSON.stringify(fd.feeds));
}
