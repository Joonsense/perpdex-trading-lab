#!/usr/bin/env node
// Real-fill price gap recorder for Extended x Lighter (owner 2026-11-20). Logic and rules: lib/fcgap/rec.mjs.
//   node scripts/fcgap-rec.mjs                 run (launchd com.perpdexlab.fcgap-rec, KeepAlive)
//   node scripts/fcgap-rec.mjs --for 120       run 120 s then exit (test)
//   node scripts/fcgap-rec.mjs --show          summary of recorded trades (no network)
// Feeds: one Extended public stream for all markets (depth 1 = top level) and Lighter public order_book channels (full book,
// deltas). No REST polling: the Lighter REST budget is shared with the SWAN engine on this IP; only one orderBooks call at start.
// Writes FCOPP_DIR/gaprec/{state.json, trades.jsonl}. Paper only, never orders.
import fs from 'node:fs';
import path from 'node:path';
import { FCOPP_DIR, takerOf } from '../lib/fcopp/config.mjs';
import { GAPREC, VARIANTS, variantLim, quote, step, accrueFunding, summarize } from '../lib/fcgap/rec.mjs';

const DIR = path.join(FCOPP_DIR, 'gaprec');
const STATE = path.join(DIR, 'state.json'), TRADES = path.join(DIR, 'trades.jsonl');
const EXT_API = 'https://api.starknet.extended.exchange/api/v1/info/markets';
const EXT_WS = 'wss://api.starknet.extended.exchange/stream.extended.exchange/v1/orderbooks?depth=1';
const LIT_API = 'https://mainnet.zklighter.elliot.ai/api/v1/orderBooks';
const LIT_WS = 'wss://mainnet.zklighter.elliot.ai/stream';
const UA = { headers: { 'user-agent': 'swan-fcgap-rec/1' } };
const argv = process.argv.slice(2);
const log = (...a) => console.log(new Date().toISOString(), ...a);
const num = (x) => { const n = Number(x); return Number.isFinite(n) ? n : null; };
const readJSON = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const writeJSON = (f, v) => { const t = `${f}.tmp`; fs.writeFileSync(t, JSON.stringify(v)); fs.renameSync(t, f); };

if (argv.includes('--show')) { await show(); process.exit(0); }
await run();

async function markets() {
  const ex = (await (await fetch(EXT_API, UA)).json()).data || [];
  const lit = (await (await fetch(LIT_API, UA)).json()).order_books || [];
  const lmap = new Map(lit.filter((o) => o.market_type === 'perp' && o.status === 'active').map((o) => [o.symbol, o.market_id]));
  const out = [];
  for (const m of ex) {
    // equities trade as X_24_5-USD on Extended (24/5 session); RFQ markets have no book to take, skipped
    const hit = /^([A-Z0-9]+)(_24_5)?-USD$/.exec(m.name);
    if (!m.active || m.isRfq || m.status !== 'ACTIVE' || m.type !== 'PERPETUAL' || !hit || !lmap.has(hit[1])) continue;
    const c = hit[1], prev = out.find((x) => x.c === c);
    if (prev && !hit[2]) Object.assign(prev, { ext: m.name, cat: m.category ?? null }); // the plain market wins over the session one
    else if (!prev) out.push({ c, ext: m.name, lid: lmap.get(c), cat: m.category ?? null });
  }
  return out;
}

