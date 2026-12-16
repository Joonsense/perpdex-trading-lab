// dir-2 (owner 2026-11-21 "묶음 게이트+실주문 연결"): live directional orders that mirror a lab family.
// The swan-farm lab (hourly :20) holds paper long/short trades per variant. When a family passes FAMILY_GATE
// (dirgate.mjs judgeFamily, forward trades only, events deduped across variants), this mirrors the family champion per
// coin on Hyperliquid at 1x and a small share of the HL balance: the lab opens a trade -> one IOC order the same way
// (only while the lab trade is fresh, max_age_h); the lab closes or flips it -> one reduce only IOC close. A hard stop
// (stop_bps against our entry) closes between lab steps. Gate off = no NEW entries; an open position still follows the
// lab to its exit.
// Locks, all required for a live order:
//   dir_exec.json mode live + approved_by_owner + approved_at; no dir_exec.STOP; no exec.STOP
//   hyperliquid functional_ok on mainnet (venuecheck)
//   dir_aware.json: the running fcopp scan (run.mjs) AND pulse (pulse.mjs) use the reconcile that counts this book.
//     Before both restart on that code, their reconcile would read a directional position as a pair book mismatch and
//     stop pair trading, so live falls back to dry (and says so) until both markers are fresh.
//   own reconcile: HL positions must equal this book + the pair book's HL legs, else dir_exec.STOP.
//   day loss: realized loss today at or past max_day_loss_pct of HL equity blocks new entries.
// Books: dir_book.json (live) and dir_book_dry.json (dry), never mixed. Journal dir_exec.jsonl.
import fs from 'node:fs';
import { fp, readJ, readL, appendL, writeJ } from './store.mjs';
import path from 'node:path';
import { takerOf, ruleVersion } from './config.mjs';
import { sideOn } from './dirgate.mjs';
import { MAX_HOLD_H } from '../fcdir2/strategy.mjs';
import { liveApproved, liveFunctionalOk, dirWant } from './exec.mjs';
import { normSidecar, normHl } from '../fcreal/fills.mjs';
import { hourFixAct } from '../fcscalp/hourfix.mjs';
import { VOLFARM3, vfWantOn, vfBusyCoins } from './volfarm.mjs';
import { GR3, GR_BOOK, GR_STOP, grWantOn, grBusyKeys, grBusyCoins } from '../fcgap/live.mjs';
import { VF4, VF4_LIVE_FILE, VF4_STOP_FILE, vf4WantOn, vf4BusyKeys, vf4BusyCoins } from './vf4.mjs';

export const DIR_EXEC = Object.freeze({
  version: 1,
  venue: 'hyperliquid',
  frac: 0.25,               // notional = 25% of HL equity at 1x, clamped to [min_usd, max_usd]
  min_usd: 11,              // HL minimum order value is $10
  max_usd: 25,
  cap_bps: 30,              // IOC limit this far through the mid
  max_age_h: 12,            // a lab trade older than this is not chased (owner 2026-11-21 "Yes, apply both": 3h -> 12h, late entry 6 to 12h still averaged about 100bp)
  stop_bps: 300,            // hard stop against our entry (exit backtest 2026-11-21: 250 to 400 cost 0bp on lab trades)
  trail_act_bps: 400,       // once the trade has been this far in profit ...
  trail_bps: 200,           // ... close when it gives back this much from the peak (w400/200: fwd -1.8bp, recent +0.7bp;
                            //     tighter trails cut the forward champions 63.6 -> 23bp, docs in scripts/fcopp/dir-exit-bt.md)
  // time expiry extension (owner 2026-11-30 "전략시간 만료로 인해서 손실 ... 잘 적용될 수 있도록"): at exit_at a position
  // already time_ext_act_bps in profit is not closed; it gets max(time_ext_min_s, time_ext_frac x its hold) more (cap
  // time_ext_max_s, never past MAX_HOLD_H from entry) and closes when it gives back time_ext_give_bps from the best move
  // since expiry, or falls to time_ext_floor_bps (fees covered), or the extra time ends. Underwater = closed at expiry as
  // before. Evidence (paper trades 11-20..11-30 replayed on Binance 1m): extending profitable trades +1.6bp per extended
  // trade (daily t 4.9); holding or cutting losers early was worse (-1.4 to -7.2bp), so losers keep the plain time close.
  time_ext_act_bps: 20,
  time_ext_give_bps: 15,
  time_ext_floor_bps: 11,
  time_ext_frac: 0.25,
  time_ext_min_s: 300,
  time_ext_max_s: 4 * 3600,
  watch_s: 60,              // dirwatch.mjs checks open positions and promoted cells' signals this often
  // crash guard (owner 2026-11-21 "역대급 하락장 ... 고려"): no NEW entry while BTC is down this much over crash_win_h hours.
  // Held positions keep every exit. Evidence (scripts in docs/fcdir2-crash-2026-11-21.md): in the last four BTC 7d <= -10%
  // episodes both a long and a short entered inside the crash lost on average. Value set 2026-11-21 (owner "숫자는 합리적인거 판단해서 트레이딩 진행"): -10% / 168h = the crash regime the analysis measured.
  crash_btc_ret: -0.10,
  crash_win_h: 168,
  // fast windows (owner 2026-11-21 "7일만 넣어서는 안되고 ... 몇분 몇시간 동안 폭락 ... 즉각적으로"): BTC over minutes, hours and a day.
  // Each threshold = about the 1% worst BTC return of that window on HL 1h bars 2026-04-26..11-21 (5,000 bars:
  // 1h p1 -1.24%, 4h p1 -2.28%, 24h p1 -5.43%; 15m from the 1h open->low p2 -1.31% scaled down). Values delegated to the agent
  // (owner "숫자는 합리적인거 판단해서"). Any hit = no new entry; a fast hit keeps the guard on crash_cool_h after it clears.
  crash_fast: Object.freeze([
    Object.freeze({ win_m: 15, ret: -0.010 }),   // drop from the highest BTC mid seen in the last 15 minutes (dirwatch ring)
    Object.freeze({ win_h: 1, ret: -0.0125 }),
    Object.freeze({ win_h: 4, ret: -0.023 }),
    Object.freeze({ win_h: 24, ret: -0.055 }),
  ]),
  crash_cool_h: 2,
  // per coin: a coin down this much over the last hour (forming bar) gets no new entry on either side (universe 1h p1 -2.88%)
  crash_coin_1h: -0.03,
  max_day_loss_pct: 0.05,   // of HL equity, same share as the pair exec
  aware_max_h: 6,
  aware_who: Object.freeze(['run.mjs', 'pulse.mjs']),
  fill_tol: 0.02,
  gone_recheck_ms: 3000,    // a position the venue no longer holds, with no closing fill seen, is read again after this
  gone_every_ms: 120_000,   // the scalp runner and dirwatch compare each live book with the venue this often
});

export const newDirBook = () => ({ version: DIR_EXEC.version, open: {}, closed: [], days: {}, used: {} });
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const r2 = (x) => Math.round(x * 100) / 100;
// cell trail give: fixed trail_give, or a share of the peak when the order carries trail_frac (explore E exit, owner 2026-11-24)
// Exit settings the position carried, copied onto its close row so a live vs replay audit can tell which exit ran (2026-11-24).
export const exitTag = (pos) => Object.fromEntries(['trail_act', 'trail_give', 'trail_frac', 'be_act', 'be_bps', 'tp', 'stop'].filter((k) => pos[k] != null && pos[k] !== 0).map((k) => [k, pos[k]]));
// time expiry (see DIR_EXEC time_ext_*): null = hold on (extended), else the close reason. Sets pos.ext_until / ext_peak
// the first time a profitable position reaches exit_at; the book is written after every step, so the state survives.
export function timeExt(pos, fav, mid, now, lim = DIR_EXEC) {
  if (!pos.ext_until) {
    if (!(mid && lim.time_ext_act_bps > 0 && fav >= lim.time_ext_act_bps)) return { reason: 'time' };
    const start = pos.lab_ts ? pos.lab_ts * 1000 : pos.at || pos.exit_at;
    const hold = Math.max(0, pos.exit_at - start);
    const add = Math.min(lim.time_ext_max_s * 1000, Math.max(lim.time_ext_min_s * 1000, lim.time_ext_frac * hold));
    const until = Math.min(pos.exit_at + add, start + MAX_HOLD_H * 3600_000);
    if (!(until > now)) return { reason: 'time' };
    pos.ext_until = until; pos.ext_peak = r2(fav);
    return null;
  }
  if (!mid) return now >= pos.ext_until ? { reason: 'time_ext' } : null;
  const peak = Math.max(pos.ext_peak ?? fav, fav);
  pos.ext_peak = r2(peak);
  if (fav <= Math.max(lim.time_ext_floor_bps, peak - lim.time_ext_give_bps)) return { reason: 'time_trail', peak_bps: r2(peak), fav_bps: r2(fav) };
  if (now >= pos.ext_until) return { reason: 'time_ext', fav_bps: r2(fav) };
  return null;
}
// time expiry extension state (direxec timeExt sets ext_until / ext_peak on the position it plans): dirwatch's 1 s loop plans on a
// copy and the minute tick returns without a write when nothing trades, so both carry the state back to the book file
const extKey = (p) => `${p.side}:${p.px}`;
export const extDirty = (open, seen) => Object.entries(seen).some(([c, v]) => open[c] && extKey(open[c]) === extKey(v) && v.ext_until
  && (open[c].ext_until !== v.ext_until || (v.ext_peak ?? 0) > (open[c].ext_peak ?? -1e9) + 0.5));
