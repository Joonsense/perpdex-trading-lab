#!/usr/bin/env node
// Directional watcher (lib/fcopp/direxec.mjs, owner 2026-11-21 "포지션을 트랙킹 계속 지속적으로", "진입신호가 오면 즉시 진입 ...
// 청산 신호가 보여지면 즉시", "들어가면 그것이 초당 계속 그 포지션과 가격을 보면서 ... 청산구조를 계속보면서 ... 시장상황이나
// 거래등을 트랙킹 실시간으로").
//   node --env-file=.env scripts/fcopp/dirwatch.mjs          resident (launchd com.perpdexlab.fcdirwatch, KeepAlive)
//   node --env-file=.env scripts/fcopp/dirwatch.mjs --once   one minute tick, REST only, no stream
// Resident = two loops in one process:
//   stream  one HL WebSocket (outside the REST hl-info budget): allMids for every coin + trades for held coins and BTC
//           (lib/fcdir2/stream.mjs). Reconnects with backoff; allMids (HL pushes it about every 8 s) is the baseline,
//           held coins and BTC also take bbo + trades so their price is about 1 s old; stale prices fall back to REST.
//   second  every second while a position is held: the exit question of planDir (watchOnly) on the streamed mid = hard stop
//           (stop_bps), the cell's ATR stop, hold time, trail. A hit closes at once through stepDir (IOC reduce only, no state
//           call). New peaks are persisted (the trail measures from them). BTC mids feed the 15 minute crash ring every
//           second; a hit writes the cooldown file at once. dir2/live.json gets a snapshot every 2 s (positions, room to
//           each exit, taker flow 60 s / 5 m, large prints, BTC moves, guard, stream health) for the TUI.
//   minute  every DIR_EXEC.watch_s: entries. Promoted cells (dir2 state.json + candidates.json cfg) asked signalAt on the
//           forming 1h bar from the live mid (lib/fcdir2/live.mjs); a signal opens through stepDir (state, reconcile, sizing,
//           IOC) unless the crash guard is on (BTC 15m ring / 1h / 4h / 24h / 168h, cooldown, coin 1h). Streamed mids when
//           fresh, one REST allMids otherwise.
// Lab exits (the cell's trade gone in the hourly replay, demotion) stay with scripts/fcdir2/run.mjs (hourly :00).
// Every fill goes to dir_trades*.jsonl like the hourly step.
import path from 'node:path';
import { fp, readJ, writeJ, appendL, lock } from '../../lib/fcopp/store.mjs';
import { readFunctional, sidecar } from '../../lib/fcopp/exec.mjs';
import { DIR_EXEC, newDirBook, loadDirBook, bookFile, readDirMode, effectiveMode, stepDir, planDir, dirText, ledgerFile, favBps, checkGone, extDirty, extCopy } from '../../lib/fcopp/direxec.mjs';
import { hlInfo } from '../../lib/hl-info.mjs';
import { readAccountGuard, guardStop } from '../../lib/fcreal/cum.mjs';
import { entryStop } from '../../lib/fcopp/orders.mjs';
import { baseOf } from '../../lib/fcreal/fills.mjs';
import { sendMessage } from '../../lib/telegram.mjs';
import { tgSends, safeSummary, alertBody } from '../../lib/fcopp/notify.mjs';
import { readBars, readFunding, DIR2 } from '../../lib/fcdir2/data.mjs';
import { readState, readCandidates, readCool, writeCool } from '../../lib/fcdir2/engine.mjs';
import { makeTracker, makeRing, prepAll, minuteFam, withForming, crashGuard, liveCells, HOUR } from '../../lib/fcdir2/live.mjs';
import { WS_URL, STREAM, parseMsg, subMsg, tradeSubs, makeFlow, makeMids, makeLast, makePeaks, posView, nearestExit } from '../../lib/fcdir2/stream.mjs';

