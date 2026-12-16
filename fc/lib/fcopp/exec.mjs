// Real gap trading (owner 2026-11-19 "신호가 있으면 실제 트레이딩도 할수있도록"). OFF by default.
// Modes in FCOPP_DIR/exec.json: off (nothing), dry (orders built and signed locally, fills simulated at the quote, nothing
// sent), live (orders sent). A file FCOPP_DIR/exec.STOP forces off whatever exec.json says. Live needs the owner's written
// approval in exec.json (approved_by_owner + approved_at, set only by setMode('live', note, approval)), the fcgrid
// PASS_RULE on the pair's paper trades (execGate below) and FCEXEC_SEND=1, which only this module sets, and only in live mode.
// 2026-11-19: the cross venue gap strategy was rejected (real fill replay -3.97bp); exec.json is off with exec.STOP. Orders go through scripts/fcexec/fcexec.py (official venue SDKs, limit IOC).
// Keys: ~/.perpdex-lab/trade.env (trade only API keys). Never read here into logs, files or messages.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HOUR, RULES, takerOf, ruleVersion } from './config.mjs';
import { fp, readJ, writeJ, appendL, lock, readLedger } from './store.mjs';
import { pairPnlBps, exitOf, championPulseTrades } from './pulse.mjs';
import { loadRegistry, championParams } from './strategy.mjs';
import { canonicalize } from '../venues.mjs';
import { generousBase, MIN_SIZE } from './minorder.mjs';
import { pickLev, LEV } from './desk.mjs';
import { botStats, PASS_RULE } from '../fcgrid/stats.mjs';
import { evidence, earlyMult } from '../fcgrid/weight.mjs';
import { hlSidecar } from './hlexec.mjs';
import { readAccountGuard, guardStop } from '../fcreal/cum.mjs';
let lastGuardWarn = null; // fc-plan 04 item 8: warn once per change
import { entryStop } from './orders.mjs';

export const EXEC = Object.freeze({
  version: 'exec-1',
  // venues the sidecar can sign for. hyperliquid added 2026-11-20 (owner "언제든지 트레이딩할수있도록"): live entries on it
  // still need a mainnet venuecheck pass (liveFunctionalOk), PASS_RULE on the pair and a funded account
  venues: ['lighter', 'extended', 'hyperliquid'],
  // leg size (owner 2026-11-20 "진입 비용 상한을 두지 않는다 ... 이익이 조금씩 창출되면 그 금액을 밸런싱하여 진입"): no fixed
  // dollar leg. compound-1 = frac x the smaller equity of the two venues, so profit grows the next entry and loss shrinks
  // it. frac 0.25 keeps today's $25 leg on $100 a venue (agent proposed value). The ceiling is only what the balance
  // carries: free balance x lev, lev by the lev-1 rule (1x when it fits, 2..3x only on a hedged pair with a safe
  // liquidation distance, otherwise no entry). Dry uses paper_start_usd + the book's realized result per venue.
  size: Object.freeze({ rule: 'compound-1', frac: 0.25, paper_start_usd: 100 }),
  // brake (owner 2026-11-20 "진입비율과 하루손실은 언제든 변동성있게 합리적으로"): the leg shrinks while the account is
  // losing and comes back on its own as equity recovers. dd = drop of total equity from its peak (book.peak_equity);
  // today = realized loss today vs the day loss cap. Multipliers stack; agent proposed values.
  brake: Object.freeze({ rule: 'brake-1', dd: [[0.05, 0.5], [0.10, 0.25]], today_half: 0.5 }),
  // adapt (owner 2026-11-20 "경우에 따라 진입비율이나 뭐 그런것들을 해도 좋다 모두 다 수치적으로"): the entry ratio follows
  // the case. edge = this opportunity's net edge vs edge_ref_bps (a 10bp edge gets half the leg, 30bp+ gets 1.5x);
  // record = the pair's last closed live trades (rec_n or more: mean above 0 -> rec_up, below 0 -> rec_down). The
  // product is clamped and stacks on brake. All agent proposed values.
  adapt: Object.freeze({ rule: 'adapt-1', edge_ref_bps: 20, edge: [0.5, 1.5], rec_n: 3, rec_up: 1.25, rec_down: 0.5, clamp: [0.25, 1.5] }),
  max_open: 2,                       // open pairs at once
  max_day_loss_pct: 0.025,           // realized loss today (UTC) at or past this share of total equity blocks new entries ($5 on $200, scales with equity)
  min_net_bps: 10,                   // detector net edge after fees and half spreads
  cap_bps: 5,                        // entry and normal exit limit: touch +- cap (IOC, never chases past it)
  unwind_cap_bps: 40,                // one leg failed: close the filled leg with this wider cap
  max_hold_h: RULES.pg_max_hold_h,
  fill_tol: 0.02,                    // a leg counts as filled when within 2% of the asked size
  // live feedback (agent proposed 2026-11-20, 운영자 확인 대상): the last n closed LIVE trades of a venue pair averaging below
  // min_mean_bps after fees stop new live entries on that pair, even when its paper record still passes PASS_RULE
  live_review: Object.freeze({ n: 5, min_mean_bps: 0 }),
  py_timeout_ms: 90_000,
});

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SIDECAR = path.join(ROOT, 'scripts', 'fcexec');
export const TRADE_ENV = process.env.FCOPP_TRADE_ENV || path.join(os.homedir(), '.perpdex-lab', 'trade.env');
const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
const dayOf = (t) => new Date(t).toISOString().slice(0, 10);
const pairOf = (key) => String(key).split(':')[1]?.split('>') || [];

// ── functional gate (venuecheck, owner 2026-11-20) ─────────────
// scripts/venuecheck.mjs writes VENUECHECK_DIR/functional.json after the testnet checklist. Live entries only go to
// venues whose checklist passed every item (functional_ok true). Exits and one leg unwinds are never blocked by it.
export const VENUECHECK_DIR = process.env.FC_VENUECHECK_DIR || path.join(os.homedir(), '.perpdex-lab', 'venue-check');
export function readFunctional(dir = VENUECHECK_DIR) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'functional.json'), 'utf8')); } catch { return null; }
}
export const functionalOk = (fn, venue) => fn?.venues?.[venue]?.functional_ok === true;
// live entries also need the checklist to have run on mainnet (nets lists it). A venue checked only on testnet
// (hyperliquid 2026-11-20) stays blocked for live until `venuecheck --mainnet` passes there.
export const liveFunctionalOk = (fn, venue) => functionalOk(fn, venue) && (fn.venues[venue].nets || []).includes('mainnet');