export function extCopy(open, seen) {
  for (const [c, v] of Object.entries(seen)) {
    const p = open[c];
    if (!p || !v.ext_until || extKey(p) !== extKey(v)) continue;
    p.ext_until ||= v.ext_until;
    p.ext_peak = Math.max(p.ext_peak ?? -1e9, v.ext_peak ?? -1e9);
  }
  return open;
}

export const trailGive = (pos, peak) => Math.max(pos.trail_give || 0, (pos.trail_frac > 0 ? pos.trail_frac * peak : 0));
const r6 = (x) => Math.round(x * 1e6) / 1e6;
export const bookFile = (mode) => fp(mode === 'live' ? 'dir_book.json' : 'dir_book_dry.json');
// fc-plan stage 1 item 5: a book file that exists but does not parse is not a new empty book. The bad file is kept as
// .corrupt-<mtime> (once), and the book comes back marked corrupt: stepDir sends no new entry on it (미확인) until owner
// looks; the venue reconcile still stops on any position the empty book does not know. A missing file is a new book.
export function loadDirBook(file) {
  let txt;
  try { txt = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return newDirBook(); return { ...newDirBook(), corrupt: { at: Date.now(), error: String(e.code || e.message).slice(0, 80) } }; }
  // A book that has open but lacks days / used / closed (a hand written or foreign file) got those filled in before use:
  // 2026-12-03 a book without days crashed every fcdir run at `book.days[...]`.
  try { const b = JSON.parse(txt); if (b && typeof b === 'object' && b.open && typeof b.open === 'object') { b.days ||= {}; b.used ||= {}; b.closed ||= []; return b; } } catch { /* below */ }
  let kept = null;
  try { const m = Math.round(fs.statSync(file).mtimeMs); kept = `${file}.corrupt-${m}`; if (!fs.existsSync(kept)) fs.copyFileSync(file, kept); } catch { /* keep going, still corrupt */ }
  return { ...newDirBook(), corrupt: { at: Date.now(), kept: kept ? path.basename(kept) : null } };
}

// ── mode ────────────────────────────────────────────────────
export function readDirMode() {
  const m = readJ(fp('dir_exec.json'), {}) || {};
  const stop = fs.existsSync(fp('dir_exec.STOP')) || fs.existsSync(fp('exec.STOP'));
  let mode = stop ? 'off' : ['dry', 'live'].includes(m.mode) ? m.mode : 'off';
  const refused = mode === 'live' && !liveApproved(m);
  if (refused) mode = 'off';
  return { mode, stopped: stop, refused: refused ? 'live without approved_by_owner and approved_at' : null, set_mode: m.mode ?? 'off', approved_by_owner: m.approved_by_owner ?? null, approved_at: m.approved_at ?? null };
}
export function setDirMode(mode, note = '', approval = null) {
  if (!['off', 'dry', 'live'].includes(mode)) throw new Error(`mode must be off, dry or live, got ${mode}`);
  if (mode === 'live' && !liveApproved(approval)) throw new Error('live refused: approved_by_owner and approved_at are required');
  const next = { mode, armed_at: new Date().toISOString(), note, ...(mode === 'live' ? { approved_by_owner: approval.approved_by_owner.trim(), approved_at: approval.approved_at } : {}) };
  writeJ(fp('dir_exec.json'), next);
  if (mode !== 'off') fs.rmSync(fp('dir_exec.STOP'), { force: true });
  appendL(fp('dir_exec.jsonl'), { at: Date.now(), kind: 'mode', to: mode, note });
  return next;
}
export function stopDir(note = '') {
  fs.writeFileSync(fp('dir_exec.STOP'), `${new Date().toISOString()} ${note}\n`);
  appendL(fp('dir_exec.jsonl'), { at: Date.now(), kind: 'stop', note });
}

// per venue stop (lim.venue_stop): only that venue's scalp book stops; clear by deleting the file after checking the venue
export const venueStopFile = (v) => fp(`dir_exec_${v}.STOP`);
export const venueStopped = (v) => fs.existsSync(venueStopFile(v));
export function stopVenue(v, note = '') {
  fs.writeFileSync(venueStopFile(v), `${new Date().toISOString()} ${note}\n`);
  appendL(fp('dir_exec.jsonl'), { at: Date.now(), kind: 'stop', venue: v, note });
}

// both resident engines must carry the reconcile that counts dir_book.json
// minLv: DIR_AWARE_LV (exec.mjs) for a book the older reconcile does not count (the Lighter scalp book, 2026-11-22)
export function awareOk(now = Date.now(), lim = DIR_EXEC, m = readJ(fp('dir_aware.json'), {}) || {}, minLv = 0) {
  const missing = lim.aware_who.filter((w) => !(m[w]?.at && now - m[w].at <= lim.aware_max_h * 3600_000 && (m[w].lv || 0) >= minLv));
  return { ok: missing.length === 0, missing };
}

// the mode a step really runs in: live waits for both engines to count this book
export function effectiveMode(m = readDirMode(), aware = awareOk()) {
  if (m.mode === 'live' && !aware.ok) return { mode: 'dry', held: `restart needed for ${aware.missing.join(', ')}` };
  return { mode: m.mode, held: null };
}
// every fill, forever (book.closed is trimmed, this is not)
export const ledgerFile = (mode) => fp(mode === 'live' ? 'dir_trades.jsonl' : 'dir_trades_dry.jsonl');

// favourable move in bp for a position at mid
export const favBps = (pos, mid) => (mid ? pos.side * (mid - pos.px) / pos.px * 1e4 : 0);

// ── plan (pure) ─────────────────────────────────────────────
// fam: judgeFamily + signals {coin: {vid, side, ts_in, entry}}; mids {coin: px}
// one action per coin per run: a lab flip closes now and the new side opens on the next run
// watchOnly (dirwatch.mjs, every minute): only the protective exits, never an entry or a lab exit
// accountStop: a reason string from the account loss guard (lib/fcreal/cum.mjs accountGuard, fc-plan item 6) = no new entry
//   on any family and either side, exits unchanged (the crash guard short exception below does not apply to it)
// noEntry: a reason string (crash guard) = no new entry, exits unchanged
//   except a short of a dir family (owner 2026-11-21 "추천대로 적용"): the gate already passed that side (sideOn above), a
//   crash favours it, so the crash guard blocks longs and every scalp entry only; coinBlock (coin 1h drop) still blocks both
// a position may carry its cell's own exits: stop (price, the cell's S x ATR stop) and exit_at (ms, the cell's H bars),
// every live entry carries exit_at <= ts_in + MAX_HOLD_H (owner 2026-11-21 보유 24시간 이하 단타만; a lab mirror variant can hold
// for days, so it is closed at 24 h even if the lab trade is still open),
// both checked every minute so the close is immediate instead of waiting for the hourly replay; a scalp position also
// carries tp (price, take profit) and fam ('scalp'), and its signal max_age_s (seconds, a scalp is not chased)
// hf-1 live state (owner 2026-11-30): apply flags the hourly judge writes (scalp/hourfix.json) + the HL funding snapshot the
// scalp runner writes (scalp/funding_hl.json). Cached 60 s. Missing files = hf-1 off, hc-1 time exits still apply.
let hfCache = { at: 0, st: null };
export function hourFixState(now = Date.now()) {
  if (now - hfCache.at < 60_000) return hfCache.st;
  const j = readJ(fp('scalp/hourfix.json'), null), fund = readJ(fp('scalp/funding_hl.json'), null);
  hfCache = { at: now, st: { apply: j?.apply || null, fund } };
  return hfCache.st;
}
export function planDir({ fam, book, mids, now, lim = DIR_EXEC, dayLossHit = false, watchOnly = false, noEntry = null, coinBlock = null, accountStop = null, hourSt = undefined }) {
  const acts = [];
  if (!fam) return acts;
  for (const coin of fam.coins) {
    const sig = fam.signals?.[coin] || { side: 0 };
    const pos = book.open[coin];
    const mid = mids[coin];
    if (pos) {
      // a scalp position (pos.fam 'scalp') and the other families' positions share one book: a run of the other side
      // never lab exits it, only the protective exits below apply
      const mine = (pos.fam === 'scalp') === (fam.id === 'scalp');
      const labGone = !watchOnly && mine && (sig.side !== pos.side || sig.ts_in !== pos.lab_ts);
      const fav = favBps(pos, mid);
      const peak = Math.max(pos.peak_bps || 0, fav);
      // hf-1 / hc-1: a hold near the funding hour keeps the position past its paper twin's exit (no lab exit, no time exit);
      // a close is the hour aware time exit. Protective stops, tp and trails keep running.
      const hf = pos.fam === 'scalp' ? hourFixAct(pos, now, hourSt === undefined ? hourFixState(now) : hourSt) : null;
      if (labGone && !hf?.hold) acts.push({ coin, kind: 'close', reason: 'lab_exit' });
      else if (mid && -fav >= lim.stop_bps) acts.push({ coin, kind: 'close', reason: 'stop', adverse_bps: r2(-fav) });
      else if (mid && pos.stop > 0 && (pos.side === 1 ? mid <= pos.stop : mid >= pos.stop)) acts.push({ coin, kind: 'close', reason: 'cell_stop', stop: pos.stop });
      else if (mid && pos.tp > 0 && (pos.side === 1 ? mid >= pos.tp : mid <= pos.tp)) acts.push({ coin, kind: 'close', reason: 'tp', tp: pos.tp });
      else if (hf?.close) acts.push({ coin, kind: 'close', reason: hf.reason });
      else if (pos.exit_at && now >= pos.exit_at && !hf?.hold) {
        const ext = timeExt(pos, fav, mid, now, lim);
        if (ext) acts.push({ coin, kind: 'close', ...ext });
      }
      // breakeven lock (K cells, owner 2026-11-23 "본전 잠금"): once the peak reached be_act, close when the move falls back to be_bps
      else if (mid && pos.be_act > 0 && peak >= pos.be_act && fav <= pos.be_bps) acts.push({ coin, kind: 'close', reason: 'cell_be', peak_bps: r2(peak), fav_bps: r2(fav) });
      // a cell's own trail (scalp T trail) first, then the DIR_EXEC trail every position has
      else if (mid && pos.trail_act > 0 && peak >= pos.trail_act && fav <= peak - trailGive(pos, peak)) acts.push({ coin, kind: 'close', reason: 'cell_trail', peak_bps: r2(peak), fav_bps: r2(fav) });
      else if (mid && peak >= lim.trail_act_bps && fav <= peak - lim.trail_bps) acts.push({ coin, kind: 'close', reason: 'trail', peak_bps: r2(peak), fav_bps: r2(fav) });
      continue;
    }
    if (watchOnly) continue;
    if (!sig.side || !sig.ts_in || !sideOn(fam, sig.side)) continue;   // dir-4: the signal's own side must be on
    if (book.used?.[coin] === sig.ts_in) continue;             // this lab trade was already taken
    const age = now / 1000 - sig.ts_in;
    if (sig.max_age_s > 0 && age > sig.max_age_s) { acts.push({ coin, kind: 'skip', why: `signal ${Math.round(age)}s old > ${sig.max_age_s}s` }); continue; }
    if (age > lim.max_age_h * 3600) { acts.push({ coin, kind: 'skip', why: `lab trade ${Math.round(age / 3600)}h old > ${lim.max_age_h}h` }); continue; }
    if (accountStop) { acts.push({ coin, kind: 'skip', why: accountStop }); continue; }
    if (dayLossHit) { acts.push({ coin, kind: 'skip', why: 'day loss cap' }); continue; }
    if (noEntry && !(sig.side === -1 && fam.id !== 'scalp')) { acts.push({ coin, kind: 'skip', why: noEntry }); continue; }
    if (coinBlock?.[coin]) { acts.push({ coin, kind: 'skip', why: coinBlock[coin] }); continue; }
    if (!mid) { acts.push({ coin, kind: 'skip', why: 'no mid' }); continue; }
    acts.push({ coin, kind: 'open', side: sig.side, reason: sig.src || 'lab_entry', lab_ts: sig.ts_in, vid: sig.vid,
      ...(sig.stop > 0 ? { stop: sig.stop } : {}), ...(sig.tp > 0 ? { tp: sig.tp } : {}), ...(sig.trail_act > 0 ? { trail_act: sig.trail_act, trail_give: sig.trail_give, ...(sig.trail_frac > 0 ? { trail_frac: sig.trail_frac } : {}) } : {}), ...(sig.be_act > 0 ? { be_act: sig.be_act, be_bps: sig.be_bps } : {}), ...(fam.id === 'scalp' ? { fam: 'scalp' } : {}), ...(sig.explore ? { explore: true } : {}), ...(sig.measure ? { measure: true } : {}), ...(sig.bet ? { bet: true } : {}), ...(sig.pv ? { pv: true } : {}), ...(sig.lev_pick > 0 ? { lev_pick: sig.lev_pick } : {}), ...(sig.guard_at ? { guard_at: sig.guard_at } : {}), exit_at: sig.ts_in * 1000 + Math.min(sig.hold_h > 0 ? sig.hold_h : MAX_HOLD_H, MAX_HOLD_H) * 3600_000 });
  }
  return acts;
}