const log = (...a) => console.log(new Date().toISOString(), ...a);
const once = process.argv.includes('--once');
const tracker = makeTracker();
let lastAcct = null;   // fc-plan item 6: log the account guard once per change
let lastWarn = null;   // fc-plan 04 item 8: log the HL only "no mark" warning once per change
const ring = makeRing(30);   // BTC mids: every second from the stream, every minute from REST
const flow = makeFlow();
const hist = makeMids();
const peaks = makePeaks(favBps);
let histCoins = [];   // the dir2 universe, read once a minute: the only coins besides BTC and held ones with a price history
const noted = new Set();   // skip lines already logged (coin + ts_in + why)
const LIVE = path.join(DIR2, 'live.json');
let crashWas = null, lastCrash = null, stop = false, busy = false;

async function allMids() {
  const r = await hlInfo({ type: 'allMids' }, { cls: 'collector', maxWaitMs: 30_000 });
  const out = {};
  for (const [c, v] of Object.entries(r || {})) { const x = Number(v); if (x > 0) out[c] = x; }
  return out;
}

// ── stream ─────────────────────────────────────────────────
const S = { ws: null, up: false, mids: {}, midsAt: 0, lastMsg: 0, reconnects: 0, subs: new Set(), fails: 0, upAt: 0 };
const last = makeLast();
// allMids baseline (fresh within mids_stale_ms) with the per second bbo / trade prices of held coins and BTC laid over it
const streamMids = (now = Date.now()) => (now - S.midsAt < STREAM.mids_stale_ms ? last.over(S.mids, now, STREAM.stale_ms) : null);
// age of the price the 1 s check would use for a coin: its own bbo / trade price, else the allMids baseline
const pxAge = (coin, now) => Math.min(last.age(coin, now), S.midsAt ? now - S.midsAt : Infinity);

function connect() {
  if (stop || typeof WebSocket !== 'function') return;
  let ws;
  try { ws = new WebSocket(WS_URL); } catch (e) { log(`ws: ${e.message}`); return retry(); }
  S.ws = ws;
  // a connect that neither opens nor closes (seen 2026-11-21 09:31Z, both streams stuck 6+ min) is dropped and retried
  const ct = setTimeout(() => { if (S.ws === ws && !S.up) { log('ws connect timeout, retry'); ws.onclose = null; try { ws.close(); } catch {} S.ws = null; retry(); } }, STREAM.connect_ms || 15_000);
  ws.onopen = () => {
    clearTimeout(ct);
    S.up = true; S.upAt = Date.now(); S.lastMsg = Date.now(); S.subs = new Set();
    ws.send(subMsg({ type: 'allMids' }));
    syncSubs(heldNow());
    log(`ws up${S.reconnects ? ` (reconnect ${S.reconnects})` : ''}`);
  };
  ws.onmessage = (e) => {
    S.lastMsg = Date.now();
    const m = parseMsg(e.data);
    if (!m) return;
    if (m.kind === 'mids') { S.mids = m.mids; S.midsAt = S.lastMsg; if (S.lastMsg - S.upAt > 60_000) S.fails = 0; }
    else if (m.kind === 'bbo') last.set(m.coin, m.mid, S.lastMsg, 'bbo');
    else if (m.kind === 'trades') { flow.push(m.trades); const t = m.trades.at(-1); if (t) last.set(t.coin, t.px, S.lastMsg, 'trade'); }
  };
  ws.onerror = () => {};   // close follows
  ws.onclose = () => {
    const was = S.up;
    S.up = false; S.ws = null;
    if (was) log('ws down');
    retry();
  };
}
function retry() {
  if (stop) return;
  S.reconnects++; S.fails++;
  setTimeout(connect, Math.min(60_000, 1000 * 2 ** Math.min(S.fails, 6)));
}
function syncSubs(held) {
  if (!S.up || !S.ws) return;
  const { add, drop } = tradeSubs(S.subs, held);
  for (const c of add) { S.ws.send(subMsg({ type: 'trades', coin: c })); S.ws.send(subMsg({ type: 'bbo', coin: c })); S.subs.add(c); }
  for (const c of drop) { S.ws.send(subMsg({ type: 'trades', coin: c }, false)); S.ws.send(subMsg({ type: 'bbo', coin: c }, false)); S.subs.delete(c); }
  if (drop.length) last.drop([...S.subs]);
}

