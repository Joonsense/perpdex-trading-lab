#!/usr/bin/env node
// gr-3 gaprec RWA pair runner (lib/fcgap/live.mjs, owner 2026-12-01 "gaprec 실주문 경로 준비 (권장)").
//   mode file gaplive_mode.json {mode: off|dry|live, auto_promote}  (missing = off)
//   stop file gaplive.STOP  (leg mismatch, peak drop, poor record; delete by hand after checking the venues)
//   book      gaplive_book.json, journal gaplive.jsonl
// Follows the gaprec-1 recorder (gaprec/state.json, gaprec/tob.json, launchd com.perpdexlab.fcgap-rec): fresh RWA entries on
// Extended x Lighter are opened as taker IOC pairs, the recorder's exit closes them. Up to `loops` steps 10 s apart per run.
// Promotion proposal (R08): mode dry + auto_promote + ledger row gaprec-1:rwa-fwd PASS + no STOP -> gaplive_proposal.json
// and one Telegram asking owner; the mode stays dry. Live only by --mode live --owner "<the owner's words>". Orders go only with mode live; keys only through the sidecar env. No HL call.
// Usage: node scripts/fcgap-live.mjs [--mode off|dry|live [--owner "<words>"]] [--auto 1|0] [--loops N]   (--mode/--auto write the mode file and exit)
import fs from 'node:fs';
import path from 'node:path';
import { FCOPP_DIR } from '../lib/fcopp/config.mjs';
import { fp, readJ, writeJ, appendL, lock } from '../lib/fcopp/store.mjs';
import { sidecar } from '../lib/fcopp/exec.mjs';
import { grStopFile } from '../lib/fcopp/direxec.mjs';
import { GR3, GR_BOOK, GR_MODE, newGrBook, grLegUsd, grGuard, grPlan, grOpen, grClose, grBookClose, grPromote, grSym } from '../lib/fcgap/live.mjs';
import { sendMessage } from '../lib/telegram.mjs';
import { alertBody } from '../lib/fcopp/notify.mjs';

const MODE_FILE = fp(GR_MODE), BOOK_FILE = fp(GR_BOOK), JOURNAL = fp('gaplive.jsonl');
const GDIR = path.join(FCOPP_DIR, 'gaprec');
const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
const iso = (t = Date.now()) => new Date(t).toISOString();

if (arg('--mode') !== undefined || arg('--auto') !== undefined) {
  const cur = readJ(MODE_FILE, null) || { mode: 'off', auto_promote: false };
  const m = arg('--mode') ?? cur.mode;
  if (!['off', 'dry', 'live'].includes(m)) { console.error('mode must be off, dry or live'); process.exit(2); }
  const next = { ...cur, mode: m, at: Date.now() };
  if (arg('--auto') !== undefined) next.auto_promote = arg('--auto') === '1';
  if (m === 'live' && cur.mode !== 'live') {
    const owner = (arg('--owner') || '').trim();
    if (!owner) { console.error('live refused: needs --owner "<owner\'s approval words>"'); process.exit(2); }
    next.approved_by_owner = owner; next.approved_at = iso().slice(0, 10);
  }
  if (m !== 'live') { delete next.approved_by_owner; delete next.approved_at; }
  writeJ(MODE_FILE, next);
  console.log(`gr-3 mode = ${next.mode} auto_promote = ${!!next.auto_promote}`);
  process.exit(0);
}

let modeFile = readJ(MODE_FILE, null);
if (!modeFile || modeFile.mode === 'off') { console.log(`${iso()} gr-3 off`); process.exit(0); }
const rel = lock('gaplive.lock');
if (!rel) { console.log(`${iso()} gr-3 another run holds gaplive.lock`); process.exit(0); }
process.on('exit', rel);

const stopped = () => fs.existsSync(grStopFile());
const notify = (t) => sendMessage(alertBody(t, 'real'), { preview: false }).catch((e) => console.log(`  telegram: ${e.message}`));

// promotion proposal, checked once per run against the hourly ledger; never changes the mode
{
  const p = grPromote(modeFile, readJ(fp('opp_board.json'), null), stopped());
  const PROP_FILE = fp('gaplive_proposal.json');
  if (p && !fs.existsSync(PROP_FILE)) {
    writeJ(PROP_FILE, p);
    appendL(JOURNAL, { at: Date.now(), kind: 'proposal', on: p.promoted_on });
    console.log(`${iso()} gr-3 promotion proposal (mode stays dry) on ${JSON.stringify(p.promoted_on)}`);
    await notify(`gr-3 갭 쌍 승격 제안 (모드는 dry 그대로)\n원장 ${GR3.gate} PASS (n ${p.promoted_on.n}, 평균 ${p.promoted_on.mean_net_bps}bp, ${p.promoted_on.days}일, t_day ${p.promoted_on.t_day})\n실거래는 운영자 승인 뒤 수동: --mode live --owner "<승인 문구>"`);
  }
}
const mode = modeFile.mode;