// ── mode ────────────────────────────────────────────────────
// the owner's written approval: a non empty phrase and a valid date not in the future. Without both, live is refused.
export function liveApproved(m) {
  const by = typeof m?.approved_by_owner === 'string' ? m.approved_by_owner.trim() : '';
  const at = Date.parse(m?.approved_at ?? '');
  return by.length > 0 && Number.isFinite(at) && at <= Date.now() + 60_000;
}
export function readMode() {
  const m = readJ(fp('exec.json'), {}) || {};
  const stop = fs.existsSync(fp('exec.STOP'));
  let mode = stop ? 'off' : ['dry', 'live'].includes(m.mode) ? m.mode : 'off';
  const refused = mode === 'live' && !liveApproved(m);
  if (refused) mode = 'off';
  return { mode, stopped: stop, refused: refused ? 'live without approved_by_owner and approved_at' : null, armed_at: m.armed_at ?? null, set_mode: m.mode ?? 'off',
    approved_by_owner: m.approved_by_owner ?? null, approved_at: m.approved_at ?? null, limits: safeLimits(m.limits) };
}
// exec.json limits override EXEC on the next loop without a restart (owner 2026-11-20 day loss 2.5% -> 5%). Guard rails:
// venues and version never come from the file (signing set stays in code), and the day loss share must be a fraction in
// [0.005, 0.15]; a typo like 5 (meaning 5%) or a negative value falls back to the code default.
export function safeLimits(over) {
  const { venues: _v, version: _ver, ...o } = over && typeof over === 'object' ? over : {};
  const out = { ...EXEC, ...o };
  const d = out.max_day_loss_pct;
  if (!(Number.isFinite(d) && d >= 0.005 && d <= 0.15)) out.max_day_loss_pct = EXEC.max_day_loss_pct;
  return out;
}
// approval = { approved_by_owner: '<the owner's own words>', approved_at: '<ISO date>' }. Every mode change drops an earlier
// approval, so going live again always needs a fresh one.
export function setMode(mode, note = '', approval = null) {
  if (!['off', 'dry', 'live'].includes(mode)) throw new Error(`mode must be off, dry or live, got ${mode}`);
  if (mode === 'live' && !liveApproved(approval)) throw new Error('live refused: approved_by_owner and approved_at (owner\'s explicit approval) are required');
  const prev = readJ(fp('exec.json'), {}) || {};
  const { approved_by_owner: _a, approved_at: _b, ...rest } = prev;
  const next = { ...rest, mode, armed_at: new Date().toISOString(), note, ...(mode === 'live' ? { approved_by_owner: approval.approved_by_owner.trim(), approved_at: approval.approved_at } : {}) };
  writeJ(fp('exec.json'), next);
  if (mode !== 'off') try { fs.rmSync(fp('exec.STOP'), { force: true }); } catch { /* none */ }
  appendL(fp('exec.jsonl'), { at: Date.now(), kind: 'mode', from: prev.mode ?? 'off', to: mode, note, ...(mode === 'live' ? { approved_by_owner: next.approved_by_owner, approved_at: next.approved_at } : {}) });
  return next;
}
export function stopNow(note = '') {
  fs.writeFileSync(fp('exec.STOP'), `${new Date().toISOString()} ${note}\n`);
  appendL(fp('exec.jsonl'), { at: Date.now(), kind: 'stop', note });
}

// ── book ────────────────────────────────────────────────────
export const newExecBook = () => ({ version: EXEC.version, open: [], closed: [], days: {} });
export const dayPnl = (book, now) => book.days?.[dayOf(now)]?.pnl_usd ?? 0;

// Live gate = fcgrid PASS_RULE on the pair's paper trades (same two venues, either direction, costs on):
//   in sample day t >= is_t, out of sample day t >= oos_t (chronological split), profit without the top 3 days > 0,
//   realized / predicted >= realized_over_predicted (paper per trade over replay per trade on the same pair).
// Trades closed as gap_closed on quotes not read at one moment (the hourly book reads venues minutes apart) are not
// counted: that close is an artefact of the read, not a fill. Only trades marked sync (the one moment live book) keep it.
export const countable = (t) => !(t.reason === 'gap_closed' && t.sync !== true);
function pairTrades(trades, want) {
  return (trades || []).filter((x) => x.type === 'price_gap' && [...pairOf(x.key)].sort().join('|') === want);
}
const meanBps = (t) => (t.length ? t.reduce((a, x) => a + (x.pnl_bps ?? 0), 0) / t.length : null);
// When the replay predicts no edge (predicted <= 0, or no replay on the pair) the realized/predicted ratio has no meaning
// and used to lock the gate for good. Then the pair is judged on its forward record alone, with a stricter bar:
// at least n trades over at least days days, realized mean > 0, plus the usual IS/OOS t and ex top 3. No early path.
// owner 2026-11-21 "합리적인것으로 모두 다 파악분별해서 진행하라".
export const FORWARD_ONLY = Object.freeze({ n: 30, days: 5 });
export function execGate(trades, venues, { replay = [], rule = PASS_RULE, now = Date.now(), fwd = FORWARD_ONLY } = {}) {
  const want = [...venues].sort().join('|');
  const all = pairTrades(trades, want);
  const t = all.filter(countable).filter((x) => Number.isFinite(x.exit_T) && Number.isFinite(x.pnl_bps));
  const rp = pairTrades(replay, want).filter(countable);
  const stats = botStats(t.map((x) => ({ exit_ts: x.exit_T, net_usd: x.pnl_bps })), { frac: rule.split });
  const realized = meanBps(t), predicted = meanBps(rp);
  const ratio = realized != null && predicted > 0 ? realized / predicted : null;
  const forwardOnly = !(predicted > 0);
  const checks = [
    ['is_t', stats.is.t != null && stats.is.t >= rule.is_t, r2(stats.is.t)],
    ['oos_t', stats.oos.t != null && stats.oos.t >= rule.oos_t, r2(stats.oos.t)],
    ['ex_top3_positive', t.length > 0 && stats.top3.ex_top > 0, r2(stats.top3.ex_top)],
    forwardOnly
      ? ['forward_only', t.length >= fwd.n && stats.all.n >= fwd.days && realized > 0, `n${t.length}/${fwd.n} d${stats.all.n}/${fwd.days} ${r2(realized) ?? '-'}bp`]
      : ['realized_over_predicted', ratio != null && ratio >= rule.realized_over_predicted, r2(ratio)],
  ].map(([k, ok, v]) => ({ k, ok, v }));
  const failed = checks.filter((c) => !c.ok).map((c) => `${c.k}=${c.v ?? '-'}`);
  // ew-1 (lib/fcgrid/weight.mjs): before PASS_RULE passes, a pair whose recency weighted, shrunk record already says
  // P(edge > 0) >= 0.9 with the top 3 removed still positive may trade at a small size (mult), so a real edge is not
  // held back for weeks. Also needed: a replay prediction to compare, realized >= half of it, and the newest third of
  // the trades still positive on average (an edge that already faded is not entered). Agent proposed bars, 2026-11-20.
  const evd = evidence(t.map((x) => ({ bps: x.pnl_bps, T: x.exit_T })), { now });
  const pass = failed.length === 0;
  const recent = t.slice().sort((a, b) => a.exit_T - b.exit_T).slice(-Math.max(3, Math.ceil(t.length / 3)));
  const recentMean = meanBps(recent);
  const early = !pass && !forwardOnly && evd.stage === 'early' && ratio != null && ratio >= 0.5 && recentMean > 0;
  const stage = pass ? 'pass' : early ? 'early' : 'wait';
  return { pair: want, n: t.length, dropped_async_close: all.length - all.filter(countable).length, days: stats.all.n,
    realized_bps: r2(realized), predicted_bps: r2(predicted), basis: forwardOnly ? 'forward_only' : 'replay', marks: t.filter((x) => x.mark).length, checks, on: pass || early, stage, mult: pass ? 1 : early ? earlyMult(evd) : 0,
    evidence: { ...evd, recent_bps: r2(recentMean) }, why: pass ? '' : early ? `early ${evd.why}` : `${failed.join(' ')} | ew ${evd.stage} ${evd.why}${evd.stage === 'early' ? ` (막힘: 최근 ${r2(recentMean)}bp, 실현/예측 ${r2(ratio) ?? '-'})` : ''}` };
}