const modeNow = () => { const m = readDirMode(); return { m, mode: m.mode === 'off' ? 'off' : effectiveMode(m).mode }; };
function heldNow() {
  const { mode } = modeNow();
  return mode === 'off' ? [] : Object.keys((loadDirBook(bookFile(mode))).open);
}

// fills, the step log, the log line and the telegram message, same for every path that ran stepDir
async function finish(ev, { mode, setMode, src, book, file }) {
  writeJ(file, book);
  for (const f of ev.fills || []) appendL(ledgerFile(mode), f);
  const { fills, ...rest } = ev;
  // exchange backstop stop (direxec syncTriggers): logged on its own, never an alert
  if (ev.trig) { log(`hyperliquid trigger: ${JSON.stringify(ev.trig)}`); appendL(fp('dir_trig.jsonl'), { at: Date.now(), venue: 'hyperliquid', ...ev.trig }); }
  if (!(ev.opened.length || ev.closed.length || ev.errors.length)) return;
  appendL(fp('dir_exec.jsonl'), { at: Date.now(), kind: 'watch', src, mode, set_mode: setMode, ...rest });
  log(JSON.stringify({ src, mode, opened: ev.opened, closed: ev.closed, errors: ev.errors, open: Object.keys(book.open) }));
  const text = dirText(ev);
  const cls = mode === 'live' ? 'real' : 'paper';
  if (text && tgSends(cls, { live: mode === 'live' })) {
    try { await sendMessage(alertBody(text, cls), { preview: false, real: cls === 'real' }); } catch (e) { log(`telegram failed: ${e.message}`); }
  }
}

// ── second loop: exits, peaks, the 15 minute ring, the snapshot ─────────────
let lastPeakWrite = 0, lastSnap = 0, ringHitLogged = 0, lastPrune = 0, lastGone = Date.now() - 60_000;
async function second() {
  const now = Date.now();
  const { m, mode } = modeNow();
  const file = mode === 'off' ? null : bookFile(mode);
  const book = file ? loadDirBook(file) : newDirBook();
  const held = Object.keys(book.open);
  syncSubs(held);
  // before the first allMids (about 8 s after a connect) the held coins and BTC still have their own bbo price
  const own = last.over({}, now, STREAM.stale_ms);
  const mids = streamMids(now) || (Object.keys(own).length ? own : null);
  if (mids) {
    hist.push(mids, now, new Set(['BTC', ...held, ...histCoins]));
    ring.push(mids.BTC, now);
    // the 15 minute window, checked every second: a hit starts the cooldown at once (the minute tick and the hourly run read it)
    const w = DIR_EXEC.crash_fast.find((x) => x.win_m);
    const r = w ? ring.drop(w.win_m, now) : null;
    if (r != null && r <= w.ret) {
      const until = now + DIR_EXEC.crash_cool_h * HOUR;
      if (readCool() < until - 60_000) writeCool(until, `crash guard: BTC ${w.win_m}m ${(r * 100).toFixed(2)}% (stream)`);
      if (now - ringHitLogged > 600_000) { ringHitLogged = now; log(`guard BTC ${w.win_m}m ${(r * 100).toFixed(2)}% from the stream, cooldown to ${new Date(until).toISOString().slice(11, 16)}Z`); }
    }
  }
  if (now - lastPrune >= 60_000) { lastPrune = now; flow.prune(now); histCoins = readState()?.universe || []; hist.keepOnly(['BTC', ...held, ...histCoins]); }

  // only coins whose own price is fresh; a coin without one waits for the minute tick (REST)
  const fresh = mids ? held.filter((c) => mids[c] && pxAge(c, now) < STREAM.stale_ms) : [];
  peaks.keep(book.open);
  for (const c of fresh) peaks.see(book.open[c], mids[c]);
  if (fresh.length && !busy) {
    const view = { open: {} };
    for (const c of fresh) view.open[c] = { ...book.open[c], peak_bps: peaks.get(book.open[c]) };
    const plan = planDir({ fam: { coins: fresh, signals: {}, on: false }, book: view, mids, now, watchOnly: true });
    if (plan.some((a) => a.kind === 'close')) {
      busy = true;
      const release = lock('exec.lock');
      try {
        if (release) {
          const b = loadDirBook(file);   // re-read under the lock
          peaks.apply(b.open);                            // the second-by-second high, or the trail would re-plan without it
          const ev = await stepDir({ book: b, mode, fam: null, call: sidecar, getMids: async () => mids, now, functional: readFunctional(), watchOnly: true });
          await finish(ev, { mode, setMode: m.mode, src: 'exit-1s', book: b, file });
        }
      } finally { release?.(); busy = false; }
    } else if (extDirty(book.open, view.open) || (now - lastPeakWrite > STREAM.peak_write_ms && held.some((c) => peaks.get(book.open[c]) > (book.open[c].peak_bps || 0) + 0.5))) {
      // the trail measures from the best price seen; with seconds between checks that peak must survive restarts
      const release = lock('exec.lock');
      if (release) {
        try {
          const b = loadDirBook(file);
          peaks.apply(b.open);
          extCopy(b.open, view.open);   // the time expiry extension planDir set on the view (direxec timeExt)
          writeJ(file, b);
          lastPeakWrite = now;
        } finally { release(); }
      }
    }
  }
  // every gone_every_ms: a live position HL closed itself (liquidation, ADL, by hand) is closed in the book
  if (mode === 'live' && held.length && !busy && now - lastGone >= DIR_EXEC.gone_every_ms) {
    lastGone = now; busy = true;
    const release = lock('exec.lock');
    try {
      if (release) {
        const b = loadDirBook(file);
        const ev = await checkGone({ book: b, call: sidecar, now, mode, mids: mids || {} });
        if (ev.closed.length) await finish(ev, { mode, setMode: m.mode, src: 'gone', book: b, file });
        else if (ev.errors.length) log(`gone check: ${ev.errors.map((e) => e.error).join('; ')}`);
      }
    } catch (e) { log(`gone check failed: ${e.message}`); } finally { release?.(); busy = false; }
  }
  if (now - lastSnap >= STREAM.snap_ms) { lastSnap = now; snapshot({ now, mode, book, mids }); }
}