async function run() {
  fs.mkdirSync(DIR, { recursive: true });
  const mk = await markets();
  log(`markets ${mk.length} (Extended x Lighter)`);
  const byExt = new Map(mk.map((m) => [m.ext, m])), byLid = new Map(mk.map((m) => [m.lid, m]));
  const ext = new Map(), lit = new Map(); // ext name -> {bids, asks}; lighter id -> {bids: Map, asks: Map}
  const seen = { extended: 0, lighter: 0 };
  const socks = [];

  // a stream can die without a close event (2026-11-22 13:00 UTC Lighter went silent for 16 h, tob.json had no lighter):
  // each connection reconnects itself once it closes or has been silent for SILENT_MS
  const SILENT_MS = 30_000;
  const watch = (name, ws, onDead, reconnect) => {
    const c = { last: Date.now(), done: false };
    const again = (why) => {
      if (c.done) return; c.done = true; clearInterval(wd);
      log(`${name} ${why}, reconnect in 5 s`); onDead();
      try { ws.close(); } catch {}
      setTimeout(reconnect, 5000);
    };
    const wd = setInterval(() => { if (Date.now() - c.last > SILENT_MS) again(`silent ${SILENT_MS / 1000} s`); }, 10_000);
    wd.unref?.();
    ws.onclose = () => again('closed');
    return c;
  };
  const extConnect = () => {
    const ws = new WebSocket(EXT_WS, UA);
    const c = watch('extended stream', ws, () => {}, extConnect);
    ws.onmessage = (e) => {
      c.last = Date.now();
      let d; try { d = JSON.parse(e.data); } catch { return; }
      const m = d.data?.m; if (!m || !byExt.has(m)) return;
      const lv = (rows) => (rows || []).map((r) => ({ px: num(r.p), sz: num(r.q) })).filter((r) => r.px > 0 && r.sz > 0);
      ext.set(m, { bids: lv(d.data.b), asks: lv(d.data.a) });
      seen.extended = Date.now();
    };
    ws.onerror = () => {};
    socks.push(ws);
  };
  const litConnect = (ids) => {
    const ws = new WebSocket(LIT_WS, UA);
    const c = watch(`lighter stream (${ids.length})`, ws, () => { for (const id of ids) lit.delete(id); }, () => litConnect(ids));
    ws.onopen = () => { for (const id of ids) ws.send(JSON.stringify({ type: 'subscribe', channel: `order_book/${id}` })); };
    ws.onmessage = (e) => {
      c.last = Date.now();
      let d; try { d = JSON.parse(e.data); } catch { return; }
      if (d.type === 'ping') { ws.send(JSON.stringify({ type: 'pong' })); return; }
      if (!/order_book/.test(d.type || '')) return;
      const id = Number(String(d.channel || '').split(':')[1]);
      if (!byLid.has(id)) return;
      let b = lit.get(id);
      if (!b || d.type.startsWith('subscribed')) { b = { bids: new Map(), asks: new Map() }; lit.set(id, b); }
      for (const [side, rows] of [['bids', d.order_book?.bids], ['asks', d.order_book?.asks]]) for (const r of rows || []) {
        const px = num(r.price), sz = num(r.size);
        if (!(px > 0) || sz == null) continue;
        if (sz > 0) b[side].set(px, sz); else b[side].delete(px);
      }
      seen.lighter = Date.now();
    };
    ws.onerror = () => {};
    socks.push(ws);
  };
  // sh-1 (2026-12-16): from 12-10 15:57 UTC this process reconnected every 35 s for 5 days and got no message on either
  // stream, while a fresh process got Extended and Lighter books at once. Reconnecting inside a wedged process does not
  // help, so when both streams stay silent DEAD_MS the process exits and launchd KeepAlive starts a new one.
  const DEAD_MS = 10 * 60_000, bornAt = Date.now();
  setInterval(() => {
    const T = Date.now(), last = Math.max(seen.extended, seen.lighter, bornAt);
    if (T - last > DEAD_MS) { log(`both streams silent ${Math.round((T - last) / 60000)} min, exit for a launchd restart`); process.exit(1); }
  }, 60_000).unref();
  extConnect();
  const ids = mk.map((m) => m.lid);
  for (let i = 0; i < ids.length; i += 50) litConnect(ids.slice(i, i + 50));
  // fresh Lighter snapshots every 30 min (deltas can drift); closing triggers the reconnect above
  setInterval(() => { for (const ws of socks.splice(0)) if (ws.url.startsWith(LIT_WS) || ws.url.startsWith(EXT_WS)) try { ws.close(); } catch {} }, 30 * 60_000).unref();

  const state = readJSON(STATE, {});
  state.pending = {}; // decisions do not survive a restart, open positions do
  state.started_at = new Date().toISOString();
  state.variants ??= {};
  for (const n of Object.keys(VARIANTS)) { state.variants[n] ??= { since: state.started_at }; state.variants[n].pending = {}; }
  const fee = { extended: (cat) => takerOf('extended', cat).bps, lighter: () => takerOf('lighter').bps };
  const sorted = (m, desc) => [...m].map(([px, sz]) => ({ px, sz })).sort((a, b) => (desc ? b.px - a.px : a.px - b.px)).slice(0, 40);
  let lastSave = 0;
  const tick = () => {
    const T = Date.now(), books = {};
    const okE = T - seen.extended < GAPREC.stale_ms, okL = T - seen.lighter < GAPREC.stale_ms;
    for (const m of mk) {
      const e = okE ? quote(ext.get(m.ext)) : null;
      const lb = okL ? lit.get(m.lid) : null;
      const l = lb ? quote({ bids: sorted(lb.bids, true), asks: sorted(lb.asks, false) }) : null;
      const fe = fee.extended(m.cat), fl = fee.lighter();
      books[`${m.c}:extended>lighter`] = { a: e, b: l, feeA: fe, feeB: fl, cat: m.cat };
      books[`${m.c}:lighter>extended`] = { a: l, b: e, feeA: fl, feeB: fe, cat: m.cat };
    }
    fundingTick(state);
    const closed = step(state, books, T);
    for (const [n, vs] of Object.entries(state.variants)) if (VARIANTS[n]) closed.push(...step(vs, books, T, variantLim(n)));
    if (closed.length) fs.appendFileSync(TRADES, closed.map((t) => JSON.stringify(t)).join('\n') + '\n');
    for (const t of closed) log(`close ${t.key} ${t.reason} pnl ${t.pnl_bps}bp held ${t.held_h}h`);
    if (T - lastSave > 60_000 || closed.length) {
      state.at = new Date(T).toISOString();
      state.feeds = { extended_markets: ext.size, lighter_markets: lit.size, okE, okL };
      writeJSON(STATE, state); lastSave = T;
    }
  };
  setTimeout(() => setInterval(tick, GAPREC.sample_ms), 15_000); // let books fill first
  // top of book for the pulse watcher (lib/fcopp/pulse.mjs, owner 2026-11-20 "급변하면 1초 ~ 3초"): every second, no REST
  const TOB = path.join(DIR, 'tob.json');
  const best = (m, hi) => { let x = null; for (const [px, sz] of m) if (sz > 0 && (x == null || (hi ? px > x : px < x))) x = px; return x; };
  setInterval(() => {
    const T = Date.now(), q = {};
    const okE = T - seen.extended < 5_000, okL = T - seen.lighter < 5_000;
    for (const m of mk) {
      const e = okE ? ext.get(m.ext) : null, lb = okL ? lit.get(m.lid) : null;
      const x = { cat: m.cat };
      if (e?.bids?.length && e.asks?.length) x.extended = { sym: m.ext, bid: e.bids[0].px, ask: e.asks[0].px, ts: seen.extended };
      if (lb) { const bid = best(lb.bids, true), ask = best(lb.asks, false); if (bid > 0 && ask > bid) x.lighter = { sym: m.c, bid, ask, ts: seen.lighter }; }
      if (x.extended || x.lighter) q[m.c] = x;
    }
    try { writeJSON(TOB, { at: T, v: 1, q }); } catch {}
  }, 1_000).unref();
  // equity markets leave RFQ mode only in session hours: when the tradable set changes, exit and let launchd KeepAlive restart
  const sig = (xs) => xs.map((m) => `${m.c}=${m.ext}`).sort().join(',');
  setInterval(async () => {
    try { const now = await markets(); if (sig(now) !== sig(mk)) { writeJSON(STATE, state); log(`market set changed ${mk.length} -> ${now.length}, restarting`); process.exit(0); } } catch {}
  }, 60 * 60_000).unref();
  const sec = Number(argv[argv.indexOf('--for') + 1]);
  if (argv.includes('--for') && sec > 0) setTimeout(() => { writeJSON(STATE, state); log('done', JSON.stringify(state.counts)); process.exit(0); }, sec * 1000);
}

