#!/usr/bin/env node
// fo-1 flow forward lock (lib/fcscalp/flowlock.mjs). Paper only: reads stored hourly market rows (read only Postgres), no
// order, no HL call, no new collection.
//   node --env-file=.env scripts/fcscalp/flowlock.mjs lock            write scalp/flow/lock.json once (--force to relock)
//   node --env-file=.env scripts/fcscalp/flowlock.mjs report [--all]  rebuild paper trades after the lock and judge them
//                                                                     (--all: last 60 days, in sample view, writes nothing)
import fs from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { SCALP } from '../../lib/fcscalp/store.mjs';
import { takerOf } from '../../lib/fcopp/config.mjs';
import { FLOWLOCK, buildSeries, simulate, flowReport } from '../../lib/fcscalp/flowlock.mjs';

const DIR = path.join(SCALP, 'flow');
const LOCK = path.join(DIR, 'lock.json');
const cmd = process.argv[2] || 'report';
const readLock = () => { try { return JSON.parse(fs.readFileSync(LOCK, 'utf8')); } catch { return null; } };
fs.mkdirSync(DIR, { recursive: true });

if (cmd === 'lock') {
  const old = readLock();
  if (old && !process.argv.includes('--force')) { console.log(`already locked at ${new Date(old.locked_at).toISOString()} (${old.version}); --force to relock`); process.exit(0); }
  const lock = { ...FLOWLOCK, locked_at: Date.now(), approved_by_owner: '2026-12-06 "ㄱㄱ A로 가고" (funding / OI / premium paper families)', report_only: true };
  fs.writeFileSync(LOCK, JSON.stringify(lock, null, 2));
  console.log(`locked ${lock.version} at ${new Date(lock.locked_at).toISOString()}`);
  process.exit(0);
}
if (cmd !== 'report') { console.error('usage: flowlock.mjs lock|report [--all]'); process.exit(2); }
const all = process.argv.includes('--all');
let lock = readLock();
if (all) lock = { ...(lock || FLOWLOCK), locked_at: Date.now() - 60 * 86400e3 };
if (!lock) { console.error('no lock: run `flowlock.mjs lock` first'); process.exit(1); }

const url = process.env.DATABASE_URL;
if (!url) { console.error('DATABASE_URL missing (run with --env-file=.env)'); process.exit(1); }
const sql = postgres(url, { max: 1, idle_timeout: 20, connection: { default_transaction_read_only: 'on', application_name: 'fcflow-readonly', statement_timeout: 300000 } });
// rows from oi_win_h before the lock (signal look back) to now; one row per venue x coin x hour, the biggest OI market
const since = new Date(lock.locked_at - (lock.oi_win_h + 2) * 3600e3);
const vRows = await sql`
  select distinct on (venue, coalesce(canonical, venue_symbol), date_trunc('hour', ts))
    venue, coalesce(canonical, venue_symbol) c, extract(epoch from date_trunc('hour', ts))::bigint t,
    mark_px::float8 m, index_px::float8 i, funding_1h::float8 f, oi_usd::float8 oi, spread_bps::float8 s
  from venue_market_hourly where ts >= ${since} and venue = any(${[...lock.venues]})
  order by venue, coalesce(canonical, venue_symbol), date_trunc('hour', ts), oi_usd desc nulls last`;
const bRows = await sql`
  select distinct on (coalesce(canonical, venue_symbol), date_trunc('hour', ts))
    'binance' venue, coalesce(canonical, venue_symbol) c, extract(epoch from date_trunc('hour', ts))::bigint t, mark_px::float8 m
  from ext_market_hourly where ts >= ${since} and venue = 'binance'
  order by coalesce(canonical, venue_symbol), date_trunc('hour', ts), oi_usd desc nulls last`;
await sql.end();

const series = buildSeries([...vRows, ...bRows].map((r) => ({ ...r, t: Number(r.t) })));
const taker = Object.fromEntries(lock.venues.map((v) => [v, takerOf(v).bps]));
const fromT = Math.ceil(lock.locked_at / 1000 / 3600) * 3600; // first full hour after the lock
const trades = simulate(series, fromT, Math.floor(Date.now() / 1000), taker, lock);
const rep = flowReport({ ...lock, locked_at: fromT * 1000 }, trades);
rep.rows = vRows.length; rep.taker = taker;
if (!all) {
  fs.writeFileSync(path.join(DIR, 'trades.jsonl'), trades.map((e) => JSON.stringify(e)).join('\n') + (trades.length ? '\n' : ''));
  fs.writeFileSync(path.join(DIR, 'report.json'), JSON.stringify({ ...rep, at: new Date().toISOString() }, null, 2));
}
console.log(`${rep.version} ${all ? 'LAST 60 DAYS (in sample, not a verdict)' : `locked ${rep.locked_at.slice(0, 16)}Z`} · rows ${rep.rows} · trades ${rep.trades} · PASS ${rep.pass} FAIL ${rep.fail} collecting ${rep.collecting}`);
const show = all ? rep.cells.slice(0, 15) : rep.cells.filter((c) => c.verdict === 'PASS').concat(rep.cells.slice(0, 5));
for (const c of show) console.log(`${c.cell.padEnd(26)} ${c.verdict.padEnd(10)} n ${c.n} days ${c.days} raw ${c.mean_bps}bp ex ${c.mean_ex}bp t ${c.day_t_ex} venues+ ${c.venues_pos} ${c.without_best_coin ? `· w/o ${c.without_best_coin.coin} ${c.without_best_coin.mean_ex}` : ''} · ${Object.entries(c.venues).map(([v, x]) => `${v.slice(0, 4)} ${x.n}/${x.ex}`).join(' ')}`);
