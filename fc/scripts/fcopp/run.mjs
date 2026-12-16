#!/usr/bin/env node
// Opportunity engine CLI (local only, paper only: no orders, no keys, no fund movement, no SWAN bridge calls).
//   node --env-file=.env scripts/fcopp/run.mjs scan [--offline]          one scan of the latest DB hour
//   node --env-file=.env scripts/fcopp/run.mjs scan --loop               every hour at :20 (launchd com.perpdexlab.fcopp-scan)
//   node --env-file=.env scripts/fcopp/run.mjs replay [--from ISO]       historical paper replay with the frozen rules
//   node --env-file=.env scripts/fcopp/run.mjs follow-build               cohort entry paths for the follow simulator
//   node scripts/fcopp/run.mjs follow-lock --tp 30 --sl 40 --hold 240 [--lag 0] [--maker] [--cohorts a,b] [--dir long]
//        [--majors] [--c-min-hit 0.55] [--note text]                      lock the exit rule; forward record starts now
//   node --env-file=.env scripts/fcopp/run.mjs discover [--no-replay] [--quiet]
//        daily (launchd com.perpdexlab.fcopp-discover): roll the replay forward, rebuild the Bybit seed, search finer
//        buckets, advance found / candidate / retired, Telegram only on a transition or a failure; then the placement plan
//   node --env-file=.env scripts/fcopp/run.mjs place [--budget USD] [--trade USD] [--apply] [--quiet]
//   node scripts/fcopp/run.mjs transfer     keep a balance per venue or send when needed (lib/fcopp/transfer.mjs)
//        capital placement: which venue, chain and token, from FCOPP_DIR/placement.json (budget_usd, holdings).
//        --apply = paper apply only (paper venue balances); real moves are owner with the hardware wallet
//   node scripts/fcopp/run.mjs exec status|check|dry|live --yes|off|stop
//        real gap trading (Lighter, Extended), OFF by default. dry = signed, never sent, fills simulated at the touch.
//        live needs --yes, trade only keys in ~/.perpdex-lab/trade.env and the paper gate; stop = kill file, wins over all
//   node scripts/fcopp/run.mjs spexec status|dry|off|stop   Bybit spot vs perp carry executor (lib/fcopp/spexec.mjs),
//        follows the 100bp+ tier of paper_real.json; dry only in spx-1, the hourly scan steps it
//   node scripts/fcopp/run.mjs strat show|set|add|pause|resume|retire|champion <id> [tp= sl= hold= net=] --why text
//        strategy registry (lib/fcopp/strategy.mjs); same as scripts/fcopp/pulse.mjs strat
// Reads Postgres read only. Writes only under FCOPP_DIR (default ~/.perpdex-lab/fcopp).
import fs from 'node:fs';
import { HOUR, RULES } from '../../lib/fcopp/config.mjs';
import { runScan, runReplay } from '../../lib/fcopp/scan.mjs';
import { spStatus, setSpMode, SPX } from '../../lib/fcopp/spexec.mjs';
import { lock, fp, readJ, writeJ, appendL, readLedger, snapshotLedgers, ledgerIssues, FORWARD_BOOKS, forwardTrades } from '../../lib/fcopp/store.mjs';
import { search, advance, eventText, DISCOVER } from '../../lib/fcopp/discover.mjs';
import { buildPlan, planSig, planText, PLACE, targetRule } from '../../lib/fcopp/placement.mjs';
import { transferPlan, observeAll, XFER } from '../../lib/fcopp/transfer.mjs';
import { newDesk, syncAccounts, stepDesk, deskText } from '../../lib/fcopp/desk.mjs';
import { fetchSpecs, MINORDER } from '../../lib/fcopp/minorder.mjs';
import { readPointsCost } from '../../lib/fcreal/cum.mjs';
import { fetchLighter, bookGaps, rankPairs, boostAt, farmLiveReady, CRYPTO, farmCfg, newFarm, stepFarm, farmText, farmSummary } from '../../lib/fcopp/points.mjs';
import { sendMessage } from '../../lib/telegram.mjs';
import { readMode, setMode, stopNow, sidecar, execText, execGate, tradeKeys, EXEC, FORWARD_ONLY, markAware } from '../../lib/fcopp/exec.mjs';
// owner 2026-11-23 "재시작 후 진입 열어라": the aware marker says this process carries the reconcile that counts the dir
// books. It was written only inside reconcile, which runs only while the pair exec is live, so with the pair exec off a
// restarted scan or pulse never marked itself and the Lighter and Extended scalp entries stayed held. Mark at start and
// every 5 minutes (markAware rewrites only when the marker is older than 10 minutes or from another pid).
markAware();
setInterval(() => markAware(), 5 * 60_000).unref();
import { watchOnce, watchLine } from '../../lib/fcopp/watch.mjs';
import { scalpLine } from '../../lib/fcscalp/rules.mjs';
import { bigLine } from '../../lib/fcscalp/bigmove.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build as followBuild, writeLock, sanitizeRule, parseFilters } from '../../lib/fcopp/follow.mjs';
import { db } from '../../lib/fcopp/load.mjs';
import { championPulseTrades, forwardGateTrades } from '../../lib/fcopp/pulse.mjs';
import { tgSends, safeSummary, alertBody, briefText } from '../../lib/fcopp/notify.mjs';
import { loadTodo, todoLines } from '../../lib/fcopp/todo.mjs';
import { loadDir, dirLine } from '../../lib/fcopp/dirgate.mjs';
import { realLedger } from '../../lib/fcreal/real.mjs';
import { loadRegistry } from '../../lib/fcopp/strategy.mjs';

