// ar-1 auto restart on new commit (owner 2026-12-03 "fcscalp 이거 자꾸 재부팅하기 존나 귀찮다").
// The runner checks the worktree HEAD every minute. When HEAD moved and stayed put for SETTLE_MS (a commit series has
// finished) and no bar is being processed, it exits through its own SIGTERM handler (open paper and maker state saved,
// live positions live in direxec dir_book files) and launchd KeepAlive starts the new code ~10 s later.
// Only committed code triggers it; uncommitted edits never do. Off switch: touch scalp/autorestart.off.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const AUTO_RESTART = { settle_ms: 120_000 };

export function gitHead(cwd) {
  try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8', timeout: 5000 }).trim(); } catch { return null; }
}

export function autoRestartOff(dir) { return fs.existsSync(path.join(dir, 'autorestart.off')); }

// pure: st = { start, seen, seenAt }, returns { st, restart, reason }
export function arDecide(st, { head, now, busy = false, off = false, settle_ms = AUTO_RESTART.settle_ms }) {
  if (!head || !st.start) return { st, restart: false };
  if (head === st.start) return { st: { ...st, seen: null, seenAt: null }, restart: false };
  if (head !== st.seen) return { st: { ...st, seen: head, seenAt: now }, restart: false };
  if (off || busy || now - st.seenAt < settle_ms) return { st, restart: false };
  return { st, restart: true, reason: `code ${st.start.slice(0, 8)} -> ${head.slice(0, 8)}` };
}