// real results back into the entry decision: realized bp per closed live trade (fills - fees over the long leg notional)
export function liveReview(book, venues, lim = EXEC) {
  const want = [...venues].sort().join('|');
  const bps = (book?.closed || []).filter((p) => p.mode === 'live' && p.long && p.short && [p.long.venue, p.short.venue].sort().join('|') === want)
    .map((p) => { const n = p.long.size0 * p.long.px; return n > 0 ? (p.realized_usd / n) * 1e4 : null; }).filter(Number.isFinite).slice(-lim.live_review.n);
  const mean = bps.length ? r2(bps.reduce((a, x) => a + x, 0) / bps.length) : null;
  const block = bps.length >= lim.live_review.n && mean < lim.live_review.min_mean_bps;
  return { pair: want, n: bps.length, mean_bps: mean, block, why: block ? `live last ${bps.length} mean ${mean}bp < ${lim.live_review.min_mean_bps}` : null };
}

// which opportunities to open now, and why the others are skipped
export function planEntries({ opps, book, mode, trades, replay = [], now, lim = EXEC, bal = null, accountStop = null }) {
  const skipped = [], enter = [];
  if (mode === 'off') return { enter, skipped };
  const loss = -dayPnl(book, now);
  const lossCap = dayLossCap(bal ?? balancesOf(book, lim), lim);
  const openCoins = new Set(book.open.map((p) => p.c));
  let slots = lim.max_open - book.open.length;
  for (const o of opps || []) {
    if (o.type !== 'price_gap') continue;
    const [lv, sv] = pairOf(o.key);
    if (!lim.venues.includes(lv) || !lim.venues.includes(sv)) continue;
    let gate = null;
    const why = (() => {
      if (!(o.net_bps >= lim.min_net_bps)) return `net ${r2(o.net_bps)}bp < ${lim.min_net_bps}`;
      if ((o.quality?.flags || []).some((f) => ['suspect_gap', 'rwa_market_hours', 'mixed_quote_source'].includes(f))) return `flag ${o.quality.flags.join(',')}`;
      if (o.instruments.some((i) => (canonicalize(i.venue, i.sym)?.multiplier || 1) !== 1)) return 'unit multiplier';
      if (openCoins.has(o.c)) return 'coin already open';
      if (mode === 'live' && accountStop) return accountStop;   // fc-plan item 6: account wide loss guard (lib/fcreal/cum.mjs)
      if (loss >= lossCap) return `day loss $${r2(loss)} >= $${lossCap} (${lim.max_day_loss_pct * 100}% of equity)`;
      if (mode === 'live') { gate = execGate(trades, [lv, sv], { replay, now }); if (!gate.on) return `pass rule n=${gate.n} ${gate.why}`; }
      if (mode === 'live') { const lr = liveReview(book, [lv, sv], lim); if (lr.block) return lr.why; }
      if (slots <= 0) return `max_open ${lim.max_open}`;
      return null;
    })();
    if (why) { skipped.push({ key: o.key, why }); continue; }
    enter.push(gate && gate.mult !== 1 ? { ...o, gate_mult: gate.mult, gate_stage: gate.stage } : o); openCoins.add(o.c); slots--;
  }
  return { enter, skipped };
}

// Why and with what a pair was entered (owner 2026-11-20 "어떤 근거와 무엇으로 들어갔는지도 반드시 파악"). Stored on the book
// position and the exec.jsonl entry, so every real entry carries its strategy, signal, gate result and venue checks.
// fc-plan item 3: rule versions of one pair entry. entry = the exec limits and detector rules that let it in; exit = the
// tested variant's params when one drove it, else the default exits (gap rule, max hold, cap); cost = both legs' taker fee.
const p0strat = (s) => (s ? { variant: s.variant, ver: s.ver, tp_bps: s.tp_bps, sl_bps: s.sl_bps, max_hold_h: s.max_hold_h } : null);
export function pairRules(lim, strat, vL, vS) {
  return ruleVersion({
    entry: { lim, rules: RULES },
    exit: strat ?? { max_hold_h: lim.max_hold_h, cap_bps: lim.cap_bps, unwind_cap_bps: lim.unwind_cap_bps, rules: RULES },
    cost: { long: [vL, takerOf(vL) ?? null], short: [vS, takerOf(vS) ?? null] },
  });
}
export function entryBasis({ o, mode, trades = [], replay = [], functional = null, lim = EXEC, sz = null, legs = [], strat = null }) {
  const [lv, sv] = pairOf(o.key);
  const g = mode === 'live' ? execGate(trades, [lv, sv], { replay }) : null;
  const fv = (v) => ({ functional_ok: functionalOk(functional, v), checked_at: functional?.venues?.[v]?.at ?? null, pass: functional?.venues?.[v]?.pass ?? null, total: functional?.venues?.[v]?.total ?? null });
  return {
    strategy: 'price_gap', rule: lim.version ?? EXEC.version, mode,
    signal: { gap_bps: r2(o.gap_bps), net_bps: r2(o.net_bps), min_net_bps: lim.min_net_bps, flags: o.quality?.flags ?? [], seen_at: o.at ?? o.seen_at ?? null },
    quotes: (o.instruments || []).map((i) => ({ venue: i.venue, sym: i.sym, px: i.px, side: i.venue === lv ? 'long' : 'short' })),
    orders: legs.map((l) => ({ venue: l.venue, side: l.order.side, size: l.order.size, limit_px: l.order.limit_px })),
    size: sz ? { size: sz.size, leg_usd: sz.usd ?? null, lev: sz.lev ?? 1, ...(sz.basis || {}) } : null,
    gate: g ? { on: g.on, stage: g.stage, mult: g.mult, n: g.n, days: g.days, realized_bps: g.realized_bps, predicted_bps: g.predicted_bps, checks: g.checks, evidence: g.evidence } : null,
    venues: { [lv]: fv(lv), [sv]: fv(sv) },
    exits: strat ? { variant: strat.variant, ver: strat.ver, tp_bps: strat.tp_bps, sl_bps: strat.sl_bps, max_hold_h: strat.max_hold_h, no_tp: 'gap closed at touch' } : { gap_closed: 'close at touch when executable', max_hold_h: lim.max_hold_h },
  };
}

