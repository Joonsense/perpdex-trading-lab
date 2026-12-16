// po-1 (owner 2026-12-16 A ③): what our own live trading earns toward each funded venue's points program.
// No venue publishes an account points API we can read without a browser session (checked 2026-12-16: Pacifica account
// REST has no points field, Ondo points show only in the web app), so this counts what the programs say they pay for:
// traded volume (entry + exit notional) and position hours, per venue, from dir_trades.jsonl since the live epoch.
// Points are never turned into dollars. Program status comes from lib/fcopp/points.mjs PROGRAMS.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { PROGRAMS } from '../../lib/fcopp/points.mjs';

export const FUNDED = ['lighter', 'extended', 'pacifica', 'ondo', 'hyperliquid'];
export function programOf(v) {
  const p = Object.values(PROGRAMS).find((x) => x.venue === v);
  return p ? { status: p.status, pool: p.pool || null, drop: p.drop || null } : { status: 'none', pool: null, drop: null };
}
export function tally(rows, since = 0) {
  const out = Object.fromEntries(FUNDED.map((v) => [v, { trades: 0, volume_usd: 0, pos_usd_h: 0, pnl_usd: 0 }]));
  for (const r of rows) {
    if (r.mode !== 'live' || r.kind !== 'close' || !(r.at >= since) || !out[r.venue]) continue;
    const n = Math.abs(r.size * r.entry), o = out[r.venue];
    if (!Number.isFinite(n)) continue;
    o.trades++; o.volume_usd += n + Math.abs(r.size * (r.px || r.entry)); o.pos_usd_h += n * (r.held_h || 0); o.pnl_usd += r.pnl_usd || 0;
  }
  for (const o of Object.values(out)) for (const k of ['volume_usd', 'pos_usd_h', 'pnl_usd']) o[k] = Math.round(o[k] * 100) / 100;
  return out;
}
if (import.meta.url === `file://${process.argv[1]}`) {
  const F = path.join(os.homedir(), '.perpdex-lab/fcopp');
  let since = 0; try { since = JSON.parse(fs.readFileSync(path.join(F, 'live_epoch.json'), 'utf8')).at || 0; } catch {}
  if (typeof since === 'string') since = Date.parse(since);
  const rows = fs.readFileSync(path.join(F, 'dir_trades.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return {}; } });
  const t = tally(rows, since), snap = { at: Date.now(), since, v: 'po-1', venues: {} };
  for (const v of FUNDED) { snap.venues[v] = { ...t[v], program: programOf(v) }; const s = snap.venues[v];
    console.log(v.padEnd(12), `program ${s.program.status.padEnd(7)}`, `trades ${s.trades}`, `volume $${s.volume_usd}`, `pos $·h ${s.pos_usd_h}`, `pnl $${s.pnl_usd}`, s.program.pool ? `pool ${s.program.pool}` : ''); }
  if (process.argv.includes('--save')) fs.appendFileSync(path.join(F, 'points_own.jsonl'), JSON.stringify(snap) + '\n');
}
