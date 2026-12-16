// F03 replay harness: a recorded run replays into the same trades, a file round trip changes nothing, variants run
// side by side on the same answers. Synthetic books only (no network).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeBook, snapshot, view } from '../lib/fcarb/book.mjs';
import { createEngine } from '../lib/fcarb/engine.mjs';
import { P } from '../lib/fcarb/config.mjs';
import { createRecorder, fileSink, replay, replayMarket, compareTrades } from '../lib/fcarb/replay.mjs';

const fastP = { ...P, warm_samples: 120, ar_min: 30, ar_sample_ms: 2000, mu_half_life_s: 600, var_half_life_s: 600, persist_ms: 0,
  reentry_cooldown_s: 0, max_half_life_s: 600, z_enter: 2.5, min_edge_bps: 1, z_max: 1e9 };

// three venues, two coins; venues refresh at different rates so book age varies; spikes every ~90 s then revert
function synth(seed = 7) {
  let s = seed;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32 - 0.5);
  const VEN = { extended: { every: 100, off: 0 }, lighter: { every: 300, off: 20 }, hyperliquid: { every: 200, off: -10 } };
  const COINS = { ETH: 3000, SOL: 150 };
  const books = new Map(), x = new Map();
  let spike = null;
  function tick(now) {
    for (const [c, base] of Object.entries(COINS)) {
      if (!spike && rnd() > 0.4985) spike = { c, v: Object.keys(VEN)[Math.floor((rnd() + 0.5) * 3) % 3], until: now + 2000 + Math.floor((rnd() + 0.5) * 4000), bp: (rnd() > 0 ? 1 : -1) * 70 };
      for (const [v, cfg] of Object.entries(VEN)) {
        if (now % cfg.every) continue;
        const k = `${v}|${c}`;
        const xi = 0.95 * (x.get(k) || 0) + rnd() * 3; x.set(k, xi);
        const bump = spike && spike.c === c && spike.v === v && now < spike.until ? spike.bp : 0;
        const mid = base * Math.exp((cfg.off + xi + bump) / 1e4), h = mid * 1e-4, tk = base * 1e-5;
        let b = books.get(k); if (!b) books.set(k, (b = makeBook()));
        const bids = [], asks = [];
        for (let i = 0; i < 10; i++) { bids.push([mid - h - i * tk, 5]); asks.push([mid + h + i * tk, 5]); }
        snapshot(b, bids, asks, now);
      }
    }
    if (spike && now >= spike.until) spike = null;
  }
  const market = {
    view: (v, c, now) => { const b = books.get(`${v}|${c}`); if (!b) return null; const vw = view(b, 100, now); return vw; },
    lag: (v) => (v === 'lighter' ? 40 : 15),
    funding: (v, c) => (v === 'hyperliquid' ? 0.1 : c === 'SOL' ? -0.2 : 0),
    offHours: () => false,
    kind: () => 'perp',
  };
  return { tick, market };
}

const PAIRS = [['ETH', 'extended', 'lighter'], ['ETH', 'extended', 'hyperliquid'], ['ETH', 'hyperliquid', 'lighter'],
  ['SOL', 'extended', 'lighter'], ['SOL', 'hyperliquid', 'lighter']];

// a "live" run: the runner loop (sample every 1 s, step every 100 ms) with the recorder in the middle
function liveRun(p, ms, sink) {
  const { tick, market } = synth();
  const trades = [];
  const rec = sink ? createRecorder(market, sink, { t: 0 }) : null;
  const eng = createEngine({ market: rec ? rec.market : market, p, onTrade: (t) => trades.push(t) });
  for (const a of PAIRS) { eng.addPair(...a); rec?.pair(...a); }
  let lastSample = -Infinity;
  for (let now = 100; now <= ms; now += 100) {
    tick(now);
    if (now - lastSample >= p.sample_ms) { rec ? rec.sample(eng, now) : eng.sample(now); lastSample = now; }
    rec ? rec.step(eng, now) : eng.step(now);
  }
  return { trades, counters: { ...eng.counters } };
}

