#!/usr/bin/env node
// Scalp collector + forward paper + live handoff (owner 2026-11-21 "단타 계열 다음 라운드로 진행해 ... 데이터들은 몇시간이든
// 몇일이든 계속해서 보도록하는데, 실제 진입은 단타로써 ... 단타데이터도 계속해서 수집").
// Resident (launchd com.perpdexlab.fcscalp, KeepAlive). Its own HL WebSocket (outside the REST hl-info budget): bbo + trades of
// the dir2 universe (dir2/state.json, 15 coins incl. BTC). No REST call.
//   every 10 s   close the bars (lib/fcscalp/bars.mjs) -> scalp/b10/<day>.jsonl, then every pre registered cell
//                (lib/fcscalp/rules.mjs) may open a paper position on the closed bar
//   every quote  paper exits (tp / stop / time) -> scalp/trades-<month>.jsonl
//   every minute 1 m rollup, crash guard (the same DIR_EXEC windows dirwatch uses), cell verdicts -> scalp/state.json
//   live         a cell that passes SCALP_GATE hands its fresh entry to the directional executor (direxec stepDir, all
//                its locks: approval, functional_ok, aware, reconcile, day loss, crash guard). One scalp position at a time.
//                dirwatch's 1 s loop then closes it on the position's own tp, stop and exit_at.
//   Lighter      (owner 2026-11-22 "Lighter 페이퍼 진행해") the same cells on the same HL bars, priced at Lighter's book
//                (gaprec/tob.json, written every 1 s by the gap recorder, no new Lighter REST), cost 2 x taker 0 + 2 x slip.
//                Own trades (scalp/lighter/), own verdicts with the same SCALP_GATE. Only a cell that passes on Lighter
//                goes live on Lighter (dir_book_lighter.json, all stepDir locks on venue lighter), closed by this runner's
//                own 1 s watch loop (dirwatch watches only the HL book).
//   evolve       (owner 2026-11-22 "규칙을 스스로 고쳐쓰는 방식") every 6 h lib/fcscalp/evolve.mjs rewrites the active cells:
//                mutate the best, seed from bigmove lift, retire losers. Evolved cells pass the gate plus min_span_d 3.
import fs from 'node:fs';
import path from 'node:path';
import { fp, readJ, writeJ, appendL, lock } from '../../lib/fcopp/store.mjs';
import { DIR_AWARE_LV } from '../../lib/fcopp/exec.mjs';
import { takerOf, FCOPP_DIR } from '../../lib/fcopp/config.mjs';
import { readLabRows, labCandidates } from '../../lib/fcscalp/labseed.mjs';
import { activeCells, step as evolveStep, due as evolveDue, evoGate, isEvolved, EVOLVE_RULE } from '../../lib/fcscalp/evolve.mjs';
import { readFunctional, sidecar, liveFunctionalOk } from '../../lib/fcopp/exec.mjs';
import { venueStopped, venueStopFile, DIR_EXEC, newDirBook, loadDirBook, bookFile, readDirMode, effectiveMode, awareOk, stepDir, dirText, ledgerFile, readLedger, checkGone } from '../../lib/fcopp/direxec.mjs';
import { oppScore, oppLev, cellLive, kTight, costFirstOrder, EXPLORE, MULTI_PICK, multiPickOrder, pickExplore, entryMatches, explorePnl, exploreGate, exploreLim, exploreUsd, pickProof, familyProof, familyLevCap, familyLive, familySize, exploreExit, exploreRoom, exploreHlOk, realSideOk, shortRegimeOk, kSideSize, exploreLiveKind, measureCaps, measureVenueOrder, venuePerf, venueSideStop, shortPoolStop, sideLevCap, accountDayCap, accountRoutePass, dropKey, ROUTE_BOOST, ROUTE_BOOST_FWD, ROUTE_BOOST_UP, routeBoostLive, boostMargin, SIDE_PROOF, sideProof, sideProven, provenLev, PROVEN_REROUTE, PROVEN_HOLD_TRAIL, provenExit, PROVEN_GUARD, provenGuard, CELL_UNLOCK, cellUnlock, exploreLiveCell, FORWARD_PROOF, forwardProof, forwardCap, forwardStop, FORWARD_STOP, STOP_BUDGET, QUOTE_GUARD, quoteBad, quoteHeld, BOOK_PENALTY, bookPenalty, bookPenaltyStop, ENTRY_GAP, entryGapStop, measureUsdFor, measureRoom, ladderPlan, goalPath, MEASURE_TARGET, MARGIN, marginLev } from '../../lib/fcscalp/explore.mjs';
// per venue measurement slots from the last plan (explore.mjs venueSlots), read by the room checks in tryLive / tryLiveV
const slotsOf = new Map();
import { sendMessage } from '../../lib/telegram.mjs';
import { pointsCostOrder } from '../../lib/fcopp/points.mjs';
import { readAccountGuard } from '../../lib/fcreal/cum.mjs';
import { ddState, ddWhy, ddNotices } from '../../lib/fcscalp/ddstop.mjs';
import { BET, betExit, betOrder, tierRoom, levRank, betTier, betState, betSize, betVenues, betDayUsd, gatedProof, betLine, betReview, reviewAllows, reviewLine } from '../../lib/fcscalp/bet.mjs';
import { entryStatus } from '../../lib/fcscalp/report.mjs';
import { PV, pvKey, pvState, sideRoom, pvSize, pvVenues, pvReview, pvAllows, pvExit, pvLine } from '../../lib/fcscalp/proven.mjs';
import { RF, fadePos, rfLiveState, rfLine } from '../../lib/fcscalp/regime.mjs';
import { execFile } from 'node:child_process';
import { STOP_WATCH, stopAlerts } from '../../lib/fcscalp/stopwatch.mjs';
import { STOP_ADAPT, stopK, riskR, applyStopK, clusterGuard, stopAdaptOff, saInputs } from '../../lib/fcscalp/stopadapt.mjs';
import { familyStop, cellStop } from '../../lib/fcopp/orders.mjs';
import { baseOf as ledgerBase } from '../../lib/fcreal/fills.mjs';
import { REAL, realCloses, learn, realBlocked } from '../../lib/fcscalp/reallearn.mjs';
import { tgSends, safeSummary, alertBody } from '../../lib/fcopp/notify.mjs';
import { reportText, due as reportDue, REPORT } from '../../lib/fcscalp/report.mjs';
import { readBars } from '../../lib/fcdir2/data.mjs';
import { readState, readCool } from '../../lib/fcdir2/engine.mjs';
import { paperCoins, isPaperOnly, PAPER_EXTRA } from '../../lib/fcscalp/papercoins.mjs';
import { makeRing, withForming, crashGuard } from '../../lib/fcdir2/live.mjs';
import { gitHead, autoRestartOff, arDecide } from '../../lib/fcscalp/autorestart.mjs';
import { WS_URL, STREAM, parseMsg, subMsg } from '../../lib/fcdir2/stream.mjs';
import { makeBarMaker, makeSeries, rollup, warmRows, BAR_S } from '../../lib/fcscalp/bars.mjs';
import { makeVolGate, VOL_GATE } from '../../lib/fcscalp/volgate.mjs';
import { allCells, lowVolCells, isCrashCell, judgeRegimes, regimeOf, guardKindOf, regimeKeyer, REGIME_LIB, K_CALM, SCALP_GATE, LIVE_MAX_AGE_S, FEE_BPS, SLIP_BPS } from '../../lib/fcscalp/rules.mjs';
import { makePaper } from '../../lib/fcscalp/paper.mjs';
import { hourCells, foldFunding, fundOf, makeHourTwin, mark59 } from '../../lib/fcscalp/hourfix.mjs';
import { makeMakerPaper, judgeMaker, MAKER_PAPER } from '../../lib/fcscalp/makerpaper.mjs';
import { VENUE_INFO } from '../../lib/venues.mjs';
import { roundTripBps, readMeasured } from '../../lib/fcscalp/costs.mjs';
import { appendBar, appendMin, appendTrade, readOpen, writeOpen, writeState, readWarmBars, readTrades, rollDays, diskBytes, SCALP,
  appendTradeV, readOpenV, writeOpenV, readEvolve, writeEvolve, appendEvolveLog, appendMakerV, readMakerOpenV, writeMakerOpenV, readMakerRowsV } from '../../lib/fcscalp/store.mjs';

const log = (...a) => console.log(new Date().toISOString(), ...a);
const BASE = [...allCells(), ...lowVolCells(), ...hourCells()];    // grid (A/C) + crash grid K + low vol grid V (rules.mjs) + hour cycle H (hourfix.mjs)
// vg-1 (lib/fcscalp/volgate.mjs): BTC 2 h range vs its 7 day median from the 1 minute rollup, warmed from b1m files
const vgate = makeVolGate();
function warmVolGate(nowS) {
  const months = [...new Set([nowS - VOL_GATE.ref_s - VOL_GATE.win_s, nowS].map((s) => new Date(s * 1000).toISOString().slice(0, 7)))];
  for (const m of months) {
    let txt = '';
    try { txt = fs.readFileSync(path.join(SCALP, 'b1m', `${m}.jsonl`), 'utf8'); } catch { continue; }
    for (const line of txt.split('\n')) {
      if (!line) continue;
      try { const r = JSON.parse(line), b = r.c?.[VOL_GATE.coin]; if (b) vgate.push(r.t, b[1], b[2]); } catch {}
    }
  }
}
let evo = readEvolve() || { gen: 0, last_at: 0, born: [], retired: {} };
let CELLS = activeCells(evo, BASE);   // base cells not retired + evolved cells (lib/fcscalp/evolve.mjs)
const maker = makeBarMaker();
const series = makeSeries();
const paper = makePaper({ cells: CELLS });
// mk-1 (owner 2026-11-29 "수익이 적더라도 기회를 매우 자주 진입"): a post only twin of every taker paper entry per venue,
// paper only, to measure fill rate, adverse drift and net bp of the maker route (lib/fcscalp/makerpaper.mjs).
// Maker fee: venue table; Lighter is the account's Premium tier (taker 2.8bp measured, maker 0.4bp).
const makerFee = (v) => (v === 'lighter' ? 0.4 : VENUE_INFO[v]?.makerBps ?? 2);
const MK = {};
const mkOf = (v) => (MK[v] ||= { mk: makeMakerPaper({ venue: v, makerBps: makerFee(v), takerBps: takerOf(v).bps, slip: SLIP_BPS }), rows: [] });
// a maker paper error never reaches the live engine: counted, logged once an hour
let mkErrAt = 0;
function mkDo(v, f) {
  try { const r = f(mkOf(v).mk); if (Array.isArray(r)) mkRows(v, r); }
  catch (e) { counts.maker_err = (counts.maker_err || 0) + 1; if (Date.now() - mkErrAt > 3600_000) { mkErrAt = Date.now(); log(`mk-1 ${v}: ${e.message}`); } }
}
function mkRows(v, rows) {
  if (!rows.length) return;
  const m = mkOf(v);
  for (const r of rows) { appendMakerV(v, r); m.rows.push(r); }
  counts[`maker_${v}`] = (counts[`maker_${v}`] || 0) + rows.length;
}
// Venue papers (owner 2026-11-22 "잔액이 있는 모든 거래소는 언제든지 진입 ... 잔액이 없는 거래소도 계속 트랙킹"): every venue
// runs the same cells on the same HL bars at its own book and cost (2 x taker + 2 x slip). Own trades (scalp/<venue>/), own
// verdicts with the same SCALP_GATE. A cell that passes on a venue goes live on that venue once the venue is eligible:
// equity >= MIN_EQ, fresh quote, functional_ok on mainnet, not stopped, aware (Lighter, Extended). A venue without money keeps
// its paper and verdicts, so it is ready the minute it is funded.
//   lighter, extended  quotes from gaprec/tob.json (1 s, no new REST), equity from pulse_state.json (fcpulse, 15 min)
//   binance, bybit, pacifica, ondo  public bookTicker / tickers / bbo WebSocket, symbol lists from the public instrument list once a day,
//                      equity from a sidecar state call every 15 min. Their books are not in the pair reconcile, so a
//                      reconcile diff stops only that venue (lim.venue_stop -> dir_exec_<venue>.STOP). Since 2026-11-23 every
//                      scalp venue book stops only itself (an Extended diff stopped all venues and their exits on 11-22).
const STALE_MS = 5000, MIN_EQ = 5, EQ_EVERY_MS = 15 * 60_000;
const L_STALE_MS = STALE_MS;
const TOB = fp('gaprec', 'tob.json');
let lastTob = 0;
// C4 (owner 2026-11-22): round trip per venue = approved conservative value until 20 measured real trips, then the measured
// one (lib/fcscalp/costs.mjs, file written hourly by fcjournal sync-real). Pacifica has no approved value: 2 x taker + 2 x slip.
const BASE_COST = { hyperliquid: 2 * FEE_BPS + 2 * SLIP_BPS };
let HL_COST = BASE_COST.hyperliquid;
const COST_SRC = {};
const VEN_IDS = ['lighter', 'extended', 'binance', 'bybit', 'pacifica', 'ondo'];
const VEN = Object.fromEntries(VEN_IDS.map((v) => {
  const cost = BASE_COST[v] = 2 * takerOf(v).bps + 2 * SLIP_BPS;
  return [v, { v, cost, paper: makePaper({ cells: CELLS, cost }), quotes: new Map(), trades: [], verdicts: {}, live: new Set(),
    sym: {}, unsym: {}, listed: null, eq: null, eqAt: 0, eqWhy: 'not read yet', stop: v === 'binance' || v === 'bybit' || v === 'pacifica' || v === 'ondo',
    aware: v === 'lighter' || v === 'extended', feed: null }];
}));
const VL = () => VEN_IDS.map((v) => VEN[v]);
const vBook = (v, mode) => fp(v === 'lighter'
  ? (mode === 'live' ? 'dir_book_lighter.json' : 'dir_book_lighter_dry.json')
  : (mode === 'live' ? `dir_book_${v}.json` : `dir_book_${v}_dry.json`));
const L_BOOK = (mode) => vBook('lighter', mode);
const vLim = (x, base = DIR_EXEC) => ({ ...base, venue: x.v, ...(Object.keys(x.sym).length ? { sym_map: { ...x.sym } } : {}), venue_stop: true });
const fresh = (x, c) => { const q = x.quotes.get(c); return q && Date.now() - q.t <= STALE_MS ? q : null; };
// eligible to place real orders on venue x (the stepDir locks still apply on top)
function eligible(x, fun = readFunctional()) {
  if (!(x.eq >= MIN_EQ)) return { ok: false, why: x.eq == null ? `equity ${x.eqWhy}` : `equity $${x.eq} < $${MIN_EQ}` };
  if (!liveFunctionalOk(fun, x.v)) return { ok: false, why: 'not functional_ok on mainnet' };
  if (venueStopped(x.v)) return { ok: false, why: `stopped (${venueStopFile(x.v).split('/').pop()})` };
  return { ok: true, why: null };
}
const gateOf = (id) => (isEvolved(id) ? evoGate() : SCALP_GATE);
const ring = makeRing(30);
const quotes = new Map();   // coin -> {bid, ask, t}
let coins = [];
let trades = [];            // closed paper trades in the gate window
let verdicts = {};          // cell id -> judgeRegimes
let regime = 'none';         // none | slow | blocked (regimeOf the BTC guard)
let liveSet = new Set();
// bounded exploration live (lib/fcscalp/explore.mjs, owner 2026-11-21 "상한 둔 탐색 실거래"): only while no cell passes the gate
const EXPLORE_FILE = fp('scalp', 'explore.json');
let explore = readJ(EXPLORE_FILE, null) || { on: true, armed_at: Date.now(), approved_by_owner: '2026-11-21 상한 둔 탐색 실거래', caps: EXPLORE };
let exploreSet = new Set();
// fill measurement mode (explore.mjs MEASURE_PROPOSED): off unless scalp/measure.json says on (owner approval)
const MEASURE_FILE = fp('scalp', 'measure.json');
// fc-plan 04 (owner 2026-11-22 승인 7): the measurement mode runs on the explore picks even with explore.json on:false
const measureOn = () => !!readJ(MEASURE_FILE, null)?.on;
let liveKind = { kind: null, why: 'not checked' };
// real outcome learning (lib/fcscalp/reallearn.mjs): rebuilt every minute from the live ledger, each new close one line
const REAL_FILE = fp('scalp', 'reallearn.json'), REAL_LOG = fp('scalp', 'reallearn.jsonl');
let realSt = null;
let realSeen = readJ(REAL_FILE, null)?.last_event_at ?? 0;
let proof = { n_ev: 0, avg_bps: null, win_pct: null, need: EXPLORE.proof_ev, proven: false };
let famProof = { k: null, nonk: null };
let famLive = null, famLiveK = null;          // live non K closes (explore.mjs familyLive), steps the non K leverage cap
let guard = { why: null, coins: {} };
let verdictsL = {};          // Lighter verdicts, passed to evolve (its retire rule reads HL + Lighter)
let btcSide = 0;
let rgKey = null, rgKeyAt = () => null;   // rg-1 regime key now and the keyer of past entries (rules.mjs REGIME_LIB)
let minBuf = new Map();     // minute (s) -> [{coin: bar}]
let lastRing = 0;
let vgLast = null;
// sa-1 (lib/fcscalp/stopadapt.mjs, owner 2026-11-30): per cell stop multiplier k and size multiplier r from the hourly
// scripts/fcscalp/stopadapt.mjs run, plus the cluster guard computed here every minute from the live ledger
let saState = null, saCluster = {};
const saExit = (pe, cost) => kTight(applyStopK(exploreExit(pe, cost), stopK(saState, pe.cell)));   // kt-1 last: the stop k may widen
let stop = false, lastDay = null, counts = { bars: 0, trades: 0, quotes: 0, live_tries: 0 };
const S = { ws: null, up: false, lastMsg: 0, fails: 0, reconnects: 0, upAt: 0 };

// pe-1: liveCoins = the dir2 universe (the only coins a real order may use), coins = liveCoins + paper only extras
let liveCoins = new Set(['BTC']);
function readCoins() {
  const u = readState()?.universe;
  const live = Array.isArray(u) && u.length ? [...new Set(['BTC', ...u])] : ['BTC'];
  liveCoins = new Set(live);
  return paperCoins(live, PAPER_EXTRA);
}
const liveOk = (p) => !p.paper_only;
const quote = (c) => quotes.get(c) || null;