// accrue the hourly funding from the newest live_bbo snapshot (written by fcopp-scan), once per snapshot hour
function fundingTick(state) {
  const d = path.join(FCOPP_DIR, 'live_bbo');
  let f; try { f = fs.readdirSync(d).filter((x) => x.endsWith('.jsonl')).sort().pop(); } catch { return; }
  if (!f) return;
  const st = fs.statSync(path.join(d, f));
  if (state.fund_file === f && state.fund_mtime === st.mtimeMs) return;
  const lines = fs.readFileSync(path.join(d, f), 'utf8').trim().split('\n');
  let r; try { r = JSON.parse(lines.at(-1)); } catch { return; }
  accrueFunding(state, r.rows, r.T);
  for (const vs of Object.values(state.variants || {})) accrueFunding(vs, r.rows, r.T);
  state.fund_file = f; state.fund_mtime = st.mtimeMs;
}

async function show() {
  const st = readJSON(STATE, null);
  let trades = [];
  try { trades = fs.readFileSync(TRADES, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch {}
  console.log(`실제 체결가 가격차 기록 (${GAPREC.version}, $${GAPREC.notional_usd} VWAP, 신호 다음 표본 체결, 왕복 테이커 수수료·펀딩 포함)`);
  if (!st) { console.log('  기록 없음 (fcgap-rec 이 아직 안 돌았음)'); return; }
  const c = st.counts || {};
  console.log(`  마지막 ${st.at ?? '?'} | 시작 ${st.started_at ?? '?'} | 표본 ${c.samples ?? 0} | 신호 ${c.signals ?? 0} | 얇아서 못 들어감 ${c.thin ?? 0} | 진입 ${c.entries ?? 0} | 다음 표본에 책 없음 ${c.missed ?? 0} | 열림 ${Object.keys(st.open || {}).length}`);
  const row = (s) => `  ${String(s.k).padEnd(20)} n ${String(s.n).padStart(4)} | 평균 ${String(s.mean).padStart(7)}bp | 중앙 ${String(s.median).padStart(7)}bp | 승 ${String(s.win).padStart(5)}% | 최악 ${s.worst} | 보유 중앙 ${s.held_h}h | 닫힘 ${s.closed_pct}% | $${s.usd}`;
  const all = trades;
  trades = all.filter((t) => t.v === GAPREC.version);
  const vt = all.filter((t) => t.v !== GAPREC.version);
  if (vt.length || st.variants) {
    console.log('빠른 익절 변형 (각자 따로 진입, 먼저 나오면 다음 신호에 다시 진입)');
    for (const s of summarize(vt, (t) => `${t.v.split(':')[1]} ${t.dir.split('>')[0].slice(0, 3)}>${t.dir.split('>')[1].slice(0, 3)}`)) console.log(row(s));
    if (!vt.length) console.log('  아직 닫힌 거래 없음');
    const { speedCheck } = await import('../lib/fcreal/real.mjs');
    console.log(`  속도 판정 (10초면 충분한가): ${speedCheck(vt).note}`);
  }
  if (!trades.length) console.log('  기준(24h·닫힘) 닫힌 거래 없음');
  else {
    console.log('방향별'); for (const s of summarize(trades)) console.log(row(s));
    console.log('방향 x 분류'); for (const s of summarize(trades, (t) => `${t.dir.split('>')[0].slice(0, 3)}>${t.dir.split('>')[1].slice(0, 3)} ${t.cat ?? '?'}`)) console.log(row(s));
    console.log('최근 10건'); for (const t of trades.slice(-10)) console.log(`  ${t.key.padEnd(26)} ${t.reason.padEnd(10)} 신호 ${t.sig_excess}bp → ${t.pnl_bps}bp (가격 ${t.mark_bps}, 수수료 ${t.fee_bps}, 펀딩 ${t.funding_bps}) ${t.held_h}h`);
  }
  const disc = readJSON(path.join(FCOPP_DIR, 'discover.json'), null);
  const b = JSON.stringify(disc ?? {}).includes('venue=extended>lighter') ? 'discover 기준: 확인 구간 n 31 EV +11.63bp (시간당 스냅샷 mid 체결)' : null;
  if (b) console.log(`  비교 ${b}`);
}