// 1x size: frac of equity clamped, floored to the size step; 0 under the venue minimum or above equity
export function dirSize({ equity, px, market, lim = DIR_EXEC }) {
  const usd = Math.min(lim.max_usd, Math.max(lim.min_usd, lim.frac * (equity || 0)));
  if (!(px > 0) || !market) return { size: 0, why: 'no market' };
  // lim.lev_x (scalp margin mode, owner 2026-11-23): notional may reach lev_x x equity; default stays 1x
  const lx = Number(lim.lev_x) > 1 ? Number(lim.lev_x) : 1;
  if (usd > lx * (equity || 0)) return { size: 0, why: `equity $${r2(equity || 0)} under ${lx}x $${usd}` };
  const step = Number(market.size_step) || 1e-8;
  const size = Math.floor(usd / px / step + 1e-9) * step;
  if (size * px < (Number(market.min_notional) || 10)) return { size: 0, why: `under min notional ($${r2(size * px)})` };
  return { size: r6(size), usd: r2(size * px) };
}

const fee = (venue, usd) => ((takerOf(venue)?.bps ?? 4.5) / 1e4) * usd;
// fc-plan item 3: rule versions of one dir open. entry = family, cell and signal source plus the sizing and guard limits;
// exit = the cell's exit shape (which exits it has, trail numbers, hold hours; stop and tp are prices so only their presence);
// cost = the taker fee the book charges on this venue. Prices and times of this one trade stay out, so one rule = one version.
export function dirRules(a, V, lim = DIR_EXEC) {
  const hold_h = a.exit_at && a.lab_ts ? Math.round((a.exit_at - a.lab_ts * 1000) / 60_000) / 60 : null;
  return ruleVersion({
    entry: { fam: a.fam ?? 'dir', vid: a.vid ?? null, src: a.reason ?? null, explore: !!a.explore, measure: !!a.measure, lim },
    exit: { stop: !!a.stop, tp: !!a.tp, trail_act: a.trail_act ?? null, trail_give: a.trail_give ?? null, trail_frac: a.trail_frac ?? null, be_act: a.be_act ?? null, be_bps: a.be_bps ?? null, hold_h, fill_tol: lim.fill_tol, cap_bps: lim.cap_bps },
    cost: { venue: V, taker: takerOf(V) ?? { bps: 4.5, basis: 'default' } },
  });
}
const fmtPx = (x) => String(Number(x.toPrecision(5)));

