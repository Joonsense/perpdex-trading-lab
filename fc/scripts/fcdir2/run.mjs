#!/usr/bin/env node
// dir2 hourly runner (owner 2026-11-21 "신호가 나오는 즉시 실행 / 유동성 상위 15 / 자동승격 및 자동강등").
// Hourly = judge, promote / demote, lab exits and entries on the closed bar. Entries the moment a signal fires between closes and
// the immediate exits (cell stop, hold time, hard stop, trail) run every minute in scripts/fcopp/dirwatch.mjs (lib/fcdir2/live.mjs).
//   node --env-file=.env scripts/fcdir2/run.mjs run     one step (launchd com.perpdexlab.fcdir hourly :00, waits to :00:15)
//   node scripts/fcdir2/run.mjs show                    state, cells, book (read only, no HL calls)
// Step: universe (HL top 15 by 24h notional, refreshed when older than 20h) -> 1h candles (closed bars, incremental) ->
// every pre registered cell replayed (= the always on paper book) -> judged (OOS gate + 14 day brake) -> promote / demote
// logged and sent -> promoted cells' open paper trades become signals -> the existing directional executor (direxec stepDir:
// same mode file, approval, reconcile, 1x sizing, stop and trail, minute watcher) opens and closes on HL.
// The old lab mirrored source (scripts/fcopp/dir.mjs run) is superseded; that command now only logs.
import { fp, readJ, writeJ, appendL, lock } from '../../lib/fcopp/store.mjs';
import { readFunctional, sidecar } from '../../lib/fcopp/exec.mjs';
import { DIR_EXEC, newDirBook, loadDirBook, bookFile, readDirMode, awareOk, effectiveMode, stepDir, dirText, ledgerFile, readLedger, ledgerStats } from '../../lib/fcopp/direxec.mjs';
import { hlInfo } from '../../lib/hl-info.mjs';
import { sendMessage } from '../../lib/telegram.mjs';
import { tgSends, safeSummary, alertBody } from '../../lib/fcopp/notify.mjs';
import { readUniverse, refreshUniverse, hlHistory, readBars, readFunding, binanceFunding } from '../../lib/fcdir2/data.mjs';
import { crashGuard } from '../../lib/fcdir2/live.mjs';
import { readAccountGuard, guardStop } from '../../lib/fcreal/cum.mjs';
import { entryStop } from '../../lib/fcopp/orders.mjs';
import { prep, replayCell, judgeCell, buildFam, readCandidates, readState, transitions, saveState, logPromo, readCool, writeCool, MAX_OPEN_FLOOR } from '../../lib/fcdir2/engine.mjs';

const argv = process.argv.slice(2);
const log = (...a) => console.log(new Date().toISOString(), ...a);
const coinsOf = (u) => (u?.coins || []).map((c) => (typeof c === 'string' ? c : c.coin));

async function mids(coins) {
  const r = await hlInfo({ type: 'allMids' }, { cls: 'collector', maxWaitMs: 120_000 });
  const out = {};
  for (const c of coins) { const v = Number(r?.[c]); if (v > 0) out[c] = v; }
  return out;
}

// pure: judged cells + state -> one line per cell for logs and the TUI
export const cellLine = (c) => `${c.live ? 'LIVE' : c.validated ? '검증·휴식' : '대기'} ${c.id} OOS ${c.oos?.n}건 ${c.oos?.avg_bps}bp t${c.oos?.t} 전진 ${c.fwd_n}건 열린 ${c.open?.length || 0}${c.why ? ` (${c.why})` : ''}`;

// pure: a new Binance settlement is due when the last one is older than its interval (+ 5 minutes for publishing)
export const fundDue = (rows, now) => !rows?.length || now - rows.at(-1)[0] >= (rows.at(-1)[2] || 8) * 3600e3 + 300e3;

async function judgeAll(now = Date.now()) {
  let uni = readUniverse();
  if (!uni || now - uni.at > 20 * 3600e3) { try { uni = await refreshUniverse(); log(`universe refreshed: ${coinsOf(uni).join(' ')}`); } catch (e) { log(`universe refresh failed: ${e.message}`); } }
  const cand = readCandidates();
  const coins = [...new Set([...coinsOf(uni), ...(cand?.cells?.length ? ['BTC'] : [])])];
  // the funding family (stage 4) reads Binance settlements (free, public); fetched only when a settlement is due
  const needFund = (cand?.cells || []).some((x) => x.cfg?.fam === 'fund');
  const P = {};
  for (const c of coins) {
    try { await hlHistory(c); } catch (e) { log(`candles ${c}: ${e.message}`); }
    if (needFund && fundDue(readFunding(c), now)) { try { await binanceFunding(c, { now }); } catch (e) { log(`funding ${c}: ${e.message}`); } }
    const bars = readBars('hl', c);
    if (bars.length > 400) P[c] = prep(bars, needFund ? readFunding(c) : null);
  }
  const cells = (cand?.cells || []).map((cell) => {
    const trades = replayCell(cell, P).filter((x) => coins.includes(x.coin));
    return { ...cell, verdict: judgeCell(cell, trades, now) };
  });
  return { uni, coins: coinsOf(uni), cells, cand };
}