let book = readJ(BOOK_FILE, null);
if (!book || book.version !== GR3.version) book = newGrBook(Date.now(), mode);
if (book.mode !== mode) {
  const n = Object.keys(book.open).length;
  if (n) console.log(`${iso()} gr-3 mode change ${book.mode} -> ${mode} waits until ${n} open pair(s) close`);
  else book.mode = mode;
}
const live = book.mode === 'live';

async function withBusy(coins, keys, fn) {
  if (!live) return fn();
  let r = null;
  for (const end = Date.now() + 8000; !(r = lock('exec.lock')) && Date.now() < end;) await new Promise((ok) => setTimeout(ok, 150));
  if (!r) return { ok: false, events: [{ kind: 'wait', why: 'exec.lock busy, next step' }] };
  try { book.busy = { coins, keys, until: Date.now() + GR3.busy_ms }; writeJ(BOOK_FILE, book); } finally { r(); }
  try { return await fn(); } finally { book.busy = null; writeJ(BOOK_FILE, book); }
}
const keysOf = (c, legs, tob) => legs.map((v) => `${v}:${grSym(tob, v, c)}`);

const loops = Math.max(1, Number(arg('--loops') || 5));
for (let li = 0; li < loops; li++) {
  if (li) await new Promise((ok) => setTimeout(ok, 10_000));
  const now = Date.now();
  if (stopped()) { console.log(`${iso(now)} gr-3 STOPPED: ${fs.readFileSync(grStopFile(), 'utf8').slice(0, 300)}`); break; }
  const base = readJ(path.join(GDIR, 'state.json'), null), tob = readJ(path.join(GDIR, 'tob.json'), null);
  if (!base?.open || !tob?.q) { console.log(`${iso(now)} gr-3 recorder files unreadable, wait`); break; }
  const skip = new Set();
  for (const f of ['dir_book_extended.json', 'dir_book_lighter.json']) {
    const b = readJ(fp(f), null);
    for (const c of [...Object.keys(b?.open || {}), ...Object.keys(b?.pending || {})]) skip.add(c);
    if (b?.busy?.until > now) for (const c of b.busy.coins || []) skip.add(c);
  }
  const g = grGuard(book, book.mode, now);
  if (g.stop) { fs.writeFileSync(grStopFile(), `${iso(now)} ${g.stop}\n`); appendL(JOURNAL, { at: now, kind: 'stop', why: g.stop }); await notify(`gr-3 갭 쌍 정지: ${g.stop}`); }
  const plan = grPlan(book, base, tob, now, { skip, entry: g.entry && !g.stop });
  const legUsd = grLegUsd(book);
  const ctx = (tag) => ({ call: sidecar, live, now, tag });
  for (const c of plan.closes) {
    const o = book.open[c.key];
    const r = await withBusy([o.c], o.legs.map((l) => `${l.venue}:${l.sym}`), () => grClose(o, tob, c.why, ctx(now)));
    appendL(JOURNAL, { at: now, kind: 'close', key: c.key, mode: o.mode, ok: r.ok, row: r.row || null, events: r.events, stop: r.stop || null });
    if (r.ok) { grBookClose(book, r.row); console.log(`${iso(now)} gr-3 ${o.mode} close ${c.key} (${c.why}) net $${r.row.net} mark $${r.row.mark} fees $${r.row.fees}`); }
    else console.log(`${iso(now)} gr-3 close ${c.key} wait: ${JSON.stringify(r.events).slice(0, 200)}`);
    if (r.stop) { fs.writeFileSync(grStopFile(), `${iso(now)} ${r.stop}\n`); await notify(`gr-3 갭 쌍 정지 (청산): ${r.stop}`); }
  }
  for (const p of stopped() ? [] : plan.opens) {
    const r = await withBusy([p.c], keysOf(p.c, [p.A, p.B], tob), () => grOpen(p, tob, { ...ctx(now), legUsd }));
    appendL(JOURNAL, { at: now, kind: 'open', key: p.key, mode: book.mode, leg_usd: legUsd, ok: r.ok, events: r.events, stop: r.stop || null });
    if (r.ok && r.open) { book.open[p.key] = r.open; console.log(`${iso(now)} gr-3 ${book.mode} open ${p.key} $${r.open.usd} per leg`); }
    else console.log(`${iso(now)} gr-3 open ${p.key} skip: ${JSON.stringify(r.events).slice(0, 200)}`);
    if (r.stop) { fs.writeFileSync(grStopFile(), `${iso(now)} ${r.stop}\n`); await notify(`gr-3 갭 쌍 정지 (진입): ${r.stop}`); break; }
  }
  book.last = { at: now, mode: book.mode, leg_usd: legUsd, guard: g, opens: plan.opens.length, closes: plan.closes.length, skipped: plan.skipped.slice(0, 10) };
  writeJ(BOOK_FILE, book);
}
const t = book.tot[book.mode] || { n: 0, net: 0 };
console.log(`${iso()} gr-3 ${book.mode} open ${Object.keys(book.open).length} closed ${t.n} net $${t.net} next leg $${grLegUsd(book)}${book.last?.skipped?.length ? ` | skipped ${book.last.skipped.map((s) => `${s.key} ${s.why}`).join('; ').slice(0, 300)}` : ''}`);