function snapshot({ now, mode, book, mids }) {
  const px = mids || {};
  const pct = (x) => (x == null ? null : Math.round(x * 1e5) / 1e3);   // percent, 3 decimals
  const positions = Object.values(book.open).map((p) => {
    const v = posView({ ...p, peak_bps: peaks.get(p) }, px[p.coin], now, DIR_EXEC);
    return { ...v, px_age_ms: Number.isFinite(pxAge(p.coin, now)) ? pxAge(p.coin, now) : null, near: nearestExit(v), flow: flow.stats(p.coin, now), chg_60s: pct(hist.chg(p.coin, 60, now)), chg_5m: pct(hist.chg(p.coin, 300, now)), chg_15m: pct(hist.chg(p.coin, 900, now)) };
  });
  writeJ(LIVE, {
    at: now, mode,
    stream: { up: S.up, mids_age_ms: S.midsAt ? now - S.midsAt : null, btc_px_age_ms: Number.isFinite(pxAge('BTC', now)) ? pxAge('BTC', now) : null, reconnects: S.reconnects, trades: [...S.subs],
      load: { flow_buckets: flow.size(), hist_points: hist.size(), rss_mb: Math.round(process.memoryUsage().rss / 1048576) } },
    btc: { mid: px.BTC ?? null, chg_60s: pct(hist.chg('BTC', 60, now)), chg_5m: pct(hist.chg('BTC', 300, now)), chg_15m: pct(hist.chg('BTC', 900, now)), drop_15m: pct(ring.drop(15, now)), flow: flow.stats('BTC', now) },
    guard: lastCrash ? { on: lastCrash.on, why: lastCrash.why, hits: lastCrash.hits, coins: lastCrash.coins, at: lastCrash.at } : null,
    cool_until: readCool() || 0,
    positions,
    lim: { stop_bps: DIR_EXEC.stop_bps, trail_act_bps: DIR_EXEC.trail_act_bps, trail_bps: DIR_EXEC.trail_bps, big_usd: STREAM.big_usd },
  });
}

