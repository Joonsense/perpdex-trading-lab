#!/usr/bin/env node
// Scalp history replay runner (lib/fcscalp/hist.mjs, REFERENCE ONLY, never promotes a cell).
//   node scripts/fcscalp/hist.mjs [--plan] [--max-days N] [--only YYYY-MM-DD,...] [--report] [--crash]
// --kshort: the ks-1 K short mirror on the same tapes -> hist/trades-KS/, report-KS.*
// --crash: the crash grid K (rules.mjs crashCells) on the same cached tapes -> hist/trades-K/, report-K.*; entries stop 4 h
// before the day ends so the X4h time exit falls inside the tape.
// Steps per day of the pre registered sample: download Binance USDT-M aggTrades per coin (public, free) -> per second tape
// (FCOPP_DIR/scalp/hist/sec/<date>/<coin>.json.gz, the zip is deleted) -> replay the live grid -> trades
// (hist/trades/<date>.jsonl). --report (also run at the end) folds every replayed day into hist/report.json and report.md.
// A day already replayed is skipped, so the runner resumes.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { SCALP } from '../../lib/fcscalp/store.mjs';
import { makeSecAgg, replayDay, dayRegimes, pickDays } from '../../lib/fcscalp/hist.mjs';
import { cells as gridCells, crashCells, crashShortCells, events, guardKind } from '../../lib/fcscalp/rules.mjs';
import { readBars, readUniverse, binanceSym } from '../../lib/fcdir2/data.mjs';
import { stats } from '../../lib/fcdir2/strategy.mjs';

const HIST = path.join(SCALP, 'hist');
const arg = (k) => { const i = process.argv.indexOf(k); return i < 0 ? null : process.argv[i + 1] ?? true; };
const KSHORT = process.argv.includes('--kshort');   // ks-1 crash grid K short (12-05), own dirs trades-KS / report-KS
const CRASH = KSHORT || process.argv.includes('--crash');
const kCells = () => (KSHORT ? crashShortCells() : crashCells());
const TRADES = path.join(HIST, KSHORT ? 'trades-KS' : CRASH ? 'trades-K' : 'trades');
const SFX = KSHORT ? '-KS' : CRASH ? '-K' : '';
const log = (m) => console.log(`${new Date().toISOString()} ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
fs.mkdirSync(path.join(HIST, 'raw'), { recursive: true });
fs.mkdirSync(TRADES, { recursive: true });

// HL live median spread per coin from our own 10 s bars (all days on disk)
function liveSpreads() {
  const dir = path.join(SCALP, 'b10');
  const by = {};
  for (const n of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    let txt;
    try { const raw = fs.readFileSync(path.join(dir, n)); txt = n.endsWith('.gz') ? zlib.gunzipSync(raw).toString() : raw.toString(); } catch { continue; }
    for (const l of txt.split('\n')) {
      if (!l) continue;
      let r; try { r = JSON.parse(l); } catch { continue; }
      for (const [c, b] of Object.entries(r.c || {})) if (b[4] != null) (by[c] || (by[c] = [])).push(b[4]);
    }
  }
  const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
  return Object.fromEntries(Object.entries(by).filter(([, a]) => a.length >= 100).map(([c, a]) => [c, Math.round(med(a) * 100) / 100]));
}

async function download(sym, date) {
  const url = `https://data.binance.vision/data/futures/um/daily/aggTrades/${sym}/${sym}-aggTrades-${date}.zip`;
  const file = path.join(HIST, 'raw', `${sym}-${date}.zip`);
  for (let k = 0; k < 3; k++) {
    const r = await fetch(url);
    if (r.status === 404) return null;
    if (!r.ok) { await sleep(3000 * (k + 1)); continue; }
    await pipeline(Readable.fromWeb(r.body), fs.createWriteStream(file));
    return file;
  }
  throw new Error(`download ${sym} ${date} failed`);
}

async function tapeOf(file) {
  const agg = makeSecAgg();
  const p = spawn('unzip', ['-p', file]);
  const rl = readline.createInterface({ input: p.stdout, crlfDelay: Infinity });
  for await (const l of rl) agg.line(l);
  await new Promise((r) => p.on('close', r));
  return agg.done();
}

// per second tape of one coin and day, cached
async function coinDay(coin, date) {
  const f = path.join(HIST, 'sec', date, `${coin}.json.gz`);
  if (fs.existsSync(f)) return JSON.parse(zlib.gunzipSync(fs.readFileSync(f)).toString());
  const zip = await download(binanceSym(coin), date);
  if (!zip) return null;
  const tape = await tapeOf(zip);
  fs.unlinkSync(zip);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, zlib.gzipSync(JSON.stringify(tape)));
  return tape;
}

function plan() {
  const btc = readBars('bn', 'BTC');
  const days = dayRegimes(btc);
  const last = new Date(Date.now() - 2 * 86400_000).toISOString().slice(0, 10);   // archive lags about a day
  const p = pickDays(days, { last });
  return { days, p, list: [...p.slow.map((d) => [d, 'slow']), ...p.blocked.map((d) => [d, 'blocked']), ...p.none.map((d) => [d, 'none'])] };
}