async function run() {
  // a bar closes on the hour; give HL 15s to publish it
  const wait = 15_000 - (Date.now() % 3600e3);
  if (wait > 0 && wait < 60_000) await new Promise((r) => setTimeout(r, wait));
  const now = Date.now();
  const { coins, cells, cand } = await judgeAll(now);
  if (!cand) log('no candidates.json: run scripts/fcdir2/backtest.mjs --stage2 --write-candidates');
  const prev = readState();
  const rows = transitions(prev, cells, now);
  logPromo(rows);

  const m = readDirMode();
  const aware = awareOk();
  const { mode, held } = effectiveMode(m, aware);
  const file = bookFile(mode);
  const book0 = loadDirBook(file);   // for the signal plan only; the step re-reads under exec.lock (rc-1)
  // 1x cap: total open notional <= HL equity. Equity from the last state the sidecar reported, floor when unknown.
  let maxOpen = MAX_OPEN_FLOOR;
  try { const st = await sidecar({ cmd: 'state', venue: DIR_EXEC.venue }, { live: false }); const eq = Number(st?.result?.equity); if (eq > 0) maxOpen = Math.max(MAX_OPEN_FLOOR, Math.floor(eq / DIR_EXEC.max_usd)); } catch {}
  const fam = buildFam({ cells, universe: coins, bookOpen: book0.open, maxOpen });
  // crash guard on closed bars, 1h / 4h / 24h / 168h + the cooldown dirwatch set (dirwatch adds 15m from live mids): no new entry, exits unchanged
  const coinBars = Object.fromEntries(coins.map((c) => [c, readBars('hl', c)]));
  const cool0 = readCool();
  const crash = crashGuard({ btcBars: readBars('hl', 'BTC'), now, lim: DIR_EXEC, coolUntil: cool0, coinBars });
  if (crash.cool_until > cool0) writeCool(crash.cool_until, crash.why);
  const noEntry = crash.why;
  if (noEntry) log(noEntry);
  for (const w of Object.values(crash.coins)) log(w);
  const st = saveState(cells, { mode, max_open: maxOpen, signals: fam.signals, universe: coins, crash });
  for (const c of st.cells) log(cellLine(c));
  log(`signals ${JSON.stringify(fam.signals)} max_open ${maxOpen}`);

  for (const r of rows) {
    const text = `[fcdir2] ${r.to === 'live' ? '자동 승격' : '자동 강등'} ${r.id} · OOS ${r.oos?.n}건 ${r.oos?.avg_bps}bp t${r.oos?.t} · 최근 ${r.recent?.n}건 합 ${r.recent?.sum_bps}bp${r.why ? ` · ${r.why}` : ''}`;
    log(text);
    if (tgSends('brief')) { try { await sendMessage(text, { preview: false }); } catch (e) { log(`telegram failed: ${e.message}`); } }
  }

  if (m.mode === 'off') { log(`dir exec off${m.stopped ? ' (STOP file)' : ''}`); return; }
  if (held) log(`live held as dry: ${held}`);
  const release = lock('exec.lock');
  if (!release) { log('exec.lock busy, skip'); return; }
  try {
    // rc-1 (2026-11-25): re-read the book under the lock. The copy read at :00 went stale while candles waited for the HL
    // budget; fcscalp opened TRUMP in between, this step reconciled the stale copy (book 0 venue 36), wrote STOP and saved
    // the stale book over fcscalp's entry, so every live order stayed off for 7 hours and TRUMP had no exit owner.
    const book = loadDirBook(file);
    // fc-plan item 6: account wide day loss guard (hourly marks here; dirwatch and fcscalp mark at streamed mids)
    const gs = mode === 'live' ? guardStop(await readAccountGuard(), { hlOnly: true }) : { stop: null, warn: null }; // fc-plan 04 item 8: no mark = warn only
    if (gs.warn) log(`account guard warn: ${gs.warn}`);
    const accountStop = mode === 'live' ? entryStop(gs.stop, 'dir2') : null; // fc-plan stage 3: + family allowlist
    if (accountStop) log(`account guard: ${accountStop}`);
    const ev = await stepDir({ book, mode, fam, call: sidecar, getMids: mids, functional: readFunctional(), pairBook: readJ(fp('exec_book.json'), null), noEntry, coinBlock: crash.coins, accountStop });
    writeJ(file, book);
    for (const f of ev.fills || []) appendL(ledgerFile(mode), f);
    const { fills, ...evNoFills } = ev;
    const rec = { at: Date.now(), kind: 'step', src: 'dir2', mode, set_mode: m.mode, aware: aware.ok ? null : aware.missing, gate_on: fam.on, ...evNoFills };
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

function show() {
  const st = readState();
  console.log(JSON.stringify({ mode: readDirMode(), state_at: st?.at && new Date(st.at).toISOString(), max_open: st?.max_open, signals: st?.signals,
    cells: (st?.cells || []).map(cellLine), live_book: readJ(fp('dir_book.json'), null), dry_book: readJ(fp('dir_book_dry.json'), null),
    crash: st?.crash, ledger: { live: ledgerStats(readLedger('live')), dry: ledgerStats(readLedger('dry')) } }, null, 1));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cmd = argv[0] || 'show';
  if (cmd === 'run') await run();
  else if (cmd === 'show') show();
  else { console.error(`unknown command ${cmd}`); process.exitCode = 2; }
}