// which open pairs to close (life-1): the position's own strategy params (target, stop, max hold; no target = gap closed
// at the touch), stored at entry so a later strategy change never rewrites an open trade. Older positions: gap closed + max hold.
export const posParams = (p, lim = EXEC) => ({ tp_bps: null, sl_bps: null, max_hold_h: lim.max_hold_h, ...(p.strat?.params || {}) });
export function planExits({ book, quotes, now, lim = EXEC }) {
  const Q = new Map((quotes || []).map((q) => [`${q.venue}:${q.sym}`, q]));
  const out = [];
  for (const p of book.open) {
    const a = Q.get(`${p.long.venue}:${p.long.sym}`), s = Q.get(`${p.short.venue}:${p.short.sym}`);
    const ok = a?.bid > 0 && s?.ask > 0;
    const pnl = ok ? pairPnlBps(p.long.px, p.short.px, a, s) : null;
    const reason = exitOf({ pnl, a, s, held_h: (now - p.opened_at) / HOUR, params: posParams(p, lim) });
    if (reason) out.push({ p, reason, a: ok ? a : null, s: ok ? s : null, pnl_bps: pnl == null ? null : r2(pnl) });
  }
  return out;
}

// two legs of one size on the coarser step, size guard minsize-2 (max(target, max(minimum x 1.5, $15)) rounded down,
// recheck >= minimum x 1.2); why starts with REJECT_SIZE when the floor passes the risk cap (MIN_SIZE.risk_cap_usd) or the recheck fails
export function legSize(px, mL, mS, target, rule = MIN_SIZE) {
  const g = generousBase(px, target, [mL, mS], rule);
  return g.why ? { size: g.size, why: g.why } : { size: g.size, dec: g.dec, why: null, ...(g.bumped ? { bumped_from_usd: target, usd: g.usd } : {}) };
}

// equity and free balance per signing venue. live: the venue's own state (equity; available when the venue reports it,
// else equity minus the margin of the book's open legs). A live venue without a readable state is unknown (미확인,
// fc-plan stage 1 item 4): equity and available null, src 'unknown'; sizeFor refuses it and totals never fold it in as 0.
// dry: paper_start_usd + half of every realized result on a pair that used the venue.
export function balancesOf(book, lim = EXEC, states = null) {
  const out = {};
  for (const v of lim.venues) {
    const st = states ? states[v] : null;
    const all = [...(book.closed || []), ...(book.open || [])].filter((p) => p.long?.venue === v || p.short?.venue === v);
    const known = !states || (st && Number.isFinite(Number(st.equity)) && st.positions && typeof st.positions === 'object');
    if (!known) { out[v] = { equity: null, available: null, src: 'unknown' }; continue; }
    const equity = states ? Number(st.equity) : lim.size.paper_start_usd + all.reduce((a, p) => a + (p.realized_usd || 0) / 2, 0);
    const used = (book.open || []).reduce((a, p) => a + [p.long, p.short].filter((l) => l?.venue === v).reduce((b, l) => b + (l.size * l.px) / (p.lev || 1), 0), 0);
    const available = st && st.available != null && Number.isFinite(Number(st.available)) ? Number(st.available) : equity - used;
    out[v] = { equity: r2(equity), available: r2(Math.max(0, available)), src: states ? 'venue' : 'paper' };
  }
  return out;
}
// brake multiplier on frac: drawdown from the equity peak, then half once today's loss reaches half the day loss cap
export function brakeOf(bal, lim = EXEC, book = null, now = Date.now()) {
  const b = lim.brake;
  if (!b || !book) return { mult: 1 };
  const eq = Object.values(bal).reduce((a, x) => a + (x.equity || 0), 0);
  const peak = Math.max(book.peak_equity || 0, eq);
  const dd = peak > 0 ? 1 - eq / peak : 0;
  let mult = 1;
  for (const [at, m] of b.dd) if (dd >= at) mult = m;
  const loss = -dayPnl(book, now), cap = dayLossCap(bal, lim);
  const today = cap > 0 && loss >= cap / 2;
  if (today) mult *= b.today_half;
  return { mult, dd: r2(dd * 100), peak: r2(peak), ...(today ? { today_loss: r2(loss) } : {}) };
}
export const dayLossCap = (bal, lim = EXEC) => r2(lim.max_day_loss_pct * Object.values(bal).reduce((a, b) => a + (b.equity || 0), 0));

// adapt-1 multiplier on frac: this opportunity's edge and the pair's live record (see EXEC.adapt)
export function adaptOf(o, book = null, lim = EXEC) {
  const A = lim.adapt;
  if (!A) return { mult: 1 };
  const clamp = (x, [lo, hi]) => Math.min(hi, Math.max(lo, x));
  const edge = Number.isFinite(o?.net_bps) ? clamp(o.net_bps / A.edge_ref_bps, A.edge) : 1;
  const vs = (o?.instruments || []).map((i) => i.venue);
  const rv = vs.length === 2 && book ? liveReview(book, vs, { ...lim, live_review: { ...lim.live_review, n: Math.max(lim.live_review.n, A.rec_n) } }) : { n: 0, mean_bps: null };
  const rec = rv.n >= A.rec_n ? (rv.mean_bps > 0 ? A.rec_up : rv.mean_bps < 0 ? A.rec_down : 1) : 1;
  return { mult: r2(clamp(edge * rec, A.clamp)), edge: r2(edge), rec, rec_n: rv.n, rec_mean_bps: rv.mean_bps };
}

// leg size for one opportunity: compound-1 target, size guard (no fixed cap; the floor must fit free balance x LEV.max),
// then lev-1 on the real dollar size. Returns the size, the leverage and the numbers it came from (stored in basis).
export function sizeFor({ o, px, mL, mS, bal, lim = EXEC, book = null, now = Date.now() }) {
  const vs = o.instruments.map((i) => i.venue);
  const unknown = vs.filter((v) => bal[v]?.src === 'unknown' || bal[v]?.equity == null);
  if (unknown.length) return { size: 0, why: `state unknown (미확인) ${unknown.join(',')}`, basis: { rule: lim.size.rule, balances: Object.fromEntries(vs.map((v) => [v, bal[v] ?? null])) } };
  const eq = Math.min(...vs.map((v) => bal[v]?.equity ?? 0));
  const free = (v) => bal[v]?.available ?? 0;
  const k = brakeOf(bal, lim, book, now);
  const a = adaptOf(o, book, lim);
  const gm = Number.isFinite(o.gate_mult) ? o.gate_mult : 1;   // ew-1 early stage: a share of the compound size
  const target = r2(lim.size.frac * k.mult * a.mult * gm * eq);
  const cap = Math.min(...vs.map((v) => free(v) * LEV.max));
  const basis = { rule: lim.size.rule, frac: lim.size.frac, ...(gm !== 1 ? { gate_mult: gm, gate_stage: o.gate_stage ?? null } : {}), ...(k.mult !== 1 ? { brake: k } : {}), ...(lim.adapt ? { adapt: a } : {}), equity_min: r2(eq), target_usd: target, balances: Object.fromEntries(vs.map((v) => [v, bal[v] ?? null])) };
  if (!(target > 0)) return { size: 0, why: `no_balance equity ${r2(eq)}`, basis };
  const g = legSize(px, mL, mS, target, { ...MIN_SIZE, risk_cap_usd: r2(cap), cap_label: '잔고 한도' });
  if (g.why) return { ...g, basis };
  const usd = g.usd ?? r2(g.size * px);
  const L = pickLev({ type: 'price_gap', vol_24h_bp: o.vol_24h_bp }, vs.map((v) => ({ venue: v, notional: usd, margin: usd })), free);
  if (L.lev == null) return { size: g.size, why: `no_balance lev ${L.why}`, basis };
  return { ...g, usd, lev: L.lev, why: null, basis: { ...basis, lev: L.lev, lev_rule: LEV.version, ...(L.lev > 1 ? { liq_pct: L.liq_pct, move_pct: r2(L.move * 100), move_assumed: L.assumed } : {}) } };
}

