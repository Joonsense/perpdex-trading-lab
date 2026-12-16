#!/usr/bin/env node
// pv-1 proven route proof (lib/fcscalp/proven.mjs, owner 2026-12-07 A). No order, no exchange call: reads paper trades only.
//   node scripts/fcscalp/proven.mjs tick     relock (once a day) + forward proof + retire fails -> scalp/proven/{lock,proof}.json
//   node scripts/fcscalp/proven.mjs report   tick, then print the table
// fcscalp run.mjs spawns `tick` every 15 min in a child process so the 10 s bar loop never parses the trade files.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { SCALP } from '../../lib/fcscalp/store.mjs';
import { PV, pvRelock, pvProof, pvRetire, sideName } from '../../lib/fcscalp/proven.mjs';
import { RF, rfReport, rfLine } from '../../lib/fcscalp/regime.mjs';

const DIR = path.join(SCALP, 'proven');
const LOCK = path.join(DIR, 'lock.json'), PROOF = path.join(DIR, 'proof.json'), REGIME = path.join(DIR, 'regime.json');
const cmd = process.argv[2] || 'report';
if (!['tick', 'report'].includes(cmd)) { console.error('usage: proven.mjs tick|report'); process.exit(2); }
fs.mkdirSync(DIR, { recursive: true });
const readJ = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const writeJ = (f, o) => { const t = `${f}.tmp`; fs.writeFileSync(t, JSON.stringify(o, null, 1)); fs.renameSync(t, f); };

const now = Date.now();
let lock = readJ(LOCK);
if (lock && lock.version !== PV.version) lock = null;   // a new version locks afresh
const lockedFrom = lock ? Math.min(...Object.values(lock.keys || {}).map((k) => k.locked_at), now) : now;
const fromS = Math.min(lockedFrom, now - PV.insample.window_ms, now - (RF.walk_d + 3) * 86400e3) / 1000;   // rf-1 walks 7 d and looks back 72 h
const keep = ['cell', 'coin', 'side', 'ts_in', 'ts_out', 'bps', 'gross_bps', 'sl_bps', 'tp_bps', 'mfe_bps'];
const trades = [];
const files = fs.readdirSync(SCALP).filter((f) => /^trades-\d{4}-\d{2}\.jsonl$/.test(f)).sort();
for (const f of files) {
  // a month file whose last day is before fromS has nothing we need
  const [y, m] = f.slice(7, 14).split('-').map(Number);
  if (Date.UTC(y, m, 1) / 1000 < fromS) continue;
  const rl = readline.createInterface({ input: fs.createReadStream(path.join(SCALP, f)), crlfDelay: Infinity });
  for await (const l of rl) {
    const i = l.indexOf('"ts_in":');
    if (i < 0 || Number(l.slice(i + 8, l.indexOf(',', i))) < fromS) continue;
    try { const t = JSON.parse(l); trades.push(Object.fromEntries(keep.map((k) => [k, t[k]]))); } catch { /* torn line */ }
  }
}
const { lock: L1, added } = pvRelock(lock, trades, now);
const proof = pvProof(L1, trades, now);
const { lock: L2, retired } = pvRetire(L1, proof, now);
for (const k of retired) proof[k] = { ...proof[k], verdict: 'retired', live: false };
writeJ(LOCK, L2);
writeJ(PROOF, { version: PV.version, at: now, trades: trades.length, added, retired, keys: proof });
const t0 = Date.now();
const rf = rfReport(trades, now);
writeJ(REGIME, { ...rf, ms: Date.now() - t0 });

if (cmd === 'tick') { console.log(JSON.stringify({ at: new Date(now).toISOString(), trades: trades.length, keys: Object.keys(proof).length, added: added.length, retired: retired.length, live: Object.values(proof).filter((v) => v.live).length, rf: { ms: Date.now() - t0, promoted: rf.promoted, sel: rf.sel_keys.length } })); process.exit(0); }

const rows = Object.entries(proof).sort((a, b) => (b[1].live - a[1].live) || (b[1].n - a[1].n));
console.log(`${PV.version} keys ${rows.length} · live ${rows.filter(([, v]) => v.live).length} · added ${added.length} · retired ${retired.length} · trades read ${trades.length}`);
console.log(rfLine(rf));
console.log(['variant', 'walk7d n', 'mean', 'clip', 't', 'win%', 'days+', 'fwd n', 'mean', '24h n', 'mean'].join('\t'));
for (const v of rf.variants) console.log([v.id + (v.main ? ' *' : ''), v.walk.n, v.walk.mean_bps, v.walk.clip_bps, v.walk.t, v.walk.win_pct, `${v.walk.days_pos}/${v.walk.days}`, v.fwd.n, v.fwd.mean_bps, v.d1.n, v.d1.mean_bps].join('\t'));
console.log(['cell', 'side', 'locked', 'n', 'mean', 't', 'day_t', 'span_d', 'ex_top3', 'recent', 'verdict', 'missing'].join('\t'));
for (const [k, v] of rows) {
  const [cell, side] = k.split('|');
  console.log([cell.replace(/^scalp /, ''), sideName(side), new Date(v.locked_at + 9 * 3600e3).toISOString().slice(5, 16), v.n, v.mean_bps, v.t, v.day_t, v.span_d, v.ex_top3_bps, v.recent_bps, v.live ? 'LIVE' : v.verdict, (v.missing || []).join(',')].join('\t'));
}