// ── warm start: today's bars when they run up to now without a gap ─────────
// yesterday + today, restart holes up to WARM.max_gap_s filled flat (bars.mjs warmRows)
function warm(nowS) {
  warmVolGate(nowS);
  log(`vol gate warm: ${vgate.size()} BTC minutes, ${JSON.stringify(vgate.state(nowS))}`);
  const rows = warmRows(readWarmBars(nowS), nowS);
  for (const r of rows) series.push(r.t, r.c);
  return rows.length;
}

// ── stream ─────────────────────────────────────────────────
function connect() {
  if (stop) return;
  let ws;
  try { ws = new WebSocket(WS_URL); } catch (e) { log(`ws: ${e.message}`); return retry(); }
  S.ws = ws;
  // a connect that neither opens nor closes (seen 2026-11-21 09:31Z, both streams stuck 6+ min) is dropped and retried
  const ct = setTimeout(() => { if (S.ws === ws && !S.up) { log('ws connect timeout, retry'); ws.onclose = null; try { ws.close(); } catch {} S.ws = null; retry(); } }, STREAM.connect_ms || 15_000);
  ws.onopen = () => {
    clearTimeout(ct);
    S.up = true; S.upAt = Date.now(); S.lastMsg = Date.now();
    for (const c of coins) { ws.send(subMsg({ type: 'bbo', coin: c })); ws.send(subMsg({ type: 'trades', coin: c })); }
    log(`ws up${S.reconnects ? ` (reconnect ${S.reconnects})` : ''}: bbo + trades ${coins.length} coins`);
  };
  ws.onmessage = (e) => {
    S.lastMsg = Date.now();
    const m = parseMsg(e.data);
    if (!m) return;
    if (m.kind === 'bbo') {
      if (S.lastMsg - S.upAt > 60_000) S.fails = 0;
      counts.quotes++;
      quotes.set(m.coin, { bid: m.bid, ask: m.ask, t: S.lastMsg });
      maker.bbo(m.coin, m.bid, m.ask);
      if (m.coin === 'BTC' && S.lastMsg - lastRing >= 1000) { ring.push(m.mid, S.lastMsg); lastRing = S.lastMsg; }
      mkDo('hyperliquid', (k) => k.onQuote(m.coin, m.bid, m.ask, Math.floor(S.lastMsg / 1000)));
      for (const tr of paper.onQuote(m.coin, m.bid, m.ask, Math.floor(S.lastMsg / 1000))) closed(tr);
    } else if (m.kind === 'trades') for (const t of m.trades) maker.trade(t);
  };
  ws.onerror = () => {};
  ws.onclose = () => { const was = S.up; S.up = false; S.ws = null; if (was) log('ws down'); retry(); };
}
function retry() {
  if (stop) return;
  S.reconnects++; S.fails++;
  setTimeout(connect, Math.min(60_000, 1000 * 2 ** Math.min(S.fails, 6)));
}
function resub(next) {
  const add = next.filter((c) => !coins.includes(c)), drop = coins.filter((c) => !next.includes(c));
  coins = next;
  if (!S.up || !S.ws) return;
  for (const c of add) { S.ws.send(subMsg({ type: 'bbo', coin: c })); S.ws.send(subMsg({ type: 'trades', coin: c })); }
  for (const c of drop) { S.ws.send(subMsg({ type: 'bbo', coin: c }, false)); S.ws.send(subMsg({ type: 'trades', coin: c }, false)); quotes.delete(c); }
  if (add.length || drop.length) log(`universe +${add.join(',') || '-'} -${drop.join(',') || '-'}`);
}

// hc-1 / hf-1 (lib/fcscalp/hourfix.mjs): HL funding from the newest live_bbo snapshot, every 5 min, also written to
// scalp/funding_hl.json for dirwatch. H cells enter on it; every HL paper time exit near the hour gets its hf-1 twin.
let FUND = null, fundAt = 0;
const fundFn = (c) => fundOf(FUND, c, Date.now());
const htwin = makeHourTwin();
// hf-1 twins on the venue papers too, on that venue's own funding and mid, rows tagged v (judged apart from HL)
const vtwin = {};
const vmidOf = (x) => (c) => { const q = x.quotes.get(c); return q ? (q.bid + q.ask) / 2 : null; };
const TWIN_FILE = path.join(SCALP, 'hourfix_twin.jsonl');
const midOf = (c) => { const q = quotes.get(c); return q ? (q.bid + q.ask) / 2 : null; };
const twinRow = (r) => { if (!r) return; try { fs.appendFileSync(TWIN_FILE, JSON.stringify(r) + '\n'); counts.hour_twin = (counts.hour_twin || 0) + 1; } catch (e) { log(`hour twin: ${e.message}`); } };
function fundTick(now) {
  if (now - fundAt < 300_000) return;
  fundAt = now;
  // the newest live_bbo line often has no HL rows: fold the last lines of today and yesterday, newest non empty per venue
  const dir = path.join(FCOPP_DIR, 'live_bbo');
  const lines = [];
  for (const d of [1, 0]) {
    const f = path.join(dir, new Date(now - d * 86400e3).toISOString().slice(0, 10) + '.jsonl');
    let txt; try { txt = fs.readFileSync(f, 'utf8'); } catch { continue; }
    lines.push(...txt.trimEnd().split('\n').slice(-12));
  }
  const x = foldFunding(lines, FUND);
  if (!FUND || (x.at ?? 0) > (FUND.at ?? 0) || JSON.stringify(x.v) !== JSON.stringify(FUND.v)) {
    FUND = x; fs.writeFileSync(path.join(SCALP, 'funding_hl.json.tmp'), JSON.stringify(x)); fs.renameSync(path.join(SCALP, 'funding_hl.json.tmp'), path.join(SCALP, 'funding_hl.json'));
  }
}
function closed(tr) {
  try { twinRow(htwin.onClose(tr, fundOf(FUND, tr.coin, tr.ts_out * 1000), midOf(tr.coin))); } catch (e) { log(`hour twin: ${e.message}`); }
  mkDo('hyperliquid', (k) => k.exitSignal(tr, quotes.get(tr.coin), Math.floor(Date.now() / 1000)));
  appendTrade(tr);
  trades.push(tr);
  counts.trades++;
}
function closedV(x, tr) {
  const row = { ...tr, venue: x.v };
  try { const r = (vtwin[x.v] ||= makeHourTwin()).onClose(tr, fundOf(FUND, tr.coin, tr.ts_out * 1000, undefined, x.v), vmidOf(x)(tr.coin)); if (r) twinRow({ ...r, v: x.v }); } catch (e) { log(`hour twin ${x.v}: ${e.message}`); }
  mkDo(x.v, (k) => k.exitSignal(tr, x.quotes.get(tr.coin), Math.floor(Date.now() / 1000)));
  appendTradeV(x.v, row);
  x.trades.push(row);
  counts[`trades_${x.v}`] = (counts[`trades_${x.v}`] || 0) + 1;
}
function onQuoteV(x, c, bid, ask, t) {
  if (!(bid > 0) || !(ask > 0)) return;
  // qg-1 (explore.mjs QUOTE_GUARD): a quote far from the fresh HL mid is dropped and the venue x coin leaves live for 24 h
  const bad = quoteBad(bid, ask, quotes.get(c), Date.now());
  if (bad) {
    (x.badQ ||= {})[c] = Date.now(); counts.quote_bad = (counts.quote_bad || 0) + 1;
    if (!x.badLog?.[c] || Date.now() - x.badLog[c] > 6 * 3600_000) { (x.badLog ||= {})[c] = Date.now(); log(`quote guard ${x.v} ${c}: ${bad} (bid ${bid} ask ${ask}), dropped, live off ${QUOTE_GUARD.hold_ms / 3600_000}h (log every 6h)`); }
    return;
  }
  x.quotes.set(c, { bid, ask, t });
  mkDo(x.v, (k) => k.onQuote(c, bid, ask, Math.floor(Date.now() / 1000)));
  for (const tr of x.paper.onQuote(c, bid, ask, Math.floor(Date.now() / 1000))) closedV(x, tr);
}
// BTC's last hour (the btc1h filter, rules.mjs signal): sign of the 10 s series over 360 bars, 0 when shorter
function btc1hSide() {
  const a = series.get('BTC');
  if (!a || a.length < 361) return 0;
  const last = a.at(-1), prev = a.at(-361);
  const px = (x) => (typeof x === 'number' ? x : x?.c);
  return px(last) && px(prev) ? Math.sign(px(last) / px(prev) - 1) : 0;
}

// ── Lighter + Extended quotes: tob.json every 1 s (no Lighter REST) ───
function pollTob() {
  const d = readJ(TOB, null);
  if (!d?.q || d.at === lastTob) return;
  lastTob = d.at;
  for (const v of ['lighter', 'extended']) {
    const x = VEN[v];
    for (const c of coins) {
      const l = d.q[c]?.[v];
      if (!l || !(l.bid > 0) || !(l.ask > 0)) continue;
      if (l.sym && l.sym !== c) { x.sym[c] = l.sym; x.unsym[l.sym] = c; }
      const was = x.quotes.get(c);
      if (was && was.t === l.ts) continue;
      onQuoteV(x, c, l.bid, l.ask, l.ts);
    }
  }
}

// ── Binance + Bybit quotes: public WebSocket, symbols from the public instrument list ───
const baseOf = (c) => (/^k[A-Z]/.test(c) ? `1000${c.slice(1)}` : c);
const CEX = {
  binance: { list: 'https://fapi.binance.com/fapi/v1/exchangeInfo', sym: (c) => `${baseOf(c)}USDC`,
    parse: (j) => (j.symbols || []).filter((s) => s.quoteAsset === 'USDC' && s.contractType === 'PERPETUAL' && s.status === 'TRADING').map((s) => s.symbol) },
  bybit: { list: 'https://api.bybit.com/v5/market/instruments-info?category=linear&limit=1000', sym: (c) => `${baseOf(c)}USDT`,
    parse: (j) => (j.result?.list || []).filter((s) => s.status === 'Trading').map((s) => s.symbol) },
  // Pacifica (owner 2026-11-22): same coin names as HL (kBONK kept), perpetuals only, bbo WebSocket per symbol
  pacifica: { list: 'https://api.pacifica.fi/api/v1/info', sym: (c) => c,
    parse: (j) => (j.data || []).filter((s) => (s.instrument_type || 'perpetual') === 'perpetual').map((s) => s.symbol) },
  // Ondo Perps (owner 2026-11-24): crypto perps only (the stock and index markets are out), "BTC-USD.P", topOfBooksPerps WebSocket
  ondo: { list: 'https://api.ondoperps.xyz/v1/markets', sym: (c) => `${c}-USD.P`,
    parse: (j) => (j.result?.perps?.tradingPairs || j.result?.tradingPairs || []).filter((p) => !p.disabled && (p.tags || []).includes('Crypto')).map((p) => p.market) },
};
const CEX_WS = { binance: (syms) => `wss://fstream.binance.com/stream?streams=${syms.map((s) => `${s.toLowerCase()}@bookTicker`).join('/')}`,
  bybit: () => 'wss://stream.bybit.com/v5/public/linear', pacifica: () => 'wss://ws.pacifica.fi/ws',
  ondo: () => 'wss://api.ondoperps.xyz/ws' };
