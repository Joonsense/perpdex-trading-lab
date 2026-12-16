// fcresearch: research store. Separate from the paper engine store (FCPAPER_DIR) and from Postgres.
// Nothing here writes to the operations DB, the SWAN bridge, or exec/.
//
// Layout (RESEARCH_DIR, default ~/.perpdex-lab/fcresearch):
//   raw/<source>/...                      downloaded archives (untrusted input, never executed)
//   series/<venue>/<symbol>/<kind>_<res>.bin   Float64 rows, row-major, cols listed in the .json beside it
//   series/<venue>/<symbol>/<kind>_<res>.json  metadata (source, contract, units, availability rule, DQ)
//   catalog.json        index of every series + coverage
//   instruments.json    cross-venue identity checks
//   samples/            derived stats from third-party samples (Tardis free day samples)
//   experiments.jsonl   research intelligence log (append only, one experiment per line)
//   runs/<exp>/         result.json, trades.json per experiment

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const RESEARCH_DIR = process.env.FCRESEARCH_DIR || path.join(os.homedir(), '.perpdex-lab', 'fcresearch');
export const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
export const RES_MS = { '1m': MIN, '5m': 5 * MIN, '15m': 15 * MIN, '30m': 30 * MIN, '1h': HOUR, '2h': 2 * HOUR, '4h': 4 * HOUR, '8h': 8 * HOUR };

export const p = (...a) => path.join(RESEARCH_DIR, ...a);

export function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file + '.tmp', 'w');
  try { fs.writeSync(fd, JSON.stringify(obj, null, 1)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(file + '.tmp', file);
}
export function readJson(file, dflt = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return dflt; }
}

export function seriesPath(venue, symbol, kind, res) {
  return p('series', venue, symbol, `${kind}_${res}`);
}

// rows: array of arrays (first col = event ts in ms). Sorted, deduped by ts here.
export function writeSeries(meta, rows) {
  const { merge, ...m } = meta;
  meta = m;
  const { venue, symbol, kind, res, cols } = meta;
  let kept = 0;
  if (merge && rows.length) {
    // refetch keeps stored rows the new pull no longer covers; new rows win on the same timestamp
    const old = readSeries(venue, symbol, kind, res);
    if (old && old.meta.cols.join() === cols.join()) {
      const have = new Set(rows.map((r) => r[0]));
      const n = old.col[cols[0]].length;
      for (let i = 0; i < n; i++) {
        const ts = old.col[cols[0]][i];
        if (have.has(ts)) continue;
        rows.push(cols.map((c) => { const v = old.col[c][i]; return Number.isNaN(v) ? null : v; }));
        kept++;
      }
    }
  }
  rows.sort((a, b) => a[0] - b[0]);
  const out = [];
  let dupes = 0;
  for (const r of rows) {
    if (out.length && out[out.length - 1][0] === r[0]) { dupes++; out[out.length - 1] = r; continue; }
    out.push(r);
  }
  const nc = cols.length;
  const buf = new Float64Array(out.length * nc);
  out.forEach((r, i) => { for (let j = 0; j < nc; j++) buf[i * nc + j] = r[j] == null || r[j] === '' ? NaN : Number(r[j]); });
  const base = seriesPath(venue, symbol, kind, res);
  fs.mkdirSync(path.dirname(base), { recursive: true });
  fs.writeFileSync(base + '.bin.tmp', Buffer.from(buf.buffer));
  fs.renameSync(base + '.bin.tmp', base + '.bin');
  const dq = qualityOf(out, meta.step_ms);
  const full = { ...meta, rows: out.length, first_ts: out[0]?.[0] ?? null, last_ts: out.at(-1)?.[0] ?? null, dupes_dropped: dupes, merged_old_rows: kept, dq, written_at: new Date().toISOString() };
  writeJson(base + '.json', full);
  return full;
}

// Trades file of one strategy in a run. A partial batch (e.g. only 2 strategies) merges the older results into its
// result.json with trades_file pointing at the run that wrote them, so the run folder alone is not enough.
export function tradesPath(exp, id) {
  const ok = /^[\w.-]{1,80}$/;
  if (!ok.test(exp || '') || !ok.test(id || '')) return null;
  const own = p('runs', exp, `${id}.trades.json`);
  if (fs.existsSync(own)) return own;
  const tf = readJson(p('runs', exp, 'result.json'))?.results?.find((r) => r.id === id)?.trades_file;
  const m = typeof tf === 'string' && tf.match(/^([\w.-]{1,80})\/([\w.-]{1,80})\.trades\.json$/);
  return m && m[2] === id ? p('runs', m[1], `${id}.trades.json`) : null;
}

export function readSeries(venue, symbol, kind, res) {
  const base = seriesPath(venue, symbol, kind, res);
  const meta = readJson(base + '.json');
  if (!meta) return null;
  const b = fs.readFileSync(base + '.bin');
  const data = new Float64Array(b.buffer, b.byteOffset, b.byteLength / 8);
  const nc = meta.cols.length, n = data.length / nc;
  const col = {};
  meta.cols.forEach((c, j) => { const a = new Float64Array(n); for (let i = 0; i < n; i++) a[i] = data[i * nc + j]; col[c] = a; });
  return { meta, n, col };
}

// Gap / quality summary for a fixed-step series (step_ms null = event series such as funding).
export function qualityOf(rows, step) {
  if (!rows.length) return { grade: 'empty', missing: null, gaps: [] };
  let nan = 0;
  for (const r of rows) for (let j = 1; j < r.length; j++) if (r[j] == null || Number.isNaN(Number(r[j]))) { nan++; break; }
  if (!step) return { grade: nan ? 'partial' : 'ok', rows_with_nan: nan, missing: null, gaps: [] };
  const expected = Math.round((rows.at(-1)[0] - rows[0][0]) / step) + 1;
  const gaps = [];
  for (let i = 1; i < rows.length; i++) {
    const d = rows[i][0] - rows[i - 1][0];
    if (d > step) gaps.push([rows[i - 1][0], rows[i][0], Math.round(d / step) - 1]);
  }
  const missing = expected - rows.length;
  const frac = missing / expected;
  gaps.sort((a, b) => b[2] - a[2]);
  return { grade: frac < 0.001 && !nan ? 'ok' : frac < 0.02 ? 'minor_gaps' : 'gappy', expected, missing, missing_frac: +frac.toFixed(5), rows_with_nan: nan, largest_gaps: gaps.slice(0, 5) };
}

export function appendExperiment(rec) {
  fs.mkdirSync(RESEARCH_DIR, { recursive: true });
  fs.appendFileSync(p('experiments.jsonl'), JSON.stringify(rec) + '\n');
}
export function readExperiments() {
  try {
    return fs.readFileSync(p('experiments.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}