// ── minute tick: entries (and exits when the stream is down) ──────────────
let lastBeat = 0;
async function tick() {
  const m = readDirMode();
  if (m.mode === 'off') return;
  const { mode } = effectiveMode(m);
  const file = bookFile(mode);
  const st = readState();
  const cand = readCandidates();
  const cells = liveCells(st, cand);
  const held0 = Object.keys((loadDirBook(file)).open);
  if (!held0.length && !cells.length) return;   // nothing held, nothing promoted: no HL call
  const now = Date.now();
  let mids = streamMids();
  const fromStream = !!mids;
  if (!mids) {
    try { mids = await allMids(); } catch (e) { log(`mids: ${e.code || e.message}`); return; }
    ring.push(mids.BTC, now);
  }
  const btc = withForming(readBars('hl', 'BTC'), now, mids.BTC, tracker.see('BTC', mids.BTC, now));
  const coinBars = {};
  for (const c of st?.universe || []) { const b = withForming(readBars('hl', c), now, mids[c], tracker.get(c)); if (b) coinBars[c] = b; }
  const cool0 = readCool();
  const crash = crashGuard({ btcBars: btc, ring, now, lim: DIR_EXEC, coolUntil: cool0, coinBars });
  lastCrash = { ...crash, at: now };
  if (crash.cool_until > cool0) writeCool(crash.cool_until, crash.why);
  const sig = `${crash.why || 'off'} | ${Object.values(crash.coins).join(', ')}`;
  if (crashWas !== sig) { log(crash.on || Object.keys(crash.coins).length ? `guard ${sig}` : 'guard off'); crashWas = sig; }
  const noEntry = crash.why;
  const coinBlock = crash.coins;
  // the funding family needs the Binance settlements (refreshed hourly by run.mjs; files only here)
  const fundOf = cells.some((c) => c.cfg?.fam === 'fund') ? (c) => readFunding(c) : null;

  if (busy) return;
  const release = lock('exec.lock');
  if (!release) return;   // the hourly step or the pair exec is working; next minute
  busy = true;
  try {
    const book = loadDirBook(file);   // re-read under the lock
    const universe = st?.universe || [];
    const P = cells.length ? prepAll((c) => readBars('hl', c), [...new Set([...universe, 'BTC'])], now, mids, tracker, fundOf) : {};
    const fam = cells.length ? minuteFam({ cells, P, universe: Object.keys(P).filter((c) => universe.includes(c)), book, maxOpen: st?.max_open || 1 }) : null;
    // fc-plan item 6: account wide day loss (realized + funding + unrealized) stops live entries; HL mids mark HL trips
    let accountStop = null;
    if (fam && mode === 'live') {
      const live = {};
      for (const [c, px] of Object.entries(mids || {})) if (px > 0) live[`hyperliquid|${baseOf(c)}`] = +px;
      const gs = guardStop(await readAccountGuard({ live, now }), { hlOnly: true }); // fc-plan 04 item 8: no mark = warn only
      if (gs.warn && gs.warn !== lastWarn) log(`account guard warn: ${gs.warn}`);
      lastWarn = gs.warn;
      accountStop = entryStop(gs.stop, 'dir'); // fc-plan stage 3: + family allowlist
      if (accountStop && accountStop !== lastAcct) log(`account guard: ${accountStop}`);
      lastAcct = accountStop;
    }
    const ext0 = JSON.stringify(Object.values(book.open).map((p) => [p.ext_until, p.ext_peak]));
    const plan = fam ? planDir({ fam, book, mids, now, noEntry, coinBlock, accountStop }) : planDir({ fam: { coins: Object.keys(book.open), signals: {}, on: false }, book, mids, now, watchOnly: true });
    for (const a of plan.filter((x) => x.kind === 'skip')) {
      const k = `${a.coin} ${fam?.signals?.[a.coin]?.ts_in} ${a.why}`;
      if (noted.has(k)) continue;
      noted.add(k);
      log(`skip ${a.coin} ${fam?.signals?.[a.coin]?.side === 1 ? 'long' : 'short'} signal: ${a.why}`);
      appendL(fp('dir_exec.jsonl'), { at: now, kind: 'watch', src: 'signal', mode, set_mode: m.mode, opened: [], closed: [], errors: [], skipped: [{ coin: a.coin, why: a.why }] });
    }
    const opens = plan.some((x) => x.kind === 'open');
    if (!opens && !plan.some((x) => x.kind === 'close')) {
      if (JSON.stringify(Object.values(book.open).map((p) => [p.ext_until, p.ext_peak])) !== ext0) writeJ(file, book);
      if (Date.now() - lastBeat > 3600e3) {
        lastBeat = Date.now();
        log(`watching ${mode} cells ${cells.length} mids ${fromStream ? 'stream' : 'rest'} crash ${crash.why || 'off'}`, JSON.stringify(Object.values(book.open).map((p) => ({ coin: p.coin, side: p.side, px: p.px, peak_bps: p.peak_bps, stop: p.stop }))));
      }
      return;
    }
    // an entry runs the full step (sidecar state, reconcile, sizing); exits alone run the watch step (no state call)
    const ev = await stepDir({ book, mode, fam: opens ? fam : null, call: sidecar, getMids: async () => mids, now, functional: readFunctional(),
      pairBook: opens ? readJ(fp('exec_book.json'), null) : null, watchOnly: !opens, noEntry, coinBlock, accountStop });
    await finish(ev, { mode, setMode: m.mode, src: opens ? 'signal' : 'exit', book, file });
  } finally { release(); busy = false; }
}

