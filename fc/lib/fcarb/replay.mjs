// fcarb record and replay (F03, 2026-12-02). Paper only, no sockets, no keys.
//
// The engine reads the world only through market.{view, lag, funding, offHours, kind} and is driven by sample(t) / step(t).
// The recorder wraps a market and writes every answer the engine got, stamped with the engine time, plus the tick
// schedule and the pair list. Replaying that file into a fresh engine with the same P reproduces the run exactly
// (same calls, same answers); a variant engine (another p) asks at the same tick times and reads the latest answer
// recorded at or before that time (book age is rebuilt from the recorded update time, so it still grows).
//
// File: JSON lines, gzip when the name ends in .gz. Written only when the runner is started with FCARB_RECORD (default
// OFF, scripts/fcarb/run.mjs). Lines:
//   {h:1, v, t}                     header (engine version, start)
//   {a:[coin, A, B, cls, opts]}     addPair, in order (Map order decides the pass order)
//   {w:"v|coin", t, x, b}           view changed: x = view without age (null = no book), b = time the age counts from
//   {g:venue, t, x}                 lag changed     {f:"v|coin", t, x} funding changed
//   {o:"v|coin", t, x}              offHours        {k:venue, x}       kind (static)
//   {s:t} / {p:t}                   sample(t) / step(t) ran; written after the call, so its answers come first
import fs from 'node:fs';
import zlib from 'node:zlib';
import readline from 'node:readline';
import { createEngine } from './engine.mjs';
import { P, VERSION } from './config.mjs';

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---- recording
export function fileSink(file) {
  const out = fs.createWriteStream(file);
  const z = file.endsWith('.gz') ? zlib.createGzip() : null;
  if (z) z.pipe(out);
  const w = z || out;
  return { write: (o) => w.write(`${JSON.stringify(o)}\n`), close: () => new Promise((r) => { w.end(); out.on('close', r); }) };
}

export function createRecorder(market, sink, { t = 0, version = VERSION } = {}) {
  let cur = t;
  const lastV = new Map(), lastG = new Map(), lastF = new Map(), lastO = new Map(), kinds = new Map();
  sink.write({ h: 1, v: version, t });
  const wrapped = {
    view(v, c, now) {
      const x = market.view(v, c, now);
      const k = `${v}|${c}`;
      let rec;
      if (x) { const { age, ...rest } = x; rec = { x: rest, b: now - age, t: now }; } else rec = { x: null, b: null, t: now };
      const prev = lastV.get(k);
      // a call stamped earlier than the last record (step runs fills at now, then due events at their own earlier t)
      // is always written, else a replay read at that t would find the older answer
      if (!prev || now < prev.t || prev.b !== rec.b || !same(prev.x, rec.x)) {
        if (!prev || now >= prev.t) lastV.set(k, rec);
        sink.write({ w: k, t: now, x: rec.x, b: rec.b });
      }
      return x;
    },
    lag(v) {
      const x = market.lag?.(v) ?? null;
      if (!lastG.has(v) || lastG.get(v) !== x) { lastG.set(v, x); sink.write({ g: v, t: cur, x }); }
      return x;
    },
    funding(v, c) {
      const x = market.funding?.(v, c) ?? null, k = `${v}|${c}`;
      if (!lastF.has(k) || lastF.get(k) !== x) { lastF.set(k, x); sink.write({ f: k, t: cur, x }); }
      return x;
    },
    offHours(v, c, now) {
      const x = market.offHours?.(v, c, now) ?? false, k = `${v}|${c}`;
      const prev = lastO.get(k);
      if (!prev || now < prev.t || prev.x !== x) { if (!prev || now >= prev.t) lastO.set(k, { x, t: now }); sink.write({ o: k, t: now, x }); }
      return x;
    },
    kind(v) {
      const x = market.kind?.(v);
      if (!kinds.has(v)) { kinds.set(v, x); sink.write({ k: v, x: x ?? null }); }
      return x;
    },
  };
  return {
    market: wrapped,
    pair: (coin, a, b, cls = 'crypto', opts = {}) => sink.write({ a: [coin, a, b, cls, opts] }),
    sample(eng, now) { cur = now; try { eng.sample(now); } finally { sink.write({ s: now }); } },
    step(eng, now) { cur = now; try { eng.step(now); } finally { sink.write({ p: now }); } },
  };
}