async function replayOne(date, kind, coins, spread) {
  const out = path.join(TRADES, `${date}.jsonl`);
  if (fs.existsSync(out)) return null;
  const tape = {};
  for (const c of coins) {
    if (!spread[c]) continue;
    try { const t = await coinDay(c, date); if (t?.length) tape[c] = t; } catch (e) { log(`${date} ${c} ${e.message}`); }
  }
  if (!tape.BTC) { log(`${date} no BTC tape, skip`); return null; }
  const bars1h = {};
  for (const c of Object.keys(tape)) { const b = readBars('bn', c); if (b.length) bars1h[c] = b; }
  const from = Date.parse(`${date}T00:00:00Z`) / 1000;
  const t0 = Date.now();
  const { trades, regimeLog } = replayDay({ tape, bars1h, spread, from, to: from + 86400, ...(CRASH ? { cells: kCells(), noEntryTailS: 14400 } : {}) });
  fs.writeFileSync(out, trades.map((t) => JSON.stringify({ ...t, day: date, day_kind: kind })).join('\n') + '\n');
  log(`${date} ${kind}: ${Object.keys(tape).length} coins, ${trades.length} trades, regimes ${regimeLog.map((r) => r.regime).join('>')}, ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  return trades.length;
}

const r1 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10) / 10);
const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
const reg = (t) => (!t.guard ? 'A' : guardKind(t) === 'slow' ? 'C' : 'fast');

export function report() {
  const dir = TRADES;
  const all = [];
  for (const n of fs.readdirSync(dir).filter((x) => x.endsWith('.jsonl')).sort()) {
    for (const l of fs.readFileSync(path.join(dir, n), 'utf8').split('\n')) if (l) all.push(JSON.parse(l));
  }
  const cells = (CRASH ? kCells() : gridCells()).map((c) => c.id);
  const rows = [];
  for (const id of cells) {
    const row = { id };
    for (const k of ['A', 'C', 'fast']) {
      const ev = events(all.filter((t) => t.cell === id && reg(t) === k));
      const b = ev.map((e) => e.bps), s = stats(b);
      const ex = stats([...b].sort((x, y) => y - x).slice(3));
      const days = new Set(ev.map((e) => new Date(e.ts_in * 1000).toISOString().slice(0, 10))).size;
      row[k] = { n_ev: ev.length, days, avg_bps: r1(s.avg), t: r2(s.t), ex_top_avg_bps: r1(ex.avg), gate_shape: ev.length >= 30 && s.avg > 0 && s.t >= 2 && ex.avg > 0 };
    }
    rows.push(row);
  }
  const dayList = [...new Set(all.map((t) => `${t.day} ${t.day_kind}`))].sort();
  const rep = { at: new Date().toISOString(), note: 'reference only, never promotes (owner lock: past data is reference)', days: dayList, trades: all.length, cells: rows };
  fs.writeFileSync(path.join(HIST, `report${SFX}.json`), JSON.stringify(rep, null, 1));
  const line = (r, k) => `${r[k].n_ev} · ${r[k].avg_bps ?? '·'} · ${r[k].t ?? '·'}${r[k].gate_shape ? ' ✓' : ''}`;
  const top = [...rows].sort((a, b) => (b.C.t ?? -99) - (a.C.t ?? -99));
  const md = [`# scalp history replay (reference only)`, ``, `${rep.at} · days ${dayList.length} · trades ${all.length}`, ``,
    `| cell | A ev · bp · t | C ev · bp · t | fast ev · bp · t |`, `| --- | --- | --- | --- |`,
    ...top.map((r) => `| ${r.id.replace(/^scalp /, '')} | ${line(r, 'A')} | ${line(r, 'C')} | ${line(r, 'fast')} |`)].join('\n');
  fs.writeFileSync(path.join(HIST, `report${SFX}.md`), md + '\n');
  return rep;
}

async function main() {
  if (arg('--report')) { const r = report(); log(`report: ${r.days.length} days, ${r.trades} trades`); return; }
  const { days, p, list } = plan();
  if (arg('--plan')) { console.log(JSON.stringify({ slow: p.slow, blocked: p.blocked, none: p.none, hours: Object.fromEntries(list.map(([d]) => [d, days[d]])) }, null, 1)); return; }
  const only = typeof arg('--only') === 'string' ? arg('--only').split(',') : null;
  const max = Number(arg('--max-days')) || Infinity;
  const coins = [...new Set(['BTC', ...(readUniverse()?.coins || []).map((c) => c.coin)])];
  const spread = liveSpreads();
  log(`plan ${list.length} days (slow ${p.slow.length}, blocked ${p.blocked.length}, none ${p.none.length}), coins ${coins.length}, spreads ${Object.keys(spread).length}`);
  let n = 0;
  for (const [d, kind] of list) {
    if (only && !only.includes(d)) continue;
    if (n >= max) break;
    const r = await replayOne(d, kind, coins, spread);
    if (r != null) n++;
  }
  const r = report();
  log(`report: ${r.days.length} days, ${r.trades} trades`);
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => { console.error(e); process.exit(1); });