const MS = 40 * 60_000;
let cache = null;
function recorded() {
  if (cache) return cache;
  const lines = [];
  const live = liveRun(fastP, MS, { write: (o) => lines.push(JSON.parse(JSON.stringify(o))) });
  cache = { live, lines };
  return cache;
}

test('replay: recording does not change the live run, and the replay books the same trades (0% error)', async () => {
  const plain = liveRun(fastP, MS, null);
  const { live, lines } = recorded();
  assert.ok(live.trades.length >= 5, `synthetic run should trade, got ${live.trades.length}`);
  assert.deepEqual(live.trades, plain.trades);                       // the wrapper is transparent
  const { runs } = await replay(lines, { variants: { base: fastP } });
  const cmp = compareTrades(live.trades, runs.base.trades);
  assert.equal(cmp.ok, true, JSON.stringify(cmp));
  for (const r of cmp.rows) assert.equal(r.err_pct, 0, JSON.stringify(r));
  assert.deepEqual(runs.base.trades, live.trades);
  assert.deepEqual(runs.base.counters, live.counters);
  assert.equal(runs.base.errors, 0);
});

test('replay: a gzip file round trip replays the same trades; only changes are written', async () => {
  const { live, lines } = recorded();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fcrep-'));
  const f = path.join(dir, 'rec.jsonl.gz');
  const sink = fileSink(f);
  for (const o of lines) sink.write(o);
  await sink.close();
  const { header, runs } = await replay(f);                           // default variant = P; check with fastP below
  assert.equal(header.h, 1);
  const r2 = await replay(f, { variants: { base: fastP } });
  assert.deepEqual(r2.runs.base.trades, live.trades);
  assert.ok(runs.base.ticks > 0);
  const lagLines = lines.filter((o) => o.g != null).length;
  assert.equal(lagLines, 3);                                          // constant lag: one line per venue
  fs.rmSync(dir, { recursive: true, force: true });
});

test('replay: variants share the answers; a stricter entry trades no more than the base and the base is unchanged', async () => {
  const { live, lines } = recorded();
  const { runs } = await replay(lines, { variants: { base: fastP, strict: { ...fastP, z_enter: 4 }, wide: { ...fastP, min_edge_bps: 500 } } });
  assert.deepEqual(runs.base.trades, live.trades);
  assert.ok(runs.strict.trades.length <= runs.base.trades.length);
  assert.ok(runs.wide.trades.length < runs.base.trades.length, `wide ${runs.wide.trades.length} base ${runs.base.trades.length}`);
  assert.equal(runs.strict.errors + runs.wide.errors, 0);
});

test('replay market: a read between records takes the latest one at or before t and the book age keeps growing', () => {
  const rm = replayMarket();
  rm.add({ w: 'lighter|ETH', t: 1000, x: { mid: 1 }, b: 900 });
  rm.add({ w: 'lighter|ETH', t: 2000, x: null, b: null });
  rm.add({ w: 'lighter|ETH', t: 1500, x: { mid: 2 }, b: 1500 });     // out of order event time
  assert.equal(rm.market.view('lighter', 'ETH', 500), null);
  assert.deepEqual(rm.market.view('lighter', 'ETH', 1200), { mid: 1, age: 300 });
  assert.deepEqual(rm.market.view('lighter', 'ETH', 1700), { mid: 2, age: 200 });
  assert.equal(rm.market.view('lighter', 'ETH', 2100), null);
  rm.add({ f: 'lighter|ETH', t: 1000, x: 0.3 });
  rm.setTime(999); assert.equal(rm.market.funding('lighter', 'ETH'), null);
  rm.setTime(1000); assert.equal(rm.market.funding('lighter', 'ETH'), 0.3);
});