if (once) await tick();
else {
  for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => { stop = true; try { S.ws?.close(); } catch {} });
  log(`dirwatch up: stream ${WS_URL} (allMids every ~8 s + bbo and trades of held coins and BTC), exits every ${STREAM.tick_ms / 1000}s on streamed mids (stop ${DIR_EXEC.stop_bps}bp, trail ${DIR_EXEC.trail_act_bps}/${DIR_EXEC.trail_bps}bp, cell stop, hold), entries every ${DIR_EXEC.watch_s}s, crash guard BTC ${[...DIR_EXEC.crash_fast.map((w) => `${w.win_m ? w.win_m + 'm' : w.win_h + 'h'} ${w.ret * 100}%`), `${DIR_EXEC.crash_win_h}h ${DIR_EXEC.crash_btc_ret * 100}%`].join(' / ')}, cool ${DIR_EXEC.crash_cool_h}h, coin 1h ${DIR_EXEC.crash_coin_1h * 100}%`);
  connect();
  // load the HL meta once at start so the first exit does not wait for it (hlexec meta() is stale while revalidate after)
  sidecar({ cmd: 'markets', venue: 'hyperliquid', syms: [] }).then((r) => { if (!r?.ok) log(`hl meta warm: ${r?.error || 'failed'}`); });
  const ping = setInterval(() => {
    if (S.up && S.ws) { try { S.ws.send(JSON.stringify({ method: 'ping' })); } catch {} }
    if (S.up && Date.now() - S.lastMsg > 2 * STREAM.ping_ms) { log('ws silent, reconnect'); try { S.ws.close(); } catch {} }
  }, STREAM.ping_ms);
  let nextTick = 0;
  while (!stop) {
    const t0 = Date.now();
    try { await second(); } catch (e) { log(`second failed: ${e.code || e.message}`); }
    if (t0 >= nextTick) {
      nextTick = t0 + DIR_EXEC.watch_s * 1000;
      try { await tick(); } catch (e) { log(`tick failed: ${e.code || e.message}`); }
    }
    await new Promise((r) => setTimeout(r, Math.max(50, STREAM.tick_ms - (Date.now() - t0))));
  }
  clearInterval(ping);
  log('dirwatch down');
  process.exit(0);
}
