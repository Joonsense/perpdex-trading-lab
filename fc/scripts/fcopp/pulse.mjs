#!/usr/bin/env node
// Pulse watcher (lib/fcopp/pulse.mjs): between the hourly scans, watches signals and open real positions at a speed set
// by how much is moving, runs the strategy variants' paper book, keeps the strategy lifecycle, and calls the real exec
// step only when there is a decision.
//   node --env-file=.env scripts/fcopp/pulse.mjs            loop (launchd com.perpdexlab.fcpulse, KeepAlive)
//   node --env-file=.env scripts/fcopp/pulse.mjs --for 60   loop 60 s then exit (test)
//   node scripts/fcopp/pulse.mjs --once                     one tick, read only: no exec call, no file writes (test)
//   node scripts/fcopp/pulse.mjs strat [show]               strategy registry and its record
//   node scripts/fcopp/pulse.mjs strat set <id> tp=10 sl=150 hold=24 net=10 --why "..."
//   node scripts/fcopp/pulse.mjs strat add <id> tp=.. sl=.. hold=.. net=.. [lev=3] [rwa=1] [paper=1] --why "..."
//   node scripts/fcopp/pulse.mjs strat pause|resume|retire|champion <id> --why "..."
// Writes only under FCOPP_DIR. HL reads go through the shared hl-info budget (cls collector, short waits, skip when busy).
import { HOUR } from '../../lib/fcopp/config.mjs';
import { fp, readJ, writeJ, lock } from '../../lib/fcopp/store.mjs';
import { hlInfo } from '../../lib/hl-info.mjs';
import { splitMismatch } from '../../lib/fcopp/livebook.mjs';
import { readMode, runExec, execGate, execText, planExits, posParams, EXEC, reconcile, sidecar, balancesOf, markAware } from '../../lib/fcopp/exec.mjs';
// owner 2026-11-23 "재시작 후 진입 열어라": the aware marker says this process carries the reconcile that counts the dir
// books. It was written only inside reconcile, which runs only while the pair exec is live, so with the pair exec off a
// restarted scan or pulse never marked itself and the Lighter and Extended scalp entries stayed held. Mark at start and
// every 5 minutes (markAware rewrites only when the marker is older than 10 minutes or from another pid).
markAware();
setInterval(() => markAware(), 5 * 60_000).unref();
import { PULSE, TOB_FILE, BOOK_FILE, tobQuotes, pairPnlBps, heatOf, hotter, settle, newPulseBook, paperStep, oppsOf, sameUnit, unitOk,
  championPulseTrades, forwardGateTrades, writeState, readWatch, logPulse, venueEvery, venueMismatch, trackMoves, regimeOf, pruneLogs } from '../../lib/fcopp/pulse.mjs';
import { loadRegistry, saveRegistry, evaluate, variantStats, registryText, setParams, addVariant, setState, championParams } from '../../lib/fcopp/strategy.mjs';
import { sendMessage } from '../../lib/telegram.mjs';
import { tgSends, safeSummary, alertBody } from '../../lib/fcopp/notify.mjs';

const argv = process.argv.slice(2);
const flag = (k) => argv.includes(`--${k}`);
const opt = (k, d = null) => { const i = argv.indexOf(`--${k}`); return i >= 0 && argv[i + 1] != null ? argv[i + 1] : d; };
const log = (...a) => console.log(new Date().toISOString(), ...a);
// tg-1: real lines carry the balance·entries·win rate line; paper lines stay in the log (lib/fcopp/notify.mjs)
const tg = async (text, cls = 'paper') => {
  let live = false;
  if (cls === 'sys') { try { live = readMode().mode === 'live'; } catch { live = false; } }
  if (!tgSends(cls, { live })) return log(`telegram held (${cls}) ${String(text).split('\n')[0].slice(0, 160)}`);
  const body = alertBody(text, cls);
  try { await sendMessage(`[펄스]\n${body}`, { preview: false }); } catch (e) { log(`telegram failed: ${e.message}`); }
};
const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);

if (argv[0] === 'strat') { stratCmd(argv[1] || 'show', argv[2]); process.exit(process.exitCode ?? 0); }