const args = process.argv.slice(2);
const cmd = args[0];
const opt = (k, d = null) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
const flag = (k) => args.includes(`--${k}`);
const log = (s) => console.log(`[fcopp ${new Date().toISOString()}] ${s}`);
// every site venue has live (not backfilled) hourly readings from 2026-10-24 19:00; earlier rows are backfill
const REPLAY_FROM = '2026-10-25T00:00:00Z';
const MINUTE = 20;
const SCAN_HANG_MIN = 45;

async function scanOnce() {
  const release = lock();
  if (!release) { log('another scan holds the lock, skipping'); return; }
  let bal = null;
  try {
    const s = await runScan({ live: !flag('offline') });
    bal = s.exec?.balances ?? null;
    log(`scan T=${s.T} ${s.ms}ms lag=${s.data_lag_h}h status=${JSON.stringify(s.counts.by_status)} paper=${JSON.stringify(s.paper)} bad_sources=${s.sources_bad.join(',') || 'none'} fetch_errors=${s.fetch_errors.length} validated=${s.validated_strategies}`);
    // Variational manual alerts removed (owner 2026-11-21 손매매 유혹 제거); manual-control.mjs keeps recording silently.
    if (s.exec && s.exec.mode !== 'off') log(`exec ${s.exec.error ? `error ${s.exec.error}` : `mode=${s.exec.mode} open=${s.exec.open} day=$${s.exec.day_pnl_usd} in=${s.exec.entered.length} out=${s.exec.closed.length} unwind=${s.exec.unwound.length} err=${s.exec.errors.length}${s.exec.balances ? ` bal=${Object.entries(s.exec.balances).map(([v, b]) => `${v}:${b.equity}${b.src === 'missing' ? '(missing)' : ''}`).join(',')}` : ''}${s.exec.state_missing?.length ? ` state_missing=${s.exec.state_missing.map((m) => `${m.venue}(${m.error})`).join(';')}` : ''}`}`);
    const xt = s.exec?.error ? `실행 단계 실패: ${s.exec.error}` : execText(s.exec);
    if (xt) await tg(xt, s.exec?.mode === 'live' ? 'real' : 'sys');
  } finally { release(); }
  // follow paths after every scan; a failure here never blocks the scan record
  try { await followOnce(); } catch (e) { log(`follow-build failed: ${e.message}`); }
  // the simulated desk trades the target buckets of the fresh paper books; paper only, never an order
  try { await deskOnce(); } catch (e) { log(`desk failed: ${e.stack || e.message}`); }
  // fc-plan stage 3: points.json separate:true moves the farm to its own job (run.mjs points), the scan stops stepping it
  if (!flag('offline') && readJ(fp('points.json'), {})?.separate !== true) try { await pointsOnce(bal); } catch (e) { log(`points failed: ${e.stack || e.message}`); await tg(`포인트 농사 계산 실패: ${e.message}`); }
  // todo-1: the live gate per venue pair, for the owner todo list (/live, fctui, brief)
  try { gatesOnce(); } catch (e) { log(`gates failed: ${e.message}`); }
  try { await dirOnce(); } catch (e) { log(`dir gate failed: ${e.message}`); }
}