// leverage above 1x goes live only on a venue whose venuecheck recorded lev_ok (the account accepted a lev > 1 order).
// Nothing writes lev_ok yet, so live stays at 1x until that check exists and passes; dry measures the lev-1 choice.
export const levOk = (functional, v) => functional?.venues?.[v]?.lev_ok === true;

// ── sidecar ─────────────────────────────────────────────────
// trade keys: macOS Keychain only (owner "git이나 파일에 평문 저장 금지"), account "fcvenue", service fcvenue-<venue>-mainnet,
// the same trade only JSON blobs venuecheck uses. Mapped to the env names fcexec.py reads; never logged or written.
// The env file (TRADE_ENV) stays as a fallback only when a Keychain entry is missing. FCOPP_KEYCHAIN=0 turns it off.
const KC_MAP = { lighter: { LIGHTER_ACCOUNT_INDEX: 'account_index', LIGHTER_API_KEY_INDEX: 'api_key_index', LIGHTER_API_PRIVATE_KEY: 'api_private' },
  extended: { EXTENDED_API_KEY: 'api_key', EXTENDED_STARK_PUBLIC_KEY: 'stark_public', EXTENDED_STARK_PRIVATE_KEY: 'stark_private', EXTENDED_VAULT: 'vault' },
  hyperliquid: { HYPERLIQUID_AGENT_ADDRESS: 'agent_address', HYPERLIQUID_AGENT_PRIVATE: 'agent_private' },
  binance: { BINANCE_API_KEY: 'api_key', BINANCE_API_SECRET: 'api_secret' },
  bybit: { BYBIT_API_KEY: 'api_key', BYBIT_API_SECRET: 'api_secret' },
  pacifica: { PACIFICA_WALLET: 'wallet', PACIFICA_AGENT_WALLET: 'agent_wallet', PACIFICA_AGENT_PRIVATE: 'agent_private', PACIFICA_WALLET_PRIVATE: 'wallet_private' },
  ondo: { ONDO_API_KEY_ID: 'api_key_id', ONDO_API_SECRET: 'api_secret' } };
let kcCache = null;
export function keychainEnv(read = (svc) => execFileSync('security', ['find-generic-password', '-a', 'fcvenue', '-s', svc, '-w'], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] })) {
  const env = {};
  for (const [v, map] of Object.entries(KC_MAP)) {
    let blob = null;
    try { blob = JSON.parse(read(`fcvenue-${v}-mainnet`)); } catch { continue; }
    for (const [name, field] of Object.entries(map)) if (blob?.[field] != null && blob[field] !== '') env[name] = String(blob[field]);
  }
  return env;
}
export function tradeKeys() {
  if (process.env.FCOPP_KEYCHAIN === '0') return readTradeEnv();
  if (!kcCache || !Object.keys(kcCache).length) kcCache = keychainEnv();
  return { ...readTradeEnv(), ...kcCache };
}

export function readTradeEnv(file = TRADE_ENV) {
  const env = {};
  let txt = '';
  try { txt = fs.readFileSync(file, 'utf8'); } catch { return env; }
  for (const line of txt.split('\n')) {
    const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && /^(LIGHTER|EXTENDED|HYPERLIQUID|BINANCE|BYBIT|PACIFICA|ONDO)_/.test(m[1])) env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
  return env;
}
const UV = () => process.env.FCEXEC_UV || ['/opt/homebrew/bin/uv', path.join(os.homedir(), '.local', 'bin', 'uv'), '/usr/local/bin/uv'].find((p) => fs.existsSync(p)) || 'uv';

// one request to the sidecar. send=true only reaches the venue when mode is live (FCEXEC_SEND=1 set here, nowhere else).
// hyperliquid reads run in node (hlexec.mjs, shared HL ledger); its orders come back here through pySidecar.
export function sidecar(req, { live = false, timeout = EXEC.py_timeout_ms } = {}) {
  if (req?.venue === 'hyperliquid') return hlSidecar(req, { env: tradeKeys(), live, py: (r, o) => pySidecar(r, { ...o, timeout }) });
  return pySidecar(req, { live, timeout });
}
function pySidecar(req, { live = false, timeout = EXEC.py_timeout_ms } = {}) {
  const env = { PATH: process.env.PATH || '/usr/bin:/bin', HOME: os.homedir(), ...tradeKeys(), ...(live ? { FCEXEC_SEND: '1' } : {}) };
  return new Promise((resolve) => {
    const ch = spawn(UV(), ['run', '--quiet', '--project', SIDECAR, 'python', path.join(SIDECAR, 'fcexec.py')], { env, cwd: SIDECAR });
    let out = '', err = '';
    const kill = setTimeout(() => { ch.kill('SIGKILL'); }, timeout);
    ch.stdout.on('data', (d) => { out += d; });
    ch.stderr.on('data', (d) => { err += d; });
    ch.on('error', (e) => { clearTimeout(kill); resolve({ ok: false, error: `spawn: ${e.message}` }); });
    ch.on('close', (code) => {
      clearTimeout(kill);
      try { resolve(JSON.parse(out)); } catch { resolve({ ok: false, error: `exit ${code}: ${(err || out).trim().split('\n').slice(-2).join(' | ').slice(0, 300)}` }); }
    });
    // cancel (vf-3 maker legs, owner 2026-11-30 option A): a resting post only order is cancelled, only with live like an order
    // levcfg: a leverage setting raise (owner approved 2026-11-23 "레버리지 10배로 올려 승인"), only with live like an order
    ch.stdin.end(JSON.stringify({ ...req, send: !!live && (req.cmd === 'order' || req.cmd === 'cancel' || req.cmd === 'trigger' || req.cmd === 'trigcancel' || (req.cmd === 'levcfg' && !!req.send)) }));
  });
}

