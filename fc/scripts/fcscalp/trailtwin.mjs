#!/usr/bin/env node
// tw-1 trail width twins (lib/fcscalp/trailtwin.mjs). Reads the HL 10 s bars (scalp/b10) and the HL paper trades of every
// cell that traded live since the bars start, replays the live exit and its variants, writes
//   scalp/trailtwin.json  {at, version, days, E: {cost: verdict}, K: {...}, pick: {E, K}}
// A variant is picked for a family only when it passes at every cost in TW_JUDGE.costs. Report only: the live exit changes
// by a commit to EXPLORE_TRAIL / K_TRAIL that quotes this table (owner approves thresholds). No HL call, no order.
// Usage: node scripts/fcscalp/trailtwin.mjs [--days 9]
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { SCALP } from '../../lib/fcscalp/store.mjs';
import { fp } from '../../lib/fcopp/store.mjs';
import { TW_VARIANTS, TW_JUDGE, twFamily, walkExit, judgeTwins, pickTwin } from '../../lib/fcscalp/trailtwin.mjs';

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const DAYS = Number(arg('--days', 9));
const lines = (s) => s.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
const readLines = (f) => { try { return lines(fs.readFileSync(f, 'utf8')); } catch { return []; } };
const nowS = Date.now() / 1000, cut = nowS - DAYS * 86400;

// cells that traded live (any venue)
const live = new Set(readLines(fp('dir_trades.jsonl')).filter((r) => r.mode === 'live' && r.kind === 'open' && r.at / 1000 >= cut && /^scalp /.test(r.vid || '')).map((r) => r.vid));
const months = [...new Set([cut, nowS].map((s) => new Date(s * 1000).toISOString().slice(0, 7)))];
const trades = months.flatMap((m) => readLines(path.join(SCALP, `trades-${m}.jsonl`))).filter((t) => live.has(t.cell) && t.ts_in >= cut && Number.isFinite(t.mid_in) && t.mid_in > 0);
const coins = new Set(trades.map((t) => t.coin));

// bars of those coins only: coin -> Map(t -> [h, l, c])
const bars = new Map();
const dir = path.join(SCALP, 'b10');
for (const f of fs.readdirSync(dir).sort()) {
  const day = Date.parse(f.slice(0, 10) + 'T00:00:00Z') / 1000;
  if (!(day + 86400 >= cut)) continue;
  let s = fs.readFileSync(path.join(dir, f)); if (f.endsWith('.gz')) s = zlib.gunzipSync(s);
  for (const r of lines(s.toString())) for (const [c, v] of Object.entries(r.c || {})) {
    if (!coins.has(c)) continue;
    let m = bars.get(c); if (!m) bars.set(c, (m = new Map()));
    m.set(r.t, [v[1], v[2], v[3]]);
  }
}
const pathOf = (t) => {
  const m = bars.get(t.coin); if (!m) return null;
  const out = [], start = Math.floor(t.ts_in / 10) * 10;
  for (let x = start; x <= t.exit_at + 10; x += 10) { const b = m.get(x); if (b) out.push([x, ...b]); }
  return out.length ? out : null;
};

const result = { at: Math.round(nowS), version: TW_JUDGE.version, days: DAYS, live_cells: live.size, trades: trades.length, E: {}, K: {}, pick: {} };
for (const fam of ['E', 'K']) {
  const V = TW_VARIANTS[fam], names = Object.keys(V);
  const picks = [];
  for (const cost of TW_JUDGE.costs) {
    const rows = [];
    for (const t of trades) {
      if (twFamily(t.cell) !== fam) continue;
      const p = pathOf(t); if (!p) continue;
      const net = {};
      for (const k of names) { const x = walkExit(p, t, V[k], cost); if (!x) { net.skip = true; break; } net[k] = x.net; }
      if (!net.skip) rows.push({ ts_in: t.ts_in, net });
    }
    const v = judgeTwins(rows, names);
    result[fam][cost] = v;
    picks.push(new Set(Object.entries(v).filter(([, x]) => x.on).map(([k]) => k)));
  }
  // a variant must pass at every cost; among those, the best delta at the highest cost
  const both = [...picks[0]].filter((k) => picks.every((s) => s.has(k)));
  const hi = result[fam][TW_JUDGE.costs.at(-1)];
  result.pick[fam] = pickTwin(Object.fromEntries(both.map((k) => [k, hi[k]])));
}
fs.writeFileSync(path.join(SCALP, 'trailtwin.json.tmp'), JSON.stringify(result));
fs.renameSync(path.join(SCALP, 'trailtwin.json.tmp'), path.join(SCALP, 'trailtwin.json'));

console.log(`tw-1 ${DAYS}d live cells ${live.size} paper trades ${trades.length}`);
for (const fam of ['E', 'K']) for (const cost of TW_JUDGE.costs) {
  console.log(`${fam} cost ${cost}`);
  for (const [k, v] of Object.entries(result[fam][cost])) console.log(`  ${k.padEnd(7)} n ${String(v.n).padStart(5)} mean ${String(v.mean_bps).padStart(7)} win ${String(v.win_pct).padStart(3)}% | vs now ${String(v.delta).padStart(6)} h1 ${String(v.h1).padStart(6)} h2 ${String(v.h2).padStart(6)} ${v.on ? 'PASS' : ''}`);
}
console.log('pick', JSON.stringify(result.pick));