// Points farm (paper): hold the cheapest boosted Lighter RH / Core hedge and count what it accrues.
async function pointsOnce(bal = null) {
  const now = Date.now();
  const cfg = readJ(fp('points.json'), {});
  const boost = boostAt(now);
  const m = await fetchLighter(now);
  if (!m.markets.length) throw new Error(`no market data (${m.errors.slice(0, 3).join('; ') || 'empty'})`);
  const fc = farmCfg(cfg);
  const ranked = rankPairs(m.markets, boost, fc.notional, { crypto: CRYPTO, fundSide: fc.fund_side, feeBps: fc.fee_bps });
  // live farming readiness (owner 2026-11-20 idle funds may farm): key NAMES only, balances from this hour's exec step
  let keyNames = [];
  try { keyNames = Object.keys(tradeKeys()); } catch { /* no keychain in this session */ }
  const funded = Object.fromEntries(Object.entries(bal ?? {}).map(([v, b]) => [v, Number(b?.equity) || 0]));
  const live = farmLiveReady({ now, keys: keyNames, funded, cost: await readPointsCost({ now }) });
  const gaps = bookGaps(m.markets, now);
  appendL(fp('points_gaps.jsonl'), { at: new Date(now).toISOString(), gaps });
  writeJ(fp('points_markets.json'), { at: new Date(now).toISOString(), boost, live, listed_both: m.listed_both, errors: m.errors, ranked, gaps: gaps.slice(0, 12) });
  const farm = readLedger(fp('points_paper.json'), () => newFarm(now));
  const { events } = stepFarm(farm, ranked, boost, cfg, now);
  writeJ(fp('points_paper.json'), farm);
  for (const e of events) appendL(fp('points.jsonl'), e);
  const s = farmSummary(farm, readJ(fp('points_observed.json'), []));
  log(`points pos=${farm.pos?.sym ?? 'none'} boost=${boost?.week ?? 'none'} hours=${s.hours} boosted=${s.boosted_oi_usd_h} net=${s.net_usd} events=${events.map((e) => `${e.kind}:${e.sym ?? ''}`).join(',') || 'none'} errors=${m.errors.length} live=${live.ok ? 'ready' : `blocked(${live.why.join('; ')})`}`);
  const text = farmText(events, farm);
  if (text) await tg(text);
  return { farm, events };
}

// Venue minimum order specs, cached in venue_specs.json and refreshed once a day. A failed refresh keeps the old cache
// (the desk then treats stale specs as unchecked, never as a skip).
async function venueSpecs(now = Date.now()) {
  const old = readJ(fp('venue_specs.json'));
  if (old?.at && now - old.at < (MINORDER.max_age_h - 2) * HOUR) return old;
  if (flag('offline')) return old;
  try {
    const fresh = await fetchSpecs({ now });
    for (const [v, m] of Object.entries(old?.venues ?? {})) if (!fresh.venues[v]) fresh.venues[v] = m; // one venue down: keep its last spec
    if (!Object.keys(fresh.venues).length) throw new Error(fresh.errors.join('; ') || 'empty');
    writeJ(fp('venue_specs.json'), fresh);
    log(`venue specs ${Object.entries(fresh.venues).map(([v, m]) => `${v}=${Object.keys(m).length}`).join(' ')} errors=${fresh.errors.length}`);
    return fresh;
  } catch (e) { log(`venue specs failed: ${e.message}`); return old; }
}