// ---------- strategy registry CLI ----------
function stratCmd(sub, id) {
  const why = opt('why', 'cli');
  const kv = Object.fromEntries(argv.filter((a) => /^\w+=/.test(a)).map((a) => a.split('=')));
  const map = { tp: 'tp_bps', sl: 'sl_bps', hold: 'max_hold_h', net: 'min_net_bps', lev: 'lev', rwa: 'rwa', paper: 'paper_only' };
  const patch = Object.fromEntries(Object.entries(kv).filter(([k]) => map[k]).map(([k, v]) => [map[k], v === 'null' || v === '-' ? null : Number(v)]));
  const release = sub === 'show' ? () => {} : lock('strat.lock');
  if (!release) { log('registry busy (pulse is writing), retry in a few seconds'); process.exitCode = 2; return; }
  try {
    const reg = loadRegistry();
    if (sub === 'set') setParams(reg, id, patch, why);
    else if (sub === 'add') addVariant(reg, id, patch, why);
    else if (['pause', 'resume', 'retire', 'champion'].includes(sub)) setState(reg, id, { pause: 'paused', resume: 'challenger', retire: 'retired', champion: 'champion' }[sub], why);
    else if (sub !== 'show') { log('usage: pulse.mjs strat show|set|add|pause|resume|retire|champion <id> [tp= sl= hold= net=] --why text'); process.exitCode = 2; return; }
    if (sub !== 'show') saveRegistry(reg);
    const book = readJ(BOOK_FILE()) || newPulseBook();
    console.log(registryText(reg, variantStats(reg, book.trades), book));
  } catch (e) { log(`strat ${sub}: ${e.message}`); process.exitCode = 2; } finally { release(); }
}

// ---------- loop ----------
const st = {
  heat: {}, hist: {}, hl: {}, hlNext: {}, hlFail: 0, hlUntil: 0, lastExec: 0, cool: {}, signal: {},
  moves: {}, regime: null,
  venueNext: 0, venueBusy: false, venue: null, venuePending: [], venueAlerted: '',
  lastPrune: 0,
  lastEval: 0, lastWrite: 0, gateT: null, gateAt: 0, level: null, ticks: 0, errors: 0,
};
const pbook = readJ(BOOK_FILE()) || newPulseBook();

// cls: open positions and live signals read as 'web' (ahead of the collectors' queue, a few weight a minute); armed pairs
// read as 'collector' and just skip when the shared budget is busy
async function hlQuote(sym, ref, now) {
  if (now < st.hlUntil) return null;
  try {
    const b = await hlInfo({ type: 'l2Book', coin: sym }, { cls: ref.cls || 'collector', maxWaitMs: 1500 });
    const bid = Number(b?.levels?.[0]?.[0]?.px), ask = Number(b?.levels?.[1]?.[0]?.px);
    st.hlFail = 0;
    if (!(bid > 0 && ask >= bid)) return null;
    const q = { src: 'live_bbo', venue: 'hyperliquid', sym, c: ref.c, ts: Date.now(), bid, ask, mark: (bid + ask) / 2, f1h: null, oi: ref.oi ?? null,
      spread: ((ask - bid) / ((ask + bid) / 2)) * 1e4, spread_src: 'book', cat: ref.cat ?? null };
    return sameUnit(q, ref.px) ? q : null;
  } catch (e) {
    if (e?.code === 'HL_BUDGET_BUSY') return null; // shared budget full this moment: skip, next cadence retries
    st.hlFail++; st.hlUntil = now + Math.min(PULSE.backoff_max_ms, 2_000 * 2 ** st.hlFail);
    if (st.hlFail <= 3) log(`hl l2Book ${sym}: ${String(e?.message || e).slice(0, 120)} (backoff ${Math.round((st.hlUntil - now) / 1000)}s)`);
    return null;
  }
}

function gateTrades(now) {
  if (!st.gateT || now - st.gateAt > 5 * 60_000) { st.gateT = forwardGateTrades(); st.gateAt = now; }
  return st.gateT;
}