// expected signed size per venue:sym from the open book vs what each venue reports; returns the differences
// states (optional object) collects each venue's state read here so the entry step reuses it instead of a second call
// per venue (HL weight budget); missing (optional array) collects the venues whose state could not be read and why
// dir-2 (2026-11-21): the live directional book (direxec.mjs, dir_book.json) holds HL positions next to the pair book.
// reconcile counts them so a directional position is not read as a book mismatch, and marks that this process does
// (dir_aware.json, per script): direxec goes live only once the running scan and pulse both carry this code.
// 2026-11-22: the scalp runner's Lighter directional book (dir_book_lighter.json) is counted too, so a Lighter scalp
// position is not read as a pair book mismatch on Lighter. DIR_AWARE_LV marks code that counts it (direxec gates on it).
// lv 3 (2026-11-22 "잔액이 있는 모든 거래소"): the scalp books on Extended, Binance and Bybit are counted too. Binance and
// Bybit are outside EXEC.venues, so only the scalp step itself reconciles them (per venue stop, direxec lim.venue_stop).
export const DIR_AWARE_LV = 3;
export const DIR_BOOK_FILES = Object.freeze(['dir_book.json', 'dir_book_lighter.json', 'dir_book_extended.json', 'dir_book_binance.json', 'dir_book_bybit.json']);
export function dirWant(book) {
  const books = book !== undefined ? [book] : DIR_BOOK_FILES.map((f) => readJ(fp(f), null));
  const w = {};
  for (const b of books) for (const [coin, p] of Object.entries(b?.open || {})) if (p?.venue && p.size) { const k = `${p.venue}:${p.sym || coin}`; w[k] = (w[k] || 0) + p.side * p.size; }
  return w;
}
export function markAware(now = Date.now(), file = fp('dir_aware.json')) {
  try {
    const who = path.basename(process.argv[1] || 'node');
    const cur = readJ(file, {}) || {};
    if (cur[who]?.pid === process.pid && cur[who]?.lv === DIR_AWARE_LV && now - cur[who].at < 10 * 60_000) return;
    writeJ(file, { ...cur, [who]: { pid: process.pid, at: now, lv: DIR_AWARE_LV } });
  } catch { /* marker only */ }
}
export async function reconcile(book, call, lim = EXEC, states = null, missing = null, dir = dirWant()) {
  markAware();
  const want = { ...dir };
  for (const p of book.open) {
    want[`${p.long.venue}:${p.long.sym}`] = (want[`${p.long.venue}:${p.long.sym}`] || 0) + p.long.size;
    want[`${p.short.venue}:${p.short.sym}`] = (want[`${p.short.venue}:${p.short.sym}`] || 0) - p.short.size;
  }
  const out = [];
  for (const venue of lim.venues) {
    const r = await call({ cmd: 'state', venue }, { live: false });
    const held = Object.keys(want).some((k) => k.startsWith(`${venue}:`));
    // a venue the book holds nothing on cannot disagree with it: an unreadable state there skips the venue (entries see
    // equity 0 on it and do not open) instead of stopping every pair (2026-11-20, hyperliquid joined the venue set)
    if (!r?.ok || r.result?.keys_missing) { missing?.push({ venue, error: String(r?.error || `keys missing ${r?.result?.keys_missing?.join(',')}`).slice(0, 160) }); if (held) out.push(`${venue} state ${r?.error || `keys missing ${r.result.keys_missing.join(',')}`}`); continue; }
    if (states) states[venue] = r.result;
    const have = Object.fromEntries(Object.entries(r.result.positions || {}).map(([s, x]) => [`${venue}:${s}`, Number(x.size)]));
    const keys = new Set([...Object.keys(have), ...Object.keys(want).filter((k) => k.startsWith(`${venue}:`))]);
    for (const k of keys) {
      const w = want[k] || 0, h = have[k] || 0;
      if (Math.abs(w - h) > Math.max(Math.abs(w), Math.abs(h)) * lim.fill_tol + 1e-12) out.push(`${k} book ${r6(w)} venue ${r6(h)}`);
    }
  }
  return out;
}

// ── one step ────────────────────────────────────────────────
const absF = (r) => Math.abs(Number(r?.filled ?? 0));
const feeUsd = (venue, usd) => (takerOf(venue).bps / 1e4) * usd;
// in dry mode a leg "fills" at the limit-capped touch; live uses what the venue reports
// leg detail (venue, sym, side, asked, touch, ms) feeds the journal issues table (rejects, slippage, partial fills, latency)
function legResult(r, o, dry, touch, venue = null) {
  const d = { venue, sym: o.sym, side: o.side, asked: Number(o.size), touch, ms: r?.ms ?? null, client_id: o.client_id };
  if (dry) return { filled: Number(o.size), px: touch, src: 'dry_touch', status: r?.status ?? 'none', error: r?.error ?? (r?.problems?.length ? r.problems.join('; ') : null), ...d };
  // fc-plan item 5: no reply, or a reply without a known fill, is unknown (결과 모름): never read as 0 filled
  const unknown = !r || r.no_reply === true || (!r.error && (r.filled == null || r.fill_src === 'unknown'));
  return { filled: absF(r), px: Number(r?.avg_px) || touch, src: r?.avg_px ? 'venue' : 'touch_est', status: r?.status ?? 'none', error: r?.error ?? (r?.problems?.length ? r.problems.join('; ') : null), ...(unknown ? { unknown: true } : {}), ...d };
}
// a step stops sending as soon as one order result is unknown; the next step's reconcile reads every venue first
// (a hidden fill there is a book mismatch and stops exec, the existing rule), so nothing is sent twice blind
const unknownHalt = (ev, key, legs) => { ev.errors.push({ key, error: `결과 모름 (unknown order result) ${legs.filter((l) => l?.unknown).map((l) => `${l.venue}:${l.sym} ${l.client_id}`).join(', ')}; no more orders this step, next step reconciles first`, legs }); ev.unknown = true; };
async function orderPair(call, legs, live) {
  const by = {};
  for (const l of legs) (by[l.venue] ||= []).push(l.order);
  const res = await Promise.all(Object.entries(by).map(async ([venue, orders]) => [venue, await call({ cmd: 'order', venue, orders }, { live })]));
  const R = Object.fromEntries(res);
  return legs.map((l) => {
    const r = R[l.venue];
    if (!r?.ok) return { status: 'error', error: r?.error || 'no response', ms: r?.ms ?? null, no_reply: true };
    const x = (r.result || []).find((y) => y.client_id === l.order.client_id);
    return x ? { ...x, ms: r.ms ?? null } : x;
  });
}