// Simulated auto trading desk (paper). Reads the forward books, the placement target rule and the paper venue balances.
async function deskOnce() {
  const books = { open: [], trades: [] };
  for (const f of FORWARD_BOOKS) { const b = readJ(fp(f)); books.open.push(...(b?.open || [])); books.trades.push(...(b?.trades || [])); }
  const replay = [...(readJ(fp('replay', 'paper.json'))?.trades || []), ...(readJ(fp('replay', 'real_seed.json'))?.trades || [])];
  const items = readJ(fp('discover.json'))?.state?.items ?? {};
  const { why, sources } = targetRule(replay, books.trades, items);
  const applied = readJ(fp('placement_paper.json'));
  const size = applied?.trade_usd ?? RULES.notional_usd;
  let desk = readLedger(fp('desk.json'), newDesk);
  // a new trade size starts a new desk record (old one kept beside it) so dollars of two sizes never mix in one curve
  if ((desk.trade_usd ?? RULES.notional_usd) !== size) {
    const keep = `desk_${new Date().toISOString().slice(0, 10)}_${desk.trade_usd ?? RULES.notional_usd}usd.json`;
    writeJ(fp('backup', keep), desk);
    appendL(fp('desk.jsonl'), { at: new Date().toISOString(), kind: 'reset', from_trade_usd: desk.trade_usd ?? RULES.notional_usd, to_trade_usd: size, kept: keep, equity: desk.equity.at(-1) ?? null });
    log(`desk reset: trade size ${desk.trade_usd ?? RULES.notional_usd} -> ${size}, old desk kept in backup/${keep}`);
    desk = newDesk();
  }
  desk.trade_usd = size;
  syncAccounts(desk, applied?.venues ?? {});
  const specs = await venueSpecs();
  const { events } = stepDesk(desk, books, why, Date.now(), size, specs);
  desk.sources = sources;
  writeJ(fp('desk.json'), desk);
  for (const e of events) appendL(fp('desk.jsonl'), e);
  const last = desk.equity.at(-1);
  log(`desk equity=${last?.equity} open=${last?.open} realized=${desk.realized_usd} events=${events.map((e) => `${e.kind}:${e.c}`).join(',') || 'none'}`);
  const text = deskText(events, desk);
  if (text) await tg(text);
  return { desk, events };
}

async function followOnce() {
  const release = lock('follow.lock');
  if (!release) { log('follow-build already running'); return; }
  const sql = db();
  try {
    const m = await followBuild(sql, { log });
    log(`follow-build ${m.ms}ms entries=${m.entries} with_path=${m.with_path} full=${m.full_path} fetched=${m.coins_fetched} no_price=${m.no_price_coins.join(',') || 'none'}`);
  } finally { release(); await sql.end({ timeout: 5 }); }
}

async function replayOnce(from = REPLAY_FROM) {
  const days = (Date.now() - new Date(from).getTime()) / 86_400_000;
  const release = lock('replay.lock');
  if (!release) { log('replay already running'); return null; }
  try {
    const r = await runReplay({ days: Math.floor(days * 24) / 24, onHour: (p) => log(`replay ${p.T} hours=${p.hours} trades=${p.trades} open=${p.open}`) });
    log(`replay done ${JSON.stringify(r.range)}`);
    for (const [t, s] of Object.entries(r.stats)) log(`${t}: trades=${s.trades} keys=${s.episodes} mean=${s.mean ?? '-'}bp win=${s.win ?? '-'} ci=${JSON.stringify(s.ci)}`);
    log(`skipped ${JSON.stringify(r.skipped)}`);
    return r;
  } finally { release(); }
}

// tg-1: cls real | sys | paper | brief (lib/fcopp/notify.mjs). Held lines still go to the log.
const tg = async (text, cls = 'paper', { silent = false } = {}) => {
  let live = false;
  if (cls === 'sys') { try { live = readMode().mode === 'live'; } catch { live = false; } }
  if (!tgSends(cls, { live })) return log(`telegram held (${cls}) ${String(text).split('\n')[0].slice(0, 160)}`);
  const body = alertBody(text, cls);
  if (flag('quiet')) return log(`telegram (quiet) ${body}`);
  try { await sendMessage(`[페어 전략]\n${body}`, { preview: false, silent }); } catch (e) { log(`telegram failed: ${e.message}`); }
};

// one silent line a day: balance, real entries, win rate, how far each venue pair is from the live gate
function gateRows() {
  const gt = [...forwardGateTrades(), ...championPulseTrades(loadRegistry())];
  const replay = readJ(fp('replay', 'paper.json'))?.trades || [];
  return EXEC.venues.flatMap((a, i) => EXEC.venues.slice(i + 1).map((c) => execGate(gt, [a, c], { replay })));
}
async function dirOnce() {
  const d = await loadDir();
  writeJ(fp('dirgate.json'), d);
  return d;
}
function gatesOnce() {
  const rows = gateRows();
  writeJ(fp('gates.json'), { at: new Date().toISOString(), mode: readMode().mode, rows: rows.map((g) => ({ pair: g.pair, basis: g.basis, n: g.n, days: g.days, realized_bps: g.realized_bps ?? null, stage: g.stage ?? null, on: !!g.on, why: g.why ?? null })) });
  return rows;
}
async function briefOnce() {
  const rows = gatesOnce();
  let dirL = null;
  try { dirL = dirLine(await dirOnce()); } catch (e) { log(`dir gate failed: ${e.message}`); }
  let todo = [];
  try { todo = todoLines(loadTodo()); } catch (e) { log(`todo failed: ${e.message}`); }
  let extra = [];
  try { extra = [scalpLine(readJ(fp('scalp', 'state.json'))), watchLine(readJ(fp('watch.json'))), bigLine(readJ(fp('scalp', 'bigmove', 'state.json')))].filter(Boolean); } catch (e) { log(`brief scalp/watch failed: ${e.message}`); }
  const text = [briefText(realLedger(), rows, { mode: readMode().mode, fwd: FORWARD_ONLY }), ...(dirL ? [dirL] : []), ...extra, ...todo].join('\n');
  if (flag('print')) { console.log(text); return text; }
  await tg(text, 'brief', { silent: true });
  return text;
}