// ── positions the venue closed by itself (owner 2026-11-22 "하락청산을 맞으면 포지션이 자동으로 없어지는것 ... 모두 다 반영") ──
// A liquidation, an ADL, a close made by hand on the venue, or our own close whose reply was lost leaves the book holding a
// position the venue no longer has. Before this the reconcile read that as a mismatch and stopped the venue (or every dir
// book) and the minute watcher kept sending reduce only closes that could not fill. Now a dir position the venue holds less
// of (same side, or none) is closed in the book at the venue's closing fills (vwap of the latest opposite fills after the
// entry), reason liquidation / adl / external. With no such fill seen the venue is read a second time and must agree.
// A venue position the book does not know, or one on the other side, is never absorbed: that still stops (existing rule).
export const LIQ_KINDS = Object.freeze(new Set(['liquidation', 'liquidate', 'bust', 'busttrade', 'deleverage', 'adl', 'adltrade', 'autodeleverage']));
export const liqReason = (kind) => (kind == null ? null : /adl|deleverag/i.test(kind) ? 'adl' : LIQ_KINDS.has(String(kind).toLowerCase()) ? 'liquidation' : null);
export const GONE_KO = Object.freeze({ liquidation: '강제 청산', adl: '자동 감축(ADL)', external: '외부 청산' });
export function pairWantOn(pairBook, V) {
  const w = {};
  for (const p of pairBook?.open || []) {
    if (p.mode === 'dry') continue; // a dry pair leg never reaches the venue (2026-11-23 extended stopped on dry XMR·ZRO)
    if (p.long?.venue === V) w[`${V}:${p.long.sym}`] = (w[`${V}:${p.long.sym}`] || 0) + p.long.size;
    if (p.short?.venue === V) w[`${V}:${p.short.sym}`] = (w[`${V}:${p.short.sym}`] || 0) - p.short.size;
  }
  return w;
}
// pure: the dir positions on venue V the venue holds less of. have = {`${V}:${sym}`: signed size}
export function gonePositions({ book, have, V, pairWant = {}, lim = DIR_EXEC }) {
  const out = [];
  for (const [coin, p] of Object.entries(book.open || {})) {
    if (!p?.size || (p.venue && p.venue !== V)) continue;
    const k = `${V}:${p.sym || coin}`;
    const h = (have[k] || 0) - (pairWant[k] || 0);
    if (Math.abs(h) > 1e-12 && Math.sign(h) !== Math.sign(p.side)) continue;
    const left = Math.abs(h);
    if (left >= p.size * (1 - lim.fill_tol)) continue;
    out.push({ coin, key: k, pos: p, gone: r6(p.size - left), left: r6(left) });
  }
  return out;
}
// the venue's fills since `since`, one normalized shape (lib/fcreal/fills.mjs). null when they cannot be read.
export async function venueFills(V, since, call) {
  if (V === 'hyperliquid') {
    const m = readJ(fp('hl_master.json'), null);
    const user = m?.master ?? m?.address;
    if (!user) return null;
    const { hlInfo } = await import('../hl-info.mjs');
    return normHl(await hlInfo({ type: 'userFillsByTime', user, startTime: Math.max(0, since), aggregateByTime: false }));
  }
  const r = await call({ cmd: 'fills', venue: V, since_ms: Math.max(0, since) }, { live: false, timeout: 90_000 });
  const rows = r?.result?.fills ?? (Array.isArray(r?.result) ? r.result : null);
  return r?.ok && rows ? normSidecar(V, rows) : null;
}
// pure: the closing fills of one gone position: the latest opposite side fills after the entry, up to the gone size
export function closingFills(g, fills, coin) {
  const sym = g.pos.sym || coin;
  const side = g.pos.side === 1 ? 'sell' : 'buy';
  const xs = (fills || []).filter((f) => f.sym === sym && f.side === side && f.at >= (g.pos.at || 0) - 1000).sort((a, b) => b.at - a.at);
  const use = [];
  let q = 0;
  for (const f of xs) { if (q >= g.gone * (1 - 1e-9)) break; const t = Math.min(f.size, g.gone - q); use.push({ ...f, q: t }); q += t; }
  const px = q > 0 ? use.reduce((a, f) => a + f.q * f.px, 0) / q : null;
  const fee = use.reduce((a, f) => a + (Number(f.fee_usd) || 0) * (f.q / f.size), 0);
  const liq = use.map((f) => liqReason(f.kind)).find(Boolean) ?? null;
  return { q: r6(q), px, fee_usd: r6(fee), at: use.length ? Math.max(...use.map((f) => f.at)) : null, liq, ours: use.some((f) => f.client_id), n: use.length };
}
// close the gone positions in the book; returns {closed, fills, skipped}. have: venue positions as gonePositions takes them.
// fillsOf(V, since) and reread() (-> have) are injected for tests; defaults read the venue.
export async function absorbGone({ book, have, V, now = Date.now(), call, lim = DIR_EXEC, pairWant = {}, mode = 'live', fillsOf = null, reread = null, mids = {} }) {
  const out = { closed: [], fills: [], skipped: [] };
  let gone = gonePositions({ book, have, V, pairWant, lim });
  if (!gone.length) return out;
  let fills = null;
  try { fills = await (fillsOf ?? ((v, s) => venueFills(v, s, call)))(V, Math.min(...gone.map((g) => g.pos.at || now)) - 60_000); } catch { fills = null; }
  const priced = gone.map((g) => ({ g, c: closingFills(g, fills, g.coin) }));
  // no closing fill seen for some: read the venue once more; a position it holds again is left alone (a slow state read)
  if (priced.some((x) => x.c.q < x.g.gone * (1 - lim.fill_tol)) && reread) {
    if (lim.gone_recheck_ms) await new Promise((r) => setTimeout(r, lim.gone_recheck_ms));
    let again = null;
    try { again = await reread(); } catch { again = null; }
    const still = again ? new Set(gonePositions({ book, have: again, V, pairWant, lim }).map((g) => g.coin)) : new Set();
    for (const x of priced) if (x.c.q < x.g.gone * (1 - lim.fill_tol) && !still.has(x.g.coin)) x.skip = again ? 'venue holds it again' : 'second read failed';
  } else if (!reread) for (const x of priced) if (x.c.q < x.g.gone * (1 - lim.fill_tol)) x.skip = 'no closing fill and no second read';
  const day = (book.days[dayOf(now)] ||= { pnl_usd: 0, fees_usd: 0, trades: 0 });
  for (const { g, c, skip } of priced) {
    if (skip) { out.skipped.push({ coin: g.coin, why: skip }); continue; }
    const pos = g.pos, q = g.gone;
    const px = c.px ?? mids[g.coin] ?? null;
    const reason = c.liq ?? 'external';
    const f = c.px != null ? c.fee_usd : 0;
    const pnl = px != null ? pos.side * (px - pos.px) * q - f - (pos.fee_usd || 0) * (q / pos.size) : null;
    const at = c.at ?? now;
    if (pnl != null) day.pnl_usd = r2(day.pnl_usd + pnl);
    day.fees_usd = r6(day.fees_usd + f); // r6, not cents: a $20 order on a 2.5bp venue pays $0.005, which r2 stored as 0 (2026-11-24)
    const bps = px != null ? r2(pos.side * (px - pos.px) / pos.px * 1e4) : null;
    const px_src = c.px != null ? 'venue_fills' : px != null ? 'mid' : 'unknown';
    const left = r6(pos.size - q);
    out.closed.push({ coin: g.coin, venue: V, side: pos.side, size: q, held_h: r2(((at ?? now) - (pos.at || now)) / 3600e3), entry: pos.px, exit: px, pnl_usd: pnl == null ? null : r2(pnl), bps, reason, reason_ko: GONE_KO[reason], left, peak_bps: pos.peak_bps || 0, px_src, ...(c.ours ? { own_fill: true } : {}) });
    out.fills.push({ at, seen_at: now, mode, kind: 'close', coin: g.coin, venue: V, ...(pos.sym ? { sym: pos.sym } : {}), side: pos.side, size: q, entry: pos.px, px, bps,
      net_bps: pnl != null ? r2(pnl / (q * pos.px) * 1e4) : null, pnl_usd: pnl == null ? null : r2(pnl), fee_usd: f, cid: null, reason, external: true, px_src,
      peak_bps: pos.peak_bps || 0, held_h: r2((at - pos.at) / 3600e3), vid: pos.vid, lab_ts: pos.lab_ts, left, ...(pos.lev != null ? { lev: pos.lev, eq_usd: pos.eq_usd } : {}), ...(pos.lev_set ? { lev_set: pos.lev_set } : {}), ...(pos.lev_pick ? { lev_pick: pos.lev_pick, margin_usd: pos.margin_usd } : {}), ...(pos.explore ? { explore: true } : {}), ...(pos.measure ? { measure: true } : {}), ...(pos.bet ? { bet: true } : {}), ...(pos.pv ? { pv: true } : {}), ...exitTag(pos) });
    if (left > pos.size * lim.fill_tol) book.open[g.coin] = { ...pos, size: left, fee_usd: r6((pos.fee_usd || 0) * (left / pos.size)) };
    else { delete book.open[g.coin]; book.closed.push({ ...pos, exit_px: px, exit_at: at, pnl_usd: pnl == null ? null : r2(pnl), reason, external: true }); }
    appendL(fp('dir_exec.jsonl'), { at: now, kind: 'gone', venue: V, mode, coin: g.coin, reason, size: q, px, px_src, pnl_usd: pnl == null ? null : r2(pnl) });
  }
  return out;
}
const haveOf = (V, st) => Object.fromEntries(Object.entries(st?.positions || {}).map(([s, x]) => [`${V}:${s}`, Number(x.size)]));
// one venue check for a live book (scalp runner and dirwatch, every gone_every_ms): state read, absorb, nothing else
export async function checkGone({ book, call, lim = DIR_EXEC, now = Date.now(), pairBook = undefined, mode = 'live', mids = {}, fillsOf = null }) {
  const V = lim.venue;
  const ev = { mode, at: now, opened: [], closed: [], skipped: [], errors: [], fills: [] };
  if (!Object.keys(book.open || {}).length) return ev;
  const st = await call({ cmd: 'state', venue: V }, { live: false });
  if (!st?.ok || st.result?.keys_missing || !st.result?.positions) { ev.errors.push({ error: `gone check state: ${st?.error || 'unreadable'}`.slice(0, 160) }); return ev; }
  const pw = addW(addW(pairWantOn(pairBook === undefined ? readJ(fp('exec_book.json'), null) : pairBook, V), grWOn(V)), v4WOn(V));
  const reread = async () => { const s = await call({ cmd: 'state', venue: V }, { live: false }); return s?.ok && s.result?.positions ? haveOf(V, s.result) : null; };
  const g = await absorbGone({ book, have: haveOf(V, st.result), V, now, call, lim, pairWant: pw, mode, reread, mids, fillsOf });
  ev.closed.push(...g.closed); ev.fills.push(...g.fills);
  for (const s of g.skipped) ev.skipped.push({ coin: s.coin, why: `gone check: ${s.why}` });
  return ev;
}

