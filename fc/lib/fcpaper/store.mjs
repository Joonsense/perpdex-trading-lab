// Append-only event log for the paper engine. One JSON object per line. Each event has a unique `id`;
// appending an id already in the log is a no-op (dedup), so re-running an hour cannot double a signal,
// a trade or a funding event. State is never stored on its own: it is the fold of the log (state.mjs),
// which is what makes a restart resume exactly where it stopped.
//
// Lives outside the repo and outside shared/exec (config FCPAPER_DIR). Forward and each replay run get
// their own directory, so time-accelerated replays never mix with forward results.

import fs from 'node:fs';
import path from 'node:path';
import { FCPAPER_DIR } from './config.mjs';

export function runDir(kind, runId = null, base = FCPAPER_DIR) {
  if (kind === 'forward') return path.join(base, 'forward');
  if (kind === 'replay') return path.join(base, 'replay', runId);
  throw new Error(`unknown run kind ${kind}`);
}

export class EventStore {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'events.jsonl');
    fs.mkdirSync(dir, { recursive: true });
    this.events = [];
    this.ids = new Set();
    if (fs.existsSync(this.file)) {
      const text = fs.readFileSync(this.file, 'utf8');
      this.torn = text.length > 0 && !text.endsWith('\n');
      this.skipped = 0;
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        let e;
        try { e = JSON.parse(line); } catch { this.skipped++; continue; } // a torn last line from a crash is skipped, not fatal
        if (this.ids.has(e.id)) continue;
        this.ids.add(e.id);
        this.events.push(e);
      }
    }
  }
  has(id) { return this.ids.has(id); }
  // Returns the events actually written (duplicates dropped).
  append(list) {
    const fresh = [];
    for (const e of list) {
      if (!e.id) throw new Error('event without id');
      if (this.ids.has(e.id)) continue;
      this.ids.add(e.id);
      fresh.push(e);
    }
    if (fresh.length) {
      // a torn last line (crash mid append) must not swallow the first fresh event: start a new line
      const lead = this.torn ? '\n' : '';
      fs.appendFileSync(this.file, lead + fresh.map((e) => JSON.stringify(e)).join('\n') + '\n');
      this.torn = false;
      this.events.push(...fresh);
    }
    return fresh;
  }
  writeJson(name, obj) {
    const p = path.join(this.dir, name);
    const fd = fs.openSync(p + '.tmp', 'w');
    try { fs.writeSync(fd, JSON.stringify(obj, null, 1)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(p + '.tmp', p);
  }
}

// One writer per run directory. A lock left by a dead process is taken over.
export function acquireLock(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, '.lock');
  if (fs.existsSync(p)) {
    const pid = Number(fs.readFileSync(p, 'utf8'));
    let alive = false;
    if (pid) { try { process.kill(pid, 0); alive = true; } catch { alive = false; } }
    if (alive && pid !== process.pid) throw new Error(`run dir locked by pid ${pid}`);
  }
  fs.writeFileSync(p, String(process.pid));
  return () => { try { if (Number(fs.readFileSync(p, 'utf8')) === process.pid) fs.unlinkSync(p); } catch {} };
}