// Continuous discovery. Steps fail loudly: a replay or seed failure stops the run and sends one failure line,
// because searching a stale book would silently repeat yesterday's answer.
async function discoverOnce() {
  const t0 = Date.now(), steps = {};
  try {
    if (!flag('no-replay')) {
      const s = Date.now();
      const r = await replayOnce();
      if (!r) throw new Error('replay lock held by another run');
      steps.replay_ms = Date.now() - s;
      const s2 = Date.now();
      const seed = spawnSync(process.execPath, [fileURLToPath(new URL('./real_seed.mjs', import.meta.url))], { env: process.env, encoding: 'utf8', timeout: 30 * 60_000 });
      if (seed.status !== 0) throw new Error(`real_seed exit ${seed.status}: ${(seed.stderr || seed.stdout || '').trim().split('\n').slice(-3).join(' | ')}`);
      steps.seed_ms = Date.now() - s2;
      log(`real_seed ${steps.seed_ms}ms ${(seed.stdout || '').trim().split('\n').at(-1) || ''}`);
    }
    const rp = readJ(fp('replay', 'paper.json')), seed = readJ(fp('replay', 'real_seed.json'));
    if (!rp?.trades?.length) throw new Error('no replay book');
    const replay = [...rp.trades, ...(seed?.trades || [])];
    const forward = forwardTrades();
    const found = search(replay);
    const prev = readLedger(fp('discover.json'), () => null);
    const { state, events } = advance(prev?.state, found, forward, Date.now());
    const out = {
      ran_at: new Date().toISOString(), version: DISCOVER.version, rules: DISCOVER, steps: { ...steps, total_ms: Date.now() - t0 },
      replay_range: rp.range, replay_trades: replay.length, forward_trades: forward.length,
      search: { split_T: found.split_T, tested: found.tested, z_bar: found.z_bar, passing: found.rows.filter((r) => r.pass).length },
      top: found.rows.slice(0, 40), state, events,
    };
    writeJ(fp('discover.json'), out);
    for (const e of events) appendL(fp('discover.jsonl'), e);
    log(`discover ${out.steps.total_ms}ms replay_to=${rp.range?.to} tested=${found.tested} z_bar=${found.z_bar} passing=${out.search.passing} items=${Object.keys(state.items).length} events=${events.map((e) => `${e.kind}:${e.key}`).join(',') || 'none'}`);
    for (const e of events) await tg(eventText(e));
    // reverse watch: the daily run also checks the hourly loop (a loop that hangs or dies cannot report itself)
    try { await watchOnce({ ledger: ledgerIssues.splice(0), send: (m) => tg(m, 'sys') }); } catch (e) { log(`watch failed: ${e.message}`); }
    // placement follows discovery; its failure never undoes the discovery record
    try { await placeOnce({ replay, forward, items: state.items }); } catch (e) { log(`place failed: ${e.stack || e.message}`); await tg(`자금 배치 계산 실패: ${e.message}`, 'sys'); process.exitCode = 1; }
    return out;
  } catch (e) {
    log(`discover failed: ${e.stack || e.message}`);
    await tg(`기회 탐색 실패: ${e.message}`, 'sys');
    try { await watchOnce({ ledger: ledgerIssues.splice(0), send: (m) => tg(m, 'sys') }); } catch { /* already failing loudly */ }
    process.exitCode = 1;
    return null;
  }
}

