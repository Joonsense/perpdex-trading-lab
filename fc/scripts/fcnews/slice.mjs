#!/usr/bin/env node
// Join news tags onto closed scalp paper trades (REFERENCE ONLY, never promotes, never blocks).
//   node scripts/fcnews/slice.mjs [--win 900] [--min 10] [--k]
// Per tag: events with that tag in the 15 min before entry (a wider window tags nearly every trade: 572 items a day) vs events without any tag, per regime (A none, C slow, fast).
// --k = the crash grid K only. Output FCOPP_DIR/news/slice.json and a table on stdout.
import fs from 'node:fs';
import path from 'node:path';
import { FCOPP_DIR } from '../../lib/fcopp/config.mjs';
import { SCALP } from '../../lib/fcscalp/store.mjs';
import { events, guardKind, isCrashCell } from '../../lib/fcscalp/rules.mjs';
import { stats } from '../../lib/fcdir2/strategy.mjs';
import { TAGS, tagsAt } from '../../lib/fcnews/tags.mjs';
import { readRows } from './run.mjs';

const arg = (k, d) => { const i = process.argv.indexOf(k); return i < 0 ? d : Number(process.argv[i + 1]); };
const WIN = arg('--win', 900), MIN = arg('--min', 10), K = process.argv.includes('--k');
const r1 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10) / 10);
const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);

export function slice(trades, rows, { win = WIN, min = MIN } = {}) {
  const reg = (t) => (!t.guard ? 'A' : guardKind(t) === 'slow' ? 'C' : 'fast');
  const tagged = trades.map((t) => ({ ...t, ntags: tagsAt(rows, t.coin, t.ts_in, win), reg: reg(t) }));
  const out = {};
  for (const rg of ['A', 'C', 'fast']) {
    const inR = tagged.filter((t) => t.reg === rg);
    const row = (sel) => { const ev = events(sel); const s = stats(ev.map((e) => e.bps)); return { n_ev: ev.length, avg_bps: r1(s.avg), t: r2(s.t) }; };
    out[rg] = { none: row(inR.filter((t) => !t.ntags.length)) };
    for (const tag of TAGS) {
      const v = row(inR.filter((t) => t.ntags.includes(tag)));
      if (v.n_ev >= min) out[rg][tag] = v;
    }
  }
  return out;
}

function main() {
  const rows = readRows();
  if (!rows.length) { console.log('no news rows yet'); return; }
  const from = Math.min(...rows.map((r) => (r.backfill ? r.pub : r.seen))) / 1000;
  const trades = [];
  for (const n of fs.readdirSync(SCALP).filter((x) => /^trades-\d{4}-\d{2}\.jsonl$/.test(x)).sort()) {
    for (const l of fs.readFileSync(path.join(SCALP, n), 'utf8').split('\n')) {
      if (!l) continue;
      const t = JSON.parse(l);
      if (t.ts_in >= from && isCrashCell(t.cell) === K) trades.push(t);
    }
  }
  const res = slice(trades, rows);
  const rep = { at: new Date().toISOString(), note: 'reference only, a tag never decides a trade', win_s: WIN, news: rows.length, trades: trades.length, k: K, regimes: res };
  fs.writeFileSync(path.join(FCOPP_DIR, 'news', `slice${K ? '-K' : ''}.json`), JSON.stringify(rep, null, 1));
  console.log(`news ${rows.length}, trades ${trades.length} since ${new Date(from * 1000).toISOString()}${K ? ' (K)' : ''}`);
  for (const [rg, tags] of Object.entries(res)) for (const [tag, v] of Object.entries(tags)) console.log(`${rg.padEnd(5)} ${tag.padEnd(12)} ev ${String(v.n_ev).padStart(5)}  ${v.avg_bps ?? '·'}bp  t ${v.t ?? '·'}`);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