// ── step ────────────────────────────────────────────────────
// call: the exec sidecar (cmd state|markets|order); getMids: async (coins) -> {coin: px}; pairBook: exec_book.json
const NO_MATCH = /could not immediately match/i;
// vf-3 (2026-11-30): the live carry pair (scripts/fcopp/volfarm-live.mjs, volfarm_live.json) holds hedged legs on Pacifica
// and Ondo next to the scalp books there. Its legs count as wanted in this reconcile (and in settle / gone, like pair legs),
// the scalp book takes no entry on its coin, keys it is placing orders on right now (busy) are not reconciled, and a
// mismatch only on its keys stops the vf runner (volfarm_live.STOP), not the scalp venue.
export const VF_LIVE_FILE = 'volfarm_live.json';
export const vfStopFile = () => fp('volfarm_live.STOP');
function addW(a, b) { const w = { ...a }; for (const [k, x] of Object.entries(b)) w[k] = (w[k] || 0) + x; return w; }
// gr-3 (2026-12-01): the gaprec RWA pair runner (scripts/fcgap-live.mjs, gaplive_book.json) holds hedged legs on Extended
// and Lighter. Same treatment as vf-3: its live legs count as wanted, its busy keys are skipped, its coins are blocked for
// scalp entries, and a mismatch only on its keys stops the gr-3 runner (gaplive.STOP), not the scalp venue.
export const grStopFile = () => fp(GR_STOP);
const grBookOf = (gb) => (gb === undefined ? readJ(fp(GR_BOOK), null) : gb);
function grWOn(V, gb = undefined) { return GR3.venues.includes(V) ? grWantOn(grBookOf(gb), V) : {}; }
// vf-4 (2026-12-07): the multi venue funding carry (scripts/fcopp/vf4.mjs, vf4_live.json) holds hedged legs on Extended,
// Bybit and Pacifica. Same treatment as vf-3 and gr-3: live legs wanted, busy keys skipped, coins blocked for scalp entries,
// a mismatch only on its keys stops the vf-4 runner (vf4_live.STOP), not the scalp venue.
export const vf4StopFile = () => fp(VF4_STOP_FILE);
const v4BookOf = (b) => (b === undefined ? readJ(fp(VF4_LIVE_FILE), null) : b);
function v4WOn(V, b = undefined) { return VF4.live_venues.includes(V) ? vf4WantOn(v4BookOf(b), V) : {}; }
// ── exchange side backstop stops (owner 2026-12-15 "손절을 거래소에 미리 걸어 두는 주문") ──
// The bot still exits by polling. Each live open position also gets one reduce only stop trigger on the venue, set
// wider than the bot stop (the further of stop_bps and the cell stop, plus trig_pad_bps), so it fires only when the bot
// is down or too slow. book.trigs[coin] = { id, px, size, at }: one entry per coin; a coin no longer open is cancelled,
// a size change is cancelled and placed again. Switch off: ~/.perpdex-lab/fcopp/trig.OFF.
export const TRIG = { pad_bps: 100, retry_ms: 10 * 60_000, size_tol: 0.02 };
export function trigPlan(book, lim = DIR_EXEC, now = Date.now(), cfg = TRIG) {
  const trigs = book.trigs || {};
  const place = [], cancel = [];
  for (const [coin, t] of Object.entries(trigs)) {
    const pos = book.open[coin];
    if (!pos) { if (t.id) cancel.push({ coin, t, why: 'closed' }); continue; }
    if (t.id && Math.abs(Number(t.size) - pos.size) > pos.size * cfg.size_tol) cancel.push({ coin, t, why: 'resize' });
  }
  for (const [coin, pos] of Object.entries(book.open)) {
    const t = trigs[coin];
    if (t?.id && !cancel.some((c) => c.coin === coin)) continue;
    if (t?.err_at && now - t.err_at < cfg.retry_ms) continue;
    if (!(pos.px > 0) || !(pos.size > 0) || !pos.side) continue;
    const cellDist = pos.stop > 0 ? Math.abs(pos.stop / pos.px - 1) * 1e4 : 0;
    const dist = Math.max(lim.stop_bps || 300, cellDist) + cfg.pad_bps;
    const px = pos.px * (1 - pos.side * dist / 1e4);
    if (!(px > 0)) continue;
    place.push({ coin, sym: pos.sym || coin, side: pos.side === 1 ? 'sell' : 'buy', size: pos.size, trig_px: px, kind: 'sl', dist_bps: Math.round(dist) });
  }
  return { place, cancel };
}
export async function syncTriggers({ book, V, call, now = Date.now(), lim = DIR_EXEC, cfg = TRIG, off = null }) {
  const out = { placed: [], cancelled: [], errors: [] };
  // trig.OFF empty = every venue off; with venue names in it (one per line) only those venues are off
  if (off ?? (() => { const f = fp('trig.OFF'); if (!fs.existsSync(f)) return false; const w = fs.readFileSync(f, 'utf8').split(/\s+/).filter(Boolean); return !w.length || w.includes(V); })()) return out;
  book.trigs ||= {};
  const { place, cancel } = trigPlan(book, lim, now, cfg);
  if (cancel.length) {
    const r = await call({ cmd: 'trigcancel', venue: V, orders: cancel.map((c) => ({ sym: c.t.sym || c.coin, id: c.t.id, client_id: `${c.coin}:${c.t.id}` })) }, { live: true, timeout: 90_000 });
    const rows = Array.isArray(r?.result) ? r.result : [];
    cancel.forEach((c, i) => {
      const st = rows[i]?.status;
      if (st === 'cancelled' || st === 'gone') { delete book.trigs[c.coin]; out.cancelled.push({ coin: c.coin, why: c.why, status: st }); }
      else out.errors.push({ coin: c.coin, kind: 'trigcancel', error: String(rows[i]?.error || r?.error || st || 'no answer').slice(0, 200) });
    });
  }
  const todo = place.filter((p) => !book.trigs[p.coin]?.id);
  if (todo.length) {
    const orders = todo.map((p) => ({ sym: p.sym, side: p.side, size: p.size, trig_px: p.trig_px, kind: p.kind, client_id: `trig-${V}-${p.coin}-${now}` }));
    const r = await call({ cmd: 'trigger', venue: V, orders }, { live: true, timeout: 90_000 });
    const rows = Array.isArray(r?.result) ? r.result : [];
    todo.forEach((p, i) => {
      const x = rows[i];
      if (x?.status === 'placed' && x.id) { book.trigs[p.coin] = { id: x.id, sym: p.sym, px: Number(x.trig_px) || p.trig_px, size: Number(x.size) || p.size, dist_bps: p.dist_bps, at: now }; out.placed.push({ coin: p.coin, px: book.trigs[p.coin].px, dist_bps: p.dist_bps }); }
      else { book.trigs[p.coin] = { err_at: now, error: String(x?.error || r?.error || x?.status || 'no answer').slice(0, 200) }; out.errors.push({ coin: p.coin, kind: 'trigger', error: book.trigs[p.coin].error }); }
    });
  }
  return out;
}

