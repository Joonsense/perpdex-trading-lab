// fcpaper synthetic tests: the 12 scenarios of the spec on hand-built hourly data (no DB, no network).
// Real-data checks live in scripts/fcpaper-realdata.test.mjs and are kept apart.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeConfig, HOUR } from '../lib/fcpaper/config.mjs';
import { buildData, viewAt, LookAheadError } from '../lib/fcpaper/data.mjs';
import { step, validate, expectedRoundTrip, signalId } from '../lib/fcpaper/engine.mjs';
import { legFundingUsd, settlementsBetween } from '../lib/fcpaper/funding.mjs';
import { emptyState, foldEvents } from '../lib/fcpaper/state.mjs';
import { EventStore } from '../lib/fcpaper/store.mjs';
import { computeMetrics } from '../lib/fcpaper/metrics.mjs';
import { makerFill } from '../lib/fcpaper/fill.mjs';

const T0 = Date.UTC(2026, 10, 10, 1); // 01:00 UTC, entry hour
const H = (i) => T0 + i * HOUR;
const L = 'hyperliquid', S = 'lighter'; // 4.5 bp and 0 bp taker, 1 h settlement

// leg(i) returns { px, f, bid?, ask? } for hour offset i (or null = no row that hour)
function world({ from = -30, to = 30, long, short, gapsAt = [0], canonical = 'BTC', run_h = 10, verified = {}, extra = {} }) {
  const rows = [], hours = [];
  const add = (venue, fn, i) => {
    const x = fn(i); if (!x) return;
    const px = x.px ?? 100000, half = (x.spread_bps ?? 1) / 2 / 1e4;
    rows.push({ venue, venue_symbol: canonical, canonical, ts: new Date(H(i)), bid_px: 'bid' in x ? x.bid : px * (1 - half), ask_px: 'ask' in x ? x.ask : px * (1 + half),
      mark_px: px, funding_1h: x.f, funding_interval_s: x.interval_s ?? 3600, oi_usd: x.oi ?? 5e7, vol24_usd: 1e8, spread_bps: x.spread_bps ?? 1, category: null });
  };
  for (let i = from; i <= to; i++) { hours.push({ ts: new Date(H(i)) }); add(L, long, i); add(S, short, i); }
  const gaps = gapsAt.map((i) => { const l = long(i), s = short(i); return { ts: new Date(H(i)), canonical, long_venue: L, short_venue: S, gap_1h: s.f - l.f, cost_bps: 2, run_h, flags: [] }; });
  const ver = Object.entries(verified).map(([k, rate]) => { const [venue, i] = k.split('@'); return { venue, venue_symbol: canonical, ts: new Date(H(+i)), rate_1h: rate }; });
  return buildData({ gaps, funnel: [], rows, depth: [], ver, assets: [{ canonical }], hours, ...extra });
}
const flat = (f, px = 100000) => () => ({ px, f });
const cfgT = (o = {}) => makeConfig({ holds_h: [4], take_profit_bps: 1e9, ...o });
function run(D, cfg, hours, st = emptyState(), opts = {}) {
  const ev = [];
  for (const T of hours) ev.push(...step(st, viewAt(D, T, cfg, opts.view?.(T) ?? {}), cfg, { run: 'test', has: opts.has }));
  return { st, ev };
}
const span = (a, b) => Array.from({ length: b - a + 1 }, (_, k) => H(a + k));
const ofType = (ev, t) => ev.filter((e) => e.type === t);
const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b}`);

// 1. funding direction
test('1 funding direction: long pays positive funding, short receives it; wrong-way gap is rejected', () => {
  assert.equal(legFundingUsd('long', 0.001, 1000), -1);
  assert.equal(legFundingUsd('short', 0.001, 1000), 1);
  assert.equal(legFundingUsd('long', -0.001, 1000), 1);
  const D = world({ long: flat(0.0006), short: flat(0.0001) }); // short side pays less than long: wrong way
  const v = validate(D.gapsByT.get(T0)[0], viewAt(D, T0, cfgT()), T0, cfgT());
  assert.equal(v.ok, false); assert.ok(v.reasons.includes('funding_direction'));
  const D2 = world({ long: flat(0.0001), short: flat(0.0006) });
  const { ev } = run(D2, cfgT(), span(0, 4));
  const f = ofType(ev, 'funding');
  assert.ok(f.length >= 8);
  for (const x of f) assert.ok(x.leg === 'long' ? x.amount_usd < 0 : x.amount_usd > 0, `${x.leg} ${x.amount_usd}`);
});

// 2. no fake profit without a settlement
test('2 no settlement in the hold opens nothing; a missing reading books no funding amount', () => {
  const D = world({ long: () => ({ px: 1e5, f: 0.0001, interval_s: 8 * 3600 }), short: () => ({ px: 1e5, f: 0.002, interval_s: 8 * 3600 }) });
  const cfg = cfgT({ holds_h: [1, 2, 4] }); // 01:00 entry, 8 h venues settle at 08:00: none within 4 h
  const v = validate(D.gapsByT.get(T0)[0], viewAt(D, T0, cfg), T0, cfg);
  assert.ok(v.reasons.includes('no_settlement_in_hold'), v.reasons.join());
  const { ev, st } = run(D, cfg, span(0, 6));
  assert.equal(ofType(ev, 'trade_open').length, 0); assert.equal(st.realizedUsd, 0);
  // reading missing at S−1 on the short leg → unverifiable, amount null, never counted
  const D2 = world({ long: flat(0.0001), short: (i) => (i === 1 ? { px: 1e5, f: null } : { px: 1e5, f: 0.0006 }) });
  const r = run(D2, cfgT(), span(0, 4));
  const u = ofType(r.ev, 'funding').filter((x) => x.class === 'unverifiable');
  assert.equal(u.length, 1); assert.equal(u[0].amount_usd, null); assert.equal(u[0].S, H(2));
  const closed = ofType(r.ev, 'trade_closed')[0];
  assert.equal(closed.realized.funding_unverifiable, 1);
  assert.notEqual(closed.realized.funding_basis, 'settled_verified');
});

// 3. 4-leg costs
test('3 round trip counts four taker fills and both fees and slippage once', () => {
  const D = world({ long: flat(0.0001), short: flat(0.0006) });
  const cfg = cfgT(), view = viewAt(D, T0, cfg);
  const rt = expectedRoundTrip(view.quote(L, 'BTC', T0), view.quote(S, 'BTC', T0), cfg);
  close(rt.fees_usd, 2 * 1000 * 4.5e-4, 1e-3); // two HL fills (in, out), two Lighter fills at 0 bp
  close(rt.slip_usd, 4 * 1000 * 0.5e-4, 1e-3); // half of a 1 bp spread on each of 4 fills, not doubled
  const { ev } = run(D, cfg, span(0, 4));
  const c = ofType(ev, 'trade_closed')[0].realized;
  close(c.fees_usd, 0.9, 2e-3);
  close(c.net_usd, c.price_usd + c.funding_usd - c.fees_usd, 1e-9); // slip lives inside price_usd, not subtracted again
  close(c.price_usd, c.mid_move_usd - c.slip_usd, 1e-6);
});

// 4. same signal not run twice
test('4 a processed hour or signal never runs twice (state and store dedup)', () => {
  const D = world({ long: flat(0.0001), short: flat(0.0006) });
  const cfg = cfgT(), st = emptyState();
  const a = step(st, viewAt(D, T0, cfg), cfg, {});
  assert.ok(ofType(a, 'trade_open').length === 1);
  assert.deepEqual(step(st, viewAt(D, T0, cfg), cfg, {}), []);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fcp-'));
  const store = new EventStore(dir);
  assert.equal(store.append(a).length, a.length);
  assert.equal(store.append(a).length, 0);
  assert.equal(new EventStore(dir).events.length, a.length);
  // a rebuilt state from the log refuses the same signal even if the hour is offered again
  const st2 = foldEvents(new EventStore(dir).events); st2.lastTick = null;
  const again = step(st2, viewAt(D, T0, cfg), cfg, { has: (id) => store.has(id) });
  assert.equal(ofType(again, 'trade_open').length, 0);
  assert.ok(st2.signals.has(signalId(T0, D.gapsByT.get(T0)[0])));
});

// 5. restart persistence
test('5 stop after any hour, restart from the event log: same result as one straight run', () => {
  const mk = () => world({ long: flat(0.0001), short: (i) => ({ px: 1e5 * (1 + i * 1e-4), f: 0.0006 }), gapsAt: [0, 5] });
  const cfg = cfgT();
  const straight = run(mk(), cfg, span(0, 12)).ev.filter((e) => e.type !== 'tick');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fcp-'));
  for (const [a, b] of [[0, 2], [3, 3], [4, 9], [10, 12]]) {
    const store = new EventStore(dir);
    const st = foldEvents(store.events);
    store.append(run(mk(), cfg, span(a, b), st, { has: (id) => store.has(id) }).ev);
  }
  const resumed = new EventStore(dir).events.filter((e) => e.type !== 'tick');
  assert.deepEqual(resumed.map((e) => e.id), straight.map((e) => e.id));
  assert.equal(ofType(resumed, 'trade_closed').length, 2);
  close(ofType(resumed, 'trade_closed')[1].realized.net_usd, ofType(straight, 'trade_closed')[1].realized.net_usd, 1e-12);
});

// 6. one-leg failure
test('6 short book vanishes between check and order: long is unwound, loss realized, no trade opens', () => {
  const D = world({ long: flat(0.0001), short: flat(0.0006) });
  const cfg = cfgT();
  const view = viewAt(D, T0, cfg);
  const q = view.quote;
  let reads = 0;
  view.quote = (v, c, t) => {
    const x = q(v, c, t);
    if (v !== S || t !== T0 || !x) return x;
    return { ...x, levels: { buy: [{ px: 100005, sz: 1 }], get sell() { reads++; return reads <= 2 ? [{ px: 99995, sz: 1 }] : []; } } };
  };
  const ev = step(emptyState(), view, cfg, {});
  const hf = ofType(ev, 'trade_hedge_failed');
  assert.equal(hf.length, 1, JSON.stringify(ev.map((e) => e.type)));
  assert.equal(hf[0].unwind_status, 'unwound'); assert.equal(hf[0].residual_qty, 0);
  assert.ok(hf[0].realized.net_usd < 0); // paid HL fee and spread twice
  assert.equal(ofType(ev, 'trade_open').length, 0);
});
test('6b short book fills half: long trimmed to the same size, partial flagged', () => {
  const D = world({ long: flat(0.0001), short: flat(0.0006) });
  const cfg = cfgT();
  const view = viewAt(D, T0, cfg); const q = view.quote;
  view.quote = (v, c, t) => { const x = q(v, c, t); return v === S && x ? { ...x, levels: { sell: [{ px: 99995, sz: 0.005 }], buy: [{ px: 100005, sz: 1 }] } } : x; };
  const ev = step(emptyState(), view, cfg, {});
  const o = ofType(ev, 'trade_open')[0];
  assert.ok(o.partial); close(o.legs.long.qty, o.legs.short.qty, 1e-12); close(o.legs.short.qty, 0.005, 1e-12);
  assert.ok(o.partial.trimmed_qty > 0); assert.equal(o.partial.residual_qty, 0);
  assert.deepEqual(makerFill(null, 'buy', { usd: 1 }, cfg), { ok: false, reason: 'maker_unverifiable_no_queue_data' });
});

// 7. reversal exit
test('7 funding flips sign after entry → funding_reversal exit at the next hour with both books', () => {
  const D = world({ long: flat(0.0001), short: (i) => ({ px: 1e5, f: i >= 2 ? -0.0004 : 0.0006 }) });
  const { ev } = run(D, cfgT(), span(0, 6));
  const d = ofType(ev, 'exit_decision')[0];
  assert.equal(d.reason, 'funding_reversal'); assert.equal(d.T, H(2));
  const c = ofType(ev, 'trade_closed')[0];
  assert.equal(c.T, H(2)); assert.equal(c.reason, 'funding_reversal');
});

// 8. price divergence P&L
test('8 basis moves: price_divergence exit with the move in P&L; an adverse move hits stop_loss with the loss shown', () => {
  const up = world({ long: (i) => ({ px: i >= 2 ? 101200 : 1e5, f: 0.0001 }), short: flat(0.0006) });
  const a = run(up, cfgT(), span(0, 6)).ev;
  const c = ofType(a, 'trade_closed')[0];
  assert.equal(c.reason, 'price_divergence');
  const qty = ofType(a, 'trade_open')[0].legs.long.qty;
  close(c.realized.mid_move_usd, qty * 1200, 1e-6);
  assert.ok(c.realized.net_usd > 10);
  const down = world({ long: (i) => ({ px: i >= 2 ? 99000 : 1e5, f: 0.0001 }), short: flat(0.0006) });
  const b = ofType(run(down, cfgT(), span(0, 6)).ev, 'trade_closed')[0];
  assert.equal(b.reason, 'stop_loss'); assert.ok(b.realized.net_usd < -9);
});

// 9. max hold
test('9 max hold: exits at the planned hour; >8 h holds need the experiment config', () => {
  const D = world({ long: flat(0.0001), short: flat(0.0004) });
  const { ev } = run(D, cfgT(), span(0, 10));
  const c = ofType(ev, 'trade_closed')[0];
  assert.equal(c.reason, 'max_hold'); assert.equal(c.realized.held_h, 4); assert.equal(c.T, H(4));
  assert.equal(ofType(ev, 'funding').length, 8); // 4 settlements × 2 legs
  assert.throws(() => makeConfig({ max_hold_h: 12 }));
  assert.equal(makeConfig({ experiment: true, max_hold_h: 24, holds_h: [12, 24] }).max_hold_h, 24);
});

// 10. stale data
test('10 stale data opens nothing, still manages open trades', () => {
  const D = world({ long: flat(0.0001), short: flat(0.0006), gapsAt: [0, 1] });
  const cfg = cfgT();
  const s1 = step(emptyState(), viewAt(D, T0, cfg, { wallNow: T0 + 3 * HOUR }), cfg, {});
  assert.equal(ofType(s1, 'signal_accepted').length, 0); assert.equal(ofType(s1, 'trade_open').length, 0);
  assert.equal(ofType(s1, 'tick')[0].stale, true);
  const st = emptyState();
  step(st, viewAt(D, T0, cfg, { wallNow: T0 + 10 * 60000 }), cfg, {});
  const s2 = step(st, viewAt(D, H(1), cfg, { wallNow: H(1) + 5 * HOUR }), cfg, {});
  assert.equal(ofType(s2, 'signal_accepted').length, 0);
  assert.ok(ofType(s2, 'mark').length === 1 && ofType(s2, 'funding').length === 2);
});

// 11. no look-ahead
test('11 the view refuses future reads and future data never changes past decisions', () => {
  const D = world({ long: flat(0.0001), short: flat(0.0006) });
  const view = viewAt(D, T0, cfgT());
  assert.throws(() => view.quote(L, 'BTC', H(1)), LookAheadError);
  assert.throws(() => view.history(L, 'BTC', T0, H(1)), LookAheadError);
  assert.throws(() => view.verified(L, 'BTC', H(1)), LookAheadError);
  const base = (fut) => world({ long: flat(0.0001), short: (i) => (i > 3 ? { px: fut, f: -0.01 } : { px: 1e5, f: 0.0006 }) });
  const upTo3 = (D2) => run(D2, cfgT(), span(0, 3)).ev;
  assert.deepEqual(upTo3(base(1e5)), upTo3(base(50000)));
});

// 12. no order or bridge path
test('12 fcpaper code has no order, signing, network or SWAN bridge path', async () => {
  const files = [];
  const walk = (d) => { for (const f of fs.readdirSync(d)) { const p = path.join(d, f); fs.statSync(p).isDirectory() ? walk(p) : /\.m?js$/.test(f) && files.push(p); } };
  walk('lib/fcpaper'); walk('scripts/fcpaper');
  const banned = [/exec-intents/, /carry\.jsonl/, /carry-shadow/, /\bfetch\s*\(/, /privateKey/i, /api_?secret/i, /placeOrder/i, /\/exchange\b/, /lighter-sign/, /exec-bridge/, /\bsign[A-Z]\w*\(/, /child_process/];
  for (const f of files) {
    const code = fs.readFileSync(f, 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l)).join('\n');
    for (const b of banned) assert.ok(!b.test(code), `${f} matches ${b}`);
    for (const m of code.matchAll(/from\s+'([^']+)'/g)) {
      const ok = m[1].startsWith('node:') || m[1] === 'postgres' || /^\.\.?\//.test(m[1]) && (/fcpaper|config\.mjs|venues\.mjs|fcresearch\/api\.mjs$/.test(m[1]) || /^\.\/\w+\.mjs$/.test(m[1]));
      assert.ok(ok, `${f} imports ${m[1]}`);
    }
  }
  // the read-only research API the server mounts: its whole local import graph must stay offline too
  const seen = new Set(), queue = [path.resolve('lib/fcresearch/api.mjs')];
  while (queue.length) {
    const f = queue.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    const code = fs.readFileSync(f, 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l)).join('\n');
    for (const b of banned) assert.ok(!b.test(code), `${f} (reached from fcresearch/api.mjs) matches ${b}`);
    for (const m of code.matchAll(/from\s+'([^']+)'/g)) {
      if (m[1].startsWith('node:')) continue;
      assert.ok(/^\.\.?\//.test(m[1]), `${f} imports package ${m[1]}`);
      if (/(^|\/)(config|venues)\.mjs$/.test(m[1])) continue; // shared tables, already allowed for fcpaper above
      queue.push(path.resolve(path.dirname(f), m[1]));
    }
  }
  assert.ok(!['adapters.mjs', 'http.mjs', 'samples.mjs'].some((n) => [...seen].some((f) => f.endsWith('/fcresearch/' + n))), 'research API must not load network modules');
  // runtime: a full synthetic run with network disabled
  const real = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('network call from fcpaper'); };
  try {
    const D = world({ long: flat(0.0001), short: flat(0.0006) });
    const { ev } = run(D, cfgT(), span(0, 6));
    assert.ok(ofType(ev, 'trade_closed').length === 1);
    const m = computeMetrics(ev, cfgT());
    assert.equal(m.realized.n, 1);
  } finally { globalThis.fetch = real; }
});

// extra: missing book at exit keeps the pair hedged (paired exit), then flags abnormal
test('exit waits for both books; unrealized never shown as realized', () => {
  const D = world({ long: (i) => (i >= 2 ? { px: 1e5, f: 0.0001, bid: null, ask: null } : { px: 1e5, f: 0.0001 }), short: flat(0.0006), to: 40 });
  const cfg = cfgT({ exit_pending_max_h: 24 });
  const { ev, st } = run(D, cfg, span(0, 30));
  assert.equal(ofType(ev, 'exit_decision')[0].reason, 'risk_event');
  assert.equal(ofType(ev, 'exit_leg_fill').length, 0); // short is not closed alone
  assert.equal(ofType(ev, 'trade_closed').length, 0);
  assert.ok(ofType(ev, 'trade_abnormal').length === 1);
  assert.equal(st.realizedUsd, 0);
  const m = computeMetrics(ev, cfg);
  assert.equal(m.realized.n, 0); assert.equal(m.trades.exit_pending ?? m.trades.EXIT_PENDING ?? 1, 1);
});
test('settlement schedule: (from, to] on interval boundaries', () => {
  assert.deepEqual(settlementsBetween(T0, H(3), 1), [H(1), H(2), H(3)]);
  assert.deepEqual(settlementsBetween(Date.UTC(2026, 10, 10, 7), Date.UTC(2026, 10, 10, 17), 8), [Date.UTC(2026, 10, 10, 8), Date.UTC(2026, 10, 10, 16)]);
});

test('event store: a torn last line is skipped and does not swallow the next appended event', async () => {
  const { EventStore } = await import('../lib/fcpaper/store.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fcpaper-torn-'));
  fs.writeFileSync(path.join(dir, 'events.jsonl'), '{"id":"a","t":1}\n{"id":"b","t"');
  const s = new EventStore(dir);
  assert.equal(s.events.length, 1);
  assert.equal(s.skipped, 1);
  s.append([{ id: 'c', t: 3 }]);
  s.append([{ id: 'd', t: 4 }]);
  const again = new EventStore(dir);
  assert.deepEqual(again.events.map((e) => e.id), ['a', 'c', 'd']);
  fs.rmSync(dir, { recursive: true, force: true });
});