// Capital placement. Inputs default to the books on disk; the daily discover run passes its own.
async function placeOnce(ctx = null) {
  const replay = ctx?.replay ?? [...(readJ(fp('replay', 'paper.json'))?.trades || []), ...(readJ(fp('replay', 'real_seed.json'))?.trades || [])];
  const forward = ctx?.forward ?? forwardTrades();
  const items = ctx?.items ?? readJ(fp('discover.json'))?.state?.items ?? {};
  const cfg = readJ(fp('placement.json'), {});
  const budget = Number(opt('budget')) || Number(cfg.budget_usd) || PLACE.default_budget_usd;
  const tradeIn = opt('trade') ?? cfg.trade_usd;
  const tradeUsd = tradeIn === 'auto' ? 'auto' : Number(tradeIn) || RULES.notional_usd;
  const minVenueUsd = Number(cfg.min_venue_usd) || PLACE.min_venue_usd;
  const prev = readJ(fp('placement_plan.json'));
  let applied = readLedger(fp('placement_paper.json'), () => null);
  const args0 = { replay, forward, discoverItems: items, budgetUsd: budget, tradeUsd, minVenueUsd, holdings: cfg.holdings || [] };
  let p = buildPlan({ ...args0, applied });
  if (flag('apply')) {
    // observe_all (owner 2026-11-19 "다양하게 다 두고 파악분별"): every known venue gets a floor balance so the desk can see
    // which trades a venue outside the plan would have taken
    const obs = cfg.observe_all ? observeAll(p, Number(cfg.observe_floor_usd) || XFER.observe_floor_usd) : null;
    if (obs?.over_budget) log(`observe_all: floors need $${obs.extra_usd} more than the idle cash, budget exceeded by $${-obs.idle_usd} (paper only)`);
    applied = { at: Date.now(), version: p.version, hub: p.hub, trade_usd: p.trade_usd, observe_all: !!obs, venues: obs ? obs.venues : Object.fromEntries(p.venues.map((x) => [x.venue, x.target_usd])) };
    writeJ(fp('placement_paper.json'), applied);
    appendL(fp('placement.jsonl'), { at: new Date().toISOString(), kind: 'paper_apply', hub: p.hub, venues: applied.venues, budget_usd: budget, trade_usd: p.trade_usd });
    log(`placement paper applied ${JSON.stringify(applied.venues)}`);
    p = buildPlan({ ...args0, applied });
  }
  const out = { at: new Date().toISOString(), budget_basis: opt('budget') ? 'flag' : cfg.budget_usd ? 'placement.json' : 'default_assumed', holdings_given: !!cfg.holdings?.length, ...p,
    applied: applied ? { ...applied, at: new Date(applied.at).toISOString() } : null, sig: planSig(p),
    transfer: transferPlan(p.demand, p.trade_usd), observe_all: !!cfg.observe_all };
  writeJ(fp('placement_plan.json'), out);
  log(`place budget=${budget} trade=${p.trade_usd}${tradeUsd === 'auto' ? ' (auto)' : ''} hub=${p.hub} placed=${p.placed_usd} idle=${p.idle_usd} venues=${p.venues.map((x) => `${x.venue}:${x.target_usd}`).join(',') || 'none'} moves=${p.moves.length} capacity=${JSON.stringify(p.capacity)}`);
  if (prev?.sig !== out.sig) { appendL(fp('placement.jsonl'), { at: out.at, kind: 'plan_changed', from: prev?.sig ?? null, to: out.sig }); if (prev) await tg(planText(p)); }
  return out;
}