// stepDir runs the trading step, then (live only, on every call, also when the step had nothing to do) keeps the
// exchange backstop stops in line with book.open. Trigger trouble goes to ev.trig, never ev.errors: the backstop must
// never stop or spam the trading path.
export async function stepDir(args) {
  const ev = await stepDirCore(args);
  const { book, mode, call, now = Date.now(), lim = DIR_EXEC } = args;
  if (mode === 'live' && book && !book.corrupt) {
    try {
      const t = await syncTriggers({ book, V: lim.venue, call, now, lim });
      if (t.placed.length || t.cancelled.length || t.errors.length) ev.trig = t;
    } catch (e) { ev.trig = { placed: [], cancelled: [], errors: [{ kind: 'trigger', error: String(e?.message || e).slice(0, 160) }] }; }
  }
  return ev;
}
async function stepDirCore({ book, mode, fam, call, getMids, now = Date.now(), lim = DIR_EXEC, functional = null, pairBook = null, watchOnly = false, noEntry = null, coinBlock = null, accountStop = null, vfBook = undefined, grBook = undefined, vf4Book = undefined }) {
  const ev = { mode, at: now, opened: [], closed: [], skipped: [], errors: [] };
  // the watcher also wakes for an order whose result is unknown (fc-plan item 5), so it is read within a minute
  if (watchOnly) fam = { coins: [...new Set([...Object.keys(book.open), ...Object.keys(book.pending || {}), ...Object.keys(book.trigs || {})])], signals: {}, on: false };
  if (mode === 'off' || !fam || (watchOnly && !fam.coins.length)) return ev;
  const live = mode === 'live';
  const V = lim.venue;
  const vfOn = VOLFARM3.venues.includes(V);
  const vfB = vfOn ? (vfBook === undefined ? readJ(fp(VF_LIVE_FILE), null) : vfBook) : null;
  const vfW = vfOn ? vfWantOn(vfB, V) : {};
  const vfBusyKeys = new Set(vfB?.busy?.until > now ? (vfB.busy.keys || []).filter((k) => k.startsWith(`${V}:`)) : []);
  const grOn = GR3.venues.includes(V);
  const grB = grOn ? grBookOf(grBook) : null;
  const grW = grOn ? grWantOn(grB, V) : {};
  const grBusy = grOn ? grBusyKeys(grB, V, now) : new Set();
  const v4On = VF4.live_venues.includes(V);
  const v4B = v4On ? v4BookOf(vf4Book) : null;
  const v4W = v4On ? vf4WantOn(v4B, V) : {};
  const v4Busy = v4On ? vf4BusyKeys(v4B, V, now) : new Set();
  const pwOf = () => addW(addW(addW(pairWantOn(pairBook ?? readJ(fp('exec_book.json'), null), V), vfW), grW), v4W);
  // lim.sym_map: coin -> venue symbol (Extended BTC-USD, Binance BTCUSDC, Bybit 1000PEPEUSDT); the book stays keyed by coin
  const symOf = (c) => lim.sym_map?.[c] || c;
  const day = (book.days[dayOf(now)] ||= { pnl_usd: 0, fees_usd: 0, trades: 0 });

  let equity = null;
  ev.fills = [];
  // the minute watcher only closes what the book holds: no state or reconcile call (the hourly step does that)
  const st = watchOnly ? null : await call({ cmd: 'state', venue: V }, { live: false });
  // fc-plan stage 1 item 4: a state without a finite equity or a position map is unknown (미확인), not 0 or "flat"
  if (st?.ok && !st.result?.keys_missing && Number.isFinite(Number(st.result?.equity))) equity = Number(st.result.equity);
  if (live && !watchOnly) {
    const posOk = st?.result?.positions && typeof st.result.positions === 'object';
    if (equity == null || !posOk) { ev.state_unknown = true; ev.errors.push({ error: `state unknown (미확인), no entry: ${st?.error || (st?.result?.keys_missing ? 'keys missing' : equity == null ? 'equity not a number' : 'positions missing')}` }); return ev; }
    settlePending({ book, state: st.result, V, now, mode, ev, pairWant: pwOf() });
    {
      const reread = async () => { const s = await call({ cmd: 'state', venue: V }, { live: false }); return s?.ok && s.result?.positions ? haveOf(V, s.result) : null; };
      const g = await absorbGone({ book, have: haveOf(V, st.result), V, now, call, lim, pairWant: pwOf(), mode, reread });
      ev.closed.push(...g.closed); ev.fills.push(...g.fills);
      for (const s of g.skipped) ev.skipped.push({ coin: s.coin, why: `gone check: ${s.why}` });
    }
    const want = addW(addW(addW(dirWant(book), vfW), grW), v4W);
    for (const p of pairBook?.open || []) {
      if (p.mode === 'dry') continue;
      if (p.long?.venue === V) want[`${V}:${p.long.sym}`] = (want[`${V}:${p.long.sym}`] || 0) + p.long.size;
      if (p.short?.venue === V) want[`${V}:${p.short.sym}`] = (want[`${V}:${p.short.sym}`] || 0) - p.short.size;
    }
    const have = Object.fromEntries(Object.entries(st.result.positions || {}).map(([s, x]) => [`${V}:${s}`, Number(x.size)]));
    const diff = [];
    const vfDiff = [];
    const grDiff = [];
    const v4Diff = [];
    for (const k of new Set([...Object.keys(want), ...Object.keys(have)])) {
      if (vfBusyKeys.has(k) || grBusy.has(k) || v4Busy.has(k)) continue; // the vf or gr runner is placing orders on it right now
      const w = want[k] || 0, h = have[k] || 0;
      const own = k in dirWant(book);
      if (Math.abs(w - h) > Math.max(Math.abs(w), Math.abs(h)) * lim.fill_tol + 1e-12) (k in vfW && !own && !(k in grW) && !(k in v4W) ? vfDiff : k in grW && !own && !(k in vfW) && !(k in v4W) ? grDiff : k in v4W && !own && !(k in vfW) && !(k in grW) ? v4Diff : diff).push(`${k} book ${r6(w)} venue ${r6(h)}`);
    }
    if (vfDiff.length) {
      fs.writeFileSync(vfStopFile(), `${new Date(now).toISOString()} reconcile ${V}: ${vfDiff.join('; ')}\n`.slice(0, 400));
      ev.errors.push({ error: `vf reconcile ${vfDiff.join('; ')}; vf runner stopped (volfarm_live.STOP), scalp ${V} keeps going` });
    }
    if (grDiff.length) {
      fs.writeFileSync(grStopFile(), `${new Date(now).toISOString()} reconcile ${V}: ${grDiff.join('; ')}\n`.slice(0, 400));
      ev.errors.push({ error: `gr reconcile ${grDiff.join('; ')}; gr-3 runner stopped (gaplive.STOP), scalp ${V} keeps going` });
    }
    if (v4Diff.length) {
      fs.writeFileSync(vf4StopFile(), `${new Date(now).toISOString()} reconcile ${V}: ${v4Diff.join('; ')}\n`.slice(0, 400));
      ev.errors.push({ error: `vf-4 reconcile ${v4Diff.join('; ')}; vf-4 runner stopped (vf4_live.STOP), scalp ${V} keeps going` });
    }
    if (diff.length) {
      // lim.venue_stop: a venue the older reconcile never counts (Binance, Bybit, 2026-11-22) stops only itself, so a stray
      // position there cannot halt every live book
      if (lim.venue_stop) { stopVenue(V, `reconcile: ${diff.join('; ')}`.slice(0, 300)); ev.errors.push({ error: `reconcile ${diff.join('; ')}; ${V} stopped` }); return ev; }
      stopDir(`reconcile: ${diff.join('; ')}`.slice(0, 300)); ev.errors.push({ error: `reconcile ${diff.join('; ')}; dir exec stopped` }); return ev;
    }
  }
  // fc-plan item 5: the minute watcher reads the venue once when an order result is unknown, before any new order
  if (live && watchOnly && Object.keys(book.pending || {}).length) {
    const s = await call({ cmd: 'state', venue: V }, { live: false });
    if (s?.ok && !s.result?.keys_missing && s.result?.positions && typeof s.result.positions === 'object') {
      settlePending({ book, state: s.result, V, now, mode, ev, pairWant: pwOf() });
      try {
        const g = await absorbGone({ book, have: haveOf(V, s.result), V, now, call, lim, pairWant: pwOf(), mode });
        ev.closed.push(...g.closed); ev.fills.push(...g.fills);
        for (const x of g.skipped) ev.skipped.push({ coin: x.coin, why: `gone check: ${x.why}` });
      } catch (e) { ev.errors.push({ error: `gone check: ${String(e?.message || e).slice(0, 160)}` }); }
    } else ev.errors.push({ error: `결과 모름 주문 확인 실패 (state ${String(s?.error || 'unreadable').slice(0, 80)}), no order on ${Object.keys(book.pending).join(',')}` });
  }
  // coins with an order whose result is still unknown, and every coin of a corrupt book, get no new order
  const block = { ...(coinBlock || {}) };
  for (const c of Object.keys(book.pending || {})) block[c] = '결과 모름 주문 확인 전 (unknown order result)';
  if (vfOn) for (const c of vfBusyCoins(vfB, now)) if (!book.open[c]) block[c] ||= 'vf 포인트 농사 코인 (vf carry pair holds it)';
  if (grOn) for (const c of grBusyCoins(grB, now)) if (!book.open[c]) block[c] ||= 'gr-3 갭 쌍 코인 (gaprec RWA pair holds it)';
  if (v4On) for (const c of vf4BusyCoins(v4B, V, now)) if (!book.open[c]) block[c] ||= 'vf-4 펀딩 캐리 코인 (vf-4 carry pair holds it)';
  if (book.corrupt && !watchOnly) {
    ev.errors.push({ error: `장부 파일 깨짐 (미확인) ${book.corrupt.kept || ''}: no new entry until checked by hand`.replace(/\s+/g, ' ') });
    for (const c of fam.coins) block[c] ||= '장부 파일 깨짐 (미확인)';
  }
  let mids;
  try { mids = await getMids(fam.coins); } catch (e) { ev.errors.push({ error: `mids: ${e.code || e.message}` }); return ev; }
  const cap = lim.max_day_loss_pct * (equity ?? 0);
  const acts0 = planDir({ fam, book, mids, now, lim, dayLossHit: cap > 0 && day.pnl_usd <= -cap, watchOnly, noEntry, coinBlock: block, accountStop: mode === 'live' ? accountStop : null });
  const acts = acts0.map((a) => (a.kind !== 'skip' && book.pending?.[a.coin] ? { coin: a.coin, kind: 'skip', why: block[a.coin] } : a));
  // remember the best favourable move so the trail survives restarts
  for (const [c, pos] of Object.entries(book.open)) if (mids[c]) pos.peak_bps = r2(Math.max(pos.peak_bps || 0, favBps(pos, mids[c])));
  for (const a of acts.filter((x) => x.kind === 'skip')) ev.skipped.push({ coin: a.coin, why: a.why });
  const todo = acts.filter((x) => x.kind !== 'skip');
  if (!todo.length) return ev;
  if (live && !liveFunctionalOk(functional, V)) { ev.errors.push({ error: `${V} not functional_ok on mainnet` }); return ev; }

  const mk = await call({ cmd: 'markets', venue: V, syms: todo.map((a) => symOf(a.coin)) }, { live: false });
  const mres = mk?.ok ? mk.result || {} : {};
  const markets = Object.fromEntries(todo.map((a) => [a.coin, mres[symOf(a.coin)]]));
  const capS = lim.cap_bps / 1e4;
  for (const a of todo) {
    const mid = mids[a.coin];
    const pos = book.open[a.coin];
    if (!mid) { ev.skipped.push({ coin: a.coin, why: 'no mid' }); continue; }
    let order;
    if (a.kind === 'close') {
      const buy = pos.side === -1;
      order = { sym: pos.sym || symOf(a.coin), side: buy ? 'buy' : 'sell', size: String(pos.size), limit_px: fmtPx(mid * (buy ? 1 + capS : 1 - capS)), reduce_only: true, client_id: `dx${a.coin}${now.toString(36)}` };
    } else {
      const sz = dirSize({ equity: equity ?? 100, px: mid, market: markets[a.coin], lim });
      if (!sz.size) { ev.skipped.push({ coin: a.coin, why: sz.why }); continue; }
      const buy = a.side === 1;
      order = { sym: symOf(a.coin), side: buy ? 'buy' : 'sell', size: String(sz.size), limit_px: fmtPx(mid * (buy ? 1 + capS : 1 - capS)), reduce_only: false, client_id: `do${a.coin}${now.toString(36)}` };
    }
    let filled, px;
    if (live) {
      let r = await call({ cmd: 'order', venue: V, orders: [order] }, { live: true });
      let x = r?.ok ? (r.result || []).find((y) => y.client_id === order.client_id) : null;
      // a close whose IOC found nothing inside the cap (a gap) retries at once with 2x then 4x the cap instead of waiting a
      // tick: 2026-11-21 kPEPE cell stop failed at 30bp and the retry 2.5 s later filled 116bp worse (2026-11-22 round)
      for (let k = 2; a.kind === 'close' && x?.error && NO_MATCH.test(String(x.error)) && k <= 4; k *= 2) {
        const buy = order.side === 'buy';
        order = { ...order, limit_px: fmtPx(mid * (buy ? 1 + capS * k : 1 - capS * k)), client_id: `${order.client_id.slice(0, 40)}r${k}` };
        r = await call({ cmd: 'order', venue: V, orders: [order] }, { live: true });
        x = r?.ok ? (r.result || []).find((y) => y.client_id === order.client_id) : null;
        ev.retries = (ev.retries || 0) + 1;
      }
      // fc-plan item 5: no reply (timeout, crash) or a reply without a known fill is unknown (결과 모름), not "no fill".
      // The coin gets no new order until a state read settles it (settlePending); a venue rejection stays an error.
      if (!r?.ok || !x || (!x.error && (x.filled == null || x.fill_src === 'unknown'))) {
        (book.pending ||= {})[a.coin] = pendingOf(a, order, pos, symOf(a.coin), mid, now, V, lim);
        ev.errors.push({ coin: a.coin, kind: a.kind, error: `결과 모름 (unknown) ${order.client_id}: ${String(x?.error || r?.error || (x ? 'fill not known' : 'no response')).slice(0, 160)}; no new order on ${a.coin} until the venue is read` });
        if (a.kind === 'open') book.used[a.coin] = a.lab_ts;
        continue;
      }
      if (x.error) { ev.errors.push({ coin: a.coin, kind: a.kind, error: String(x.error).slice(0, 200) }); if (a.kind === 'open') book.used[a.coin] = a.lab_ts; continue; }
      filled = Math.abs(Number(x.filled) || 0); px = Number(x.avg_px) || mid;
    } else { filled = Number(order.size); px = mid; }
    if (!filled) { ev.skipped.push({ coin: a.coin, why: `no fill (${a.kind})` }); if (a.kind === 'open') book.used[a.coin] = a.lab_ts; continue; }
    const f = fee(V, filled * px);
    day.fees_usd = r6(day.fees_usd + f); // r6, not cents: a $20 order on a 2.5bp venue pays $0.005, which r2 stored as 0 (2026-11-24)
    if (a.kind === 'open') {
      // leverage in the record (owner 2026-11-22 "몇배율씩 진입하는지도 ... 기록에서"): lev = notional / venue equity at entry
      // (the real exposure on a cross account), lev_set = the venue's leverage setting read back after the fill
      let levSet = null;
      if (live) { const s2 = await call({ cmd: 'state', venue: V }, { live: false }).catch(() => null); const v2 = Number(s2?.result?.positions?.[symOf(a.coin)]?.lev); levSet = Number.isFinite(v2) && v2 > 0 ? r2(v2) : null; }
      const levRow = { ...(equity > 0 ? { eq_usd: r2(equity), lev: r2(filled * px / equity) } : {}), ...(levSet ? { lev_set: levSet } : {}), ...(a.lev_pick > 0 ? { lev_pick: a.lev_pick, margin_usd: r2(filled * px / a.lev_pick) } : {}) };
      const cellExit = { ...(a.stop ? { stop: a.stop } : {}), ...(a.tp ? { tp: a.tp } : {}), ...(a.trail_act ? { trail_act: a.trail_act, trail_give: a.trail_give, ...(a.trail_frac ? { trail_frac: a.trail_frac } : {}) } : {}), ...(a.be_act ? { be_act: a.be_act, be_bps: a.be_bps } : {}), ...(a.exit_at ? { exit_at: a.exit_at } : {}), ...(a.fam ? { fam: a.fam } : {}), ...(a.explore ? { explore: true } : {}), ...(a.measure ? { measure: true } : {}), ...(a.bet ? { bet: true } : {}), ...(a.pv ? { pv: true } : {}), ...(a.guard_at ? { guard_at: a.guard_at } : {}), rules: dirRules(a, V, lim) };
      book.open[a.coin] = { coin: a.coin, venue: V, ...(symOf(a.coin) !== a.coin ? { sym: symOf(a.coin) } : {}), side: a.side, size: r6(filled), px, at: now, lab_ts: a.lab_ts, vid: a.vid, fee_usd: r6(f), peak_bps: 0, src: a.reason, ...levRow, ...cellExit };
      ev.fills.push({ at: now, mode, kind: 'open', coin: a.coin, venue: V, ...(symOf(a.coin) !== a.coin ? { sym: symOf(a.coin) } : {}), side: a.side, size: r6(filled), px, usd: r2(filled * px), fee_usd: r6(f), vid: a.vid, lab_ts: a.lab_ts, mid, src: a.reason, cid: order.client_id, ...levRow, ...cellExit });
      book.used[a.coin] = a.lab_ts;
      day.trades++;
      ev.opened.push({ coin: a.coin, venue: V, side: a.side, size: r6(filled), px, usd: r2(filled * px), vid: a.vid, ...(a.lev_pick > 0 ? { lev_pick: a.lev_pick, margin_usd: levRow.margin_usd } : {}), ...(a.measure ? { measure: true } : {}), ...(a.bet ? { bet: true } : {}), ...(a.pv ? { pv: true } : {}) });
    } else {
      const q = Math.min(filled, pos.size);
      const pnl = pos.side * (px - pos.px) * q - f - (pos.fee_usd || 0) * (q / pos.size);
      day.pnl_usd = r2(day.pnl_usd + pnl);
      const left = r6(pos.size - q);
      const bps = r2(pos.side * (px - pos.px) / pos.px * 1e4);
      ev.closed.push({ coin: a.coin, venue: V, side: pos.side, size: r6(q), entry: pos.px, exit: px, pnl_usd: r2(pnl), bps, net_bps: r2(pnl / (q * pos.px) * 1e4), reason: a.reason, left, peak_bps: pos.peak_bps || 0, held_h: r2((now - pos.at) / 3600e3), vid: pos.vid, ...(pos.lev_pick ? { lev_pick: pos.lev_pick, margin_usd: pos.margin_usd } : {}) });
      ev.fills.push({ at: now, mode, kind: 'close', coin: a.coin, venue: V, ...(pos.sym ? { sym: pos.sym } : {}), side: pos.side, size: r6(q), entry: pos.px, px, bps, net_bps: r2(pnl / (q * pos.px) * 1e4), pnl_usd: r2(pnl), fee_usd: r6(f), cid: order.client_id, reason: a.reason, peak_bps: pos.peak_bps || 0, held_h: r2((now - pos.at) / 3600e3), vid: pos.vid, lab_ts: pos.lab_ts, left, mid, ...(pos.guard_at ? { guard_at: pos.guard_at } : {}), ...(pos.rules ? { rules: pos.rules } : {}), ...(pos.lev != null ? { lev: pos.lev, eq_usd: pos.eq_usd } : {}), ...(pos.lev_set ? { lev_set: pos.lev_set } : {}), ...(pos.lev_pick ? { lev_pick: pos.lev_pick, margin_usd: pos.margin_usd } : {}), ...(pos.explore ? { explore: true } : {}), ...(pos.measure ? { measure: true } : {}), ...(pos.bet ? { bet: true } : {}), ...(pos.pv ? { pv: true } : {}), ...exitTag(pos) });
      if (left > pos.size * lim.fill_tol) book.open[a.coin] = { ...pos, size: left, fee_usd: r6((pos.fee_usd || 0) * (left / pos.size)) };
      else { delete book.open[a.coin]; book.closed.push({ ...pos, exit_px: px, exit_at: now, pnl_usd: r2(pnl), reason: a.reason }); }
    }
  }
  // a watch close the venue refused (e.g. reduce only on a position it already closed): read the venue and absorb
  if (live && watchOnly && ev.errors.some((e) => e.kind === 'close')) {
    try {
      const g = await checkGone({ book, call, lim, now, mode, mids });
      ev.closed.push(...g.closed); ev.fills.push(...g.fills); ev.skipped.push(...g.skipped);
      const gone = new Set(g.closed.filter((c) => !book.open[c.coin]).map((c) => c.coin));
      if (gone.size) ev.errors = ev.errors.filter((e) => !(e.kind === 'close' && gone.has(e.coin)));
    } catch (e) { ev.errors.push({ error: `gone check: ${String(e?.message || e).slice(0, 160)}` }); }
  }
  if (book.closed.length > 500) book.closed = book.closed.slice(-500);
  return ev;
}

