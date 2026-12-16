// fcpaper real-data checks (read-only Postgres). Kept apart from the synthetic tests in fcpaper.test.mjs.
// Skipped when DATABASE_URL is not set. Run: node --env-file=.env --test scripts/fcpaper-realdata.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import postgres from 'postgres';
import { makeConfig, HOUR } from '../lib/fcpaper/config.mjs';
import { loadWindow, viewAt } from '../lib/fcpaper/data.mjs';
import { step } from '../lib/fcpaper/engine.mjs';
import { emptyState } from '../lib/fcpaper/state.mjs';
import { computeMetrics } from '../lib/fcpaper/metrics.mjs';

const url = process.env.DATABASE_URL;
const skip = url ? false : 'DATABASE_URL not set (real-data checks need the local read-only DB)';
// fixed historical window so the result does not drift with new rows
const FROM = Date.UTC(2026, 10, 10, 0), TO = Date.UTC(2026, 10, 14, 0); // holds 8 paper trades on the 11-18 data

let D = null;
async function data() {
  if (D) return D;
  const sql = postgres(url, { max: 1, idle_timeout: 5, connection: { default_transaction_read_only: 'on', application_name: 'fcpaper-test-readonly' } });
  try { D = await loadWindow(sql, { from: FROM, to: TO }); } finally { await sql.end({ timeout: 5 }); }
  return D;
}
function replay(D, cfg, upto = TO, trace) {
  const st = emptyState(), ev = [];
  for (const T of D.hours) {
    if (T < FROM || T > upto) continue;
    ev.push(...step(st, viewAt(D, T, cfg, trace ? { trace: trace(T) } : {}), cfg, { run: 'realdata-test' }));
  }
  return ev;
}

test('real data: every read the engine makes is at or before the decision hour', { skip }, async () => {
  const D = await data();
  const cfg = makeConfig({});
  let reads = 0;
  const ev = replay(D, cfg, TO, (T) => (kind, a) => {
    reads++;
    const t = kind === 'history' ? a[3] : a[2];
    assert.ok(t <= T, `${kind} read ${new Date(t).toISOString()} at T ${new Date(T).toISOString()}`);
  });
  assert.ok(reads > 0, 'engine made no reads');
  assert.ok(ev.some((e) => e.type === 'tick'));
});

test('real data: two replays give identical events; a shorter replay is an exact prefix', { skip }, async () => {
  const D = await data();
  const cfg = makeConfig({});
  const a = replay(D, cfg), b = replay(D, cfg);
  assert.ok(a.some((e) => e.type === 'trade_open'), 'window has no paper trade; the prefix check would be empty');
  assert.deepEqual(a.map((e) => e.id), b.map((e) => e.id));
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  const mid = FROM + 50 * HOUR; // cuts through an open trade window
  const p = replay(D, cfg, mid);
  // decisions up to mid never depend on data after mid
  assert.equal(JSON.stringify(p), JSON.stringify(a.slice(0, p.length)));
});

test('real data: funding without a reading books no amount; unrealized never counted as realized', { skip }, async () => {
  const D = await data();
  const cfg = makeConfig({});
  const ev = replay(D, cfg);
  for (const f of ev.filter((e) => e.type === 'funding')) {
    if (f.class === 'unverifiable') assert.equal(f.amount_usd, null);
    else assert.equal(typeof f.amount_usd, 'number');
  }
  const m = computeMetrics(ev, cfg);
  const closed = ev.filter((e) => e.type === 'trade_closed' || e.type === 'trade_hedge_failed');
  const sum = closed.reduce((s, e) => s + (e.realized?.net_usd ?? 0), 0);
  assert.ok(Math.abs(m.realized.net_usd - Math.round(sum * 100) / 100) < 0.02, `${m.realized.net_usd} vs ${sum}`);
  const ids = closed.map((e) => e.trade_id);
  assert.equal(new Set(ids).size, ids.length, 'a trade closed twice');
});