// Real gap trading control. Key values never printed: only which names are present.
async function execCmd(sub = 'status') {
  const show = () => {
    const m = readMode(), b = readJ(fp('exec_book.json'));
    // the same evidence the live entry uses: forward books plus the champion's pulse trades and its open marks, per venue pair
    const gt = [...forwardGateTrades(), ...championPulseTrades(loadRegistry())];
    const replay = readJ(fp('replay', 'paper.json'))?.trades || [];
    log(`exec mode=${m.mode}${m.stopped ? ' (STOP file)' : ''}${m.refused ? ` (${m.refused})` : ''} set=${m.set_mode} armed_at=${m.armed_at ?? '-'} approved_by_owner=${m.approved_by_owner ? JSON.stringify(m.approved_by_owner) : '-'} approved_at=${m.approved_at ?? '-'} open=${b?.open?.length ?? 0} closed=${b?.closed?.length ?? 0}`);
    for (const pair of EXEC.venues.flatMap((a, i) => EXEC.venues.slice(i + 1).map((c) => [a, c]))) {
      const g = execGate(gt, pair, { replay });
      log(`  pass rule ${g.pair} [${g.basis}] n=${g.n} (열림 평가 ${g.marks}) days=${g.days} dropped_async_close=${g.dropped_async_close} realized=${g.realized_bps ?? '-'}bp predicted=${g.predicted_bps ?? '-'}bp stage=${g.stage} on=${g.on}${g.why ? ` fail: ${g.why}` : ''}`);
    }
    for (const p of b?.open || []) log(`  open ${p.key} ${p.mode} size=${p.long.size} long@${p.long.px} short@${p.short.px} since ${new Date(p.opened_at).toISOString()}`);
    const names = Object.keys(tradeKeys());
    log(`trade keys (Keychain fcvenue-*-mainnet, names only): ${names.length ? names.join(',') : 'none'}`);
  };
  if (sub === 'status') return show();
  if (sub === 'stop') { stopNow(opt('note', 'cli')); log('exec stopped (kill file written)'); return show(); }
  if (sub === 'off' || sub === 'dry') { setMode(sub, opt('note', 'cli')); return show(); }
  if (sub === 'live') {
    if (!flag('yes')) { log('live sends real orders. Re-run with --yes to arm.'); process.exitCode = 2; return; }
    const approval = { approved_by_owner: opt('approved-by-owner', ''), approved_at: opt('approved-at', '') };
    if (!approval.approved_by_owner || !Number.isFinite(Date.parse(approval.approved_at))) { log('live refused: needs --approved-by-owner "<owner\'s approval words>" --approved-at <ISO date>'); process.exitCode = 2; return; }
    const ck = await Promise.all(EXEC.venues.map((venue) => sidecar({ cmd: 'state', venue })));
    const bad = ck.map((r, i) => (!r.ok || r.result?.keys_missing ? `${EXEC.venues[i]}: ${r.error || `keys missing ${r.result.keys_missing.join(',')}`}` : null)).filter(Boolean);
    if (bad.length) { log(`not armed: ${bad.join(' | ')}`); process.exitCode = 1; return; }
    setMode('live', opt('note', 'cli'), approval); await tg(`실거래 켜짐 (${EXEC.venues.join('·')}, 다리 = 작은 쪽 잔고 x ${EXEC.size.frac} 복리·손실 구간 축소, 최대 ${EXEC.max_open}쌍, 하루 손실 잔고의 ${EXEC.max_day_loss_pct * 100}% 에서 멈춤)`, 'real');
    return show();
  }
  if (sub === 'check') {
    for (const venue of EXEC.venues) {
      const st = await sidecar({ cmd: 'state', venue });
      const mk = await sidecar({ cmd: 'markets', venue, syms: venue === 'lighter' ? ['BTC'] : ['BTC-USD'] });
      log(`${venue} markets ${mk.ok ? `ok ${mk.ms}ms` : mk.error} | state ${!st.ok ? st.error : st.result.keys_missing ? `keys missing ${st.result.keys_missing.join(',')}` : `equity=${st.result.equity} positions=${Object.keys(st.result.positions || {}).length}`}`);
    }
    return show();
  }
  log('usage: run.mjs exec status|check|dry|live --yes|off|stop [--note text]'); process.exitCode = 2;
}

