// dir2 engine (owner 2026-11-21 "신호가 나오는 즉시 실행 / 자동승격 및 자동강등"): pure pieces, no I/O except the dir2 files.
// Cells = pre registered candidates (config x side), chosen on IS only by scripts/fcdir2/backtest.mjs --write-candidates and
// frozen there with their OOS trades. Every hour the runner replays each cell on HL 1h candles for the universe (that replay
// IS the always on paper book for every coin and both sides), adds the forward closes to the frozen OOS record, and judges:
//   promote   validated (OOS gate) and the 14 day brake positive
//   demote    either fails; revive is the same test passing again
// Live signals = open paper trades of promoted cells, at most one cell per coin (best IS t), opposite cells on a coin = none.
import path from 'node:path';
import { readJ, writeJ, appendL } from '../fcopp/store.mjs';
import { DIR2 } from './data.mjs';
import { prep, runCoin, judge, cfgId, DIR2_GATE, holdOk, HOLD_WHY } from './strategy.mjs';

export const CANDIDATES = path.join(DIR2, 'candidates.json');
export const STATE = path.join(DIR2, 'state.json');
export const PROMO_LOG = path.join(DIR2, 'promo.jsonl');
// crash guard cooldown after a fast drop, shared by dirwatch (minute) and the hourly runner
export const CRASH_COOL = path.join(DIR2, 'crash_cool.json');
export const readCool = () => Number(readJ(CRASH_COOL, null)?.until) || 0;
export const writeCool = (until, why) => writeJ(CRASH_COOL, { until, why, at: Date.now() });
// total open notional cap at 1x: HL equity / max_usd per position (owner 1x rule). Equity read at run time; this is the floor.
export const MAX_OPEN_FLOOR = 1;

const asTrade = ([ts_in, ts_out, bps]) => ({ ts_in, ts_out, bps });

export function replayCell(cell, P, btcKey = 'BTC') {
  const btc = P[btcKey] || null;
  const btcIdx = btc ? new Map(Array.from(btc.t, (t, i) => [t, i])) : null;
  const all = [];
  for (const [coin, p] of Object.entries(P)) for (const x of runCoin(coin, p, cell.cfg, { btc, btcIdx, only: cell.side, tail: true })) all.push(x);
  return all;
}

export function judgeCell(cell, trades, now = Date.now()) {
  const closed = trades.filter((x) => !x.open);
  const fwd = closed.filter((x) => x.ts_in > cell.frozen_at);
  const oos = [...(cell.oos_trades || []).map(asTrade), ...fwd].sort((a, b) => a.ts_in - b.ts_in);
  const recent = closed.filter((x) => x.ts_out >= now / 1000 - DIR2_GATE.window_d * 86400).sort((a, b) => a.ts_out - b.ts_out);
  const v = judge({ is: [], oos, recent });
  if (!holdOk(cell.cfg)) { v.live = false; v.why = v.why ? `${HOLD_WHY}, ${v.why}` : HOLD_WHY; }
  return { ...v, is: cell.is, fwd_n: fwd.length, open: trades.filter((x) => x.open) };
}

// pure: judged cells -> fam for stepDir
export function buildFam({ cells, universe, bookOpen = {}, maxOpen = MAX_OPEN_FLOOR }) {
  const per = {};
  for (const c of cells) {
    if (!c.verdict.live) continue;
    for (const x of c.verdict.open) {
      const cur = per[x.coin];
      if (cur && cur.side !== c.side) { per[x.coin] = { conflict: true, side: 0 }; continue; }
      if (cur?.conflict) continue;
      if (!cur || (c.is?.t ?? 0) > cur.rank) per[x.coin] = { vid: c.id, side: c.side, ts_in: x.ts_in, entry: x.entry, rank: c.is?.t ?? 0,
        ...(x.stop > 0 ? { stop: x.stop } : {}), ...(c.cfg?.H ? { hold_h: c.cfg.H } : {}), ...(x.src ? { src: x.src } : {}) };
    }
  }
  const held = Object.keys(bookOpen);
  let room = Math.max(0, maxOpen - held.length);
  const signals = {};
  // held coins keep their signal so the executor does not close them; new coins by rank until the cap
  for (const [coin, s] of Object.entries(per)) if (!s.conflict && held.includes(coin)) signals[coin] = s;
  for (const [coin, s] of Object.entries(per).filter(([k, s]) => !s.conflict && !held.includes(k)).sort((a, b) => b[1].rank - a[1].rank)) {
    if (room <= 0) break;
    signals[coin] = s; room--;
  }
  const on = (side) => cells.some((c) => c.side === side && c.verdict.live);
  return { id: 'dir2', coins: [...new Set([...universe, ...held])], signals, sides: { 1: { on: on(1) }, '-1': { on: on(-1) } }, on: on(1) || on(-1) };
}

export const readCandidates = () => readJ(CANDIDATES, null);
export const readState = () => readJ(STATE, null);

// state transitions -> log rows (pure)
export function transitions(prev, cells, now = Date.now()) {
  const was = Object.fromEntries((prev?.cells || []).map((c) => [c.id, !!c.live]));
  const rows = [];
  for (const c of cells) {
    const live = !!c.verdict.live;
    if ((was[c.id] ?? false) !== live) rows.push({ at: now, id: c.id, side: c.side, to: live ? 'live' : 'rest', why: c.verdict.why, oos: c.verdict.oos, recent: c.verdict.recent });
  }
  return rows;
}

export function saveState(cells, extra = {}) {
  const st = { at: Date.now(), ...extra, cells: cells.map((c) => ({ id: c.id, side: c.side, live: c.verdict.live, validated: c.verdict.validated, why: c.verdict.why,
    is: c.is, oos: c.verdict.oos, recent: c.verdict.recent, fwd_n: c.verdict.fwd_n, open: c.verdict.open.map((x) => ({ coin: x.coin, side: x.side, ts_in: x.ts_in, entry: x.entry, stop: x.stop })) })) };
  writeJ(STATE, st);
  return st;
}
export const logPromo = (rows) => { for (const r of rows) appendL(PROMO_LOG, r); };

export { prep, cfgId };
