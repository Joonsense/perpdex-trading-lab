#!/usr/bin/env node
// vf-4 multi venue funding carry runner (lib/fcopp/vf4.mjs, owner 2026-12-07 "신호라도 없으면 델타뉴트럴이라도 ... 펀딩비 먹는방식으로").
// One step per run (launchd com.perpdexlab.fcvf4 every 10 min):
//   1. funding + top of book on extended, bybit, pacifica, hyperliquid, lighter -> vf4_fund.jsonl (last 12 h)
//   2. paper book vf4_paper.json: every venue, taker fills at the touch, same rules (always on)
//   3. live book vf4_live.json (mode file vf4_mode.json {mode: off|dry|live}, missing = off): guard (lost leg / near
//      liquidation -> close both at once), exits (decay, flip, stop, 72 h), then opens on extended / bybit / pacifica
//      when the cost gate passes. Before any order: exec.lock + busy keys so the scalp reconcile skips them.
//   vf4_live.STOP (leg mismatch, not flat after a close, reconcile diff on its keys) blocks new opens; closes still run.
//   --close-all closes every open live pair now through the same close path (owner 2026-12-07 자금 회전), opens nothing.
// Usage: node scripts/fcopp/vf4.mjs [--mode off|dry|live] [--report] [--close-all]
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { fp, readJ, writeJ, lock } from '../../lib/fcopp/store.mjs';
import { sidecar } from '../../lib/fcopp/exec.mjs';
import { VF4, VF4_LIVE_FILE, VF4_STOP_FILE, vf4Candidates, vf4Gate, vf4Exit, vf4Accrue, vf4Mark, vf4Room, newVf4Book, vf4BookClose,
  vf4PaperOpen, vf4CloseRow, pairId, vf4Sym, vf4Line } from '../../lib/fcopp/vf4.mjs';
import { readVf4Market, addPacificaQuotes } from '../../lib/fcopp/vf4io.mjs';
import { vf4Open, vf4Close, vf4Check } from '../../lib/fcopp/vf4exec.mjs';
import { VF_LIVE_FILE } from '../../lib/fcopp/direxec.mjs';
import { vfBusyCoins } from '../../lib/fcopp/volfarm.mjs';
import { GR_BOOK, grBusyCoins } from '../../lib/fcgap/live.mjs';
import { sendMessage } from '../../lib/telegram.mjs';
import { alertBody } from '../../lib/fcopp/notify.mjs';

const MODE_FILE = fp('vf4_mode.json'), LIVE_FILE = fp(VF4_LIVE_FILE), PAPER_FILE = fp('vf4_paper.json'), FUND_FILE = fp('vf4_fund.jsonl'), STOP = fp(VF4_STOP_FILE);
const mi = process.argv.indexOf('--mode');
if (mi > 0) {
  const m = process.argv[mi + 1];
  if (!['off', 'dry', 'live'].includes(m)) { console.error('mode must be off, dry or live'); process.exit(2); }
  writeJ(MODE_FILE, { mode: m, at: Date.now() });
  console.log(`vf-4 live mode = ${m}`);
  process.exit(0);
}
if (process.argv.includes('--report')) {
  const L = readJ(LIVE_FILE, null), P = readJ(PAPER_FILE, null);
  console.log(vf4Line(L, P));
  for (const [n, b] of [['live', L], ['paper', P]]) {
    if (!b) continue;
    for (const o of Object.values(b.open || {})) console.log(`  ${n} open ${o.coin} L ${o.long} S ${o.short} since ${new Date(o.at).toISOString().slice(5, 16)} funding $${o.funding} gate ${o.gate?.mean_bph}bp/h`);
    for (const r of (b.closed || []).slice(-10)) console.log(`  ${n} closed ${r.coin} ${r.long}/${r.short} ${r.held_h}h net $${r.net} (${r.net_bps}bp) funding $${r.funding} px $${r.px} fees $${r.fees} | ${r.why}`);
  }
  process.exit(0);
}

const now = Date.now(), iso = new Date(now).toISOString();
const rel = lock('vf4run.lock');
if (!rel) { console.log(`${iso} vf-4 another run holds vf4run.lock`); process.exit(0); }
process.on('exit', rel);
const mode = readJ(MODE_FILE, null)?.mode || 'off';
const CLOSE_ALL = process.argv.includes('--close-all');
let liveClosed = false;
// a live close reaches the real trades table (journal.db, fctui 실거래 tab) only at the hourly fcjournal sync (:35), so the
// tab showed a closed pair as still held for up to an hour (owner 12-07). Sync once 30 s after a live close (venue fills lag).
process.on('exit', () => {
  if (!liveClosed) return;
  const root = new URL('../..', import.meta.url).pathname;
  spawn('/bin/sh', ['-c', `sleep 30; exec "${process.execPath}" scripts/fcjournal.mjs sync >> "${fp('logs/fcvf4-sync.log')}" 2>&1`], { cwd: root, detached: true, stdio: 'ignore' }).unref();
});
const notify = (t) => sendMessage(alertBody(t, 'real'), { preview: false, real: true }).catch((e) => console.log(`  telegram: ${e.message}`));