// ── orders with an unknown result (fc-plan stage 1 item 5) ──
// pending[coin] keeps what the order would have done, so a hidden open fill comes back with its exits.
export function pendingOf(a, order, pos, sym, mid, now, V = null, lim = DIR_EXEC) {
  const base = { kind: a.kind, cid: order.client_id, size: Number(order.size), sym, mid, at: now };
  if (a.kind !== 'open') return { ...base, side: -(pos?.side || 0) };
  const keep = ['lab_ts', 'vid', 'stop', 'tp', 'trail_act', 'trail_give', 'trail_frac', 'be_act', 'be_bps', 'exit_at', 'fam', 'explore', 'measure', 'bet', 'pv'];
  return { ...base, side: a.side, src: a.reason, ...Object.fromEntries(keep.filter((k) => a[k] != null).map((k) => [k, a[k]])), rules: dirRules(a, V, lim) };
}
// pure on the book: settle each pending order against one venue state read. An open the venue holds (same side, up to
// the size sent) goes into the book at the venue's entry price with a fill row (adopted); none held = it did not fill.
// A close is dropped here: absorbGone, which runs right after, books whatever the venue closed. Anything else (more than
// was sent, the other side) is left to the reconcile, which stops.
export function settlePending({ book, state, V, now, mode = 'live', ev = null, pairWant = {}, lim = DIR_EXEC }) {
  const out = { adopted: [], none: [], left: [] };
  for (const [coin, p] of Object.entries(book.pending || {})) {
    if (p.kind !== 'open') { delete book.pending[coin]; out.none.push(coin); continue; }
    const k = `${V}:${p.sym || coin}`;
    const raw = state?.positions?.[p.sym || coin];
    const h = Number(raw?.size || 0) - (pairWant[k] || 0);
    if (book.open[coin]) { delete book.pending[coin]; out.left.push(coin); continue; }
    if (Math.abs(h) <= 1e-12) { delete book.pending[coin]; out.none.push(coin); ev?.skipped.push({ coin, why: `결과 모름 주문 ${p.cid}: venue holds nothing, no fill` }); continue; }
    if (Math.sign(h) !== Math.sign(p.side) || Math.abs(h) > p.size * (1 + lim.fill_tol)) { delete book.pending[coin]; out.left.push(coin); continue; }
    const size = r6(Math.abs(h));
    const epx = Number(raw?.entry_px);
    const px = Number.isFinite(epx) && epx > 0 ? epx : p.mid;
    const f = fee(V, size * px);
    const exits = Object.fromEntries(['stop', 'tp', 'trail_act', 'trail_give', 'trail_frac', 'be_act', 'be_bps', 'exit_at', 'fam', 'explore', 'measure', 'bet', 'pv', 'rules'].filter((x) => p[x] != null).map((x) => [x, p[x]]));
    book.open[coin] = { coin, venue: V, ...(p.sym && p.sym !== coin ? { sym: p.sym } : {}), side: p.side, size, px, at: p.at, lab_ts: p.lab_ts, vid: p.vid, fee_usd: r6(f), peak_bps: 0, src: p.src, adopted: true, px_src: Number.isFinite(epx) && epx > 0 ? 'venue_entry' : 'mid', ...exits };
    const day = (book.days[dayOf(p.at)] ||= { pnl_usd: 0, fees_usd: 0, trades: 0 });
    day.fees_usd = r6(day.fees_usd + f); // r6, not cents: a $20 order on a 2.5bp venue pays $0.005, which r2 stored as 0 (2026-11-24) day.trades++;
    ev?.fills.push({ at: now, mode, kind: 'open', coin, venue: V, ...(p.sym && p.sym !== coin ? { sym: p.sym } : {}), side: p.side, size, px, usd: r2(size * px), fee_usd: r6(f), vid: p.vid, lab_ts: p.lab_ts, mid: p.mid, src: p.src, cid: p.cid, adopted: true, ...exits });
    ev?.opened.push({ coin, side: p.side, size, px, usd: r2(size * px), adopted: true });
    delete book.pending[coin];
    out.adopted.push(coin);
  }
  if (book.pending && !Object.keys(book.pending).length) delete book.pending;
  return out;
}

