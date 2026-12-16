#!/usr/bin/env node
// Directional live path (lib/fcopp/direxec.mjs, owner 2026-11-21 "묶음 게이트+실주문 연결").
//   node --env-file=.env scripts/fcopp/dir.mjs run          one step (launchd com.perpdexlab.fcdir hourly :40, after the lab :20)
//   node scripts/fcopp/dir.mjs show                          mode, gate, signals, books (read only)
//   node scripts/fcopp/dir.mjs mode off|dry                  switch (live needs --owner "<the owner's words>" --at <ISO>)
//   node scripts/fcopp/dir.mjs mode live --owner "..." --at 2026-11-21T00:00:00Z
// Live falls back to dry when the fcopp scan or pulse do not yet count dir_book.json in their reconcile (dir_aware.json).
// HL mids go through the shared hl-info budget (one allMids call per run). Orders through the exec sidecar.
import { fp, readJ, writeJ, appendL, lock } from '../../lib/fcopp/store.mjs';
import { readFunctional, sidecar } from '../../lib/fcopp/exec.mjs';
import { loadDir, famLine, FAMILY_GATE } from '../../lib/fcopp/dirgate.mjs';
import { DIR_EXEC, newDirBook, loadDirBook, bookFile, readDirMode, setDirMode, awareOk, effectiveMode, stepDir, dirText, ledgerFile, readLedger, ledgerStats } from '../../lib/fcopp/direxec.mjs';
import { hlInfo } from '../../lib/hl-info.mjs';
import { sendMessage } from '../../lib/telegram.mjs';
import { tgSends, safeSummary, alertBody } from '../../lib/fcopp/notify.mjs';

const argv = process.argv.slice(2);
const opt = (k, d = null) => { const i = argv.indexOf(`--${k}`); return i >= 0 && argv[i + 1] != null ? argv[i + 1] : d; };
const log = (...a) => console.log(new Date().toISOString(), ...a);

async function mids(coins) {
  const r = await hlInfo({ type: 'allMids' }, { cls: 'collector', maxWaitMs: 120_000 });
  const out = {};
  for (const c of coins) { const v = Number(r?.[c]); if (v > 0) out[c] = v; }
  return out;
}

async function run() {
  // superseded 2026-11-21 by scripts/fcdir2/run.mjs (regime aware cells on the HL top 15, auto promote/demote). Kept for show/mode.
  if (!argv.includes('--legacy')) { log('dir.mjs run superseded by scripts/fcdir2/run.mjs (dir2); nothing done'); return; }
  const m = readDirMode();
  if (m.mode === 'off') { log(`dir exec off${m.stopped ? ' (STOP file)' : ''}${m.refused ? ` (${m.refused})` : ''}`); return; }
  const aware = awareOk();
  const { mode, held } = effectiveMode(m, aware);
  if (held) log(`live held as dry: ${held} (reconcile must count dir_book.json)`);
  const release = lock('exec.lock');
  if (!release) { log('exec.lock busy, skip'); return; }
  try {
    const d = await loadDir();
    const fam = d.families?.[0] || null;
    if (!fam) { log(`no family: ${d.error || 'none'}`); return; }
    log(famLine(fam, FAMILY_GATE), JSON.stringify(fam.signals));
    const file = bookFile(mode);
    const book = loadDirBook(file);
    const ev = await stepDir({ book, mode, fam, call: sidecar, getMids: mids, functional: readFunctional(), pairBook: readJ(fp('exec_book.json'), null) });
    writeJ(file, book);
    for (const f of ev.fills || []) appendL(ledgerFile(mode), f);
    const { fills, ...evNoFills } = ev;
    const rec = { at: Date.now(), kind: 'step', mode, set_mode: m.mode, aware: aware.ok ? null : aware.missing, gate_on: fam.on, ...evNoFills };
    if (ev.opened.length || ev.closed.length || ev.errors.length || ev.skipped.length) appendL(fp('dir_exec.jsonl'), rec);
    log(JSON.stringify({ mode, opened: ev.opened, closed: ev.closed, skipped: ev.skipped, errors: ev.errors, open: Object.keys(book.open) }));
    const text = dirText(ev);
    if (text) {
      const cls = mode === 'live' ? 'real' : 'paper';
      if (tgSends(cls, { live: mode === 'live' })) {
        try { await sendMessage(alertBody(text, cls), { preview: false, real: cls === 'real' }); } catch (e) { log(`telegram failed: ${e.message}`); }
      }
    }
  } finally { release(); }
}

async function show() {
  const m = readDirMode();
  const d = await loadDir();
  const fam = d.families?.[0];
  console.log(JSON.stringify({ mode: m, aware: awareOk(), limits: DIR_EXEC, family: fam ? famLine(fam) : d.error, signals: fam?.signals,
    live_book: readJ(fp('dir_book.json'), null), dry_book: readJ(fp('dir_book_dry.json'), null),
    ledger: { live: ledgerStats(readLedger('live')), dry: ledgerStats(readLedger('dry')) } }, null, 1));
}

const cmd = argv[0] || 'show';
if (cmd === 'run') await run();
else if (cmd === 'show') await show();
else if (cmd === 'mode') {
  const to = argv[1];
  const approval = to === 'live' ? { approved_by_owner: opt('owner'), approved_at: opt('at') } : null;
  console.log(JSON.stringify(setDirMode(to, opt('note', ''), approval)));
} else { console.error(`unknown command ${cmd}`); process.exitCode = 2; }