async function loadListed(v) {
  const x = VEN[v];
  if (x.listed && Date.now() - x.listedAt < 86400e3) return;
  try {
    const r = await fetch(CEX[v].list, { signal: AbortSignal.timeout(15_000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const set = new Set(CEX[v].parse(await r.json()));
    if (!set.size) throw new Error('empty list');
    x.listed = set; x.listedAt = Date.now();
    log(`${v} instruments: ${set.size}`);
    mapCex(v);
  } catch (e) { log(`${v} instruments: ${e.message}`); }
}
function mapCex(v) {
  const x = VEN[v];
  if (!x.listed) return [];
  x.sym = {}; x.unsym = {};
  for (const c of coins) { const s = CEX[v].sym(c); if (x.listed.has(s)) { x.sym[c] = s; x.unsym[s] = c; } }
  for (const c of [...x.quotes.keys()]) if (!x.sym[c]) x.quotes.delete(c);
  return Object.values(x.sym);
}
function feedCex(v) {
  if (stop) return;
  const x = VEN[v];
  const syms = mapCex(v);
  if (!syms.length) { setTimeout(() => feedCex(v), 60_000); return; }
  const F = x.feed = { ws: null, key: syms.join(','), up: false, last: 0, fails: x.feed?.fails || 0, ping: null };
  const again = () => { if (F.ping) clearInterval(F.ping); if (stop || x.feed !== F) return; F.fails++; setTimeout(() => { if (x.feed === F) feedCex(v); }, Math.min(60_000, 1000 * 2 ** Math.min(F.fails, 6))); };
  let ws;
  try {
    ws = new WebSocket(CEX_WS[v](syms));
  } catch (e) { log(`${v} ws: ${e.message}`); return again(); }
  F.ws = ws;
  const book = {};   // bybit: symbol -> {b, a} merged over snapshot + delta
  ws.onopen = () => {
    F.up = true; F.last = Date.now();
    if (v === 'bybit') {
      for (let i = 0; i < syms.length; i += 10) ws.send(JSON.stringify({ op: 'subscribe', args: syms.slice(i, i + 10).map((s) => `tickers.${s}`) }));
      F.ping = setInterval(() => { try { ws.send(JSON.stringify({ op: 'ping' })); } catch {} }, 20_000);
    } else if (v === 'pacifica') {
      for (const s of syms) ws.send(JSON.stringify({ method: 'subscribe', params: { source: 'bbo', symbol: s } }));
      F.ping = setInterval(() => { try { ws.send(JSON.stringify({ method: 'ping' })); } catch {} }, 30_000);
    } else if (v === 'ondo') {
      ws.send(JSON.stringify({ op: 'subscribe', channel: 'topOfBooksPerps', markets: syms }));
      F.ping = setInterval(() => { try { ws.send(JSON.stringify({ op: 'ping' })); } catch {} }, 20_000);
    }
    log(`${v} ws up: ${syms.length} symbols`);
  };
  ws.onmessage = (e) => {
    F.last = Date.now();
    let m; try { m = JSON.parse(e.data); } catch { return; }
    if (v === 'ondo') {
      if (m.type !== 'update' || m.channel !== 'topOfBooksPerps') { if (m.type === 'error') log(`ondo ws error: ${JSON.stringify(m).slice(0, 160)}`); return; }
      for (const d of [].concat(m.data || [])) {
        const c = x.unsym[d.market]; const b = Number(d.bids?.[0]?.[0]), a = Number(d.asks?.[0]?.[0]);
        if (c && b > 0 && a > 0) { F.fails = 0; onQuoteV(x, c, b, a, F.last); }
      }
    } else if (v === 'pacifica') {
      const d = m.channel === 'bbo' ? m.data : null; const c = d && x.unsym[d.s];
      if (c) { F.fails = 0; onQuoteV(x, c, Number(d.b), Number(d.a), F.last); }
    } else if (v === 'binance') {
      const d = m.data; const c = d && x.unsym[d.s];
      if (c) { F.fails = 0; onQuoteV(x, c, Number(d.b), Number(d.a), F.last); }
    } else if (m.topic?.startsWith('tickers.') && m.data) {
      const d = m.data; const c = x.unsym[d.symbol];
      if (!c) return;
      const k = book[d.symbol] || (book[d.symbol] = {});
      if (d.bid1Price) k.b = Number(d.bid1Price);
      if (d.ask1Price) k.a = Number(d.ask1Price);
      F.fails = 0;
      onQuoteV(x, c, k.b, k.a, F.last);
    }
  };
  ws.onerror = () => {};
  ws.onclose = () => { if (F.up) log(`${v} ws down`); F.up = false; again(); };
}
// universe change or a silent feed: reconnect with the new symbol list
function checkCex() {
  for (const v of Object.keys(CEX)) {
    const x = VEN[v];
    if (!x.listed) { loadListed(v).then(() => { if (x.listed && !x.feed) feedCex(v); }); continue; }
    loadListed(v);
    const key = mapCex(v).join(',');
    if (!x.feed) { feedCex(v); continue; }
    const silent = x.feed.up && Date.now() - x.feed.last > 60_000;
    if (key !== x.feed.key || silent) {
      log(`${v} ws ${silent ? 'silent' : 'universe change'}, reconnect`);
      const F = x.feed; x.feed = null; F.fails = 0;
      try { F.ws?.close(); } catch {}
      feedCex(v);
    }
  }
}

// ── venue equity: pulse_state for lighter / extended / HL (sidecar state when pulse has none), sidecar state for binance / bybit / pacifica (15 min) ───
let hlEq = null;
function readEquity() {
  const b = readJ(fp('pulse_state.json'), null)?.venue?.balances || {};
  for (const v of ['lighter', 'extended']) {
    const x = VEN[v], e = b[v];
    if (e && Number.isFinite(Number(e.equity))) { x.eq = Number(e.equity); x.eqAt = Date.now(); x.eqWhy = null; x.eqSrc = 'pulse'; }
    else if (x.eqSrc !== 'sidecar') { x.eqWhy = 'not in pulse_state'; x.eqSrc = null; }
  }
  if (Number.isFinite(Number(b.hyperliquid?.equity))) { hlEq = Number(b.hyperliquid.equity); hlEqPulse = true; } else hlEqPulse = false;
}
let hlEqPulse = false, hlEqAt = 0;
let eqBusy = false;
const LEVCFG_EVERY_MS = 6 * 3600e3;
async function refreshCexEquity(force = false) {
  if (eqBusy) return;
  eqBusy = true;
  try {
    // 2026-11-22 owner "잔고읽기를 고쳐서 대상에 넣도록": fcpulse writes no balances while exec.json is dry, so Lighter and
    // Extended fall back to the same read only sidecar state call (no order, no key in logs) every 15 min.
    const side = ['lighter', 'extended'].filter((v) => VEN[v].eqSrc !== 'pulse');
    for (const v of [...Object.keys(CEX), ...side]) {
      const x = VEN[v];
      if (!force && Date.now() - x.eqAt < EQ_EVERY_MS) continue;
      const st = await sidecar({ cmd: 'state', venue: v }, { live: false });
      x.eqAt = Date.now();
      if (st?.ok && !st.result?.keys_missing) { const was = x.eq; x.eq = Number(st.result.equity) || 0; x.eqWhy = null; if (x.aware) x.eqSrc = 'sidecar'; if (was !== x.eq && (was == null || Math.abs(was - x.eq) > 1)) log(`${v} equity $${x.eq}`); }
      else { x.eqWhy = st?.result?.keys_missing ? 'keys missing' : `state: ${String(st?.error || 'failed').slice(0, 80)}`; }
    }
    // owner 2026-11-23 "거래소 레버리지 설정 확인": each venue's leverage setting per traded market, read only every 6 h,
    // so margin mode never picks past it (marginLev set_lev). A failed read keeps the last one; none = no setting cap.
    for (const v of ['lighter', 'extended', ...Object.keys(CEX)]) {
      const x = VEN[v];
      if (!x || (!force && Date.now() - (x.levAt || 0) < LEVCFG_EVERY_MS)) continue;
      const syms = [...new Set([...x.quotes.keys()].map((c) => x.sym[c] || c))];
      if (!syms.length) continue;   // no quotes yet: try again next round, not 6 h later
      x.levAt = Date.now();
      const st = await sidecar({ cmd: 'levcfg', venue: v, syms }, { live: false });
      if (st?.ok && st.result && typeof st.result === 'object') {
        x.levSet = Object.fromEntries(Object.entries(st.result).filter(([, r]) => Number(r?.lev) > 0).map(([s, r]) => [x.unsym[s] || s, Number(r.lev)]));
        const low = Object.entries(x.levSet).filter(([, l]) => l < MARGIN.lev_max).map(([c, l]) => `${c} ${l}x`);
        logOnce(`levcfg ${v} ${low.join(',')}`, `${v} leverage setting under ${MARGIN.lev_max}x: ${low.join(', ') || 'none'}`);
      } else log(`${v} levcfg: ${String(st?.error || 'failed').slice(0, 100)}`);
    }
    // 2026-11-23: HL balance had the same gap (pulse writes none while exec.json is dry), so the progress report and the
    // measurement size read HL as unknown. Same read only state call, once per EQ_EVERY_MS (15 min), only when pulse has none.
    if (!hlEqPulse && (force || Date.now() - hlEqAt >= EQ_EVERY_MS)) {
      const st = await sidecar({ cmd: 'state', venue: 'hyperliquid' }, { live: false });
      hlEqAt = Date.now();
      if (st?.ok && !st.result?.keys_missing && Number.isFinite(Number(st.result.equity))) { const was = hlEq; hlEq = Number(st.result.equity); if (was == null || Math.abs(was - hlEq) > 1) log(`hyperliquid equity $${hlEq}`); }
    }
    writeBalances();
  } catch (e) { log(`cex equity: ${e.message}`); }
  finally { eqBusy = false; }
}
// owner 2026-11-27 "잔액이 ... 566 ... 544 ... 다다르네": one balance source. The engine's real venue reads (pulse or the read
// only sidecar state) go to balances_now.json; the live page, money view, TUI and Telegram read this file, newest wins.
function writeBalances() {
  const venues = {};
  for (const x of VL()) if (x.eq != null && Number.isFinite(Number(x.eq))) venues[x.v] = { equity: Math.round(Number(x.eq) * 100) / 100, at: x.eqAt ? new Date(x.eqAt).toISOString() : null, src: x.eqSrc || 'sidecar' };
  if (hlEq != null && Number.isFinite(Number(hlEq))) venues.hyperliquid = { equity: Math.round(Number(hlEq) * 100) / 100, at: new Date(hlEqPulse ? Date.now() : hlEqAt).toISOString(), src: hlEqPulse ? 'pulse' : 'sidecar' };
  const total = Object.values(venues).reduce((a, v) => a + v.equity, 0);
  try { writeJ(fp('balances_now.json'), { at: new Date().toISOString(), total_usd: Math.round(total * 100) / 100, n: Object.keys(venues).length, venues, note: 'real venue equity incl. open position pnl, engine reads (fcscalp)' }); } catch (e) { log(`balances_now: ${e.message}`); }
}

// ── every 10 s ─────────────────────────────────────────────
async function bar() {
  const t = Math.floor(Date.now() / 1000 / BAR_S) * BAR_S - BAR_S;   // the slot that just ended
  const bars = maker.close(coins);
  if (!Object.keys(bars).length) return;
  appendBar(t, bars);
  series.push(t, bars);
  counts.bars++;
  const mt = Math.floor(t / 60) * 60;
  (minBuf.get(mt) || minBuf.set(mt, []).get(mt)).push(bars);
  for (const [k, list] of minBuf) {
    if (k >= mt) continue;
    const out = {};
    for (const c of new Set(list.flatMap((b) => Object.keys(b)))) { const r = rollup(list.map((b) => b[c])); if (r) out[c] = r; }
    if (Object.keys(out).length) appendMin(k, out);
    if (out[VOL_GATE.coin]) vgate.push(k, out[VOL_GATE.coin][1], out[VOL_GATE.coin][2]);
    minBuf.delete(k);
  }
  const nowS = Math.floor(Date.now() / 1000);
  for (const tr of paper.sweep(nowS, quote)) closed(tr);
  // stale quotes (no bbo for 30 s) = no paper entry on that coin. The crash guard does not stop paper (owner "단타데이터도
  // 계속해서 수집"): a position opened under the guard carries guard = reason, never goes live and is left out of the gate
  // (it is shown apart), so the gate still measures only what live could have traded.
  const blocked = (c) => (Date.now() - (quotes.get(c)?.t || 0) > 30_000 ? 'stale quote' : null);
  const tag = (list) => { for (const p of list) { if (isPaperOnly(p.coin, liveCoins)) p.paper_only = true; if (rgKey) p.rgk = rgKey; const g = guard.coins[p.coin] || guard.why; if (g) { p.guard = g; p.guard_kind = guard.coins[p.coin] ? 'coin' : guardKindOf(guard.why); } } return list; };
  vgLast = vgate.state(nowS);
  mark59(paper.open(), t + BAR_S, midOf);
  for (const r of htwin.tick(nowS, midOf)) twinRow(r);
  // pe-1: paper only coins stay in the paper book (their closes feed the proofs) but never reach a live route
  const opened = tag(paper.onBar({ t: t + BAR_S, series, quote, btcSide, btc1h: btc1hSide(), blocked, vg: vgLast, fund: fundFn })).filter(liveOk);
  mkDo('hyperliquid', (k) => k.sweep(nowS, quote));
  mkDo('hyperliquid', (k) => { for (const p of opened) k.post(p, quote(p.coin), nowS); });
  // venue papers: the same HL bars and signals, entries at the venue's bid / ask; no fresh venue quote = no entry
  const b1h = btc1hSide();
  const openedV = {};
  for (const x of VL()) {
    const qv = (c) => x.quotes.get(c) || null;
    for (const tr of x.paper.sweep(nowS, qv)) closedV(x, tr);
    mark59(x.paper.open(), t + BAR_S, vmidOf(x));
    if (vtwin[x.v]) for (const r of vtwin[x.v].tick(nowS, vmidOf(x))) twinRow({ ...r, v: x.v });
    const blockedV = (c) => (fresh(x, c) ? null : `stale ${x.v} quote`);
    openedV[x.v] = tag(x.paper.onBar({ t: t + BAR_S, series, quote: qv, btcSide, btc1h: b1h, blocked: blockedV, vg: vgLast, fund: fundFn })).filter(liveOk);
    mkDo(x.v, (k) => k.sweep(nowS, qv));
    mkDo(x.v, (k) => { for (const p of openedV[x.v]) k.post(p, fresh(x, p.coin), nowS); });
  }
  // regime A: no guard, A cells. Regime C: only the 168h guard, C cells, on trades tagged slow. Fast or coin guard: only
  // crash grid K cells that passed on their own K trades, and only on an entry tagged fast or coin.
  const liveOf = (list, set) => list.filter((p) => set.has(p.cell) && (isCrashCell(p.cell)
    ? !!p.guard && p.guard_kind !== 'slow'
    : regimeOf(guard, p.coin) === regime && (regime === 'none' ? !p.guard : p.guard_kind === 'slow')));
  const byZ = (a, b) => Math.abs(b.z) - Math.abs(a.z);
  // gate pass on a venue's own paper -> live on that venue, cheapest venue first
  const fun = readFunctional();
  // owner 2026-11-27 "자주 진입 ... 숏진입이 거의없다": the gate path (scalp_gate) is outside orders.json, and a gate cell live
  // on any venue used to switch the measure route off (anyLive), so a passing gate cell stopped every real entry (none
  // 11-27 02:15..13:00 KST). Gate passes and sp-1 side proven pairs now go out through the allowed measure route on the
  // venue where they were proven, at the proven leverage (provenRoute), and the explore / measure picks run as well.
  const prov = [];
  for (const x of VL()) {
    const gl = new Set(liveOf(openedV[x.v], x.live));
    for (const p of openedV[x.v] || []) {
      const vd = x.verdicts?.[p.cell];
      if (gl.has(p)) prov.push({ x, p, src: 'gate' });
      else if (!p.guard && regime === 'none' && x.liveKn?.has(p.cell)) prov.push({ x, p, src: 'kn', proof: { t: vd?.t, mean_bps: vd?.avg_bps, n: vd?.n_ev } });
      else if (!p.guard && regime === 'none' && rgKey && p.rgk === rgKey && x.liveRg?.has(p.cell)) prov.push({ x, p, src: 'rg', proof: { t: vd?.rg?.t, mean_bps: vd?.rg?.avg_bps, n: vd?.rg?.n_ev } });
      else if (!p.guard && SIDE_PROOF.on && sideProven(x.sp, p.cell, p.side)) prov.push({ x, p, src: 'sp-1', proof: x.sp.get(`${p.cell}|${p.side}`) });
      else continue;
      p.prov = prov[prov.length - 1].src;   // fp-1: the forward record of the selector itself (explore.mjs FORWARD_PROOF)
    }
  }
  for (const p of liveOf(opened, liveSet)) { p.prov = 'gate'; prov.push({ x: { v: 'hyperliquid' }, p, src: 'gate' }); }
  // vg-1 (owner 2026-11-29 A): BTC 2 h range below min_ratio of its 7 day median = no NEW live entry this bar. Paper, maker
  // paper and the prov tags above already ran, open live positions keep their exits.
  if (vgLast?.pause) {
    if (opened.length || prov.length) counts.vol_gate = (counts.vol_gate || 0) + 1;
    if (prov.length) counts.vol_gate_prov = (counts.vol_gate_prov || 0) + prov.length;
    logOnce('vg pause', `live entries paused (${VOL_GATE.version}): ${vgLast.why}`, 3 * 3600_000);
    return;
  }
  // fc-plan stage 1 item 1 (2026-11-22): a real explore order needs the pick proof (proven). Without it only the fill
  // measurement mode may send, at its fixed size and daily count, and its pnl stays out of promotion. Paper goes on.
  const lrows = readLedger('live');
  await betRoute(lrows, openedV, opened);
  await pvRoute(lrows, openedV, opened);
  await rfRoute(lrows, openedV, opened);
  // owner 2026-11-23 "단계조건으로 해서 상한을 고쳐서 적용": per venue stage ladder sets the measurement size, the route
  // and the daily loss stop (explore.mjs ladderPlan)
  const mfile = readJ(MEASURE_FILE, null), plan = measurePlan(lrows, mfile);
  famLive = familyLive(lrows); famLiveK = familyLive(lrows, undefined, true);
  for (const [v, b] of Object.entries(plan.by)) slotsOf.set(v, b.slots);
  // sp-1 proven orders go up to SIDE_PROOF.lev, so the day loss stop takes that leverage at the same share per losing order
  if (SIDE_PROOF.on && plan.margin_usd > 0) plan.day_loss_usd = Math.round(Math.max(plan.day_loss_usd, (Number(mfile?.caps?.day_loss_usd) || 2) * SIDE_PROOF.lev * plan.margin_usd / MARGIN.day_ref_usd) * 100) / 100;
  const mlad = mfile ? { ...mfile, caps: { ...(mfile.caps || {}), day_loss_usd: plan.day_loss_usd } } : mfile;
  liveKind = exploreLiveKind({ proof, measure: mlad, rows: lrows, now: Date.now(), exploreOn: !!explore.on });
  if (!liveKind.kind) { counts.explore_blocked = (counts.explore_blocked || 0) + 1; logOnce('explore proof', `explore live blocked: ${liveKind.why}`); return; }
  let sent = 0;
  if (prov.length && liveKind.kind === 'measure') sent = await provenRoute(prov, { fun, plan, mcaps: measureCaps(mfile), lrows });
  if (sent >= MULTI_PICK.max_sent || (!explore.on && !measureOn()) || !exploreSet.size) return;
  const sentCoins = new Set(prov.filter((r) => r.sent).map((r) => r.p.coin));
  const ex = opened.filter((p) => exploreSet.has(p.cell) && entryMatches(p, regimeOf(guard, p.coin)));
  // ek-1: non K picks stay on paper (pick twin below), only K picks may send a real order
  const exLive = ex.filter((p) => exploreLiveCell(p.cell));
  if (ex.length && !exLive.length) counts.ek_paper = (counts.ek_paper || 0) + 1;
  for (const p of ex) p.pick = 1;   // pick twin: the forward record of the pick rule (lib/fcscalp/explore.mjs proof)
  if (!ex.length || !exLive.length) return;
  const ltag = liveKind.kind === 'measure' ? { measure: true } : { explore: true };
  // 2026-11-22 owner "더 합리적인곳으로": Lighter first (about 2bp vs 11bp), the TRAIL exit on non K cells (explore.mjs exit)
  // owner 2026-11-23: a counter trend signal (realSideOk null) goes before a with trend one, then the larger |z|
  const b1 = btc1hSide(), wt = (p) => (realSideOk(p, b1) || kSideSize(p, b1) ? 1 : 0);
  // owner 2026-11-24: a short the regime keeps on paper (shortRegimeOk) is not the pick, a long in the same batch can be
  const rg = regimeOf(guard), exOk = exLive.filter((p) => !shortRegimeOk(p, rg) && !sentCoins.has(p.coin));
  if (!exOk.length) { counts.short_regime = (counts.short_regime || 0) + 1; return; }
  // mp-1 (explore.mjs MULTI_PICK): the first pick as before, then counter trend non K picks of the same minute, up to max_sent
  const order = multiPickOrder(exOk.sort((a, b) => wt(a) - wt(b) || Math.abs(b.z) - Math.abs(a.z)), (p) => wt(p) === 0 && !isCrashCell(p.cell));
  for (const pe of order) {
    const withTrend = realSideOk(pe, b1) || kSideSize(pe, b1);
    // owner 2026-11-22 "잔액이 있는 모든 거래소는 언제든지 진입": every eligible venue with a fresh quote, cheapest first, HL in
    // its cost place. A venue whose minimum order is above the explore size (Binance USDC $20) is skipped by dirSize, next one.
    const usd = liveKind.kind === 'measure' ? measureCaps(readJ(MEASURE_FILE, null)).usd : Math.max(MARGIN.on ? MARGIN.margin_usd : 0, exploreUsd(explore.pnl)); // margin-7: explore orders $60 and up too
    const isMeasure = liveKind.kind === 'measure';
    // measurement rotates venues (fewest measured closes first, a venue at 20 drops out) and keeps HL in for its own count
    // owner 2026-11-22 "보유금액에 따라서": measurement size per venue from that venue's own equity (explore.mjs measureUsdFor)
    const mcaps = isMeasure ? measureCaps(readJ(MEASURE_FILE, null)) : null, size = new Map(), levOf = new Map();
    const sized = (x) => {
      let sz = isMeasure ? ((plan.by[x.v]?.usd != null && plan.by[x.v]) || measureUsdFor(mcaps, x.v === 'hyperliquid' ? hlEq : x.eq, x.v === 'hyperliquid' ? 10 : CEX_MIN_USD[x.v])) : { usd, why: null };
      // owner 2026-11-23 margin mode: margin (marginUsd, $20 growing with equity) x leverage, the leverage capped again by this signal's stop distance
      if (isMeasure && MARGIN.on && plan.by[x.v]?.lev != null) {
        const b = plan.by[x.v], eqv = x.v === 'hyperliquid' ? hlEq : x.eq;
        const rb0 = routeBoostLive(lrows, x.v, pe.side), rb = rb0?.off ? null : rb0;
        const sar = riskR(saState, pe.cell, pe.side, Date.now(), saCluster);   // sa-1 size multiplier on the sb-1 stop budget
        if (rb0?.off) logOnce(`rb ${x.v} ${pe.side}`, rb0.why);   // rb-1: a passing venue x side gets the venue equity margin and the wider stop budget
        const ml = marginLev({ st: b, down: b.down, eq: eqv, total: plan.total_usd, stop_bps: saExit(pe, x.cost ?? HL_COST).sl_bps, slots: Number(mcaps?.venue_open) || 1, set_lev: x.levSet?.[pe.coin] ?? null, ...(rb ? { margin: boostMargin(rb, eqv), SB: { ...STOP_BUDGET, pct: rb.sb_pct, version: ROUTE_BOOST.version } } : { SB: { ...STOP_BUDGET, pct: Math.round(STOP_BUDGET.pct * sar.r * 1000) / 1000 } }) });
        if (!rb && sar.why) ml.why = [ml.why, sar.why].filter(Boolean).join(', ');
        if (rb) { ml.why = [ml.why, rb.why].filter(Boolean).join(', '); counts.route_boosted = (counts.route_boosted || 0) + 1; }
        // soft side gate (owner 2026-11-23 "막는것이 없도록 ... 합리적으로"): a with trend entry is not skipped, it goes in at 1x
        // (paper: with trend -41..-48bp shorts, counter trend better in 64 of 79 cells), counter trend keeps the picked leverage
        if (withTrend && ml.lev > 1) { ml.lev = 1; ml.usd = ml.margin_usd; ml.why = [ml.why, kSideSize(pe, b1) || 'with BTC 1h trend 1x'].filter(Boolean).join(', '); }
        const fl = isCrashCell(pe.cell) ? famLiveK : famLive, fcap = familyLevCap(pe.cell, famProof, fl);
        if (fcap != null && ml.lev > fcap) { ml.lev = fcap; ml.usd = ml.margin_usd * fcap; ml.why = [ml.why, `${isCrashCell(pe.cell) ? 'K' : 'non K'} live record ${fl.n} closes ${fl.avg_bps}bp, ${fcap}x`].filter(Boolean).join(', '); }
        const slc = ml.lev > 1 ? sideLevCap(lrows, x.v, pe.side) : null;
        if (slc) { ml.lev = slc.lev; ml.usd = ml.margin_usd * slc.lev; ml.why = [ml.why, slc.why].filter(Boolean).join(', '); counts.side_lev_capped = (counts.side_lev_capped || 0) + 1; }
        if (youngSet.has(pe.cell) && ml.lev > 1) { ml.lev = 1; ml.usd = ml.margin_usd; ml.why = [ml.why, `young cell 1x until ${EVOLVE_RULE.min_span_d}d`].filter(Boolean).join(', '); }
        const fs0 = familySize(pe.cell, ml, famLiveK?.n);   // ek-2: K at most 2x until 50 K closes, non K at the venue minimum
        // a blocked family (E) skips this venue; reading .ml of a block crashed the whole bar (12-15 08:41Z..)
        if (fs0.block) { logOnce(`famblock ${pe.cell}`, `drop ${pe.cell}: ${fs0.block}`); counts.family_block = (counts.family_block || 0) + 1; return false; }
        const fz = fs0.ml;
        Object.assign(ml, { lev: fz.lev, usd: fz.usd, why: fz.why });
        // op-1: a big opportunity may lift the leverage above the record caps (explore.mjs OPP_LEV)
        const op = oppScore({ cell: pe.cell, z: pe.z, many: exOk.length, rec: cellLive(lrows, pe.cell), withTrend: !!withTrend });
        const ol = oppLev({ op, mu: ml.margin_usd, total: plan.total_usd, eq: eqv, stop_bps: saExit(pe, x.cost ?? HL_COST).sl_bps, slots: Number(mcaps?.venue_open) || 1, set_lev: x.levSet?.[pe.coin] ?? null });
        if (ol && ml.margin_usd * ol.lev > ml.usd) { Object.assign(ml, { lev: ol.lev, usd: ml.margin_usd * ol.lev, why: [ml.why, ol.why].filter(Boolean).join(', ') }); counts.opp_lev = (counts.opp_lev || 0) + 1; }
        const floor = Math.ceil((x.v === 'hyperliquid' ? 10 : CEX_MIN_USD[x.v] || 0) * 1.1);
        sz = { usd: Math.max(ml.usd, floor), why: null };
        levOf.set(x.v, { lev: ml.lev, why: ml.why });
      }
      if (sz.usd == null) { logOnce(`size ${x.v}`, `measure size ${x.v}: ${sz.why}`); return false; }
      size.set(x.v, sz.usd);
      return !(CEX_MIN_USD[x.v] > sz.usd);
    };
    let cand = [...VL().filter((x) => fresh(x, pe.coin) && eligible(x, fun).ok), ...(isMeasure || exploreHlOk(pe.cell) ? [{ v: 'hyperliquid', cost: HL_COST }] : [])]
      .filter(sized)
      .filter((x) => { const h = quoteHeld(x.badQ?.[pe.coin], Date.now()); if (h) logOnce(`qheld ${x.v} ${pe.coin}`, `drop ${x.v} ${pe.coin}: quote guard hit in the last ${QUOTE_GUARD.hold_ms / 3600_000}h`); return !h; })
      .filter((x) => { if (x.v === 'hyperliquid') return true; const bp = bookPenaltyStop(bookPen(x), x.v, pe.coin); if (bp) { logOnce(`vp ${x.v} ${pe.coin}`, `drop ${bp}`); counts.book_pen = (counts.book_pen || 0) + 1; } return !bp; })
      .filter((x) => { if (x.v === 'hyperliquid') return true; const eg = entryGapStop(pe.side, x.quotes.get(pe.coin), quotes.get(pe.coin), Date.now()); if (eg) { log(`drop ${x.v} ${pe.coin}: ${eg}`); tally(`drop ${x.v} ${pe.side > 0 ? 'long' : 'short'}: entry gap`); counts.entry_gap = (counts.entry_gap || 0) + 1; } return !eg; })
      .filter((x) => { const cs = cellStop(x.v, pe.cell); if (cs) logOnce(`drop ${x.v} ${pe.cell}`, cs); return !cs; })
      .filter((x) => { const vs = venueSideStop(lrows, x.v, pe.side) || shortPoolStop(lrows, x.v, pe.side); if (vs) { logOnce(`vside ${x.v} ${pe.side}`, `drop ${vs}`); counts.vside_stop = (counts.vside_stop || 0) + 1; } return !vs; })
    ;
    cand = pointsCostOrder(cand); // points venues first when within POINTS_ROUTE.band_bps of the cheapest (owner 2026-11-30 A)
    // owner 2026-11-24 directions 2 and 4: best live record (this cell's family on that venue, else the venue) first
    const perf = isMeasure ? venuePerf(lrows, pe.cell, realSt?.venues, REAL.pair_n) : null;
    const route0 = isMeasure ? measureVenueOrder(cand, lrows.filter((r) => r.measure), MEASURE_TARGET, Object.fromEntries(Object.entries(plan.by).map(([v, b]) => [v, b.stage])), perf) : cand;
    // owner 2026-11-23: the venue with the higher picked leverage (= better real evidence) goes first, 1x venues last. On 11-23
    // an HL attempt took 62 s and failed, and Binance, Bybit, Pacifica then skipped the signal as older than LIVE_MAX_AGE_S.
    const lvOf = (x) => levOf.get(x.v)?.lev ?? 1;
    const routeLv = isMeasure ? route0.map((x, i) => ({ x, i })).sort((a, b) => lvOf(b.x) - lvOf(a.x) || a.i - b.i).map((r) => r.x) : route0;
    const route = isMeasure ? costFirstOrder(routeLv, (x) => (x.v === 'hyperliquid' ? HL_COST : x.cost)) : routeLv;   // cf-1: cheapest measured cost first
    if (isMeasure) logOnce(`route ${pe.coin} ${route.map((x) => x.v).join(',')}`, `measure route ${pe.cell} ${pe.coin} ${pe.side === 1 ? 'long' : 'short'}${withTrend ? ' (with trend 1x)' : ''}: ${route.map((x) => `${x.v}@${lvOf(x)}x${perf?.[x.v] != null ? ` ${perf[x.v]}bp` : ''}`).join(' > ')}`);
    let ok = false;
    for (const x of route) {
      // the trail start scales with this venue's round trip so a trail exit is net positive here (explore.mjs trailActFor)
      const tag = { ...ltag, usd: size.get(x.v), ...(levOf.get(x.v) ? { lev_x: MARGIN.venue_x, lev_pick: levOf.get(x.v).lev } : {}) };
      if (x.v === 'hyperliquid') { if (await tryLive(saExit(pe, HL_COST), tag)) { ok = true; break; } continue; }
      if (x.aware && effectiveMode(readDirMode(), awareOk(Date.now(), DIR_EXEC, undefined, DIR_AWARE_LV)).mode !== 'live') continue;
      if (await tryLiveV(x, saExit(pe, x.cost), tag)) { ok = true; break; }
    }
    if (ok && ++sent >= MULTI_PICK.max_sent) return;
  }
}
// sp-1 / gate proven route (owner 2026-11-27 "이익좀 자주 내자", "숏진입이 거의없다"): each proven (venue, signal) goes to its
// own venue only, through the measure order path (orders.json scalp_measure), at provenLev leverage, with the paper exit
// it was proven on. Price gates stay (quote guard, book penalty, entry gap, cell stop, aware mode); the side gates (sg-2,
// BTC 1h 1x, family and young 1x, venue x side stop) are what the proof replaces. Highest t first, one coin once, at most
// MULTI_PICK.max_sent orders a bar. Returns the number sent.
async function provenRoute(prov, { fun, plan, mcaps, lrows = [] }) {
  const seen = new Set(), now = Date.now();
  const rank = (r) => (r.proof?.t ?? 3) + Math.abs(r.p.z || 0) / 10;
  let sent = 0;
  for (const r of prov.sort((a, b) => rank(b) - rank(a))) {
    const { x, p } = r;
    if (seen.has(p.coin)) continue;
    const why = `${r.src}${r.proof ? ` t${r.proof.t} ${r.proof.mean_bps}bp n${r.proof.n}` : ''}`;
    // pr-2 (owner 2026-11-27 "바이낸스 잔고 0 ... 다른 거래소로 증명쌍 돌려"): the proving venue first; when it has no money
    // (Binance withdrawn) or its slots are full, the same signal goes to another funded venue with room, cheapest first
    const targets = provenTargets(x, p, mcaps);
    if (!targets.length) { counts.proven_noroom = (counts.proven_noroom || 0) + 1; logOnce(`pnr ${p.coin}`, `proven ${x.v} ${p.cell} ${p.coin}: no funded venue with room`); continue; }
    for (const y of targets) {
      const st = await provenSend(y, p, why, plan, mcaps, fun, now, y.v !== x.v ? x.v : null, lrows, r.src);
      if (st === 'skip') continue;
      seen.add(p.coin);
      if (st === 'sent') { r.sent = true; counts.proven_sent = (counts.proven_sent || 0) + 1; if (y.v !== x.v) counts.proven_rerouted = (counts.proven_rerouted || 0) + 1; sent++; }
      break;
    }
    if (sent >= MULTI_PICK.max_sent) break;
  }
  return sent;
}
// pr-2: the venues a proven signal may go to. The proving venue when funded and with a free slot, then every other funded
// venue with a fresh quote and a free slot, cheapest round trip first. Revert: PROVEN_REROUTE.on false.
function provenTargets(x, p, mcaps) {
  const all = [...VL(), { v: 'hyperliquid', cost: HL_COST }];
  const eqOf = (y) => (y.v === 'hyperliquid' ? hlEq : y.eq);
  const funded = (y) => Number(eqOf(y)) >= Math.max(10, CEX_MIN_USD[y.v] || 0);
  const room = (y) => { try { const bk = readJ(y.v === 'hyperliquid' ? bookFile('live') : vBook(y.v, 'live'), null) || { open: {} }; return measureRoom(allBooks('live'), bk, mcaps, slotsOf.get(y.v)); } catch { return true; } };
  const quoted = (y) => (y.v === 'hyperliquid' ? quotes.has(p.coin) : !!fresh(y, p.coin));
  const own = all.find((y) => y.v === x.v) || x;
  const out = funded(own) && room(own) ? [own] : [];
  if (!PROVEN_REROUTE.on) return out;
  const alt = pointsCostOrder(all.filter((y) => y.v !== x.v && funded(y) && quoted(y) && room(y)));
  return [...out, ...alt];
}
// fp-1: forward record of the proven selectors (entries tagged prov at their entry bar), source x venue x side
let fwdProof = new Map();
function refreshForward() {
  const rows = [];
  for (const x of VL()) for (const t of x.trades || []) if (t.prov) rows.push(t);
  for (const t of trades) if (t.prov) rows.push({ ...t, venue: 'hyperliquid' });
  const was = fwdProof; fwdProof = forwardProof(rows, Date.now() / 1000);
  for (const [k, v] of fwdProof) if (v.ok !== !!was.get(k)?.ok) log(`forward proof ${v.ok ? 'on' : 'off'}: ${k} n${v.n} ${v.mean_bps}bp t${v.t} win ${v.win_pct}% ${v.why ?? ''}`);
}
// one proven order on venue x: 'skip' (a price gate on this venue, try the next), 'sent', or 'failed' (tried, stop the coin)
async function provenSend(x, p, why, plan, mcaps, fun, now, from = null, lrows = [], src = 'gate') {
  const key = `${x.v} ${p.coin}`, hl = x.v === 'hyperliquid';
  // pg-1: venue x side losing record skips, a reroute and a losing side go small
  // cu-1: the listed sp-1 pairs pass the venue x side stop at lev 1 until their own live record loses
  const cu = cellUnlock({ rows: lrows, venue: x.v, cell: p.cell, side: p.side, src, from, now });
  if (cu?.stop) { logOnce(`cu ${key} ${p.side}`, `proven drop ${cu.stop}`); return 'skip'; }
  if (cu) { counts.cell_unlock = (counts.cell_unlock || 0) + 1; logOnce(`cuon ${key} ${p.cell}`, `proven ${cu.why}`, 3600_000); }
  const pg = cu ? { lev: cu.lev, why: cu.why } : provenGuard(lrows, x.v, p.side, from, now);
  if (pg?.skip) { logOnce(`pg ${key} ${p.side}`, `proven drop ${pg.skip}`); counts.proven_vside = (counts.proven_vside || 0) + 1; return 'skip'; }
  if (!hl && !(fresh(x, p.coin) && eligible(x, fun).ok)) return 'skip';
  if (!hl && quoteHeld(x.badQ?.[p.coin], now)) return 'skip';
  if (!hl) {
    const bp = bookPenaltyStop(bookPen(x), x.v, p.coin);
    if (bp) { logOnce(`pvp ${key}`, `proven drop ${bp}`); return 'skip'; }
    const eg = entryGapStop(p.side, x.quotes.get(p.coin), quotes.get(p.coin), now);
    if (eg) { log(`proven drop ${key}: ${eg}`); tally(`proven drop ${x.v} ${p.side > 0 ? 'long' : 'short'}: entry gap`); counts.entry_gap = (counts.entry_gap || 0) + 1; return 'skip'; }
    if (x.aware && effectiveMode(readDirMode(), awareOk(now, DIR_EXEC, undefined, DIR_AWARE_LV)).mode !== 'live') return 'skip';
  }
  if (cellStop(x.v, p.cell)) return 'skip';
  const fz0 = familySize(p.cell, { margin_usd: 0, lev: 1, usd: 0 }, famLiveK?.n);   // ek-2: E cells never go live
  if (fz0.block) { logOnce(`ek2 ${p.cell}`, `proven drop ${p.cell}: ${fz0.block}`); counts.ek2_blocked = (counts.ek2_blocked || 0) + 1; return 'failed'; }
  // fs-1 / rr-1: a negative forward record, or a reroute without the target's own passed record, stays paper
  const fs1 = cu ? null : forwardStop(fwdProof, src, x.v, p.side, from);
  if (fs1) { logOnce(`fs ${src} ${key} ${p.side}`, `proven drop ${fs1.skip}`); counts.proven_fs_stopped = (counts.proven_fs_stopped || 0) + 1; return 'skip'; }
  const b = plan.by[x.v] || {};
  p = kTight(provenExit(p, hl ? HL_COST : x.cost));   // kt-1 · ph-1: hold cells trail instead of riding to the time exit
  const rb0 = routeBoostLive(lrows, x.v, p.side, now), rb = rb0?.off ? null : rb0;
  if (rb0?.off) logOnce(`rb ${x.v} ${p.side}`, rb0.why);   // rb-1
  const ml0r = provenLev({ eq: hl ? hlEq : x.eq, total: plan.total_usd, stop_bps: p.sl_bps, slots: Number(mcaps?.venue_open) || 1, set_lev: hl ? null : x.levSet?.[p.coin] ?? null, down: b.down, ...(rb ? { margin: boostMargin(rb, hl ? hlEq : x.eq), SB: { ...STOP_BUDGET, pct: rb.sb_pct, version: ROUTE_BOOST.version } } : {}) });
  const ml0 = rb ? { ...ml0r, why: `${ml0r.why}, ${rb.why}` } : ml0r;
  if (rb) counts.route_boosted = (counts.route_boosted || 0) + 1;
  const ml1 = pg?.lev && pg.lev < ml0.lev ? { ...ml0, lev: pg.lev, usd: ml0.margin_usd * pg.lev, why: `${ml0.why}, pg-1 ${pg.lev}x: ${pg.why}` } : ml0;
  // fp-1: the proven leverage only after the selector's own forward record on the proving venue x side passed
  const fc0 = forwardCap(fwdProof, src, from || x.v, p.side);
  const fc = fc0 && rb && rb.pre_lev > fc0.lev ? { lev: rb.pre_lev, why: `${fc0.why}, ${ROUTE_BOOST.version} pre proof ${rb.pre_lev}x` } : fc0;
  const ml2 = fc && fc.lev < ml1.lev ? { ...ml1, lev: fc.lev, usd: ml1.margin_usd * fc.lev, why: `${ml1.why}, ${fc.why}` } : ml1;
  const slc = ml2.lev > 1 ? sideLevCap(lrows, x.v, p.side, now) : null;
  const ml = familySize(p.cell, slc ? { ...ml2, lev: slc.lev, usd: ml2.margin_usd * slc.lev, why: `${ml2.why}, ${slc.why}` } : ml2, famLiveK?.n).ml;   // ek-2
  if (fc) counts.proven_fp_capped = (counts.proven_fp_capped || 0) + 1;
  const floor = Math.ceil((hl ? 10 : CEX_MIN_USD[x.v] || 0) * 1.1), usd = Math.max(ml.usd, floor);
  log(`proven ${x.v}${from ? ` (from ${from})` : ''} ${p.cell} ${p.coin} ${p.side === 1 ? 'long' : 'short'} (${why}): $${ml.margin_usd} x ${ml.lev} = $${Math.round(usd)} · ${ml.why}`);
  counts.proven_tries = (counts.proven_tries || 0) + 1;
  const tag = { measure: true, proven: true, usd, lev_x: SIDE_PROOF.venue_x, lev_pick: ml.lev, ...(from ? { proven_from: from } : {}) };
  const ok = hl ? await tryLive(p, tag) : await tryLiveV(x, p, tag);
  return ok ? 'sent' : 'failed';
}
// vp-1 (explore.mjs BOOK_PENALTY): matched paper trades vs Lighter per venue x coin, recomputed every 10 min
const bookPenAt = new Map();
function bookPen(x) {
  const c = bookPenAt.get(x.v), now = Date.now();
  if (c && now - c.at < 600_000) return c.pen;
  const pen = bookPenalty(x.trades || [], VEN[BOOK_PENALTY.ref]?.trades || [], now / 1000);
  bookPenAt.set(x.v, { at: now, pen });
  return pen;
}
// the stage ladder over every funded venue (VL venues + HL), sized from the live ledger closes
function measurePlan(lrows = readLedger('live'), mfile = readJ(MEASURE_FILE, null)) {
  const venues = [...VL().map((x) => ({ v: x.v, eq: x.eq, min: CEX_MIN_USD[x.v] })), { v: 'hyperliquid', eq: hlEq, min: 10 }];
  return ladderPlan({ rows: lrows, venues, caps: measureCaps(mfile) });
}
function ladderState() {
  try {
    const p = measurePlan();
    return { day_loss_usd: p.day_loss_usd, total_usd: p.total_usd, top: p.top, ...(p.lev_top ? { lev_top: p.lev_top, margin_usd: p.margin_usd } : {}), goal: goalPath(p.total_usd, Date.now(), undefined, readJ(fp('capital.json'), null)?.flows),
      by: Object.fromEntries(Object.entries(p.by).map(([v, b]) => [v, { stage: b.stage, earned: b.earned, down: b.down, usd: b.usd, slots: b.slots, n: b.n, avg_bps: b.avg_bps, recent_bps: b.recent_bps, pnl_usd: b.pnl_usd, ...(b.lev != null ? { lev: b.lev, margin_usd: b.margin_usd, lev_why: b.lev_why } : {}) }])) };
  } catch (e) { return { error: e.message }; }
}
// known venue minimum order value (USD) above which the explore size cannot fill; checked again by dirSize from the market
const CEX_MIN_USD = { binance: 20, pacifica: 10 };   // pacifica: min_order_size $10 on every market (2026-11-22 /info)
const anyLive = () => liveSet.size > 0 || VL().some((x) => x.live.size > 0);
const onceAt = new Map();
// fc-plan item 6: the account loss guard marks open trips at the mids this process streams (HL + venue books), the
// hourly bbo file only for what it does not stream. Off until ACCOUNT_LOSS.cap_usd is set (no journal read while off).
function liveMarks() {
  const o = {}, now = Date.now();
  const add = (v, c, q) => { if (q && q.bid > 0 && q.ask > 0 && now - (q.t ?? 0) <= STALE_MS) o[`${v}|${ledgerBase(c)}`] = (q.bid + q.ask) / 2; };
  for (const [c, q] of quotes) add('hyperliquid', c, q);
  for (const x of VL()) for (const [c, q] of x.quotes) add(x.v, c, q);
  return o;
}
// owner 2026-11-24 cumulative loss stop + midpoint checks (lib/fcscalp/ddstop.mjs). Resume = scalp/ddstop.json reset_at.
const DD_FILE = fp('scalp', 'ddstop.json');
let ddLast = null, ddAt = 0;
function equityTotal() {
  // a venue read as $0 (Binance after the 11-24 withdrawal) is a real 0, not unknown; only an unread venue (null) is unknown
  const e = [...VL().map((x) => x.eq), hlEq];
  if (e.some((x) => x == null || !Number.isFinite(Number(x)) || Number(x) < 0)) return null;
  const sum = e.reduce((a, x) => a + Number(x), 0);
  return sum > 0 ? sum : null;
}
async function ddCheck(g) {
  const f = readJ(DD_FILE, null) || {};
  const s = ddState(readLedger('live'), { equity: equityTotal(), resetAt: f.reset_at });
  ddLast = { ...s, day_usd: g?.on ? g.day_usd : null, day_cap: g?.on ? g.cap : null, at: Date.now() };
  const kst = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
  const { lines, notified } = ddNotices(s, g?.on && !g.unknown ? { usd: g.day_usd, cap: g.cap, key: kst } : null, f.notified || {});
  if (lines.length) {
    writeJ(DD_FILE, { ...f, notified });
    for (const t of lines) {
      log(t.replace(/\n/g, ' | '));
      if (tgSends('brief')) { try { await sendMessage(t, { preview: false, real: true }); } catch (e) { log(`telegram failed: ${e.message}`); } }
    }
  }
  const why = ddWhy(s);
  if (why) logOnce('dd stop', why);
  return why;
}
async function ddTick(now = Date.now()) {
  if (now - ddAt < 5 * 60_000) return;
  ddAt = now;
  let g = null;
  try { g = await readAccountGuard({ live: liveMarks(), cap: accountDayCap(equityTotal()) }); } catch { /* day check skipped, cumulative still runs */ }
  await ddCheck(g);
  entryTick(g, now);
}
// owner 2026-11-24 "계속 이익": the BTC guard phase each live entry opened in, on the open and close rows (guard_at), so the
// K question (live K cooling +$5.30 n16 vs active drop -$2.76 n7, paper the other way) is settled on live rows, not guesses
function guardPhase() { return !guard.why ? 'none' : regimeOf(guard) === 'slow' ? 'slow' : /cooling/.test(guard.why) ? 'cooling' : 'active'; }
// owner 2026-11-24: why real entries are quiet + proof detection runs (state.json entry, 4h report line)
let entryLast = null;
function entryTick(g, now = Date.now()) {
  try {
    const live = readLedger('live');
    let lastRealAt = null;
    for (const r of live) if (r && r.kind === 'open' && r.mode !== 'dry' && r.at > (lastRealAt || 0)) lastRealAt = r.at;
    const since = now / 1000 - 600;
    let paper10 = 0;
    for (const b of [paper, ...VL().map((x) => x.paper)]) for (const p of b?.open?.() || []) if (p.ts_in > since) paper10++;
    const dayHit = !!(g?.on && !g.unknown && g.cap > 0 && g.day_usd <= -g.cap);
    entryLast = entryStatus({ guard: guard.why, regime, dd: ddLast, dayHit, lastRealAt, paper10, now });
  } catch (e) { log(`entry status: ${e.message}`); }
}
// ── bt-1 B bet route (lib/fcscalp/bet.mjs, owner 2026-12-05 "합리적으로 ... 송금은 하지않는다") ──
// Its own pot ($150 accounting budget, margin from whichever venue already holds the money), its own room and kill line.
// The account day guard and dd stop do not see bet rows; the global STOP file (dir mode off) and orders.json still do.
const BET_FILE = fp('scalp', 'bet.json');
let betProof = {}, betProofAt = 0, betProofBusy = false, betLast = null;
// bt-2 review state survives restarts (scalp/bet-review.json), every review is journaled (bet-review.jsonl)
const BET_REVIEW_FILE = fp('scalp', 'bet-review.json'), BET_REVIEW_LOG = fp('scalp', 'bet-review.jsonl');
let betRv = readJ(BET_REVIEW_FILE, null);
if (betRv && !/^bt-([2-9]|\d{2,})$/.test(betRv.version || '')) betRv = null;   // same review shape since bt-2: keep pauses across versions
async function betReviewTick(lrows, now) {
  const rv = betReview(lrows, betRv, now);
  if (!rv.due) return;
  betRv = rv;
  writeJ(BET_REVIEW_FILE, rv);
  try { fs.appendFileSync(BET_REVIEW_LOG, JSON.stringify(rv) + '\n'); } catch (e) { log(`bet review log: ${e.message}`); }
  const line = reviewLine(rv);
  log(`bet review: ${line}`);
  if (rv.changed && rv.notes.length && tgSends('real')) { try { await sendMessage(`[fcopp scalp] 베팅 ${line}`, { preview: false }); } catch (e) { log(`telegram failed: ${e.message}`); } }
}
async function betProofTick(now = Date.now()) {
  if (betProofBusy || now - betProofAt < 15 * 60e3) return;   // bt-2: every 15 min (sv-1 1 h), the recent bar must react to a reversal
  betProofBusy = true; betProofAt = now;
  try {
    const files = fs.readdirSync(SCALP).filter((f) => /^trades-\d{4}-\d{2}\.jsonl$/.test(f)).sort().slice(-2);
    const rows = [];
    for (const f of files) {
      const txt = await fs.promises.readFile(path.join(SCALP, f), 'utf8');
      for (const l of txt.split('\n')) {
        if (!l.includes('"cell":"scalp K ')) continue;
        try { rows.push(JSON.parse(l)); } catch { /* torn line */ }
      }
    }
    betProof = gatedProof(rows);   // bt-7: long and short K cells, forward record while proven
  } catch (e) { log(`bet proof: ${e.message}`); }
  finally { betProofBusy = false; }
}
function betStop() {
  const s = betState(readLedger('live'), allBooks('live'));
  const f = familyStop('scalp_measure');
  return s.why || f || null;
}
function betDay() {
  const books = allBooks('live'), mids = {};
  for (const x of VL()) for (const b of books) for (const o of Object.values(b?.open || {})) {
    if (!o?.bet || o.venue !== x.v) continue;
    const q = fresh(x, o.coin);
    if (q) mids[`${x.v}:${o.coin}`] = (q.bid + q.ask) / 2;
  }
  return betDayUsd(readLedger('live'), books, mids);
}
async function betRoute(lrows, openedV, opened) {
  if (!BET.on) return 0;
  const now = Date.now();
  betProofTick(now).catch(() => {});
  await betReviewTick(lrows, now);
  const st = betState(lrows, allBooks('live'), now);
  if (!betLast || now - betLast.at >= 60_000 || betLast.open_n !== st.open_n || betLast.closes !== st.closes) {
    betLast = { ...st, at: now };
    writeJ(BET_FILE, { ...betLast, short_proof: betProof, review: betRv });
  }
  if (!st.room) { if (st.why) logOnce('bet why', `bet: ${st.why}`, 3 * 3600e3); return 0; }
  const seen = new Set(), cands = [];
  for (const p of [...VL().flatMap((x) => openedV[x.v] || []), ...(opened || [])]) {
    const tier = betTier(p, betProof);
    if (!tier || seen.has(p.coin)) continue;
    if (!reviewAllows(betRv, { cell: p.cell }, now)) { logOnce(`bet rv ${p.cell}`, `bet ${p.cell}: paused by the review`, 3600e3); continue; }
    seen.add(p.coin); cands.push({ p, tier });
  }
  if (!cands.length) return 0;
  const openBets = allBooks('live').flatMap((b) => Object.values(b?.open || {})).filter((o) => o?.bet);
  let sent = 0, openN = st.open_n;
  const BB = { ...BET, lev_cap: Math.min(BET.lev_cap, betRv?.lev_cap ?? BET.lev_cap) };
  for (const { p, tier } of betOrder(cands)) {
    if (openN >= BET.max_open) break;
    if (!tierRoom(tier, openBets)) { logOnce(`bet lroom ${p.coin}`, `bet ${p.cell} ${p.coin}: long slots full (${BET.long_max_open}), kept for shorts`, 3600e3); continue; }
    const m0 = betSize(st.pot_usd, 0, tier).margin_usd;
    let done = false;
    // bt-3: venues whose leverage setting does not cut the bet first, then the cut ones (cut under min_lev never)
    const vs = betVenues(VL(), m0);
    const order = [...vs.map((x) => [x, 0]), ...vs.map((x) => [x, 1])];
    for (const [x, pass] of order) {
      if (done) break;
      if (cellStop(x.v, p.cell) || !fresh(x, p.coin)) continue;   // DROP_CELLS stay dropped for the bet too
      if (!reviewAllows(betRv, { venue: x.v }, now)) continue;
      // bt-2: the venue quote checks every other route runs (12-05 12:26 a BTC bet went to Ondo while its BTC quote
      // was held for sitting 156 bp off HL)
      if (quoteHeld(x.badQ?.[p.coin], now)) { logOnce(`bet qheld ${x.v} ${p.coin}`, `bet drop ${x.v} ${p.coin}: quote guard hit in the last ${QUOTE_GUARD.hold_ms / 3600_000}h`); continue; }
      const bp = bookPenaltyStop(bookPen(x), x.v, p.coin);
      if (bp) { logOnce(`bet vp ${x.v} ${p.coin}`, `bet drop ${bp}`); continue; }
      const eg = entryGapStop(p.side, x.quotes.get(p.coin), quotes.get(p.coin), now, tier === 'short' ? { ...ENTRY_GAP, max_bps: BET.short_gap_bps } : ENTRY_GAP);
      if (eg) { logOnce(`bet eg ${x.v} ${p.coin}`, `bet drop ${x.v} ${p.coin}: ${eg}`); continue; }
      const pe = saExit(p, x.cost ?? HL_COST);
      const lr = levRank(pe.sl_bps, tier, x.levSet?.[p.coin] ?? null, BB);
      if (lr !== pass) { if (lr === null && pass === 0) logOnce(`bet lev ${x.v} ${p.coin}`, `bet drop ${x.v} ${p.coin}: venue leverage setting ${x.levSet?.[p.coin]}x < ${BB.min_lev}x`); continue; }
      const sz = betSize(st.pot_usd, pe.sl_bps, tier, x.levSet?.[p.coin] ?? null, BB);
      if (CEX_MIN_USD[x.v] > sz.usd) continue;
      log(`bet ${tier} ${p.cell} ${p.coin} -> ${x.v}: margin $${sz.margin_usd} x ${sz.lev} = $${sz.usd}, stop ${pe.sl_bps}bp risk $${sz.risk_usd}, pot $${st.pot_usd}, exit ${BET.version} stop ${betExit(pe).sl_bps} be ${BET.exit.be_act}->${BET.exit.be_bps} trail ${betExit(pe).trail_act}`);
      counts.bet_tries = (counts.bet_tries || 0) + 1;
      if (await tryLiveV(x, betExit(pe), { bet: true, usd: sz.usd, lev_x: sz.lev, lev_pick: sz.lev })) { sent++; openN++; openBets.push({ bet: true, side: p.side, coin: p.coin }); counts.bet_sent = (counts.bet_sent || 0) + 1; done = true; break; }
    }
    if (!done) logOnce(`bet none ${p.coin}`, `bet ${p.cell} ${p.coin}: no venue took it`);
  }
  return sent;
}
// ── pv-1 proven route (lib/fcscalp/proven.mjs, owner 2026-12-07 A "너가 판단하고 데이터, 승리전략을 판단해서 포지션을 진입",
// "3번마다 포지션이 진입 또는 닫히면 자동으로 복기"). Cell x side keys locked by data, live only after the forward proof
// passes. Its own pot, day stop, kill line and side cap. The account day guard does not count its day pnl (own stop).
const PV_DIR = fp('scalp', 'proven');
const PV_PROOF = path.join(PV_DIR, 'proof.json'), PV_STATE = path.join(PV_DIR, 'state.json');
const PV_REVIEW = path.join(PV_DIR, 'review.json'), PV_REVIEW_LOG = path.join(PV_DIR, 'review.jsonl');
const PV_CLI = path.join(path.dirname(new URL(import.meta.url).pathname), 'proven.mjs');
let pvProofAt = 0, pvProofBusy = false, pvProofMem = null, pvProofMtime = 0, pvLast = null;
let pvRv = readJ(PV_REVIEW, null);
if (pvRv && pvRv.version !== PV.version) pvRv = null;
function pvProofTick(now = Date.now()) {
  if (pvProofBusy || now - pvProofAt < 15 * 60e3) return;
  pvProofBusy = true; pvProofAt = now;
  execFile(process.execPath, [PV_CLI, 'tick'], { timeout: 5 * 60e3, maxBuffer: 1 << 20 }, (err, out) => {
    pvProofBusy = false;
    if (err) log(`pv proof: ${err.message.split('\n')[0]}`); else log(`pv proof: ${String(out).trim().split('\n').pop()}`);
  });
}
function pvProofRead() {
  try { const m = fs.statSync(PV_PROOF).mtimeMs; if (m !== pvProofMtime) { pvProofMem = readJ(PV_PROOF, null); pvProofMtime = m; } } catch { /* first tick not done */ }
  return pvProofMem?.keys || {};
}
function pvStop() {
  const s = pvState(readLedger('live'), allBooks('live'));
  return s.why || familyStop('scalp_measure') || null;
}
async function pvReviewTick(lrows, now) {
  const rv = pvReview(lrows, pvRv, [], now);
  if (!rv.due) return;
  pvRv = rv;
  writeJ(PV_REVIEW, rv);
  try { fs.appendFileSync(PV_REVIEW_LOG, JSON.stringify(rv) + '\n'); } catch (e) { log(`pv review log: ${e.message}`); }
  const line = `복기 ${rv.events}건째 · 마감 ${rv.closes}건 이긴 ${rv.wins} ${rv.pnl_usd < 0 ? '−' : '+'}${Math.abs(rv.pnl_usd)} · 크기 ×${rv.size_mult}${rv.be ? ' · 본전 잠금' : ''} · ${rv.notes.length ? rv.notes.join(' · ') : '바꾼 것 없음'}`;
  log(`pv review: ${line}`);
  if (tgSends('real')) { try { await sendMessage(`[fcopp scalp] 증명 경로 ${line}`, { preview: false }); } catch (e) { log(`telegram failed: ${e.message}`); } }
}
async function pvRoute(lrows, openedV, opened) {
  if (!PV.on) return 0;
  const now = Date.now();
  pvProofTick(now);
  await pvReviewTick(lrows, now);
  const proof = pvProofRead();
  const st = pvState(lrows, allBooks('live'), now);
  if (!pvLast || now - pvLast.at >= 60_000 || pvLast.open_n !== st.open_n || pvLast.closes !== st.closes) {
    pvLast = { ...st, at: now };
    writeJ(PV_STATE, { ...pvLast, live_keys: Object.keys(proof).filter((k) => proof[k].live), review: pvRv });
  }
  if (!st.room) { if (st.why) logOnce('pv why', `pv: ${st.why}`, 3 * 3600e3); return 0; }
  const seen = new Set(), cands = [];
  for (const p of [...VL().flatMap((x) => openedV[x.v] || []), ...(opened || [])]) {
    const key = pvKey(p.cell, p.side);
    if (!(proof[key]?.live || proof[key]?.early) || seen.has(p.coin)) continue;
    if (!pvAllows(pvRv, { key, side: p.side }, now)) { logOnce(`pv rv ${key}`, `pv ${key}: paused by the review`, 3600e3); continue; }
    seen.add(p.coin); cands.push(p);
  }
  if (!cands.length) return 0;
  let sent = 0;
  const live = { ...st };
  const openPv = allBooks('live').flatMap((b) => Object.values(b?.open || {})).filter((o) => o?.pv);
  let earlyN = openPv.filter((o) => !proof[pvKey(o.vid, o.side)]?.live).length;
  for (const p of cands.sort((a, b) => (proof[pvKey(b.cell, b.side)].mean_bps - proof[pvKey(a.cell, a.side)].mean_bps))) {
    if (!sideRoom(live, p.side)) { logOnce(`pv side ${p.side}`, `pv ${p.cell} ${p.coin}: ${p.side === 1 ? 'long' : 'short'} slots full (${PV.max_side})`, 3600e3); continue; }
    const isE = !proof[pvKey(p.cell, p.side)].live;
    if (isE && earlyN >= PV.early.max_open) { logOnce('pv early room', `pv early ${p.cell} ${p.coin}: early slot full (${PV.early.max_open})`, 3600e3); continue; }
    const m0 = isE ? PV.early.usd / PV.early.lev : pvSize(st.pot_usd, 0, pvRv?.size_mult ?? 1).margin_usd;
    let done = false;
    for (const x of pvVenues(VL(), m0)) {
      if (cellStop(x.v, p.cell) || !fresh(x, p.coin)) continue;
      if (!pvAllows(pvRv, { venue: x.v }, now)) continue;
      if (quoteHeld(x.badQ?.[p.coin], now)) { logOnce(`pv qheld ${x.v} ${p.coin}`, `pv drop ${x.v} ${p.coin}: quote guard hit`); continue; }
      const bp = bookPenaltyStop(bookPen(x), x.v, p.coin);
      if (bp) { logOnce(`pv vp ${x.v} ${p.coin}`, `pv drop ${bp}`); continue; }
      const eg = entryGapStop(p.side, x.quotes.get(p.coin), quotes.get(p.coin), now, ENTRY_GAP);
      if (eg) { logOnce(`pv eg ${x.v} ${p.coin}`, `pv drop ${x.v} ${p.coin}: ${eg}`); continue; }
      const pe = saExit(p, x.cost ?? HL_COST);
      const sz = isE ? { usd: PV.early.usd, margin_usd: PV.early.usd / PV.early.lev, lev: PV.early.lev, risk_usd: Math.round(PV.early.usd * pe.sl_bps / 1e2) / 100 } : pvSize(st.pot_usd, pe.sl_bps, pvRv?.size_mult ?? 1, x.levSet?.[p.coin] ?? null);
      if (CEX_MIN_USD[x.v] > sz.usd) continue;
      const ex = pvExit(pe, pvRv, x.cost ?? HL_COST);
      log(`pv${isE ? ' early' : ''} ${p.side === 1 ? 'long' : 'short'} ${p.cell} ${p.coin} -> ${x.v}: ${sz.usd} (margin ${sz.margin_usd} x ${sz.lev}), stop ${pe.sl_bps}bp risk ${sz.risk_usd}, pot ${st.pot_usd}, size x${pvRv?.size_mult ?? 1}${pvRv?.be ? ', be lock' : ''}`);
      counts.pv_tries = (counts.pv_tries || 0) + 1;
      if (await tryLiveV(x, ex, { pv: true, usd: sz.usd, lev_x: sz.lev, lev_pick: sz.lev })) {
        sent++; live.open_n++; if (isE) earlyN++; if (p.side === 1) live.open_long++; else live.open_short++;
        counts.pv_sent = (counts.pv_sent || 0) + 1; done = true; break;
      }
    }
    if (!done) logOnce(`pv none ${p.coin}`, `pv ${p.cell} ${p.coin}: no venue took it`);
    if (live.open_n >= PV.max_open) break;
  }
  return sent;
}
// rf-1 (lib/fcscalp/regime.mjs, owner 2026-12-07 C): the fade of recent strong cells goes live only once its own forward paper
// passes (regime.json promoted, written by the proven tick). Mirrored exits, $25 at 1x, one open, own loss run / day stop.
const RF_REGIME = path.join(PV_DIR, 'regime.json'), RF_SENDS = path.join(PV_DIR, 'rf_sends.jsonl');
let rfMem = null, rfMtime = 0, rfWasPromoted = null;
function rfRead() {
  try { const m = fs.statSync(RF_REGIME).mtimeMs; if (m !== rfMtime) { rfMem = readJ(RF_REGIME, null); rfMtime = m; } } catch { /* first tick not done */ }
  return rfMem?.version === RF.version ? rfMem : null;
}
const rfSends = () => { try { return fs.readFileSync(RF_SENDS, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const rfStateNow = (lrows, now = Date.now()) => rfLiveState(lrows, rfSends(), now);
async function rfRoute(lrows, openedV, opened) {
  const rep = rfRead();
  if (!rep) return 0;
  if (rfWasPromoted !== null && rfWasPromoted !== rep.promoted && tgSends('real')) {
    try { await sendMessage(`[fcopp scalp] ${rep.promoted ? '흐름 역추종 실거래 켜짐' : '흐름 역추종 실거래 꺼짐'}: ${rfLine(rep)}`, { preview: false }); } catch (e) { log(`telegram failed: ${e.message}`); }
  }
  rfWasPromoted = rep.promoted;
  if (!rep.promoted || !rep.sel_keys?.length) return 0;
  const now = Date.now(), st = rfStateNow(lrows, now);
  if (!st.room) { if (st.why) logOnce('rf why', `rf: ${st.why}`, 3 * 3600e3); return 0; }
  const sel = new Set(rep.sel_keys), seen = new Set();
  for (const p of [...VL().flatMap((x) => openedV[x.v] || []), ...(opened || [])]) {
    if (!sel.has(pvKey(p.cell, p.side)) || seen.has(p.coin) || !(Number(p.sl_bps) > 0)) continue;
    seen.add(p.coin);
    const f = fadePos(p);
    for (const x of pvVenues(VL(), RF.live.usd / RF.live.lev)) {
      if (!fresh(x, p.coin) || CEX_MIN_USD[x.v] > RF.live.usd) continue;
      if (quoteHeld(x.badQ?.[p.coin], now)) continue;
      const bp = bookPenaltyStop(bookPen(x), x.v, p.coin);
      if (bp) continue;
      const eg = entryGapStop(f.side, x.quotes.get(p.coin), quotes.get(p.coin), now, ENTRY_GAP);
      if (eg) { logOnce(`rf eg ${x.v} ${p.coin}`, `rf drop ${x.v} ${p.coin}: ${eg}`); continue; }
      log(`rf fade ${f.side === 1 ? 'long' : 'short'} ${p.coin} (cell ${p.cell} ${p.side === 1 ? 'long' : 'short'}) -> ${x.v}: $${RF.live.usd} x${RF.live.lev}, tp ${f.tp_bps}bp stop ${f.sl_bps}bp`);
      counts.rf_tries = (counts.rf_tries || 0) + 1;
      if (await tryLiveV(x, f, { pv: true, usd: RF.live.usd, lev_x: RF.live.lev, lev_pick: RF.live.lev })) {
        appendL(RF_SENDS, { at: Date.now(), vid: f.cell, coin: p.coin, side: f.side, venue: x.v, version: RF.version });
        counts.rf_sent = (counts.rf_sent || 0) + 1;
        return 1;   // one open at a time
      }
    }
  }
  return 0;
}
async function accountStop(family, venue = null, side = 0) {
  const g = await readAccountGuard({ live: liveMarks(), cap: accountDayCap(equityTotal()) });
  if (g.why) logOnce('account guard', `account guard: ${g.why}`);
  const dd = await ddCheck(g);
  if (dd) return dd;
  // fc-plan stage 3: family allowlist (orders.json) blocks new real entries of a dropped family, exits stay
  const f = family ? familyStop(family) : null;
  if (f) logOnce(`orders ${family}`, f);
  // bt-1: the bet pot has its own kill line, so its day pnl is taken out of the account day loss before the guard decides
  if (g.hit && !g.unknown) {
    const bd = betDay() + Math.min(0, pvState(readLedger('live'), [], Date.now()).day_usd);
    if (bd < 0 && g.day_usd - bd > -g.cap) { logOnce('bet offset', `account guard: day $${g.day_usd} includes bet $${bd}, without it $${Math.round((g.day_usd - bd) * 100) / 100} > -$${g.cap}, entries go on`); return f; }
  }
  // ad-1: past the account day loss, a route with its own passing live record keeps entering (its own day stop applies)
  if (g.hit && !g.unknown && !f) {
    const rp = accountRoutePass(readLedger('live'), venue, side);
    if (rp) { logOnce(`ad ${venue} ${side}`, rp.why); return null; }
  }
  return g.why || f;
}
// drop tally (owner 2026-11-27 round 4): logOnce prints a reason once per 30 min, so log counts undercount. Every call is
// counted here per KST day in scalp/drops.json ({ day: { reason: n } }, 8 days kept), flushed at most once a minute.
const DROPS_FILE = fp('scalp', 'drops.json');
let dropsMem = null, dropsAt = 0;
function tally(key) {
  try {
    dropsMem ??= readJ(DROPS_FILE, null) || {};
    const d = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
    const o = (dropsMem[d] ||= {}); const k = dropKey(key); o[k] = (o[k] || 0) + 1;
    if (Date.now() - dropsAt > 60_000) { dropsAt = Date.now(); for (const x of Object.keys(dropsMem).sort().slice(0, -8)) delete dropsMem[x]; writeJ(DROPS_FILE, dropsMem); }
  } catch { /* a tally never blocks trading */ }
}
function logOnce(k, msg, everyMs = 30 * 60_000) { tally(msg); const a = onceAt.get(k); if (a && a.msg === msg && Date.now() - a.at < everyMs) return; onceAt.set(k, { msg, at: Date.now() }); log(msg); }
// one scalp position per coin across every book (no two venues holding the same coin)
function openElsewhere(coin, mode, self) {
  const files = [bookFile(mode), ...VEN_IDS.map((v) => vBook(v, mode))].filter((f) => f !== self);
  return files.some((f) => readJ(f, null)?.open?.[coin]);
}
const allBooks = (mode) => [readJ(bookFile(mode), null), ...VEN_IDS.map((v) => readJ(vBook(v, mode), null))];

// ── every minute ───────────────────────────────────────────
// owner 2026-11-23 "텔레그램에서 중간중간 보고 ... paper 경과는 보여주지 않아도": real only progress report every 4 h
// (venue start money from capital.json vs current equity, real closes since the last report, open real positions)
const REPORT_FILE = fp('scalp', 'report.json');
let reportBusy = false;
const STARTED_AT = Date.now(), REPORT_WAIT_MS = 3 * 60_000;
async function reportTick(now = Date.now()) {
  if (reportBusy) return;
  const st = readJ(REPORT_FILE, null);
  if (!reportDue(st, now)) return;
  reportBusy = true;
  try {
    const since = Number(st?.at) || now - REPORT.every_ms;
    const equities = Object.fromEntries([...VL().map((x) => [x.v, x.eq ?? null]), ['hyperliquid', hlEq]]);
    // 2026-11-23: the first report after a restart went out before the venues answered (every balance 0, total −100%).
    // Wait until each venue has a balance, at most REPORT_WAIT_MS after start, then unread ones show "잔고 못 읽음".
    if (Object.values(equities).some((e) => !(Number(e) > 0)) && now - STARTED_AT < REPORT_WAIT_MS) return;
    let closes = [];
    try { closes = fs.readFileSync(REAL_LOG, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((r) => r && r.at > since && r.at <= now); } catch {}
    const open = [];
    for (const b of allBooks('live')) for (const o of Object.values(b?.open || {})) open.push({ venue: o.venue || 'hyperliquid', coin: o.coin, side: o.side });
    const text = reportText({ equities, capital: readJ(fp('capital.json'), null), closes, open, since, now, ladder: ladderState(), limits: ddLast, entry: entryLast, bet: [PV.on ? pvLine(pvState(readLedger('live'), allBooks('live'), now), pvProofRead(), pvRv) : null, rfRead() ? rfLine(rfRead(), rfStateNow(readLedger('live'), now)) : null, BET.on ? [betLine(betState(readLedger("live"), allBooks("live"), now), betProof), reviewLine(betRv)].filter(Boolean).join('\n') : null].filter(Boolean).join('\n') || null });
    writeJ(REPORT_FILE, { at: now, version: REPORT.version });
    if (tgSends('brief')) { try { await sendMessage(`[fcopp scalp] ${text}`, { preview: false }); } catch (e) { log(`telegram failed: ${e.message}`); } }
    log(`report sent: ${text.split('\n')[1] || text.split('\n')[0]}`);
  } catch (e) { log(`report: ${e.message}`); }
  finally { reportBusy = false; }
}
// sw-1: STOP files reach Telegram (new, changed, every 6 h while they stay, cleared). State survives restarts.
const STOPWATCH_FILE = fp('scalp/stopwatch.json');
async function stopTick() {
  const names = [...STOP_WATCH.files, ...['hyperliquid', ...VL().map((x) => x.v)].map((v) => venueStopFile(v).split('/').pop())];
  const seen = {};
  for (const n of [...new Set(names)]) { try { seen[n] = fs.readFileSync(fp(n), 'utf8') || '(빈 파일)'; } catch { seen[n] = null; } }
  const { lines, state } = stopAlerts(seen, readJ(STOPWATCH_FILE, {}) || {});
  writeJ(STOPWATCH_FILE, state);
  for (const l of lines) {
    log(`stop watch: ${l}`);
    if (tgSends('real')) { try { await sendMessage(`[fcopp scalp] ${l}`, { preview: false, real: true }); } catch (e) { log(`telegram failed: ${e.message}`); } }
  }
}
function minute() {
  stopTick().catch((e) => log(`stop watch: ${e.message}`));
  try { applyCosts(Math.floor(Date.now() / 1000)); } catch (e) { log(`costs: ${e.message}`); }
  try { fundTick(Date.now()); } catch (e) { log(`funding: ${e.message}`); }
  reportTick().catch((e) => log(`report: ${e.message}`));
  ddTick().catch((e) => log(`dd: ${e.message}`));
  const now = Date.now(), nowS = Math.floor(now / 1000);
  resub(readCoins());
  const mids = Object.fromEntries([...quotes].map(([c, q]) => [c, (q.bid + q.ask) / 2]));
  const btcBars = readBars('hl', 'BTC');
  const btc = withForming(btcBars, now, mids.BTC, null);
  const coinBars = {};
  // pe-1: the crash guard keeps reading the live coins only, so the paper only extras do not move a live decision
  for (const c of coins) { if (!liveCoins.has(c)) continue; const b = withForming(readBars('hl', c), now, mids[c], null); if (b) coinBars[c] = b; }
  guard = crashGuard({ btcBars: btc, ring, now, lim: DIR_EXEC, coolUntil: readCool(), coinBars });
  // the longer context (owner "몇시간이든 몇일이든 계속해서 보도록"): BTC's 24 h move, hourly bars + the live mid
  btcSide = btc && btc.length > 24 ? Math.sign(btc.at(-1)[4] / btc.at(-25)[4] - 1) : 0;
  if (REGIME_LIB.on && btcBars?.length) {
    rgKeyAt = regimeKeyer(btcBars.slice(-24 * 30));
    const k = rgKeyAt(nowS);
    if (k !== rgKey) log(`rg-1 regime key ${rgKey} -> ${k}`);
    rgKey = k;
  }
  trades = trades.filter((t) => t.ts_out >= nowS - SCALP_GATE.window_d * 86400);
  for (const x of VL()) x.trades = x.trades.filter((t) => t.ts_out >= nowS - SCALP_GATE.window_d * 86400);
  const judgeAll = (list) => {
    const byCell = new Map(CELLS.map((c) => [c.id, []]));
    for (const t of list) { if (t.rgk === undefined) t.rgk = rgKeyAt(t.ts_in) ?? ''; byCell.get(t.cell)?.push(t); }
    const rg = REGIME_LIB.on && rgKey ? { key: rgKey } : null;
    return Object.fromEntries(CELLS.map((c) => [c.id, judgeRegimes(byCell.get(c.id), nowS, gateOf(c.id), c.K ? null : rg)]));
  };
  verdicts = judgeAll(trades);
  for (const x of VL()) x.verdicts = judgeAll(x.trades);
  // sp-1 (explore.mjs SIDE_PROOF): side proof per venue x cell x side on the venue's own paper book, every 10 min
  if (SIDE_PROOF.on && Date.now() - spAt >= 600e3) {
    spAt = Date.now();
    refreshForward();
    for (const x of VL()) {
      const was = x.sp; x.sp = sideProof(x.trades, Date.now() / 1000);
      for (const [k, v] of x.sp) if (v.ok && !was?.get(k)?.ok) log(`${x.v} side proof on: ${k} t${v.t} ${v.mean_bps}bp n${v.n} 24h ${v.recent_bps ?? '-'}(${v.recent_n})`);
      for (const [k, v] of was || []) if (v.ok && !x.sp.get(k)?.ok) log(`${x.v} side proof off: ${k} ${x.sp.get(k)?.why ?? 'gone'}`);
    }
  }
  verdictsL = VEN.lighter.verdicts;
  const was = regime;
  regime = regimeOf(guard);
  if (regime !== was) log(`regime ${was} -> ${regime} (${guard.why || 'no guard'})`);
  const liveIds = (v) => new Set(CELLS.filter((c) => (c.K ? v[c.id].k.live : regime === 'blocked' ? false : regime === 'slow' ? v[c.id].c.live : v[c.id].live)).map((c) => c.id));
  const nextLive = liveIds(verdicts);
  for (const id of nextLive) if (!liveSet.has(id)) log(`cell live: ${id} ${JSON.stringify(verdicts[id])}`);
  for (const id of liveSet) if (!nextLive.has(id)) log(`cell off: ${id} ${verdicts[id]?.why ?? 'retired'}`);
  liveSet = nextLive;
  for (const x of VL()) {
    const nx = liveIds(x.verdicts);
    for (const id of nx) if (!x.live.has(id)) log(`${x.v} cell live: ${id} ${JSON.stringify(x.verdicts[id])}`);
    for (const id of x.live) if (!nx.has(id)) log(`${x.v} cell off: ${id} ${x.verdicts[id]?.why ?? 'retired'}`);
    x.live = nx;
    // rg-1 / kc-1: extra live sources, no guard regime only (a cell already live on the gate stays 'gate')
    const calm = regime === 'none';
    const nRg = new Set(calm ? CELLS.filter((c) => !c.K && !nx.has(c.id) && x.verdicts[c.id]?.rg?.live).map((c) => c.id) : []);
    const nKn = new Set(calm && K_CALM.on ? CELLS.filter((c) => c.K && x.verdicts[c.id]?.live).map((c) => c.id) : []);
    for (const [name, a, b] of [['rg-1', x.liveRg, nRg], ['kc-1', x.liveKn, nKn]]) {
      for (const id of b) if (!a?.has(id)) log(`${x.v} ${name} live: ${id} ${name === 'rg-1' ? `${rgKey} ${JSON.stringify(x.verdicts[id].rg)}` : JSON.stringify({ n_ev: x.verdicts[id].n_ev, avg_bps: x.verdicts[id].avg_bps, t: x.verdicts[id].t })}`);
      for (const id of a || []) if (!b.has(id)) log(`${x.v} ${name} off: ${id}`);
    }
    x.liveRg = nRg; x.liveKn = nKn;
  }
  readEquity();
  refreshCexEquity();
  checkCex();
  exploreMinute(now);
  evolveMinute(now);
  writeOpen(paper.open());
  for (const x of VL()) writeOpenV(x.v, x.paper.open());
  for (const [v, m] of Object.entries(MK)) { writeMakerOpenV(v, m.mk.snapshot()); m.rows = m.rows.filter((r) => (r.ts_out ?? r.ts_post) >= nowS - 7 * 86400); }
  const day = new Date(now).toISOString().slice(0, 10);
  if (day !== lastDay) { const r = rollDays(nowS); if (r.gz || r.rm) log(`roll b10 gz ${r.gz} rm ${r.rm}`); lastDay = day; }
  const sortRows = (v, set) => CELLS.map((c) => ({ id: c.id, ...v[c.id], ...(isEvolved(c.id) ? { evolved: true, from: c.from, gen: c.gen } : {}) }))
    .sort((a, b) => (set.has(b.id) - set.has(a.id)) || (b.live - a.live) || (b.n_ev - a.n_ev) || ((b.avg_bps ?? -1e9) - (a.avg_bps ?? -1e9)));
  const rows = sortRows(verdicts, liveSet);
  const fun = readFunctional();
  const bestOf = (rs) => { const b = [...rs].sort((a, b) => (b.n_ev - a.n_ev) || ((b.avg_bps ?? -1e9) - (a.avg_bps ?? -1e9)))[0]; return b ? { id: b.id, n_ev: b.n_ev, avg_bps: b.avg_bps } : null; };
  const vrows = {}, venues = {};
  for (const x of VL()) {
    vrows[x.v] = sortRows(x.verdicts, x.live);
    const el = eligible(x, fun);
    venues[x.v] = { cost_bps: x.cost, equity: x.eq, equity_at: x.eqAt || null, funded: x.eq >= MIN_EQ, eligible: el.ok, why: el.why,
      functional: liveFunctionalOk(fun, x.v), stopped: venueStopped(x.v), quotes_fresh: [...x.quotes.values()].filter((q) => now - q.t <= STALE_MS).length,
      symbols: Object.keys(x.sym).length || (x.v === 'lighter' ? x.quotes.size : 0), feed: x.feed ? (x.feed.up ? 'up' : 'down') : (CEX[x.v] ? 'off' : 'tob'),
      paper_open: x.paper.open().length, trades_window: x.trades.length, live: [...x.live], live_rg: [...(x.liveRg || [])], live_kn: [...(x.liveKn || [])], best: bestOf(vrows[x.v]), explore_min_usd: CEX_MIN_USD[x.v] || null, measure_usd: measureUsdFor(measureCaps(readJ(MEASURE_FILE, null)), x.eq, CEX_MIN_USD[x.v]) };
  }
  venues.hyperliquid = { cost_bps: HL_COST, equity: hlEq, funded: hlEq >= MIN_EQ, live: [...liveSet], measure_usd: measureUsdFor(measureCaps(readJ(MEASURE_FILE, null)), hlEq, 10) };
  const rowsL = vrows.lighter, L = VEN.lighter;
  writeState({
    at: now, ws_up: S.up, ws_last_ms: now - S.lastMsg, reconnects: S.reconnects, coins, bars_in_memory: series.size(),
    counts, rss_mb: Math.round(process.memoryUsage().rss / 1048576), disk_mb: Math.round(diskBytes() / 1048576 * 10) / 10,
    guard: { why: guard.why, coins: guard.coins, hits: guard.hits }, regime, btc_side_24h: btcSide, regime_lib: { ...REGIME_LIB, key: rgKey, k_calm: K_CALM }, vol_gate: { rule: VOL_GATE, ...(vgLast || {}), minutes: vgate.size() }, maker_paper: { ...MAKER_PAPER, fee_bps: Object.fromEntries(['hyperliquid', ...VEN_IDS].map((v) => [v, makerFee(v)])), open: Object.fromEntries(Object.entries(MK).map(([v, m]) => [v, m.mk.counts()])), by_venue: Object.fromEntries(Object.entries(MK).map(([v, m]) => [v, judgeMaker(m.rows)])) }, cost_bps: HL_COST, cost_src: { ...COST_SRC },
    forward_proof: { rule: FORWARD_PROOF, stop: FORWARD_STOP, rows: [...fwdProof.values()] },
    stop_budget: STOP_BUDGET,
    stop_adapt: { version: STOP_ADAPT.version, on: saState?.on !== false, at: saState?.at ?? null, age_min: saState?.at ? Math.round((now - saState.at) / 60000) : null, cells_n: saState?.cells_n ?? 0, k_hist: saState?.k_hist ?? null, r_hist: saState?.r_hist ?? null, median_bps: saState?.median_bps ?? null, stops: saState?.stops?.d7 ?? null, cluster: saCluster },
    route_boost: { ...ROUTE_BOOST, fwd: ROUTE_BOOST_FWD, up: ROUTE_BOOST_UP },
    explore: { on: explore.on, why: explore.why || null, cells: [...exploreSet], pnl: explore.pnl || null, next_usd: exploreUsd(explore.pnl), proof, fam_proof: famProof, fam_live: famLive ?? familyLive(readLedger('live')), fam_live_k: famLiveK ?? familyLive(readLedger('live'), undefined, true), proof_gate: true, live_kind: liveKind, measure: { ...(readJ(MEASURE_FILE, null) || { on: false }), caps: measureCaps(readJ(MEASURE_FILE, null)) }, ladder: ladderState(), dd_stop: ddLast, entry: entryLast }, gate: SCALP_GATE, paper_open: paper.open().length, trades_window: trades.length, live: [...liveSet], cells: rows,
    lighter: { cost_bps: L.cost, quotes_fresh: venues.lighter.quotes_fresh, paper_open: L.paper.open().length, trades_window: L.trades.length, live: [...L.live],
      best: venues.lighter.best, cells: rowsL.slice(0, 40) },
    venues, venue_cells: Object.fromEntries(VEN_IDS.filter((v) => v !== 'lighter').map((v) => [v, vrows[v].slice(0, 20)])), min_equity: MIN_EQ,
    evolve: { gen: evo.gen, last_at: evo.last_at, active: CELLS.length, base: BASE.length, born: (evo.born || []).filter((c) => !evo.retired[c.id]).length,
      retired: Object.keys(evo.retired || {}).length, rule: EVOLVE_RULE, evo_gate_min_span_d: EVOLVE_RULE.min_span_d },
  });
}

// ── exploration: pick, cap check, state file ───────────────
function realMinute(now, rows) {
  realSt = learn(realCloses(rows), now);
  for (const e of realSt.events.filter((x) => x.at > realSeen)) {
    appendL(REAL_LOG, e);
    log(`real learn: ${e.cell} ${e.venue} ${e.reason} ${e.bps}bp -> ${e.action} (pair ${e.pair_n} ${e.pair_mean}bp, cell ${e.cell_n} ${e.cell_mean}bp)`);
  }
  const last = realSt.events.at(-1)?.at ?? realSeen;
  realSeen = Math.max(realSeen, last);
  const blocked = (o) => Object.values(o).filter((x) => x.blocked).map(({ cell, venue, until, n, mean_bps }) => ({ cell, venue, until, n, mean_bps }));
  writeJ(REAL_FILE, { version: realSt.version, at: now, rule: REAL, last_event_at: realSeen, closes: realSt.events.length,
    blocked_pairs: blocked(realSt.pairs), blocked_cells: blocked(realSt.cells), blocked_venues: blocked(realSt.venues), pairs: realSt.pairs, cells: realSt.cells, venues: realSt.venues, recent: realSt.events.slice(-30) });
}
const YOUNG_MIN_EV = 10;   // 2x EXPLORE.min_ev for an evolved cell younger than min_span_d
let youngSet = new Set();
let spAt = 0;
function exploreMinute(now) {
  const rows = readLedger('live');
  try { ({ state: saState, cluster: saCluster } = saInputs({ state: readJ(path.join(SCALP, 'stopadapt.json'), saState), cluster: clusterGuard(rows.filter((r) => r.kind === 'close'), now, STOP_ADAPT), off: stopAdaptOff(SCALP), now })); } catch (e) { log(`stop adapt read failed: ${e.message}`); }   // R09 scalp/stopadapt.off -> k 1, r 1
  try { realMinute(now, rows); } catch (e) { log(`real learn failed: ${e.message}`); }
  const pnl = explorePnl(rows, { now, since: explore.armed_at || 0 });
  const was = explore.on;
  explore = { ...exploreGate(explore, pnl), pnl, caps: EXPLORE };
  const wasProven = proof.proven;
  proof = pickProof(trades);
  const wasNonk = famProof.nonk?.proven;
  famProof = familyProof(trades);
  if (wasNonk !== undefined && famProof.nonk.proven !== wasNonk) log(`non K pick record ${famProof.nonk.proven ? 'proven, picked leverage' : 'lost, 1x'}: ${JSON.stringify(famProof.nonk)}`);
  if (proof.proven !== wasProven) log(`explore proof ${proof.proven ? 'passed' : 'lost'}: ${JSON.stringify(proof)}`);
  if (was && !explore.on) log(`explore off: ${explore.why}`);
  // an evolved cell may be explored only after min_span_d days of its own paper (more cells = more lucky streaks)
  // owner 2026-11-23 "막는것이 없도록": a younger evolved cell with YOUNG_MIN_EV paper events may enter too, but its real
  // orders stay at 1x ($20 notional, about $0.6 at the 300bp stop) until it is min_span_d days old (youngSet)
  const old = (c) => now - (c.born_at || now) >= EVOLVE_RULE.min_span_d * 86400e3;
  // ek-4 (owner 2026-12-15 "실거래 전략들을 매우 더 많이 다양하게"): a family ek-2 blocks from live (E) no longer takes a
  // live pick slot; 4 of the 8 slots were E cells that could never send, so the slots go to the next V/K/other cells
  const liveBlocked = (id) => familySize(id, { lev: 1, usd: 0, margin_usd: 0 }, 0).block;
  const pool = CELLS.filter((c) => !liveBlocked(c.id) && (!isEvolved(c.id) || old(c) || (verdicts[c.id]?.n_ev ?? 0) >= YOUNG_MIN_EV));
  youngSet = new Set(pool.filter((c) => isEvolved(c.id) && !old(c)).map((c) => c.id));
  const picks = (explore.on || measureOn()) ? pickExplore(pool, verdicts, regime, EXPLORE, realSt, now) : [];
  const next = new Set(picks.map((r) => r.id));
  for (const id of next) if (!exploreSet.has(id)) log(`explore cell: ${id} ${JSON.stringify(picks.find((r) => r.id === id))}`);
  for (const id of exploreSet) if (!next.has(id)) log(`explore cell off: ${id}`);
  exploreSet = next;
  writeJ(EXPLORE_FILE, { ...explore, next_usd: exploreUsd(pnl), proof, regime, picks, at: now });
}

// ── evolve: rewrite the active cells every EVOLVE_RULE.every_h ─
function evolveMinute(now) {
  if (!evolveDue(evo, now)) return;
  const lift = readJ(fp('scalp', 'bigmove', 'state.json'), null)?.lift_top || [];
  const keep = new Set([...liveSet, ...exploreSet, ...paper.open().map((p) => p.cell), ...VL().flatMap((x) => [...x.live, ...x.paper.open().map((p) => p.cell)])]);
  const seenLab = new Set([...(evo.born || []).map((c) => c.from), ...(evo.lab_seen || [])]);
  const lab = labCandidates(readLabRows()).filter((x) => !seenLab.has(`lab ${x.id}`));
  const r = evolveStep({ state: evo, verdicts, verdictsL, lift, lab, keep, now, base: BASE });
  // a lab row is done once it was born or skipped; a row cut by the max_new room waits for the next step
  const done = new Set([...r.born.map((c) => c.from), ...r.skipped.map((x) => x.row)].filter((x) => String(x).startsWith('lab ')));
  r.state.lab_seen = [...new Set([...(evo.lab_seen || []), ...done])];
  evo = r.state;
  writeEvolve(evo);
  const at = new Date(now).toISOString();
  for (const c of r.born) appendEvolveLog({ at, gen: evo.gen, kind: 'born', id: c.id, from: c.from });
  for (const x of r.retired) appendEvolveLog({ at, gen: evo.gen, kind: 'retired', id: x.id, why: x.why });
  for (const x of r.skipped) appendEvolveLog({ at, gen: evo.gen, kind: 'skipped', row: x.row, why: x.why });
  CELLS = activeCells(evo, BASE);
  paper.setCells(CELLS); for (const x of VL()) x.paper.setCells(CELLS);
  log(`evolve gen ${evo.gen}: +${r.born.length} -${r.retired.length} skipped ${r.skipped.length}, active ${CELLS.length}${r.born.length ? ` (${r.born.map((c) => c.id.replace(/^scalp E /, '')).join(', ')})` : ''}`);
}

// ── live handoff ───────────────────────────────────────────
// owner 2026-11-23 "막는것이 없도록": exec.lock is held for a few seconds by the watch loop, dirwatch or pulse. A signal
// that found it busy used to be dropped ("not chased", 11 K entries on 11-23 morning). Now it waits up to LOCK_WAIT_MS.
const LOCK_WAIT_MS = 8000;
async function lockWait(name, ms = LOCK_WAIT_MS) {
  const end = Date.now() + ms;
  for (;;) {
    const r = lock(name);
    if (r || Date.now() >= end) return r;
    await new Promise((ok) => setTimeout(ok, 150));
  }
}
async function tryLive(p, { explore: isExp = false, measure: isM = false, usd: sizeUsd = null, lev_x: levX = 1, lev_pick: levPick = null, proven: isP = false } = {}) {
  const isEx = isExp || isM;   // both use the capped explore slot and bypass the gate path guard
  if (p.paper_only || isPaperOnly(p.coin, liveCoins)) { counts.paper_only_block = (counts.paper_only_block || 0) + 1; logOnce(`pe-1 ${p.coin}`, `pe-1: ${p.coin} is paper only, no real order`); return false; }
  counts.live_tries++;
  const cs = cellStop('hyperliquid', p.cell);
  if (cs) { logOnce(`drop hyperliquid ${p.cell}`, cs); return false; }
  const rb = realBlocked(realSt, p.cell, 'hyperliquid', Date.now());
  // owner 2026-11-23 "막힌곳을 모두 다 뚫어라": the measurement mode measures fills, its pnl never feeds reallearn,
  // so a reallearn rest (venue or cell) and the BTC 1h short gate do not stop it. Explore and gate paths keep both.
  if (rb && !isM) { logOnce(`rb hyperliquid ${p.cell}`, `live ${p.cell} ${p.coin} hyperliquid skipped: ${rb}`); return false; }
  const sg = realSideOk(p, btc1hSide());
  if (sg && !isEx) { counts.short_gate = (counts.short_gate || 0) + 1; logOnce(`sg hyperliquid ${p.cell}`, `live ${p.cell} ${p.coin} hyperliquid skipped: ${sg}`); return false; }
  const sr = shortRegimeOk(p, regimeOf(guard));
  if (sr && !isP) { counts.short_regime = (counts.short_regime || 0) + 1; logOnce(`sr hyperliquid ${p.cell}`, `live ${p.cell} ${p.coin} hyperliquid skipped: ${sr}`); return false; }
  const m = readDirMode();
  if (m.mode === 'off') { logOnce('off hyperliquid', `live ${p.cell} ${p.coin} hyperliquid skipped: dir exec off${m.stopped ? ' (STOP file)' : ''}${m.refused ? ` (${m.refused})` : ''}`); return; }
  const { mode } = effectiveMode(m);
  const file = bookFile(mode);
  const release = await lockWait('exec.lock');
  if (!release) { log(`live ${p.cell} ${p.coin}: exec.lock busy ${LOCK_WAIT_MS / 1000}s, not chased`); return; }
  try {
    const book = loadDirBook(file);
    // gate path: one scalp position at a time. Exploration: up to EXPLORE.max_open explore positions, no gate position open
    const sc = Object.values(book.open).filter((x) => x.fam === 'scalp');
    const room1 = isM ? measureRoom(allBooks(mode), book, measureCaps(readJ(MEASURE_FILE, null)), slotsOf.get('hyperliquid')) : isEx ? exploreRoom(allBooks(mode)) : !sc.length;
    if (!room1) { if (isEx) logOnce('room hyperliquid', `live ${p.cell} ${p.coin} hyperliquid skipped: ${isM ? 'measure room full on this venue' : 'explore room full (max_open)'}`); return; }
    if (book.open[p.coin] || openElsewhere(p.coin, mode, file)) { logOnce(`held hyperliquid ${p.coin}`, `live ${p.cell} ${p.coin} hyperliquid skipped: coin already open in a book`); return; }
    const q = quotes.get(p.coin);
    if (!q) { logOnce(`noq hyperliquid ${p.coin}`, `live ${p.cell} ${p.coin} hyperliquid skipped: no quote`); return; }
    const mid = (q.bid + q.ask) / 2;
    // levels from the live mid with the paper position's own bp distances
    const tp = p.tp_bps == null ? undefined : mid * (1 + p.side * p.tp_bps / 1e4), sl = mid * (1 - p.side * p.sl_bps / 1e4);
    const fam = { id: 'scalp', coins: [p.coin], on: true, sides: { 1: { on: true }, '-1': { on: true } },
      signals: { [p.coin]: { side: p.side, ts_in: p.ts_in, src: 'scalp', vid: p.cell, stop: sl, tp, ...(p.trail_act > 0 ? { trail_act: p.trail_act, trail_give: p.trail_give, ...(p.trail_frac > 0 ? { trail_frac: p.trail_frac } : {}) } : {}), ...(p.be_act > 0 ? { be_act: p.be_act, be_bps: p.be_bps } : {}), hold_h: (p.exit_at - p.ts_in) / 3600, max_age_s: LIVE_MAX_AGE_S, guard_at: guardPhase(), ...(isM ? { measure: true, ...(levPick > 0 ? { lev_pick: levPick } : {}) } : isEx ? { explore: true } : {}) } } };
    const now = Date.now();
    const ev = await stepDir({ book, mode, fam, call: sidecar, ...(isEx ? { lim: exploreLim(DIR_EXEC, EXPLORE, isM ? (sizeUsd ?? measureCaps(readJ(MEASURE_FILE, null)).usd) : exploreUsd(explore.pnl), isM ? levX : 1) } : {}), getMids: async () => ({ [p.coin]: mid }), now, functional: readFunctional(),
      pairBook: readJ(fp('exec_book.json'), null), // exploration picked the cell on the regime the entry carries, so the guard does not block it (owner approved, capped)
      noEntry: isEx || isCrashCell(p.cell) || regimeOf(guard) === 'slow' ? null : guard.why, coinBlock: isEx || isCrashCell(p.cell) ? null : guard.coins,
      accountStop: mode === 'live' ? await accountStop(isM ? 'scalp_measure' : isEx ? 'scalp_explore' : 'scalp_gate', 'hyperliquid', p.side) : null });
    writeJ(file, book);
    for (const f of ev.fills || []) appendL(ledgerFile(mode), f);
    const { fills, ...rest } = ev;
    appendL(fp('dir_exec.jsonl'), { at: now, kind: 'watch', src: isM ? 'scalp_measure' : isEx ? 'scalp_explore' : 'scalp', mode, set_mode: m.mode, cell: p.cell, ...rest });
    log(`${isEx ? 'explore' : 'live'} ${p.cell} ${p.coin} ${p.side === 1 ? 'long' : 'short'}: ${JSON.stringify({ opened: ev.opened, skipped: ev.skipped, errors: ev.errors })}`);
    const text = dirText(ev);
    const cls = mode === 'live' ? 'real' : 'paper';
    if (text && (ev.opened.length || ev.errors.length) && tgSends(cls, { live: mode === 'live' })) {
      try { await sendMessage(alertBody(text, cls), { preview: false, real: cls === 'real' }); } catch (e) { log(`telegram failed: ${e.message}`); }
    }
    return mode === 'live' && ev.opened.length > 0;
  } catch (e) { log(`live ${p.cell} ${p.coin}: ${e.message}`); }
  finally { release(); }
}

// ── venue live: a cell that passed on venue x goes live on x (gate path: one scalp position per venue book) ─
async function tryLiveV(x, p, { explore: isExp = false, measure: isM = false, bet: isB0 = false, pv: isPv = false, usd: sizeUsd = null, lev_x: levX = 1, lev_pick: levPick = null, proven: isP = false } = {}) {
  const isEx = isExp || isM;
  const isB = isB0 || isPv;   // pv rides the bet plumbing (own pot, no account guard, data decides the side)
  if (p.paper_only || isPaperOnly(p.coin, liveCoins)) { counts.paper_only_block = (counts.paper_only_block || 0) + 1; logOnce(`pe-1 ${p.coin}`, `pe-1: ${p.coin} is paper only, no real order`); return false; }
  counts[`live_tries_${x.v}`] = (counts[`live_tries_${x.v}`] || 0) + 1;
  const cs = cellStop(x.v, p.cell);
  if (cs) { logOnce(`drop ${x.v} ${p.cell}`, cs); return false; }
  const rb = realBlocked(realSt, p.cell, x.v, Date.now());
  // owner 2026-11-23 "막힌곳을 모두 다 뚫어라": the measurement mode measures fills, its pnl never feeds reallearn,
  // so a reallearn rest (venue or cell) and the BTC 1h short gate do not stop it. Explore and gate paths keep both.
  if (rb && !isM && !isB) { logOnce(`rb ${x.v} ${p.cell}`, `${x.v} live ${p.cell} ${p.coin} skipped: ${rb}`); return false; }
  const sg = realSideOk(p, btc1hSide());
  if (sg && !isEx && !isB) { counts.short_gate = (counts.short_gate || 0) + 1; logOnce(`sg ${x.v} ${p.cell}`, `${x.v} live ${p.cell} ${p.coin} skipped: ${sg}`); return false; }
  const sr = shortRegimeOk(p, regimeOf(guard));
  if (sr && !isP && !isB) { counts.short_regime = (counts.short_regime || 0) + 1; logOnce(`sr ${x.v} ${p.cell}`, `${x.v} live ${p.cell} ${p.coin} skipped: ${sr}`); return false; }
  const m = readDirMode();
  if (m.mode === 'off') { logOnce(`off ${x.v}`, `live ${p.cell} ${p.coin} ${x.v} skipped: dir exec off${m.stopped ? ' (STOP file)' : ''}${m.refused ? ` (${m.refused})` : ''}`); return false; }
  // Lighter / Extended books are in the pair scan and pulse reconcile: live only once both count them (aware lv)
  const { mode, held } = x.aware ? effectiveMode(m, awareOk(Date.now(), DIR_EXEC, undefined, DIR_AWARE_LV)) : effectiveMode(m);
  if (held) logOnce(`${x.v} held`, `${x.v} live held as dry: ${held}`);
  if (mode === 'live' && !eligible(x).ok) { logOnce(`inelig ${x.v}`, `live ${p.cell} ${p.coin} ${x.v} skipped: not eligible (${eligible(x).why || 'no reason'})`); return false; }
  const file = vBook(x.v, mode);
  const release = await lockWait('exec.lock');
  if (!release) { log(`${x.v} live ${p.cell} ${p.coin}: exec.lock busy ${LOCK_WAIT_MS / 1000}s, not chased`); return false; }
  try {
    const book = loadDirBook(file);
    const room = isPv ? pvState([], allBooks(mode)).open_n < PV.max_open : isB ? betState([], allBooks(mode)).open_n < BET.max_open : isM ? measureRoom(allBooks(mode), book, measureCaps(readJ(MEASURE_FILE, null)), slotsOf.get(x.v)) : isEx ? exploreRoom(allBooks(mode)) : !Object.values(book.open).some((o) => o.fam === 'scalp');
    if (!room) { if (isB) logOnce('room bet', `bet ${p.cell} ${p.coin} skipped: bet room full (${BET.max_open})`); if (isEx) logOnce(`room ${x.v}`, `${x.v} live ${p.cell} ${p.coin} skipped: ${isM ? 'measure room full on this venue' : 'explore room full (max_open)'}`); return false; }
    if (book.open[p.coin] || openElsewhere(p.coin, mode, file)) { logOnce(`held ${x.v} ${p.coin}`, `live ${p.cell} ${p.coin} ${x.v} skipped: coin already open in a book`); return false; }
    const q = fresh(x, p.coin);
    if (!q) { logOnce(`noq ${x.v} ${p.coin}`, `live ${p.cell} ${p.coin} ${x.v} skipped: no fresh quote`); return false; }
    const mid = (q.bid + q.ask) / 2;
    const tp = p.tp_bps == null ? undefined : mid * (1 + p.side * p.tp_bps / 1e4), sl = mid * (1 - p.side * p.sl_bps / 1e4);
    const fam = { id: 'scalp', coins: [p.coin], on: true, sides: { 1: { on: true }, '-1': { on: true } },
      signals: { [p.coin]: { side: p.side, ts_in: p.ts_in, src: 'scalp', vid: p.cell, stop: sl, tp, ...(p.trail_act > 0 ? { trail_act: p.trail_act, trail_give: p.trail_give, ...(p.trail_frac > 0 ? { trail_frac: p.trail_frac } : {}) } : {}), ...(p.be_act > 0 ? { be_act: p.be_act, be_bps: p.be_bps } : {}), hold_h: (p.exit_at - p.ts_in) / 3600, max_age_s: LIVE_MAX_AGE_S, guard_at: guardPhase(), ...(isPv ? { pv: true, ...(levPick > 0 ? { lev_pick: levPick } : {}) } : isB ? { bet: true, ...(levPick > 0 ? { lev_pick: levPick } : {}) } : isM ? { measure: true, ...(levPick > 0 ? { lev_pick: levPick } : {}) } : isEx ? { explore: true } : {}) } } };
    const now = Date.now();
    const lim = vLim(x, isB ? { ...exploreLim(DIR_EXEC, EXPLORE, sizeUsd, levX), max_day_loss_pct: 0 } : isEx ? exploreLim(DIR_EXEC, EXPLORE, isM ? (sizeUsd ?? measureCaps(readJ(MEASURE_FILE, null)).usd) : exploreUsd(explore.pnl), isM ? levX : 1) : DIR_EXEC);
    const ev = await stepDir({ book, mode, fam, call: sidecar, lim, getMids: async () => ({ [p.coin]: mid }), now, functional: readFunctional(),
      pairBook: readJ(fp('exec_book.json'), null), noEntry: isB || isEx || isCrashCell(p.cell) || regimeOf(guard) === 'slow' ? null : guard.why, coinBlock: isB || isEx || isCrashCell(p.cell) ? null : guard.coins,
      accountStop: mode === 'live' ? isPv ? pvStop() : isB ? betStop() : await accountStop(isM ? 'scalp_measure' : isEx ? 'scalp_explore' : 'scalp_gate', x.v, p.side) : null });
    writeJ(file, book);
    for (const f of ev.fills || []) appendL(ledgerFile(mode), f);
    const { fills, ...rest } = ev;
    appendL(fp('dir_exec.jsonl'), { at: now, kind: 'watch', src: isPv ? `scalp_pv_${x.v}` : isB ? `scalp_bet_${x.v}` : isM ? `scalp_measure_${x.v}` : isEx ? `scalp_explore_${x.v}` : `scalp_${x.v}`, venue: x.v, mode, set_mode: m.mode, cell: p.cell, ...rest });
    for (const k of ev.skipped || []) tally(`${x.v} ${p.side === 1 ? 'long' : 'short'} order skipped: ${k.why}`);
    if (ev.trig) { log(`${x.v} trigger: ${JSON.stringify(ev.trig)}`); appendL(fp('dir_trig.jsonl'), { at: now, venue: x.v, ...ev.trig }); }
    log(`${x.v} ${isPv ? 'pv' : isB ? 'bet' : isEx ? 'explore' : 'live'} ${p.cell} ${p.coin} ${p.side === 1 ? 'long' : 'short'}: ${JSON.stringify({ opened: ev.opened, skipped: ev.skipped, errors: ev.errors })}`);
    await notify(ev, mode, `${VNAME[x.v]}${isPv ? ' 증명' : isB ? ' 베팅' : isEx ? ' 탐색' : ''}`);
    return mode === 'live' && ev.opened.length > 0;
  } catch (e) { log(`${x.v} live ${p.cell} ${p.coin}: ${e.message}`); return false; }
  finally { release(); }
}
const VNAME = { lighter: 'Lighter', extended: 'Extended', binance: 'Binance', bybit: 'Bybit', pacifica: 'Pacifica', ondo: 'Ondo' };
async function notify(ev, mode, what) {
  const text = dirText(ev);
  const cls = mode === 'live' ? 'real' : 'paper';
  if (text && (ev.opened.length || ev.closed.length || ev.errors.length) && tgSends(cls, { live: mode === 'live' })) {
    try { await sendMessage(alertBody(text, cls), { preview: false, real: cls === 'real' }); } catch (e) { log(`telegram failed: ${e.message}`); }
  }
}
// the venue books' protective exits (tp, stop, exit_at, DIR_EXEC trail): dirwatch only watches the HL book
let watchBusy = false;
const goneAt = {};
async function watchV() {
  if (watchBusy) return;
  // owner 2026-11-23 "막힌곳을 모두 다 뚫어라": a STOP (mode off) blocks new entries only. The exits keep running, or a book
  // holds positions past exit_at for hours (11-22 16:58 an Extended reconcile STOP left Pacifica NEAR, AAVE open 5 h).
  const m = readDirMode();
  watchBusy = true;
  try { for (const x of VL()) await watchOne(x, m); }
  finally { watchBusy = false; }
}
async function watchOne(x, m) {
  // whichever book of this venue holds a position, live first. A live book is watched even while dir mode is dry
  // (fc-plan 04: exits and the gone check must keep protecting positions opened before the switch to dry)
  const mode = ['live', 'dry'].find((md) => Object.keys(readJ(vBook(x.v, md), null)?.open || {}).length);
  if (!mode) return;
  const file = vBook(x.v, mode);
  const release = lock('exec.lock');
  if (!release) return;
  try {
    const book = loadDirBook(file);
    const now = Date.now();
    const midsOf = (cs) => Object.fromEntries(cs.map((c) => [c, fresh(x, c)]).filter(([, q]) => q).map(([c, q]) => [c, (q.bid + q.ask) / 2]));
    // every gone_every_ms: a live position the venue closed itself (liquidation, ADL, by hand) is closed in the book
    let gone = null;
    if (mode === 'live' && now - (goneAt[x.v] || 0) >= DIR_EXEC.gone_every_ms) {
      goneAt[x.v] = now;
      gone = await checkGone({ book, call: sidecar, lim: vLim(x), now, mode, mids: midsOf(Object.keys(book.open)) });
      if (gone.closed.length) writeJ(file, book);
    }
    const ev = await stepDir({ book, mode, fam: null, call: sidecar, lim: vLim(x), now, functional: readFunctional(), watchOnly: true,
      getMids: async (cs) => midsOf(cs) });
    if (gone) { ev.closed.unshift(...gone.closed); ev.fills = [...gone.fills, ...(ev.fills || [])]; ev.skipped.push(...gone.skipped); if (gone.errors.length) log(`${x.v} gone check: ${gone.errors.map((e) => e.error).join('; ')}`); }
    writeJ(file, book);
    // a close that could not run (no fresh mid, ...) is logged once per venue and reason, not silently retried forever
    for (const k of ev.skipped || []) logOnce(`watch ${x.v} ${k.coin} ${k.why}`, `${x.v} watch skipped ${k.coin}: ${k.why}`);
    if (ev.trig) { log(`${x.v} trigger: ${JSON.stringify(ev.trig)}`); appendL(fp('dir_trig.jsonl'), { at: now, venue: x.v, ...ev.trig }); }
    if (!ev.fills?.length && !ev.errors.length) return;
    for (const f of ev.fills || []) appendL(ledgerFile(mode), f);
    const { fills, ...rest } = ev;
    appendL(fp('dir_exec.jsonl'), { at: now, kind: 'watch', src: `scalp_${x.v}_watch`, venue: x.v, mode, ...rest });
    log(`${x.v} watch: ${JSON.stringify({ closed: ev.closed, errors: ev.errors })}`);
    await notify(ev, mode, VNAME[x.v]);
  } catch (e) { log(`${x.v} watch: ${e.message}`); }
  finally { release(); }
}

// C4: (re)read the cost table; a venue whose round trip changed charges the new cost on paper closes from now on and its
// gate window is re-costed (readTrades recomputes bps from gross_bps). Returns the changed venues.
let costAt = 0;
function applyCosts(nowS, { force = false } = {}) {
  if (!force && Date.now() - costAt < 3_600_000) return [];
  costAt = Date.now();
  const m = readMeasured();
  const changed = [];
  for (const x of [{ v: 'hyperliquid' }, ...VL()]) {
    const r = roundTripBps(x.v, m) || { bps: BASE_COST[x.v], src: '2 x taker + 2 x slip (승인값 없음)' };
    const bps = Math.round(r.bps * 100) / 100;
    COST_SRC[x.v] = r.src;
    if (x.v === 'hyperliquid') {
      if (bps === HL_COST && !force) continue;
      const was = HL_COST; HL_COST = bps; paper.setCost(bps);
      if (!force) trades = readTrades(nowS, SCALP_GATE.window_d, 'hyperliquid', HL_COST);
      changed.push(`hyperliquid ${was}→${bps}bp (${r.src})`);
    } else {
      if (bps === x.cost && !force) continue;
      const was = x.cost; x.cost = bps; x.paper.setCost(bps);
      if (!force) x.trades = readTrades(nowS, SCALP_GATE.window_d, x.v, x.cost);
      changed.push(`${x.v} ${was}→${bps}bp (${r.src})`);
    }
  }
  if (changed.length) log(`비용 가정 ${force ? '적용' : '변경'}: ${changed.join(' · ')}`);
  return changed;
}

// ── main ───────────────────────────────────────────────────
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => { stop = true; try { writeOpen(paper.open()); for (const x of VL()) writeOpenV(x.v, x.paper.open()); for (const [v, m] of Object.entries(MK)) writeMakerOpenV(v, m.mk.snapshot()); } catch {} try { S.ws?.close(); } catch {} process.exit(0); });
const nowS = Math.floor(Date.now() / 1000);
coins = readCoins();
const warmN = warm(nowS);
applyCosts(nowS, { force: true });
paper.restore(readOpen());
trades = readTrades(nowS, SCALP_GATE.window_d, 'hyperliquid', HL_COST);
for (const x of VL()) { x.paper.restore(readOpenV(x.v)); x.trades = readTrades(nowS, SCALP_GATE.window_d, x.v, x.cost); }
for (const v of ['hyperliquid', ...VEN_IDS]) { const m = mkOf(v); m.mk.restore(readMakerOpenV(v)); m.rows = readMakerRowsV(v, nowS, 7); }
readEquity();
lastDay = new Date().toISOString().slice(0, 10);
log(`fcscalp up: ${coins.length} coins (live ${liveCoins.size}, paper only ${coins.length - liveCoins.size}), ${CELLS.length} cells (evolve gen ${evo.gen}), warm ${warmN} bars, paper open ${paper.open().length}, trades ${trades.length} in ${SCALP_GATE.window_d}d, cost ${HL_COST}bp · ${VL().map((x) => `${x.v} open ${x.paper.open().length} trades ${x.trades.length} cost ${x.cost}bp eq ${x.eq ?? '?'}`).join(' · ')}`);
refreshCexEquity(true);
checkCex();
connect();
pollTob();
minute();
setInterval(() => { try { pollTob(); } catch (e) { log(`tob: ${e.message}`); } watchV().catch((e) => log(`venue watch: ${e.message}`)); }, 1000);
setInterval(() => { if (S.up && S.ws) { try { S.ws.send(JSON.stringify({ method: 'ping' })); } catch {} } if (S.up && Date.now() - S.lastMsg > 2 * STREAM.ping_ms) { log('ws silent, reconnect'); try { S.ws.close(); } catch {} } }, STREAM.ping_ms);
let barBusy = false;
const align = BAR_S * 1000 - (Date.now() % (BAR_S * 1000)) + 50;
setTimeout(() => {
  const run = async () => { if (barBusy) return; barBusy = true; try { await bar(); } catch (e) { log(`bar: ${e.stack || e.message}`); } finally { barBusy = false; } };
  run(); setInterval(run, BAR_S * 1000);
}, align);
setInterval(() => { try { minute(); } catch (e) { log(`minute: ${e.stack || e.message}`); } }, 60_000);
// ar-1 (lib/fcscalp/autorestart.mjs): a new commit in this worktree restarts the runner itself, no manual kickstart
const AR_CWD = path.dirname(path.dirname(path.dirname(new URL(import.meta.url).pathname)));
let arSt = { start: gitHead(AR_CWD), seen: null, seenAt: null };
log(`auto restart: watching ${arSt.start ? arSt.start.slice(0, 8) : '(git unavailable, off)'}`);
setInterval(() => {
  try {
    const r = arDecide(arSt, { head: gitHead(AR_CWD), now: Date.now(), busy: barBusy, off: autoRestartOff(SCALP) });
    arSt = r.st;
    if (r.restart) { log(`auto restart: ${r.reason}, exiting for launchd`); process.kill(process.pid, 'SIGTERM'); }
  } catch (e) { log(`auto restart: ${e.message}`); }
}, 60_000);