// Telegram text for one engine step (owner 2026-11-23 "실현이나 실거래 진입이 제대로 안 뜬다"): venue, margin x leverage,
// exit reason in Korean, net bp after fees, hold time. Every number is the engine's own fill record.
export const EXIT_KO = { tp: '익절', stop: '손절', cell_stop: '손절', time: '시간 만료 청산', time_trail: '만료 연장 되돌림 익절', time_ext: '만료 연장 끝 청산', cell_be: '본전 보호 청산', cell_trail: '되돌림 익절',
  trail: '되돌림 익절', lab_exit: '신호 종료 청산', time_hour: '정각 펀딩 받고 청산', time_hour_pre: '정각 전 청산(펀딩 회피)' };
const VKO = { hyperliquid: 'HL', lighter: 'Lighter', extended: 'Extended', binance: 'Binance', bybit: 'Bybit', pacifica: 'Pacifica', ondo: 'Ondo' };
const sideKo = (s) => (s === 1 ? '롱' : '숏');
const usdS = (x) => `${x >= 0 ? '+' : '−'}$${Math.abs(x).toFixed(2)}`;
const holdKo = (h) => (!(h >= 0) ? '' : h < 1 ? `${Math.max(1, Math.round(h * 60))}분 보유` : `${Math.round(h * 10) / 10}시간 보유`);
const cellKo = (vid) => (!vid ? '' : / K /.test(vid) ? '급락 반등 칸' : '단타 칸');
const head = (tag, what, e) => `${tag} ${what} · ${VKO[e.venue] || e.venue || ''} ${e.coin} ${sideKo(e.side)}`.replace(/\s+/g, ' ').trim();
const pxS = (x) => (Number.isFinite(Number(x)) ? String(Number(Number(x).toPrecision(6))) : '?');
// an entry the engine did not make because the account read failed moved no money: log only, no Telegram line
export const NO_ENTRY_ERR = /no entry:/;
const errKo = (m) => String(m).replace(/state unknown \(미확인\), no entry:/, '잔고 조회 실패로 진입 안 함:').replace(/HL weight budget busy for collector \(waited (\d+)ms\)/, (_, ms) => `HL 요청 한도 대기 ${Math.round(ms / 1000)}초`);
// owner 2026-11-24 "실거래 오류가 뜬다": the same error on the same coin (numbers aside) goes to Telegram once an hour per
// process, not every retry (a stuck HL ACE close sent 72 lines). The log and dir_exec.jsonl still keep every retry.
export const ERR_REPEAT_MS = 3600e3;
const errSeen = new Map();
export function errFresh(mode, e, now = Date.now(), seen = errSeen) {
  const k = `${mode}|${e.coin || ''}|${e.kind || ''}|${String(e.error).replace(/[\d.]+/g, '#')}`;
  if (now - (seen.get(k) ?? -Infinity) < ERR_REPEAT_MS) return false;
  seen.set(k, now);
  return true;
}
// two lines per event (what, then numbers), a blank line between events (owner 2026-11-23 "좀 제대로 볼 수 있도록")
export function dirText(x) {
  if (!x || x.mode === 'off') return null;
  const tag = x.mode === 'live' ? '실거래' : '모의';
  const B = [];
  for (const e of x.opened) {
    const size = e.margin_usd > 0 && e.lev_pick > 0 ? `담보 $${Number(e.margin_usd).toFixed(2)} × ${e.lev_pick}배 = 포지션 $${Number(e.usd).toFixed(2)}` : `포지션 $${Number(e.usd).toFixed(2)}`;
    B.push([head(tag, '진입', e), [size, `진입가 ${pxS(e.px)}`, cellKo(e.vid), e.adopted ? '거래소에 있던 포지션 장부에 올림' : ''].filter(Boolean).join(' · ')].join('\n'));
  }
  for (const e of x.closed) {
    const bp = e.net_bps ?? e.bps, pnl = e.pnl_usd == null ? null : Number(e.pnl_usd);
    const mark = pnl == null ? '' : pnl > 0 ? ' · 이익' : pnl < 0 ? ' · 손실' : ' · 본전';
    const why = e.reason_ko ? `${e.reason_ko} (거래소가 닫음)` : EXIT_KO[e.reason] || e.reason;
    const money = pnl == null ? '실현 손익 미확인' : `실현 ${usdS(pnl)}${bp == null ? '' : ` (${bp >= 0 ? '+' : ''}${Number(bp).toFixed(1)}bp${e.net_bps != null ? ', 수수료 뒤' : ''})`}`;
    B.push([head(tag, '청산', e) + mark, [why, money, holdKo(e.held_h), e.left ? `남은 수량 ${e.left}` : ''].filter(Boolean).join(' · ')].join('\n'));
  }
  for (const e of x.errors) {
    if (NO_ENTRY_ERR.test(e.error) && !x.opened.length && !x.closed.length) continue;
    if (!errFresh(x.mode, e)) continue;
    B.push(`${tag} 오류${e.coin ? ` · ${e.coin}` : ''}\n${errKo(e.error)}`.replace(/[ \t]+/g, ' '));
  }
  return B.length ? B.join('\n\n') : null;
}

// cumulative record of every close in a ledger (dir_trades*.jsonl): count, win rate, bp, $ and by exit reason
// A close row written while the fee table said 0 (Lighter before 2026-11-22) carries fee_usd 0; it is re-netted here with
// today's taker on both legs so the totals are net of the fee the account really pays. Real fills (lib/fcreal) stay the
// truth; this is the engine's own estimate. net = pnl_usd / notional, gross = bps (price move only).
export function closeNet(r) {
  const usd = Math.abs(r.size * (r.entry ?? r.px));
  const t = takerOf(r.venue)?.bps ?? 0;
  const pnl = !r.fee_usd && t > 0 && usd > 0 ? r.pnl_usd - 2 * t / 1e4 * usd : r.pnl_usd;
  return { pnl_usd: pnl, net_bps: usd > 0 ? pnl / usd * 1e4 : (r.net_bps ?? r.bps), refeed: pnl !== r.pnl_usd };
}
export function ledgerStats(rows) {
  const c = rows.filter((r) => r.kind === 'close').map((r) => ({ ...r, ...closeNet(r) }));
  const by = {};
  for (const r of c) { const b = (by[r.reason] ||= { n: 0, pnl_usd: 0 }); b.n++; b.pnl_usd = r2(b.pnl_usd + r.pnl_usd); }
  const pnl = c.reduce((a, r) => a + r.pnl_usd, 0);
  return { opens: rows.filter((r) => r.kind === 'open').length, closes: c.length, win_rate: c.length ? r2(c.filter((r) => r.pnl_usd > 0).length / c.length) : null,
    pnl_usd: r2(pnl), fees_usd: r2(rows.reduce((a, r) => a + (r.fee_usd || 0), 0)), mean_bps: c.length ? r2(c.reduce((a, r) => a + r.bps, 0) / c.length) : null,
    mean_net_bps: c.length ? r2(c.reduce((a, r) => a + r.net_bps, 0) / c.length) : null, refeed: c.filter((r) => r.refeed).length, by_reason: by };
}
// owner 2026-12-15 "실거래 트랙킹 다시 ... 이익, 손실 기준을 0으로 해서 처음 시작하는 느낌으로, 기존 거래들은 다 펀딩 때문에
//둔 것": live_epoch.json { at } starts the live record from zero. Every reader of the live ledger (ladder stages, leverage
// evidence, day loss, drawdown stop, side and route proof, reports) sees only rows at or after it. The file keeps every row,
// so removing live_epoch.json brings the whole history back. Paper ledgers are untouched.
export const LIVE_EPOCH_FILE = () => fp('live_epoch.json');
export function liveEpoch() {
  const at = Number(readJ(LIVE_EPOCH_FILE(), null)?.at);
  return Number.isFinite(at) && at > 0 ? at : 0;
}
export const sinceEpoch = (rows, at = liveEpoch()) => (at > 0 ? rows.filter((r) => Number(r?.at) >= at) : rows);
export function readLedger(mode) {
  const rows = readL(ledgerFile(mode), Infinity);
  return mode === 'live' ? sinceEpoch(rows) : rows;
}