// 1. market read + history
const mkt = await readVf4Market(now);
const errs = Object.entries(mkt.errors).map(([v, e]) => `${v}: ${e}`);
let hist = [];
try { hist = fs.readFileSync(FUND_FILE, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { /* first run */ }
hist = hist.filter((p) => p.t > now - VF4.keep_h * 3600e3);
const point = { t: now, f: mkt.f };
// manual or back to back runs replace the last row: min_polls counts rows, so rows must stay ~poll_ms apart
if (hist.length && now - hist[hist.length - 1].t < VF4.poll_ms * 0.8) hist[hist.length - 1] = point; else hist.push(point);
fs.writeFileSync(`${FUND_FILE}.tmp`, hist.map((p) => JSON.stringify(p)).join('\n') + '\n');
fs.renameSync(`${FUND_FILE}.tmp`, FUND_FILE);

const cands = vf4Candidates(hist, now);
const quotes = mkt.q;
const paper = readJ(PAPER_FILE, null)?.version === VF4.version ? readJ(PAPER_FILE, null) : newVf4Book('paper', now);
let live = readJ(LIVE_FILE, null);
if (!live || live.version !== VF4.version) live = newVf4Book(mode, now);
const pacCoins = new Set([...cands.filter((c) => c.long === 'pacifica' || c.short === 'pacifica').slice(0, 25).map((c) => c.coin),
  ...[...Object.values(paper.open), ...Object.values(live.open)].filter((o) => o.long === 'pacifica' || o.short === 'pacifica').map((o) => o.coin)]);
await addPacificaQuotes(quotes, [...pacCoins]);
const gates = cands.map((c) => vf4Gate(c, quotes));

// 2. paper
for (const [id, o] of Object.entries(paper.open)) {
  vf4Accrue(o, point, now);
  const m = vf4Mark(o, quotes);
  const x = vf4Exit(o, hist, now, m?.net_bps ?? null);
  if (x.act !== 'close' || !m) continue;
  const outPx = Object.fromEntries(o.legs.map((l) => [l.venue, l.size > 0 ? quotes[l.venue][o.coin].bid : quotes[l.venue][o.coin].ask]));
  vf4BookClose(paper, id, vf4CloseRow(o, outPx, now, x.why), now);
}
for (const g of vf4Room(paper, gates, now, { max_open: VF4.paper_max_open, max_per_venue: 3 })) paper.open[pairId(g.coin, g.long, g.short)] = vf4PaperOpen(g, quotes, now, VF4.paper_leg_usd);
paper.last = { at: now, cands: cands.length, pass: gates.filter((g) => g.ok).length, best: gates[0] || null, errors: errs };
writeJ(PAPER_FILE, paper);

// 3. live
const out = [];
if (mode !== 'off') {
  if (live.mode !== mode) { if (Object.keys(live.open).length) out.push(`mode ${live.mode} -> ${mode} waits until open pairs close`); else live.mode = mode; }
  const runLive = live.mode === 'live';
  const ctx = { call: sidecar, live: runLive };
  const withBusy = async (coin, legs, fn) => {
    if (!runLive) return fn();
    let r = null;
    for (const end = Date.now() + 8000; !(r = lock('exec.lock')) && Date.now() < end;) await new Promise((ok) => setTimeout(ok, 150));
    if (!r) return { ok: false, events: [{ kind: 'wait', why: 'exec.lock busy, next run' }] };
    try { live.busy = { coins: [coin], keys: legs.map((l) => `${l.venue}:${l.sym}`), until: Date.now() + VF4.busy_ms }; writeJ(LIVE_FILE, live); } finally { r(); }
    try { return await fn(); } finally { live.busy = null; writeJ(LIVE_FILE, live); }
  };
  const stopWith = (why) => { fs.writeFileSync(STOP, `${new Date().toISOString()} ${why}\n`.slice(0, 600)); out.push(`STOP ${why}`); if (runLive) notify(`vf-4 펀딩 캐리 정지: ${why}`); };
  const closeOne = async (id, o, why, fast) => {
    const r = await withBusy(o.coin, o.legs, () => vf4Close(o, quotes, { ...ctx, now: Date.now(), tag: Date.now(), fast }));
    if (r.ok) {
      const row = vf4CloseRow(o, r.outPx, Date.now(), why, { mode: live.mode });
      vf4BookClose(live, id, row, Date.now());
      out.push(`close ${o.coin} ${o.long}/${o.short} net $${row.net} (${row.net_bps}bp) | ${why}`);
      if (runLive) liveClosed = true;
      if (runLive) notify(`vf-4 펀딩 캐리 청산 ${o.coin} 롱 ${o.long} 숏 ${o.short} ${row.held_h}시간 순익 $${row.net} (펀딩 $${row.funding}, 가격 $${row.px}, 수수료 $${row.fees}) 사유 ${why}`);
    } else if (r.stop) stopWith(`${o.coin} close: ${r.stop}`);
    else out.push(`close ${o.coin} wait: ${r.events?.[0]?.why}`);
    return r;
  };
  for (const [id, o] of Object.entries(live.open)) {
    vf4Accrue(o, point, now);
    if (runLive) {
      const c = await vf4Check(o, quotes, sidecar);
      if (c.act === 'lost' || c.act === 'near') { await closeOne(id, o, `guard: ${c.why}`, true); continue; }
    }
    const m = vf4Mark(o, quotes);
    const x = CLOSE_ALL ? { act: 'close', why: 'manual close-all' } : vf4Exit(o, hist, now, m?.net_bps ?? null);
    if (x.act === 'close') await closeOne(id, o, x.why, false);
  }
  const stopped = CLOSE_ALL || fs.existsSync(STOP);
  if (stopped) out.push(`STOPPED (no new pair): ${CLOSE_ALL ? 'close-all' : fs.readFileSync(STOP, 'utf8').slice(0, 200).trim()}`);
  else {
    // coins other books hold on the live venues
    const skip = new Set();
    for (const v of VF4.live_venues) {
      const b = readJ(fp(`dir_book_${v}.json`), null);
      for (const c of [...Object.keys(b?.open || {}), ...Object.keys(b?.pending || {})]) skip.add(c);
    }
    for (const c of vfBusyCoins(readJ(fp(VF_LIVE_FILE), null), now)) skip.add(c);
    for (const c of grBusyCoins(readJ(fp(GR_BOOK), null), now)) skip.add(c);
    const liveGates = gates.filter((g) => VF4.live_venues.includes(g.long) && VF4.live_venues.includes(g.short));
    for (const g of vf4Room(live, liveGates, now, { max_open: VF4.max_open, max_per_venue: VF4.max_per_venue, skip })) {
      const legs = [g.long, g.short].map((v) => ({ venue: v, sym: vf4Sym(v, g.coin) }));
      const t = Date.now();
      const r = await withBusy(g.coin, legs, () => vf4Open(g, quotes, { ...ctx, now: t, tag: t }));
      const id = pairId(g.coin, g.long, g.short);
      if (r.ok && r.open) {
        live.open[id] = { ...r.open, mode: live.mode };
        out.push(`open ${g.coin} L ${g.long} S ${g.short} ${g.mean_bph}bp/h exp ${g.exp_bps} need ${g.need_bps}`);
        if (runLive) notify(`vf-4 펀딩 캐리 진입 ${g.coin} 롱 ${g.long} 숏 ${g.short} 레그당 $${VF4.leg_usd}, 펀딩 차이 ${g.mean_bph}bp/시간 (3시간 평균), 24시간 기대 ${g.exp_bps}bp, 필요 ${g.need_bps}bp`);
      } else if (r.stop) {
        if (r.partial) {
          // book what is held so the reconcile matches, then close it at once
          live.open[id] = { ...r.partial, mode: live.mode };
          writeJ(LIVE_FILE, live);
          const c = await closeOne(id, live.open[id], `unequal entry: ${r.stop}`, true);
          if (!c.ok) stopWith(`${g.coin} open: ${r.stop}`);
        } else stopWith(`${g.coin} open: ${r.stop}`);
        break;
      } else out.push(`skip ${g.coin} ${g.long}/${g.short}: ${r.events?.map((e) => e.why).filter(Boolean).join('; ')}`);
    }
  }
}
live.last = { at: now, mode, cands: cands.length, pass: gates.filter((g) => g.ok && VF4.live_venues.includes(g.long) && VF4.live_venues.includes(g.short)).length, polls: hist.length, errors: errs };
writeJ(LIVE_FILE, live);

const best = gates.slice(0, 3).map((g) => `${g.coin} ${g.long}>${g.short} ${g.mean_bph}bp/h ${g.ok ? 'PASS' : g.why}`).join(' | ');
console.log(`${iso} vf-4 ${mode} polls ${hist.length} cands ${cands.length}${best ? ` | ${best}` : ''}${errs.length ? ` | read errors ${errs.join('; ')}` : ''}`);
for (const l of out) console.log(`  ${l}`);
console.log(`  ${vf4Line(mode === 'off' ? null : live, paper)}`);
