#!/usr/bin/env node
// vf-3 live carry runner (lib/fcopp/vflive.mjs, owner 2026-11-30 option A). One step per run:
//   mode file volfarm_live_mode.json {mode: off|dry|live}  (missing = off)
//   stop file volfarm_live.STOP  (written on any leg mismatch; delete it by hand after checking the venues)
//   book      volfarm_live.json  {version, mode, open, closed, tot, days, busy, last}
// Reads public quotes and funding, accrues the funding estimate, asks carryDecide (fee profit gate, take profit tp_bps
// after all fees, flip, 24h max hold). Leg size compounds by vfLegUsd (realized net after 3 cycles, cap $200).
// and opens or closes the Pacifica/Ondo pair maker first. Orders go only with mode live; keys only through the sidecar env.
// Before any order it takes exec.lock briefly and writes busy keys so the scalp reconcile (direxec stepDir) skips them.
// launchd com.perpdexlab.fcvolfarm-live every 10 min. No HL call.
// lg-1: holds vfrun.lock for the whole run and runs the liquidation guard (lib/fcopp/vfguard.mjs) before anything else.
// Usage: node scripts/fcopp/volfarm-live.mjs [--mode dry|live|off]   (--mode writes the mode file and exits)
import fs from 'node:fs';
import { fp, readJ, writeJ, lock } from '../../lib/fcopp/store.mjs';
import { sidecar } from '../../lib/fcopp/exec.mjs';
import { readVfQuotes } from '../../lib/fcopp/volquotes.mjs';
import { VOLFARM3, carryDecide, carryCostBps, vfLegUsd } from '../../lib/fcopp/volfarm.mjs';
import { VF_LIVE_FILE, vfStopFile } from '../../lib/fcopp/direxec.mjs';
import { VFLIVE, vfSym, newLiveBook, accrueFunding, vfOpen, vfClose, bookClose } from '../../lib/fcopp/vflive.mjs';
import { runVfGuard } from '../../lib/fcopp/vfguard.mjs';
import { sendMessage } from '../../lib/telegram.mjs';
import { alertBody } from '../../lib/fcopp/notify.mjs';

const MODE_FILE = fp('volfarm_live_mode.json'), BOOK_FILE = fp(VF_LIVE_FILE);
const i = process.argv.indexOf('--mode');
if (i > 0) {
  const m = process.argv[i + 1];
  if (!['off', 'dry', 'live'].includes(m)) { console.error('mode must be off, dry or live'); process.exit(2); }
  writeJ(MODE_FILE, { mode: m, at: Date.now() });
  console.log(`vf-3 live mode = ${m}`);
  process.exit(0);
}
const mode = readJ(MODE_FILE, null)?.mode || 'off';
const now = Date.now(), iso = new Date(now).toISOString();
if (mode === 'off') { console.log(`${iso} vf-3 live off`); process.exit(0); }
// lg-1: one runner at a time with the 30 s guard; the guard check runs first, even under STOP
const relRun = lock('vfrun.lock');
if (!relRun) { console.log(`${iso} vf-3 guard run holds vfrun.lock, next run`); process.exit(0); }
process.on('exit', relRun);
if (mode === 'live') {
  const gd = await runVfGuard({ call: sidecar, readQuotes: readVfQuotes, held: true, now,
    send: (t) => sendMessage(alertBody(t, 'real'), { preview: false, real: true }) });
  if (gd.act !== 'none' && gd.act !== 'ok') console.log(`${iso} vf guard ${gd.act}${gd.why ? ` (${gd.why})` : ''}${gd.stop ? ` STOP ${gd.stop}` : ''}`);
  if (gd.act === 'closed' || gd.act === 'stop' || gd.lost?.length) process.exit(0);
}
if (fs.existsSync(vfStopFile())) { console.log(`${iso} vf-3 live STOPPED: ${fs.readFileSync(vfStopFile(), 'utf8').slice(0, 300)}`); process.exit(0); }
const live = mode === 'live';

let book = readJ(BOOK_FILE, null);
if (!book || book.version !== VOLFARM3.version) book = newLiveBook(now, mode);
if (book.mode !== mode) {
  if (book.open) { console.log(`${iso} vf-3 mode change ${book.mode} -> ${mode} waits until the ${book.open.coin} pair is closed`); }
  else book.mode = mode;
}
const runLive = book.mode === 'live';

const quotes = await readVfQuotes(VOLFARM3.coins);
accrueFunding(book.open, quotes, now);

// coins the scalp books hold or have unknown orders on (pacifica / ondo, live and dry books)
const skip = new Set();
for (const f of ['dir_book_pacifica.json', 'dir_book_ondo.json']) {
  const b = readJ(fp(f), null);
  for (const c of [...Object.keys(b?.open || {}), ...Object.keys(b?.pending || {})]) skip.add(c);
}
const d = carryDecide(book.open, quotes, now, VOLFARM3, skip);
const legUsd = vfLegUsd(book.tot, VOLFARM3);
book.last = { at: now, act: d.act, why: d.why ?? null, gate: d.gate || d.best || null, cost_bps: carryCostBps(VOLFARM3), margin: VOLFARM3.margin, tp_bps: VOLFARM3.tp_bps, upnl: d.upnl || null, leg_usd: legUsd };

async function withBusy(coin, fn) {
  if (!runLive) return fn();
  let rel = null;
  for (const end = Date.now() + 8000; !(rel = lock('exec.lock')) && Date.now() < end;) await new Promise((ok) => setTimeout(ok, 150));
  if (!rel) return { ok: false, events: [{ kind: 'wait', why: 'exec.lock busy, next run' }] };
  try {
    book.busy = { coins: [coin], keys: VOLFARM3.venues.map((v) => `${v}:${vfSym(v, coin)}`), until: Date.now() + VFLIVE.busy_ms };
    writeJ(BOOK_FILE, book);
  } finally { rel(); }
  try { return await fn(); } finally { book.busy = null; }
}
const ctx = { call: sidecar, live: runLive, sleep: (ms) => new Promise((ok) => setTimeout(ok, ms)), now, tag: now };

let r = null;
if (d.act === 'close') {
  r = await withBusy(book.open.coin, () => vfClose(book.open, quotes, d.why, ctx));
  if (r.ok) { bookClose(book, r.row, now); book.open = null; }
} else if (d.act === 'open') {
  r = await withBusy(d.gate.coin, () => vfOpen(d.gate, quotes, { ...ctx, V: { ...VOLFARM3, leg_usd: legUsd } }));
  if (r.ok && r.open) book.open = r.open;
}
if (r?.stop) fs.writeFileSync(vfStopFile(), `${iso} ${r.stop}\n`);
writeJ(BOOK_FILE, book);

const g = book.last.gate;
console.log(`${iso} vf-3 ${book.mode} ${d.act}${d.why ? ` (${d.why})` : ''}${g ? ` | best ${g.coin} exp ${g.exp_bps}bp need ${g.need_bps}bp gap ${g.gap_bph}bp/h` : ''}`);
if (r) console.log(`  ${JSON.stringify(r.events)}${r.stop ? ` STOP: ${r.stop}` : ''}`);
if (book.open) console.log(`  open ${book.open.coin} long ${book.open.long} since ${new Date(book.open.at).toISOString()} funding est $${book.open.funding}`);
console.log(`  total cycles ${book.tot.cycles} net $${book.tot.net} funding $${book.tot.funding} basis $${book.tot.basis} fees $${book.tot.fees} vol $${book.tot.vol}`);
