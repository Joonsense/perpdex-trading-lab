// Scalp files under FCOPP_DIR/scalp:
//   b10/YYYY-MM-DD.jsonl     one line per 10 s bar slot {"t": sec, "c": {coin: bar}} (bars.mjs shape); gzip after the day,
//                            kept KEEP_10S_D days
//   b1m/YYYY-MM.jsonl        permanent 1 minute rollup, same shape
//   trades-YYYY-MM.jsonl     closed paper trades of every cell (permanent)
//   open.json                paper positions still open (restored on restart)
//   state.json               cells' verdicts and the collector's health (written every minute)
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fp, readJ, writeJ, appendL } from '../fcopp/store.mjs';

export const SCALP = fp('scalp');
export const KEEP_10S_D = 30;
const day = (s) => new Date(s * 1000).toISOString().slice(0, 10);
const month = (s) => new Date(s * 1000).toISOString().slice(0, 7);
export const b10File = (s) => path.join(SCALP, 'b10', `${day(s)}.jsonl`);
export const b1mFile = (s) => path.join(SCALP, 'b1m', `${month(s)}.jsonl`);
export const tradesFile = (s) => path.join(SCALP, `trades-${month(s)}.jsonl`);
export const OPEN = path.join(SCALP, 'open.json');
export const STATE = path.join(SCALP, 'state.json');

export const appendBar = (t, c) => appendL(b10File(t), { t, c });
export const appendMin = (t, c) => appendL(b1mFile(t), { t, c });
export const appendTrade = (tr) => appendL(tradesFile(tr.ts_out), tr);
export const readOpen = () => readJ(OPEN, []) || [];
export const writeOpen = (list) => writeJ(OPEN, list);
export const writeState = (s) => writeJ(STATE, s);
export const readScalpState = () => readJ(STATE, null);

// Lighter paper (owner 2026-11-22 "Lighter 페이퍼 진행해"): the same cells on HL signals, priced at Lighter's book, kept apart
//   lighter/trades-YYYY-MM.jsonl, lighter/open.json   (venue 'lighter' on every row)
export const VENUE_DIR = (v) => (v === 'hyperliquid' || !v ? SCALP : path.join(SCALP, v));
export const tradesFileV = (v, s) => path.join(VENUE_DIR(v), `trades-${month(s)}.jsonl`);
export const appendTradeV = (v, tr) => (v === 'hyperliquid' || !v ? appendTrade(tr) : appendL(tradesFileV(v, tr.ts_out), tr));
export const readOpenV = (v) => (v === 'hyperliquid' || !v ? readOpen() : readJ(path.join(VENUE_DIR(v), 'open.json'), []) || []);
export const writeOpenV = (v, list) => (v === 'hyperliquid' || !v ? writeOpen(list) : writeJ(path.join(VENUE_DIR(v), 'open.json'), list));
// evolver state and journal (lib/fcscalp/evolve.mjs)
export const EVOLVE = path.join(SCALP, 'evolve.json');
export const EVOLVE_LOG = path.join(SCALP, 'evolve.jsonl');
export const readEvolve = () => readJ(EVOLVE, null);
export const writeEvolve = (s) => writeJ(EVOLVE, s);
export const appendEvolveLog = (r) => appendL(EVOLVE_LOG, r);

function lines(file) {
  try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }); } catch { return []; }
}
// today's 10 s bars (warm start of the rolling series)
export const readDayBars = (s) => lines(b10File(s));
// warm start across the UTC day line: yesterday's bars (plain, or gzipped once the day closed) then today's
export function readWarmBars(s) {
  const y = b10File(s - 86400);
  let prev = lines(y);
  if (!prev.length) { try { prev = zlib.gunzipSync(fs.readFileSync(y + '.gz')).toString().split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }); } catch { prev = []; } }
  return [...prev, ...readDayBars(s)];
}
// closed trades of the last `days` days (the gate window).
// cost (bp round trip): re-net every row that kept gross_bps with today's cost, so a fee the venue table got wrong
// (Lighter was 0bp, the account pays 2.8bp a side, 2026-11-22) does not leave old rows looking better than they were.
// The recorded net stays as bps_rec. Rows without gross_bps keep their bps.
export function readTrades(nowS, days, venue = 'hyperliquid', cost = null) {
  const from = nowS - days * 86400;
  const months = new Set([month(from), month(nowS)]);
  const rows = [...months].flatMap((m) => lines(path.join(VENUE_DIR(venue), `trades-${m}.jsonl`))).filter((t) => t.ts_out >= from);
  if (cost == null) return rows;
  return rows.map((t) => (Number.isFinite(t.gross_bps) ? { ...t, bps_rec: t.bps, bps: Math.round((t.gross_bps - cost) * 100) / 100 } : t));
}

// gzip finished days, delete gzips older than KEEP_10S_D. -> {gz, rm}
export function rollDays(nowS, keep = KEEP_10S_D) {
  const dir = path.join(SCALP, 'b10');
  const today = day(nowS), cut = day(nowS - keep * 86400);
  const out = { gz: 0, rm: 0 };
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return out; }
  for (const n of names) {
    const d = n.slice(0, 10);
    if (n.endsWith('.jsonl') && d < today) {
      const f = path.join(dir, n);
      fs.writeFileSync(`${f}.gz`, zlib.gzipSync(fs.readFileSync(f)));
      fs.unlinkSync(f); out.gz++;
    } else if (n.endsWith('.gz') && d < cut) { fs.unlinkSync(path.join(dir, n)); out.rm++; }
  }
  return out;
}

export function diskBytes(dir = SCALP) {
  let n = 0;
  try { for (const e of fs.readdirSync(dir, { withFileTypes: true })) n += e.isDirectory() ? diskBytes(path.join(dir, e.name)) : fs.statSync(path.join(dir, e.name)).size; } catch {}
  return n;
}

// mk-1 maker paper (lib/fcscalp/makerpaper.mjs): rows per venue in VENUE_DIR(v)/maker-YYYY-MM.jsonl (HL = SCALP/maker-...),
// the open book in VENUE_DIR(v)/maker_open.json
export const makerFileV = (v, s) => path.join(VENUE_DIR(v), `maker-${month(s)}.jsonl`);
export const appendMakerV = (v, r) => appendL(makerFileV(v, r.ts_out ?? r.ts_post), r);
export const readMakerOpenV = (v) => readJ(path.join(VENUE_DIR(v), 'maker_open.json'), null);
export const writeMakerOpenV = (v, s) => writeJ(path.join(VENUE_DIR(v), 'maker_open.json'), s);
export function readMakerRowsV(v, nowS, days = 7) {
  const from = nowS - days * 86400;
  const files = [...new Set([makerFileV(v, from), makerFileV(v, nowS)])];
  return files.flatMap(lines).filter((r) => (r.ts_out ?? r.ts_post) >= from);
}
