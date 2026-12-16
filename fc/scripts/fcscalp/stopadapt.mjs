#!/usr/bin/env node
// sa-1 runner (lib/fcscalp/stopadapt.mjs, owner 2026-11-30). launchd com.perpdexlab.fcstopadapt every hour.
// Reads HL paper trades of the last STOP_ADAPT.days (scalp/trades-*.jsonl), the HL 1m bars (scalp/b1m), the live ledger
// (dir_trades.jsonl) and the live per cell record (scalp/reallearn.json). Replays each cell over the stop grid, steps each
// cell's stop multiplier k and size multiplier r, follows every finished live stop, and writes
//   scalp/stopadapt.json         state run.mjs reads every minute (k into the explore exit stop, r into the sb-1 budget)
//   scalp/stopadapt.jsonl        one line per k or r change
//   scalp/stopadapt_stops.jsonl  one line per live stop once its hold has ended (where the price went after the stop)
// No HL call, no order, no Telegram.
import fs from 'node:fs';
import path from 'node:path';
import { FCOPP_DIR } from '../../lib/fcopp/config.mjs';
import { SCALP } from '../../lib/fcscalp/store.mjs';
import { exploreExit } from '../../lib/fcscalp/explore.mjs';
import { STOP_ADAPT as A, gridStats, adaptCells, followStops, liveRegret, holdOf, clusterGuard, stopAdaptOff, offState, STOP_ADAPT_OFF_FILE } from '../../lib/fcscalp/stopadapt.mjs';

const OUT = path.join(SCALP, 'stopadapt.json'), LOG = path.join(SCALP, 'stopadapt.jsonl'), STOPS = path.join(SCALP, 'stopadapt_stops.jsonl');
const readJ = (f, d = null) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const lines = (f) => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } };
const append = (f, rows) => { if (rows.length) fs.appendFileSync(f, rows.map((r) => JSON.stringify(r)).join('\n') + '\n'); };
const writeAtomic = (f, o) => { fs.writeFileSync(f + '.tmp', JSON.stringify(o)); fs.renameSync(f + '.tmp', f); };
const month = (s) => new Date(s * 1000).toISOString().slice(0, 7);
const log = (...a) => console.log(new Date().toISOString().slice(0, 19), ...a);

// R09: scalp/stopadapt.off -> write on:false (cells kept for the record, run.mjs ignores them) and stop here
if (stopAdaptOff(SCALP)) {
  writeAtomic(OUT, offState(readJ(OUT, null), Date.now()));
  log(`sa-1 off (${STOP_ADAPT_OFF_FILE} present): wrote on:false, k = 1 and r = 1 in run.mjs`);
  process.exit(0);
}

const t0 = Date.now(), nowS = t0 / 1000, cut = nowS - A.days * 86400, mid = cut + (nowS - cut) / 2;
const months = [...new Set([month(cut - 86400), month(nowS)])];

// 1m bars per coin (a stop needs bars up to 1 day after the window start for the longest holds)
const bars = new Map();
for (const m of months) for (const r of lines(path.join(SCALP, 'b1m', `${m}.jsonl`))) {
  if (r.t < cut - 86400) continue;
  for (const [c, v] of Object.entries(r.c || {})) { let b = bars.get(c); if (!b) bars.set(c, b = new Map()); b.set(r.t, v); }
}
const barsOf = (c) => bars.get(c);

// paper trades -> per cell paths with the live explore exit at k = 1 (the grid multiplies its stop)
const byCell = {};
let nPaper = 0;
for (const m of months) for (const r of lines(path.join(SCALP, `trades-${m}.jsonl`))) {
  if (!(r.ts_in >= cut) || !r.cell || !bars.has(r.coin) || !(r.px > 0)) continue;
  const cost = Number.isFinite(r.gross_bps) && Number.isFinite(r.bps) ? r.gross_bps - r.bps : 0;
  const e = exploreExit({ cell: r.cell, side: r.side, sl_bps: r.sl_bps, tp_bps: r.tp_bps, trail_act: r.trail_act, trail_give: r.trail_give, trail_frac: r.trail_frac, be_act: r.be_act }, cost);
  const t1 = r.exit_at > r.ts_in ? r.exit_at : r.ts_in + holdOf(r.cell);
  // a tp the exit keeps is not simulated (K cells with own tp are rare), the path is stop / trail / time
  (byCell[r.cell] ||= []).push({ t0: r.ts_in, cost, p: { coin: r.coin, side: r.side, t0: r.ts_in, t1, entry: r.px, sl: e.sl_bps, act: e.trail_act, give: e.trail_give, frac: e.trail_frac } });
  nPaper++;
}
const stats = {};
for (const [c, paths] of Object.entries(byCell)) stats[c] = gridStats(paths, barsOf, mid, A);

// live: finished stops followed after the fact, per cell regret, the cluster guard
const liveCloses = lines(path.join(FCOPP_DIR, 'dir_trades.jsonl')).filter((r) => r.mode === 'live' && r.kind === 'close');
const prevState = readJ(OUT, null);
const followed = followStops(liveCloses, barsOf, t0, holdOf);
const seen = prevState?.stops_cursor ?? 0;
append(STOPS, followed.filter((r) => r.at > seen));
const regret = liveRegret(followed.filter((r) => r.at >= t0 - 14 * 86400_000));
const live = readJ(path.join(SCALP, 'reallearn.json'), null)?.cells || {};

const prev = prevState?.cells || {};
const { cells, changes, median_bps } = adaptCells({ stats, live, regret, prev, now: t0, A });
append(LOG, changes);

const fsum = (rows) => {
  const n = rows.length; if (!n) return { n: 0 };
  const m = (f) => Math.round(rows.reduce((s, r) => s + f(r), 0) / n * 10) / 10;
  return { n, back_to_entry: rows.filter((r) => r.back_to_entry).length, reached_act: rows.filter((r) => r.reached_act).length, stop_bps: m((r) => r.stop_bps), held_bps: m((r) => r.held_bps), regret_bps: m((r) => r.regret_bps), pnl_usd: Math.round(rows.reduce((s, r) => s + (r.pnl_usd || 0), 0) * 100) / 100 };
};
const ks = Object.values(cells).map((c) => c.k), rs = Object.values(cells).map((c) => c.r);
const hist = (xs) => xs.reduce((o, x) => ((o[x] = (o[x] || 0) + 1), o), {});
writeAtomic(OUT, {
  version: A.version, on: true, at: t0, took_ms: Date.now() - t0, rule: A,
  paper_trades: nPaper, cells_n: Object.keys(cells).length, median_bps,
  k_hist: hist(ks), r_hist: hist(rs),
  stops: { all: fsum(followed), d7: fsum(followed.filter((r) => r.at >= t0 - 7 * 86400_000)), last: followed.slice(-10) },
  stops_cursor: Math.max(seen, ...followed.map((r) => r.at)),
  cluster: clusterGuard(liveCloses, t0, A),
  changes_last: changes.slice(-30), cells,
});
log(`sa-1 paper ${nPaper} cells ${Object.keys(cells).length} median ${median_bps}bp changes ${changes.length} k ${JSON.stringify(hist(ks))} r ${JSON.stringify(hist(rs))} stops followed ${followed.length} took ${Date.now() - t0}ms`);
for (const c of changes) log(`  ${c.cell}: k ${c.k_from} -> ${c.k_to} (${c.k_why}), r ${c.r_from} -> ${c.r_to} (${c.r_why})`);