// Runs exits, then entries. `call` is the sidecar (injected for tests). Returns events for the journal and Telegram.
export async function stepExec({ book, mode, opps, quotes, trades, replay = [], now = Date.now(), call = sidecar, lim: lim0 = EXEC, functional = readFunctional(), strat = null, accountStop = null }) {
  // the leading strategy sets the entry bar (never below the exec floor) and the exits stored on new positions
  const lim = strat ? { ...lim0, min_net_bps: Math.max(lim0.min_net_bps, strat.min_net_bps ?? 0) } : lim0;
  const ev = { mode, at: now, entered: [], closed: [], unwound: [], skipped: [], errors: [] };
  if (mode === 'off') return ev;
  const live = mode === 'live', dry = !live;
  // second lock: whoever calls this, live orders need the owner's approval on file
  if (live && !liveApproved(readJ(fp('exec.json'), {}))) { ev.errors.push({ key: 'approval', error: 'live refused: no approved_by_owner and approved_at in exec.json' }); return ev; }
  const day = (book.days[dayOf(now)] ||= { pnl_usd: 0, fees_usd: 0, trades: 0 });
  const tag = (s) => `${s}${now.toString(36)}`;

  // live: the venues must hold exactly what the book says (a lost reply or a manual trade shows up here). Any
  // difference stops trading until owner looks; nothing is "fixed" automatically.
  const seen = live ? {} : null, missing = [];
  if (live) {
    const diff = await reconcile(book, call, lim, seen, missing);
    if (diff.length) {
      stopNow(`reconcile: ${diff.join('; ')}`.slice(0, 300));
      ev.errors.push({ key: 'reconcile', error: `${diff.join('; ')}; exec stopped, check by hand` });
      return ev;
    }
  }

  // exits
  for (const x of planExits({ book, quotes, now, lim })) {
    const { p } = x;
    if (!x.a || !x.s) { ev.errors.push({ key: p.key, error: 'max hold passed but no quote; close by hand' }); continue; }
    const capS = (live && !['gap_closed', 'take_profit'].includes(x.reason) ? lim.unwind_cap_bps : lim.cap_bps) / 1e4;
    const legs = [
      { venue: p.long.venue, order: { sym: p.long.sym, side: 'sell', size: String(p.long.size), limit_px: String(x.a.bid * (1 - capS)), reduce_only: true, client_id: tag(`x${p.id}l`) } },
      { venue: p.short.venue, order: { sym: p.short.sym, side: 'buy', size: String(p.short.size), limit_px: String(x.s.ask * (1 + capS)), reduce_only: true, client_id: tag(`x${p.id}s`) } },
    ];
    // a leg already closed on an earlier partial exit is not sent again
    const want = legs.map((l, k) => (k === 0 ? p.long : p.short).size > (k === 0 ? p.long : p.short).size0 * lim.fill_tol);
    const sent = await orderPair(call, legs.filter((_, k) => want[k]), live);
    const [rl, rs] = want[0] && want[1] ? sent : want[0] ? [sent[0], null] : [null, sent[0]];
    const none = { filled: 0, px: 0, src: 'none', status: 'skipped', error: null };
    const L = want[0] ? legResult(rl, legs[0].order, dry, x.a.bid, p.long.venue) : none, S = want[1] ? legResult(rs, legs[1].order, dry, x.s.ask, p.short.venue) : none;
    if (live && (L.unknown || S.unknown)) { unknownHalt(ev, p.key, [L, S]); return ev; }
    const fl = Math.min(L.filled, p.long.size), fs_ = Math.min(S.filled, p.short.size);
    const pnl = (L.px - p.long.px) * fl + (p.short.px - S.px) * fs_;
    const fees = feeUsd(p.long.venue, L.px * fl) + feeUsd(p.short.venue, S.px * fs_);
    p.long.size = r6(p.long.size - fl); p.short.size = r6(p.short.size - fs_);
    p.realized_usd = r2((p.realized_usd || 0) + pnl - fees);
    day.pnl_usd = r2(day.pnl_usd + pnl - fees); day.fees_usd = r2(day.fees_usd + fees);
    const done = p.long.size <= p.long.size0 * lim.fill_tol && p.short.size <= p.short.size0 * lim.fill_tol;
    const e = { key: p.key, id: p.id, reason: x.reason, strat: p.strat?.variant ?? null, est_bps: x.pnl_bps ?? null, pnl_usd: r2(pnl - fees), fees_usd: r2(fees), left: done ? null : { long: p.long.size, short: p.short.size }, legs: [L, S] };
    if (done) { book.open = book.open.filter((q) => q !== p); book.closed.push({ ...p, closed_at: now, reason: x.reason }); day.trades++; }
    ev.closed.push(e);
  }

  // entries: equity per venue first (live = the venue's state, dry = paper start + realized), it sizes every leg
  let states = null;
  if (live) {
    // reuse the reconcile reads; a venue that failed there gets one more read here (no loop)
    states = { ...seen };
    for (const v of lim.venues) {
      if (states[v]) continue;
      const r = await call({ cmd: 'state', venue: v }, { live: false });
      if (r?.ok && !r.result?.keys_missing) states[v] = r.result;
      else missing.push({ venue: v, error: String(r?.error || `keys missing ${r?.result?.keys_missing?.join(',')}`).slice(0, 160), again: true });
    }
    ev.state_missing = Object.values(Object.fromEntries(missing.filter((m) => !states[m.venue]).map((m) => [m.venue, m]))); // last read per venue
  }
  const bal = balancesOf(book, lim, states);
  const eqNow = Object.values(bal).reduce((a, x) => a + (x.equity || 0), 0);
  if (!states || Object.keys(states).length === lim.venues.length) book.peak_equity = r2(Math.max(book.peak_equity || 0, eqNow));
  ev.balances = bal;
  const plan = planEntries({ opps, book, mode, trades, replay, now, lim, bal, accountStop });
  ev.skipped = plan.skipped;
  if (plan.enter.length) {
    const mk = {};
    for (const v of lim.venues) {
      const syms = [...new Set(plan.enter.flatMap((o) => o.instruments.filter((i) => i.venue === v).map((i) => i.sym)))];
      if (!syms.length) continue;
      const r = await call({ cmd: 'markets', venue: v, syms }, { live: false });
      if (!r?.ok) { ev.errors.push({ venue: v, error: `markets: ${r?.error}` }); continue; }
      for (const [s, m] of Object.entries(r.result || {})) if (m) mk[`${v}:${s}`] = m;
    }
    for (const o of plan.enter) {
      const [iL, iS] = o.instruments;
      if (live) {
        const bad = [iL.venue, iS.venue].filter((v) => !liveFunctionalOk(functional, v));
        if (bad.length) { ev.skipped.push({ key: o.key, why: `venue not functional_ok on mainnet (venuecheck): ${bad.join(',')}` }); continue; }
      }
      const mL = mk[`${iL.venue}:${iL.sym}`], mS = mk[`${iS.venue}:${iS.sym}`];
      if (!mL || !mS) { ev.skipped.push({ key: o.key, why: 'market spec missing' }); continue; }
      if (mL.is_rfq || mS.is_rfq) { ev.skipped.push({ key: o.key, why: 'rfq market (IOC accepted but never fills)' }); continue; }
      const sz = sizeFor({ o, px: (iL.px + iS.px) / 2, mL, mS, bal, lim, book, now });
      if (sz.why) { ev.skipped.push({ key: o.key, why: sz.why, size: sz.basis }); continue; }
      if (live && sz.lev > 1 && ![iL.venue, iS.venue].every((v) => levOk(functional, v))) { ev.skipped.push({ key: o.key, why: `lev ${sz.lev}x not verified on venue (venuecheck lev_ok)`, size: sz.basis }); continue; }
      const id = `${o.c}${now.toString(36)}`;
      const cap = lim.cap_bps / 1e4;
      const legs = [
        { venue: iL.venue, order: { sym: iL.sym, side: 'buy', size: String(sz.size), limit_px: String(iL.px * (1 + cap)), reduce_only: false, client_id: `e${id}l` } },
        { venue: iS.venue, order: { sym: iS.sym, side: 'sell', size: String(sz.size), limit_px: String(iS.px * (1 - cap)), reduce_only: false, client_id: `e${id}s` } },
      ];
      const [rl, rs] = await orderPair(call, legs, live);
      const L = legResult(rl, legs[0].order, dry, iL.px, iL.venue), S = legResult(rs, legs[1].order, dry, iS.px, iS.venue);
      // an unknown leg is never unwound against: its partner may have filled too (no naked position from a guess)
      if (live && (L.unknown || S.unknown)) { unknownHalt(ev, o.key, [L, S]); return ev; }
      if (dry && [rl, rs].some((r) => r?.status === 'error' || r?.status === 'rejected' || r?.problems?.length)) {
        ev.errors.push({ key: o.key, error: `dry sign: ${[rl, rs].map((r) => r?.error || r?.problems?.join('; ')).filter(Boolean).join(' | ')}`, legs: [L, S] }); continue;
      }
      const both = Math.min(L.filled, S.filled);
      // one leg (or part of it) without its partner: close the excess at once with the wider cap
      const excess = [{ i: iL, f: L.filled - both, side: 'sell', touch: iL.px }, { i: iS, f: S.filled - both, side: 'buy', touch: iS.px }].filter((x) => x.f > sz.size * lim.fill_tol);
      for (const x of excess) {
        const uc = lim.unwind_cap_bps / 1e4;
        const ord = { sym: x.i.sym, side: x.side, size: String(r6(x.f)), limit_px: String(x.side === 'sell' ? x.touch * (1 - uc) : x.touch * (1 + uc)), reduce_only: true, client_id: `u${id}${x.side[0]}` };
        const [ur] = await orderPair(call, [{ venue: x.i.venue, order: ord }], live);
        const U = legResult(ur, ord, dry, x.touch, x.i.venue);
        if (live && U.unknown) { stopNow(`unwind result unknown ${x.i.venue}:${x.i.sym}`); unknownHalt(ev, o.key, [U]); return ev; }
        const left = r6(x.f - U.filled);
        ev.unwound.push({ key: o.key, venue: x.i.venue, size: r6(x.f), closed: U.filled, left, status: U.status, error: U.error, legs: [U] });
        if (left > x.f * lim.fill_tol) { stopNow(`unwind left ${left} ${x.i.venue}:${x.i.sym}`); ev.errors.push({ key: o.key, error: `unwind incomplete, ${left} ${x.i.sym} open on ${x.i.venue}; exec stopped, close by hand` }); }
      }
      if (both > sz.size * lim.fill_tol) {
        const fees = feeUsd(iL.venue, L.px * both) + feeUsd(iS.venue, S.px * both);
        day.pnl_usd = r2(day.pnl_usd - fees); day.fees_usd = r2(day.fees_usd + fees);
        const basis = entryBasis({ o, mode, trades, replay, functional, lim, sz, legs, strat });
        const p = { id, key: o.key, c: o.c, mode, lev: sz.lev, opened_at: now, strat: strat ? { variant: strat.variant, ver: strat.ver, params: { tp_bps: strat.tp_bps, sl_bps: strat.sl_bps, max_hold_h: strat.max_hold_h } } : null, entry_net_bps: r2(o.net_bps), entry_gap_bps: r2(o.gap_bps), realized_usd: r2(-fees), basis,
          long: { venue: iL.venue, sym: iL.sym, size: r6(both), size0: r6(both), px: L.px, src: L.src },
          short: { venue: iS.venue, sym: iS.sym, size: r6(both), size0: r6(both), px: S.px, src: S.src },
          rules: pairRules(lim, p0strat(strat), iL.venue, iS.venue) };
        book.open.push(p);
        for (const l of [p.long, p.short]) if (bal[l.venue]?.available != null) bal[l.venue].available = r2(Math.max(0, bal[l.venue].available - (l.size * l.px) / (p.lev || 1)));
        ev.entered.push({ key: o.key, id, size: p.long.size, usd: r2(both * (L.px + S.px) / 2), net_bps: p.entry_net_bps, basis, legs: [L, S] });
      } else ev.skipped.push({ key: o.key, why: `${excess.length ? 'one leg only, unwound' : 'no fill'} (${L.status}/${S.status}${L.error || S.error ? `: ${L.error || S.error}` : ''})`, legs: [L, S] });
    }
  }
  return ev;
}
const r6 = (x) => Math.round(x * 1e6) / 1e6;