// ---- replay market: per key a time ordered list; a read takes the latest entry at or before t
function series() { return new Map(); }
function put(m, k, t, val) {
  let a = m.get(k);
  if (!a) m.set(k, (a = []));
  let i = a.length;
  while (i > 0 && a[i - 1].t > t) i--;                 // records arrive almost in order (an event can carry an earlier t)
  a.splice(i, 0, { t, val });
  if (a.length > 256) {                                 // bounded memory: keep the tail, history older than 5 min is never read
    const cut = a[a.length - 1].t - 300_000;
    let j = 0; while (j < a.length - 2 && a[j + 1].t <= cut) j++;
    if (j) a.splice(0, j);
  }
}
function get(m, k, t) {
  const a = m.get(k);
  if (!a) return undefined;
  for (let i = a.length - 1; i >= 0; i--) if (a[i].t <= t) return a[i].val;
  return undefined;
}

export function replayMarket() {
  const V = series(), G = series(), F = series(), O = series(), K = new Map();
  let cur = 0;
  return {
    setTime(t) { cur = t; },
    add(o) {
      if (o.w != null) put(V, o.w, o.t, o.x ? { x: o.x, b: o.b } : null);
      else if (o.g != null) put(G, o.g, o.t, o.x);
      else if (o.f != null) put(F, o.f, o.t, o.x);
      else if (o.o != null) put(O, o.o, o.t, o.x);
      else if (o.k != null) K.set(o.k, o.x ?? undefined);
    },
    market: {
      view(v, c, now) { const r = get(V, `${v}|${c}`, now); return r ? { ...r.x, age: now - r.b } : null; },
      lag(v) { return get(G, v, cur) ?? null; },
      funding(v, c) { return get(F, `${v}|${c}`, cur) ?? null; },
      offHours(v, c, now) { return get(O, `${v}|${c}`, now) ?? false; },
      kind(v) { return K.get(v); },
    },
  };
}

async function* lines(src) {
  if (Array.isArray(src)) { for (const o of src) yield o; return; }
  let input = fs.createReadStream(src);
  if (src.endsWith('.gz')) input = input.pipe(zlib.createGunzip());
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  // a recording cut by a hard stop ends in a torn gzip block or half a line: replay what is whole
  let err = null;
  input.on('error', (e) => { err = e; rl.close(); });
  for await (const ln of rl) {
    if (!ln.trim()) continue;
    let o; try { o = JSON.parse(ln); } catch { break; }
    yield o;
  }
  if (err && !/unexpected end of file/i.test(err.message)) throw err;
}

// replay one recording into one or more engines that share the same answers: variants = { name: p }
// returns per variant { trades, opps, counters, ticks, t0, t1, errors }
export async function replay(src, { variants = { base: P }, from = -Infinity, to = Infinity } = {}) {
  const rm = replayMarket();
  const runs = Object.entries(variants).map(([name, p]) => {
    const r = { name, trades: [], opps: [], counters: null, ticks: 0, errors: 0 };
    r.eng = createEngine({ market: rm.market, p, onTrade: (t) => r.trades.push(t), onOpp: (o) => r.opps.push(o) });
    return r;
  });
  let header = null, t0 = null, t1 = null;
  for await (const o of lines(src)) {
    if (o.h) { header = o; continue; }
    if (o.a) { for (const r of runs) r.eng.addPair(...o.a); continue; }
    const t = o.s ?? o.p;
    if (t == null) { rm.add(o); continue; }
    if (t < from || t > to) continue;
    rm.setTime(t);
    t0 ??= t; t1 = t;
    for (const r of runs) {
      try { if (o.s != null) r.eng.sample(t); else r.eng.step(t); } catch { r.errors++; }
      r.ticks++;
    }
  }
  for (const r of runs) { r.counters = { ...r.eng.counters }; r.t0 = t0; r.t1 = t1; delete r.eng; }
  return { header, runs: Object.fromEntries(runs.map((r) => [r.name, r])) };
}

// reproduction check: replayed trades against the trades the live engine booked in the same window
export function compareTrades(live, rep) {
  const sum = (xs, f) => xs.reduce((s, x) => s + (x[f] || 0), 0);
  const row = (k, a, b) => ({ metric: k, live: a, replay: b, err_pct: a === 0 ? (b === 0 ? 0 : 100) : Math.abs(b - a) / Math.abs(a) * 100 });
  const key = (t) => `${t.mode}|${t.coin}|${t.L}|${t.S}|${t.t_decide}|${t.t_close}|${t.reason}|${t.pnl_usd}`;
  const ls = new Set(live.map(key));
  const matched = rep.filter((t) => ls.has(key(t))).length;
  return {
    rows: [
      row('trades', live.length, rep.length),
      row('pnl_usd', +sum(live, 'pnl_usd').toFixed(6), +sum(rep, 'pnl_usd').toFixed(6)),
      row('fee_usd', +sum(live, 'fee_usd').toFixed(6), +sum(rep, 'fee_usd').toFixed(6)),
      row('gross_usd', +sum(live, 'gross_usd').toFixed(6), +sum(rep, 'gross_usd').toFixed(6)),
    ],
    matched,
    ok: live.length === rep.length && matched === live.length,
  };
}