async function main() {
  if (cmd === 'scan' && flag('loop')) {
    log(`loop start pid=${process.pid}, every hour at :${MINUTE}`);
    const loopState = { fail_streak: 0, last_error: null };
    for (;;) {
      // hang guard: a scan that never returns (stuck socket, stuck query) would stop the loop silently. Exit and let
      // launchd KeepAlive start a fresh process; the next iteration's watch reports the gap.
      const guard = setTimeout(() => { log(`scan iteration over ${SCAN_HANG_MIN} min, exiting for launchd restart`); process.exit(3); }, SCAN_HANG_MIN * 60_000);
      try { await scanOnce(); loopState.fail_streak = 0; loopState.last_error = null; } catch (e) {
        loopState.fail_streak++; loopState.last_error = String(e?.message || e).slice(0, 300);
        log(`scan failed (${loopState.fail_streak} in a row): ${e.stack || e.message}`);
      } finally { clearTimeout(guard); }
      try { snapshotLedgers(); } catch (e) { log(`ledger backup failed: ${e.message}`); }
      try { const w = await watchOnce({ loop: loopState, ledger: ledgerIssues.splice(0), send: (m) => tg(m, 'sys') }); if (w.msgs.length) log(`watch ${w.msgs.join(' | ')}`); } catch (e) { log(`watch failed: ${e.message}`); }
      const now = Date.now();
      let next = Math.floor(now / HOUR) * HOUR + MINUTE * 60_000;
      if (next <= now) next += HOUR;
      await new Promise((r) => setTimeout(r, next - now));
    }
  }
  if (cmd === 'scan') return scanOnce();
  if (cmd === 'replay') { await replayOnce(opt('from', REPLAY_FROM)); return; }
  if (cmd === 'discover') { await discoverOnce(); try { await briefOnce(); } catch (e) { log(`brief failed: ${e.message}`); } return; }
  if (cmd === 'brief') { await briefOnce(); return; }
  if (cmd === 'gates') { gatesOnce(); await dirOnce(); console.log(JSON.stringify(loadTodo(), null, 1)); return; }
  if (cmd === 'place') { await placeOnce(); return; }
  if (cmd === 'transfer') { const { transferText } = await import('../../lib/fcopp/transfer.mjs'); const p = readJ(fp('placement_plan.json')); console.log(transferText(p?.transfer ?? transferPlan(p?.demand ?? [], p?.trade_usd ?? RULES.notional_usd))); return; }
  if (cmd === 'watch') { const w = await watchOnce({ send: (m) => tg(m, 'sys') }); for (const c of w.checks) log(`${c.ok ? 'ok ' : 'BAD'} ${c.key}: ${c.detail}`); return; }
  if (cmd === 'exec') { await execCmd(args[1]); return; }
  if (cmd === 'spexec') {
    const sub = args[1] || 'status';
    if (sub === 'dry' || sub === 'off') setSpMode(sub, opt('note', 'cli'));
    else if (sub === 'stop') fs.writeFileSync(fp('spexec.STOP'), `${new Date().toISOString()} ${opt('note', 'cli')}\n`);
    else if (sub !== 'status') { log('usage: run.mjs spexec status|dry|off|stop'); process.exitCode = 2; return; }
    const s = spStatus(), g = s.gate;
    log(`spexec ${SPX.version} mode=${s.mode}${s.stopped ? ' (STOP file)' : ''}${s.refused ? ` (${s.refused})` : ''} open=${s.open} closed=${s.closed} last=${s.last_at ? new Date(s.last_at).toISOString() : '-'}`);
    log(`  gate ${SPX.min_edge_bps}bp+ n=${g.n}/${g.need} wins=${g.wins} mean=${g.mean_bps}bp ex_top${SPX.gate.ex_top}=${g.ex_top_bps}bp pass=${g.pass}`);
    return;
  }
  if (cmd === 'strat') { const { spawnSync } = await import('node:child_process'); const r = spawnSync(process.execPath, [new URL('./pulse.mjs', import.meta.url).pathname, ...args], { stdio: 'inherit' }); process.exitCode = r.status ?? 1; return; }
  if (cmd === 'desk') { await deskOnce(); return; }
  if (cmd === 'points') { await pointsOnce(); return; }
  if (cmd === 'follow-build') return followOnce();
  if (cmd === 'follow-lock') {
    const rule = sanitizeRule({ tp: opt('tp'), sl: opt('sl'), hold: opt('hold'), lag: opt('lag'), maker: flag('maker') });
    const f = parseFilters({ cohorts: opt('cohorts'), dir: opt('dir'), majors: flag('majors'), min_ntl: opt('min-ntl'), w_min_n: opt('w-min-n'), w_min_hit: opt('w-min-hit'), c_min_hit: opt('c-min-hit'), regime: opt('regime') });
    const r = writeLock(rule, f, opt('note', ''));
    log(`follow rule locked at ${new Date(r.locked_at).toISOString()} rule=${JSON.stringify(rule)} filters=${JSON.stringify(f)} (history ${r.history.length})`);
    return;
  }
  console.log('usage: run.mjs scan [--offline] [--loop] | replay [--from ISO] | discover [--no-replay] [--quiet] | place [--budget USD] [--trade USD] [--apply] | desk | points | follow-build | follow-lock --tp --sl --hold ...');
  process.exitCode = 2;
}
main().catch((e) => { log(e.stack || e.message); process.exitCode = 1; });