// scan and pulse hook: load, step, save, journal. Never throws into the caller. One writer at a time (exec.lock): a
// caller that finds it held skips this step (the other one is already trading on fresher or equal quotes).
export async function runExec({ opps, quotes, trades, now = Date.now(), call = sidecar, who = 'scan' }) {
  const m = readMode();
  if (m.mode === 'off') return { mode: 'off', stopped: m.stopped, refused: m.refused };
  const release = lock('exec.lock');
  if (!release) return { mode: m.mode, busy: true, entered: [], closed: [], unwound: [], errors: [], skipped: [] };
  try {
    let book;
    try { book = readLedger(fp('exec_book.json'), newExecBook); } catch (e) { return { mode: m.mode, entered: [], closed: [], unwound: [], skipped: [], errors: [{ key: 'book', error: `exec_book.json 깨짐 (미확인), no step: ${String(e?.message || e).slice(0, 160)}` }] }; }
    const replay = readJ(fp('replay', 'paper.json'))?.trades || [];
    const reg = loadRegistry();
    const strat = championParams(reg);
    const all = [...(trades || []), ...championPulseTrades(reg)];
    // fc-plan item 6: account wide day loss guard, live only (off until ACCOUNT_LOSS.cap_usd is approved)
    // fc-plan stage 3: the family allowlist (orders.json) rides the same live entry block
    const gs = m.mode === 'live' ? guardStop(await readAccountGuard({ now }), { hlOnly: true }) : { stop: null, warn: null }; // fc-plan 04 item 8: no mark = warn only
    if (gs.warn && gs.warn !== lastGuardWarn) console.warn(`account guard warn: ${gs.warn}`);
    lastGuardWarn = gs.warn;
    const accountStop = m.mode === 'live' ? entryStop(gs.stop, 'price_gap') : null;
    const ev = await stepExec({ book, mode: m.mode, opps, quotes, trades: all, replay, now, call, lim: m.limits, strat, accountStop });
    book.at = now;
    writeJ(fp('exec_book.json'), book);
    // size guard and order rejections are kept too, so the journal can write them as REJECT exits (fcjournal sync)
    const rejected = ev.skipped.filter((x) => /^REJECT_SIZE|^no fill/.test(String(x.why)));
    if (ev.entered.length || ev.closed.length || ev.unwound.length || ev.errors.length || rejected.length) appendL(fp('exec.jsonl'), { kind: 'step', who, ...ev, rejected });
    return { mode: m.mode, open: book.open.length, day_pnl_usd: dayPnl(book, now), strat: strat.variant, entered: ev.entered, closed: ev.closed, unwound: ev.unwound, errors: ev.errors, skipped: ev.skipped.slice(0, 10), balances: ev.balances ?? null, state_missing: ev.state_missing ?? [] };
  } finally { release(); }
}

// Telegram text: live events always; dry only errors (dry fills are not news)
export function execText(x) {
  if (!x || x.mode === 'off') return null;
  const L = [];
  const live = x.mode === 'live';
  if (live) for (const e of x.entered) L.push(`실거래 진입 ${e.key} ${e.size}개 약 $${e.usd} 순엣지 ${e.net_bps}bp`);
  if (live) for (const e of x.closed) L.push(`실거래 청산 ${e.key} ${e.reason} ${e.pnl_usd >= 0 ? '+' : ''}$${e.pnl_usd}${e.left ? ` (남음 ${JSON.stringify(e.left)})` : ''}`);
  for (const e of x.unwound) L.push(`${live ? '실거래' : '모의'} 한쪽 정리 ${e.key} ${e.venue} ${e.closed}/${e.size}`);
  for (const e of x.errors) L.push(`${live ? '실거래' : '모의'} 실행 오류 ${e.key || e.venue}: ${e.error}`);
  return L.length ? L.join('\n') : null;
}
