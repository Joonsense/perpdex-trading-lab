// File store for the opportunity engine (FCOPP_DIR). JSON written atomically (tmp + rename) so a reader never sees
// half a file and a crash mid write leaves the previous version in place.
import fs from 'node:fs';
import path from 'node:path';
import { FCOPP_DIR, HOUR, DAY } from './config.mjs';

export const fp = (...a) => path.join(FCOPP_DIR, ...a);
export function readJ(file, dflt = null) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return dflt; } }
export function writeJ(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  // fsync before rename: on a power cut APFS can otherwise keep the new name pointing at an empty file
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeSync(fd, JSON.stringify(obj)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}

// Ledgers: files that hold paper money history. A missing file starts a new ledger; a file that exists but does not
// parse must never be replaced by an empty one (that silently erases the forward record). The bad file is kept
// next to it as .corrupt-<ms>, the newest daily backup is restored, and the issue is queued for the watch alert.
// No backup either: throw, so the caller fails loudly instead of writing a fresh ledger over the history.
export const LEDGERS = ['paper.json', 'paper_real.json', 'paper_live.json', 'desk.json', 'placement_paper.json', 'points_paper.json', 'hypotheses.json', 'opps.json', 'discover.json', 'placement.json', 'points.json', 'exec_book.json', 'exec.json', 'vault_park.json'];
export const ledgerIssues = [];
// forward paper books (hourly book, Bybit spot vs perp, Paradex live gaps): every reader of forward trades uses this list
export const FORWARD_BOOKS = ['paper.json', 'paper_real.json', 'paper_live.json'];
export const forwardTrades = () => FORWARD_BOOKS.flatMap((f) => readJ(fp(f))?.trades || []);
const BACKUP_KEEP = 14;
export function backupDir() { return fp('backup'); }
export function readLedger(file, make) {
  let txt;
  try { txt = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return make(); throw e; }
  try { return JSON.parse(txt); } catch {
    const bad = `${file}.corrupt-${Date.now()}`;
    fs.copyFileSync(file, bad);
    const name = path.basename(file);
    const days = fs.existsSync(backupDir()) ? fs.readdirSync(backupDir()).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort().reverse() : [];
    for (const d of days) {
      const b = path.join(backupDir(), d, name);
      try { const obj = JSON.parse(fs.readFileSync(b, 'utf8')); ledgerIssues.push({ file: name, kept: path.basename(bad), restored_from: d }); writeJ(file, obj); return obj; } catch { /* try older */ }
    }
    ledgerIssues.push({ file: name, kept: path.basename(bad), restored_from: null });
    throw new Error(`ledger ${name} is corrupt and no backup parses (kept ${path.basename(bad)}); refusing to start a new one`);
  }
}

// One copy of every ledger per UTC day (first call of the day), 14 days kept. Copies are only taken of files that
// parse, so a corrupt file never overwrites a good backup.
export function snapshotLedgers(now = Date.now()) {
  const day = new Date(now).toISOString().slice(0, 10);
  const dir = path.join(backupDir(), day);
  if (fs.existsSync(path.join(dir, '.done'))) return { day, copied: 0, skipped: true };
  fs.mkdirSync(dir, { recursive: true });
  let copied = 0;
  for (const name of LEDGERS) {
    const src = fp(name);
    try { JSON.parse(fs.readFileSync(src, 'utf8')); fs.copyFileSync(src, path.join(dir, name)); copied++; } catch { /* missing or bad: skip */ }
  }
  fs.writeFileSync(path.join(dir, '.done'), new Date(now).toISOString());
  const all = fs.readdirSync(backupDir()).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
  for (const d of all.slice(0, Math.max(0, all.length - BACKUP_KEEP))) fs.rmSync(path.join(backupDir(), d), { recursive: true, force: true });
  return { day, copied, skipped: false };
}
// A crash mid append can leave a last line without its newline; the next append would glue onto it and both lines
// would be lost to the parser. Start a fresh line in that case (the torn fragment stays as one skipped line).
export function tornTail(file) {
  let fd;
  try { fd = fs.openSync(file, 'r'); const { size } = fs.fstatSync(fd); if (!size) return false; const b = Buffer.alloc(1); fs.readSync(fd, b, 0, 1, size - 1); return b[0] !== 10; } catch { return false; } finally { if (fd != null) fs.closeSync(fd); }
}
export function appendL(file, obj) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.appendFileSync(file, (tornTail(file) ? '\n' : '') + JSON.stringify(obj) + '\n'); }
export function readL(file, max = 2000) {
  try { return fs.readFileSync(file, 'utf8').trim().split('\n').slice(-max).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; }
}

const KEEP_INACTIVE = 7 * DAY;
const HIST_MAX = 72;

// Merge one scan into the registry: first/last seen, how many scans, status trail. Opportunities not seen this scan
// stay (inactive) for a week so "it disappeared" is itself visible, then drop.
export function mergeScan(prev, T, rows) {
  const reg = prev?.opps ? { ...prev.opps } : {};
  const seen = new Set();
  for (const r of rows) {
    seen.add(r.id);
    const old = reg[r.id];
    const again = old?.last_seen === T; // a re-run of the same hour replaces, it does not count twice
    const trail = (again ? old.trail.slice(0, -1) : old?.trail || []).concat([{ T, status: r.status, net: r.net_bps }]).slice(-HIST_MAX);
    reg[r.id] = { ...r, first_seen: old?.first_seen ?? T, last_seen: T, scans: (old?.scans || 0) + (again ? 0 : 1), active: true, trail,
      status_changed: old && old.status !== r.status ? { from: old.status, at: T } : old?.status_changed ?? null };
  }
  for (const [id, o] of Object.entries(reg)) {
    if (seen.has(id)) continue;
    if (T - o.last_seen > KEEP_INACTIVE) delete reg[id];
    else reg[id] = { ...o, active: false };
  }
  return { T, at: new Date().toISOString(), opps: reg };
}

// Simple exclusive lock so two scans (launchd + a manual run) never write at once. Stale after 30 min.
export function lock(name = 'scan.lock') {
  const f = fp(name);
  fs.mkdirSync(FCOPP_DIR, { recursive: true });
  try {
    const fd = fs.openSync(f, 'wx'); fs.writeSync(fd, String(process.pid)); fs.closeSync(fd);
  } catch {
    const st = fs.statSync(f, { throwIfNoEntry: false });
    const pid = Number(fs.readFileSync(f, 'utf8'));
    let alive = false; try { process.kill(pid, 0); alive = true; } catch {}
    if (alive && st && Date.now() - st.mtimeMs < 0.5 * HOUR) return null;
    fs.writeFileSync(f, String(process.pid));
  }
  return () => { try { if (Number(fs.readFileSync(f, 'utf8')) === process.pid) fs.unlinkSync(f); } catch {} };
}