// venue read in the background (does not hold the tick): real positions and balances as the venues report them.
// A confirmed difference alerts and runs one exec step with no entries, whose reconcile stops exec (the existing rule).
function venueWatch(now, m, lvl, open) {
  if (st.venueBusy || m.mode !== 'live' || now < st.venueNext) return;
  st.venueBusy = true; st.venueNext = now + venueEvery(lvl, open);
  (async () => {
    const before = readJ(fp('exec_book.json')) || { open: [] };
    const states = {}, missing = [];
    const t0 = Date.now();
    const diff = await reconcile(before, sidecar, m.limits || EXEC, states, missing);
    const after = readJ(fp('exec_book.json')) || { open: [] };
    const bal = balancesOf(after, m.limits || EXEC, states);
    const pos = Object.fromEntries(Object.entries(states).map(([v, x]) => [v, Object.entries(x.positions || {}).filter(([, y]) => Number(y.size)).map(([s, y]) => `${s}:${r2(Number(y.size))}`)]));
    const vm = venueMismatch({ diff, prev: st.venuePending, bookAtBefore: before.at, bookAtAfter: after.at, lastExec: st.lastExec, now: Date.now() });
    st.venuePending = vm.pending;
    st.venue = { at: new Date().toISOString(), ms: Date.now() - t0, every_ms: venueEvery(lvl, open), balances: bal, positions: pos, missing: missing.map((x) => x.venue), diff };
    if (diff.length) logPulse({ kind: 'venue_diff', diff, confirmed: vm.confirmed }, now);
    if (vm.confirmed && st.venueAlerted !== diff.join('|')) {
      st.venueAlerted = diff.join('|');
      await tg(`거래소 포지션이 장부와 다름 (2회 연속): ${diff.join('; ')}. 실행을 멈추고 확인 필요`, 'real');
      const x = await runExec({ opps: [], quotes: [], trades: [], who: 'pulse-venue' });
      const t = execText(x); if (t) await tg(t, x?.mode === 'live' ? 'real' : 'sys');
    }
  })().catch((e) => { st.errors++; log(`venue watch failed: ${String(e?.message || e).slice(0, 160)}`); st.venueNext = Date.now() + 60_000; })
    .finally(() => { st.venueBusy = false; });
}

async function tick({ dryRun = false } = {}) {
  const now = Date.now();
  st.ticks++;
  const m = readMode();
  const reg = loadRegistry();
  const champ = championParams(reg);
  const xbook = readJ(fp('exec_book.json')) || { open: [] };
  const quotes = tobQuotes(readJ(TOB_FILE()), now);

  // Hyperliquid legs: open real positions, open paper positions, armed pairs from the scan, pairs in signal
  const need = new Map(); // sym -> { c, px, cat, oi, every }
  const want = (sym, ref, every, cls = 'web') => {
    if (!unitOk('hyperliquid', sym)) return;
    const o = need.get(sym), c = o?.cls === 'web' || cls === 'web' ? 'web' : 'collector';
    need.set(sym, !o || every < o.every ? { ...ref, every, cls: c } : { ...o, cls: c });
  };
  for (const p of xbook.open) for (const l of [p.long, p.short]) if (l.venue === 'hyperliquid') want(l.sym, { c: p.c, px: l.px }, PULSE.hl_ms[st.heat[p.id]?.level === 'extreme' ? 'extreme' : st.heat[p.id]?.level === 'hot' ? 'hot' : 'open']);
  for (const o of Object.values(pbook.open)) for (const p of Object.values(o)) for (const l of [p.long, p.short]) if (l.venue === 'hyperliquid') want(l.sym, { c: p.c, px: l.px }, PULSE.hl_ms.open);
  const w = readWatch();
  if (now - Date.parse(w.at || 0) < 2 * HOUR) for (const it of w.items || []) for (const l of it.legs) if (l.venue === 'hyperliquid') want(l.sym, { c: it.c, px: l.px, cat: l.cat, oi: l.oi }, now < (st.signal[it.key] ?? 0) ? PULSE.hl_ms.signal : PULSE.hl_ms.armed, now < (st.signal[it.key] ?? 0) ? 'web' : 'collector');
  for (const [sym, ref] of need) {
    if (now >= (st.hlNext[sym] ?? 0)) { const q = await hlQuote(sym, ref, now); st.hlNext[sym] = now + ref.every; if (q) st.hl[sym] = q; }
  }
  const hlFresh = Object.values(st.hl).filter((q) => now - q.ts <= PULSE.tob_stale_ms * 2);
  const all = [...quotes, ...hlFresh];
  const Q = new Map(all.map((q) => [`${q.venue}:${q.sym}`, q]));
  // exits may use an older HL read (one cadence step), never a missing one
  const exitQuotes = [...quotes, ...Object.values(st.hl).filter((q) => now - q.ts <= 65_000)];
  const QX = new Map(exitQuotes.map((q) => [`${q.venue}:${q.sym}`, q]));

  const opps = splitMismatch(oppsOf(all, now)).kept.filter((o) => o.instruments.every((i) => EXEC.venues.includes(i.venue)));
  for (const o of opps) if (o.net_bps >= champ.min_net_bps - 5) { if (!st.signal[o.key]) logPulse({ kind: 'signal', key: o.key, net_bps: r2(o.net_bps), gap_bps: r2(o.gap_bps) }, now); st.signal[o.key] = now + PULSE.signal_ms; }
  for (const k of Object.keys(st.signal)) if (st.signal[k] < now) delete st.signal[k];

  // paper variants
  const rg = regimeOf(trackMoves(st.moves, quotes, now));
  if (rg?.level !== st.regime?.level && rg) log(`market ${st.regime?.level ?? '-'} -> ${rg.level} (5분 움직임 중앙값 ${rg.move_bps}bp, ${rg.coins}개 코인)`);
  if (rg) st.regime = rg;
  const closed = paperStep(pbook, Object.values(reg.variants), opps, QX, now, PULSE, st.regime?.level ?? null);
  for (const t of closed) logPulse({ kind: 'paper_close', ...t }, now);
  const nOpen = Object.values(pbook.open).reduce((n, o) => n + Object.keys(o).length, 0);
  if (!dryRun && (closed.length || nOpen !== st.nOpen || now - (st.bookAt ?? 0) > 60_000)) { writeJ(BOOK_FILE(), pbook); st.nOpen = nOpen; st.bookAt = now; } // opens saved at once, a restart keeps them
  if (!dryRun && (closed.length || now - st.lastEval > HOUR)) {
    const release = lock('strat.lock');
    if (release) try {
      const r2g = loadRegistry();
      const evs = evaluate(r2g, pbook.trades, { now }).events;
      saveRegistry(r2g); st.lastEval = now;
      for (const e of evs || []) { logPulse({ kind: 'lifecycle', ...e }, now); log(`lifecycle ${e.kind} ${e.variant}: ${e.why}`); if (['champion', 'revert', 'pause', 'revive'].includes(e.kind)) await tg(`전략 ${e.kind} ${e.variant}: ${e.why}`); }
    } finally { release(); }
  }

  // real positions: heat and due exits
  let level = xbook.open.length ? 'open' : 'idle';
  for (const p of xbook.open) {
    const a = QX.get(`${p.long.venue}:${p.long.sym}`), s = QX.get(`${p.short.venue}:${p.short.sym}`);
    const pnl = pairPnlBps(p.long.px, p.short.px, a, s);
    const h = (st.hist[p.id] ||= []); h.push({ t: now, pnl }); while (h.length && now - h[0].t > 5 * 60_000) h.shift();
    const want2 = heatOf({ pnl, hist: h.slice(0, -1), params: posParams(p), held_h: (now - p.opened_at) / HOUR, now });
    const prev = st.heat[p.id];
    st.heat[p.id] = settle(prev, want2, now);
    if (prev?.level !== st.heat[p.id].level) logPulse({ kind: 'heat', id: p.id, key: p.key, level: st.heat[p.id].level, pnl_bps: r2(pnl) }, now);
    level = hotter(level, st.heat[p.id].level);
  }
  for (const id of Object.keys(st.heat)) if (!xbook.open.some((p) => p.id === id)) { delete st.heat[id]; delete st.hist[id]; }
  const exits = m.mode === 'off' ? [] : planExits({ book: xbook, quotes: exitQuotes, now, lim: m.limits || EXEC });

  // entries worth an exec call: bar met, pair gate on, not already open, not cooling after a skip
  let enter = [];
  if (m.mode !== 'off') {
    const bar = Math.max((m.limits || EXEC).min_net_bps, champ.min_net_bps ?? 0);
    const openC = new Set(xbook.open.map((p) => p.c));
    const cands = opps.filter((o) => o.net_bps >= bar && !openC.has(o.c) && now >= (st.cool[o.key] ?? 0));
    if (cands.length && m.mode === 'live') {
      const gt = [...gateTrades(now), ...championPulseTrades(reg, pbook, { now })];
      enter = cands.filter((o) => execGate(gt, String(o.key).split(':')[1].split('>'), { now }).on);
    } else enter = cands;
  }

  let x = null;
  if (!dryRun && (exits.length || enter.length) && now - st.lastExec >= PULSE.exec_every_ms) {
    st.lastExec = now;
    try {
      x = await runExec({ opps: enter, quotes: exitQuotes, trades: gateTrades(now), who: 'pulse' });
      logPulse({ kind: 'exec', exits: exits.map((e) => `${e.p.key}:${e.reason}`), enter: enter.map((o) => `${o.key}:${r2(o.net_bps)}`), busy: !!x.busy, entered: x.entered?.length ?? 0, closed: x.closed?.length ?? 0, errors: (x.errors || []).map((e) => e.error).slice(0, 3), skipped: (x.skipped || []).slice(0, 5) }, now);
      for (const s of x.skipped || []) st.cool[s.key] = now + 10 * 60_000; // same reason would repeat; look again in 10 min
      if (x.busy || (x.errors || []).length) { st.execFail = (st.execFail || 0) + 1; st.lastExec = now + Math.min(60_000, 5_000 * 2 ** st.execFail) - PULSE.exec_every_ms; } else st.execFail = 0; // busy or failing: back off, exits retry
      const t = execText(x);
      if (t) { log(t.replace(/\n/g, ' | ')); await tg(t, x?.mode === 'live' ? 'real' : 'sys'); }
    } catch (e) { st.errors++; log(`exec failed: ${e.message}`); logPulse({ kind: 'exec_error', error: String(e.message).slice(0, 200) }, now); }
  }
  for (const k of Object.keys(st.cool)) if (st.cool[k] < now) delete st.cool[k];
  if (!dryRun) venueWatch(now, m, level, xbook.open.length);
  if (!dryRun && now - st.lastPrune > 3_600_000) { st.lastPrune = now; const n = pruneLogs(now); if (n) log(`pruned ${n} old pulse logs`); }

  const lvl = level === 'idle' && Object.keys(st.signal).length ? 'open' : level;
  if (lvl !== st.level) { log(`level ${st.level ?? '-'} -> ${lvl} (open ${xbook.open.length}, signals ${Object.keys(st.signal).length})`); st.level = lvl; }
  const delay = PULSE.tick_ms[lvl];
  if (!dryRun && now - st.lastWrite > (lvl === 'idle' ? 30_000 : 5_000)) {
    st.lastWrite = now;
    writeState({ at: new Date(now).toISOString(), version: PULSE.version, mode: m.mode, level: lvl, next_ms: delay, champion: champ,
      quotes: { tob: quotes.length, hl: hlFresh.length, tob_ok: quotes.length > 0 }, signals: Object.keys(st.signal),
      top: opps.slice(0, 6).map((o) => ({ key: o.key, net_bps: r2(o.net_bps) })),
      positions: xbook.open.map((p) => ({ id: p.id, key: p.key, strat: p.strat?.variant ?? null, heat: st.heat[p.id]?.level, pnl_bps: r2(st.hist[p.id]?.at(-1)?.pnl) })),
      paper_open: Object.fromEntries(Object.entries(pbook.open).map(([k, v]) => [k, Object.keys(v).length])), paper_trades: pbook.trades.length,
      exits_due: exits.map((e) => `${e.p.key}:${e.reason}`), enter: enter.map((o) => o.key), last_exec: st.lastExec ? new Date(st.lastExec).toISOString() : null, errors: st.errors,
      market: st.regime, venue: st.venue, cadence: { tick_ms: delay, venue_ms: venueEvery(level, xbook.open.length) } });
  }
  return { delay, level: lvl, quotes: quotes.length, hl: hlFresh.length, opps: opps.length, closed: closed.length, exits: exits.length, enter: enter.length, exec: x };
}

if (flag('once')) {
  const r = await tick({ dryRun: true });
  log(`once level=${r.level} tob=${r.quotes} hl=${r.hl} opps=${r.opps} paper_closed=${r.closed} exits_due=${r.exits} enter=${r.enter}`);
  process.exit(0); // --once reads only: the running loop owns pulse_book.json and pulse_state.json
}
const stopAt = Number(opt('for', 0)) > 0 ? Date.now() + Number(opt('for')) * 1000 : Infinity;
log(`pulse ${PULSE.version} start (tick ${JSON.stringify(PULSE.tick_ms)})`);
for (;;) {
  let delay = PULSE.tick_ms.idle;
  try { delay = (await tick()).delay; } catch (e) { st.errors++; log(`tick failed: ${e.stack?.split('\n').slice(0, 2).join(' ') || e}`); delay = 10_000; }
  if (Date.now() >= stopAt) { writeJ(BOOK_FILE(), pbook); log('done'); process.exit(0); }
  await new Promise((r) => setTimeout(r, delay));
}
