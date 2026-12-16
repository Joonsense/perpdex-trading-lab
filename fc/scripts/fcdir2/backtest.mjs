#!/usr/bin/env node
// dir2 pre registered backtest (owner 2026-11-21). Pooled per side over the universe coins, IS first Binance bar (2020 backfill, 2026-11-21)..2025-10, OOS 2025-11..now,
// plus the HL candle window (the venue we trade on). Selection: per side the config with the best IS t (IS n >= 100, IS mean > 0),
// then the fixed OOS gate decides. Nothing here touches an exchange; reads dir2/bars only.
// usage: node scripts/fcdir2/backtest.mjs [--json out.json]
import fs from 'node:fs';
import { readBars, readUniverse, readFunding, DIR2 } from '../../lib/fcdir2/data.mjs';
import { prep, grid, cfgId, runCoin, judge, brief, stats, holdOk } from '../../lib/fcdir2/strategy.mjs';
import { CANDIDATES, readCandidates, readState } from '../../lib/fcdir2/engine.mjs';
import { writeJ } from '../../lib/fcopp/store.mjs';
const writeCandidates = (o) => writeJ(CANDIDATES, o);

export const SPLIT_MS = Date.UTC(2025, 10, 1);

export function backtest({ coins, src = 'bn', from = 0, stage = 1 }) {
  const P = {};
  for (const c of coins) {
    let bars = readBars(src, c);
    if (src === 'bn' && bars.length < 2000) bars = readBars('hl', c);   // not on Binance -> HL history only
    if (bars.length > 200) P[c] = prep(bars, readFunding(c));
  }
  const btc = P.BTC || null;
  const btcIdx = btc ? new Map(Array.from(btc.t, (t, i) => [t, i])) : null;
  const rows = [];
  for (const cfg of grid(stage)) for (const side of [1, -1]) {
    const tr = [];
    for (const [c, p] of Object.entries(P)) for (const x of runCoin(c, p, cfg, { btc, btcIdx, from, only: side })) if (!x.open) tr.push(x);
    tr.sort((a, b) => a.ts_in - b.ts_in);
    rows.push({ cfg, id: cfgId(cfg), side, trades: tr });
  }
  return { coins: Object.keys(P), rows };
}

export const CAND_RULE = 'per side and family top 1 by IS t (IS n>=100 mean>0 t>=2, hold <= 24h): tsmom stage 1+2, fund stage 4 forward only; validated cells kept; IS from 2020';
export const famOf = (cfg) => cfg?.fam || 'tsmom';

// pure: select() pools -> candidate cells. A cell already frozen keeps its frozen_at and OOS (its forward record goes on).
export function pickCandidates({ pools, frozen, prevCells = [], validatedIds = [] }) {
  const prevById = new Map(prevCells.map((c) => [c.id, c]));
  const cells = [];
  for (const side of [1, -1]) {
    const best = new Map();
    for (const r of pools.flatMap((s) => s[side]?.ranked || [])) {
      if (!(r.isS.t >= 2) || !holdOk(r.cfg)) continue;
      const f = famOf(r.cfg);
      if (!best.has(f) || r.isS.t > best.get(f).isS.t) best.set(f, r);
    }
    for (const [f, r] of [...best].sort((a, b) => b[1].isS.t - a[1].isS.t)) {
      const id = `${r.id} ${side === 1 ? 'L' : 'S'}`;
      const old = prevById.get(id);
      if (old) { cells.push({ ...old, family: f }); continue; }
      const fwd = f === 'fund';
      cells.push({ id, cfg: r.cfg, side, family: f, frozen_at: frozen, is: brief(r.is.map((x) => x.bps)),
        oos_trades: fwd ? [] : r.oos.map((x) => [x.ts_in, x.ts_out, x.bps]),
        ...(fwd ? { forward_only: true, oos_seen: brief(r.oos.map((x) => x.bps)) } : {}) });
    }
  }
  for (const id of validatedIds) {
    const old = prevById.get(id);
    if (old && holdOk(old.cfg) && !cells.some((c) => c.id === id)) cells.push({ ...old, family: famOf(old.cfg), kept: 'validated before the top 1 rule (2026-11-21)' });
  }
  return cells;
}

export function select(rows, split = SPLIT_MS / 1000, minIs = 100) {
  const out = {};
  for (const side of [1, -1]) {
    const cand = rows.filter((r) => r.side === side).map((r) => {
      const is = r.trades.filter((x) => x.ts_in < split), oos = r.trades.filter((x) => x.ts_in >= split);
      return { ...r, is, oos, isS: stats(is.map((x) => x.bps)) };
    });
    const ok = cand.filter((r) => r.isS.n >= minIs && r.isS.avg > 0).sort((a, b) => b.isS.t - a.isS.t);
    out[side] = { pick: ok[0] || null, ranked: ok, all: cand };
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const uni = readUniverse();
  const coins = (uni?.coins || []).map((c) => (typeof c === 'string' ? c : c.coin));
  const sideName = { 1: 'LONG', '-1': 'SHORT' };
  const report = { at: new Date().toISOString(), coins, split: new Date(SPLIT_MS).toISOString().slice(0, 10), sides: {} };
  const stage = process.argv.includes('--stage4') ? 4 : process.argv.includes('--stage2') ? 2 : 1;
  report.stage = stage;
  const bn = backtest({ coins, src: 'bn', stage });
  const hl = backtest({ coins, src: 'hl', stage });
  const sel = select(bn.rows);
  for (const side of [1, -1]) {
    const s = sel[side];
    console.log(`\n== ${sideName[side]} (IS 상위 5, OOS·HL 창 같이) ==`);
    for (const r of s.ranked.slice(0, 5)) {
      const h = hl.rows.find((x) => x.id === r.id && x.side === side);
      console.log(`${r.id.padEnd(26)} IS ${JSON.stringify(brief(r.is.map((x) => x.bps)))}  OOS ${JSON.stringify(brief(r.oos.map((x) => x.bps)))}  HL ${JSON.stringify(brief(h.trades.map((x) => x.bps)))}`);
    }
    const pos = s.all.filter((r) => stats(r.oos.map((x) => x.bps)).avg > 0).length;
    console.log(`OOS 평균 양수 설정 ${pos}/${s.all.length}`);
    const none = s.all.filter((r) => r.cfg.R === 'none').map((r) => ({ id: r.id, is: brief(r.is.map((x) => x.bps)), oos: brief(r.oos.map((x) => x.bps)) }));
    if (!s.pick) { console.log('IS 통과 설정 없음'); report.sides[side] = { pick: null }; continue; }
    const p = s.pick;
    const recentFrom = Date.now() / 1000 - 14 * 86400;
    const v = judge({ is: p.is, oos: p.oos, recent: p.trades.filter((x) => x.ts_out >= recentFrom) });
    const h = hl.rows.find((x) => x.id === p.id && x.side === side);
    const byCoin = {};
    for (const x of p.oos) (byCoin[x.coin] ||= []).push(x.bps);
    console.log(`선택 ${p.id} -> ${v.live ? 'LIVE' : v.validated ? '검증됨·휴식' : '불통과'} ${v.why || ''}`);
    console.log('OOS 코인별', Object.entries(byCoin).map(([c, b]) => `${c} ${brief(b).n}/${brief(b).avg_bps}`).join(' '));
    report.sides[side] = { pick: p.cfg, id: p.id, verdict: v, hl: brief(h.trades.map((x) => x.bps)), oos_by_coin: Object.fromEntries(Object.entries(byCoin).map(([c, b]) => [c, brief(b)])), no_regime: none };
  }
  if (process.argv.includes('--write-candidates')) {
    // 2026-11-21 owner "계열별 상위 1개로": per side and family (tsmom = stage 1 + 2, fund = stage 4) the top IS t config
    // (IS n >= 100, mean > 0, t >= 2). Fund is judged forward only (its OOS was seen before it was admitted). Cells the
    // hourly run already validated stay. OOS and forward never choose; they only gate.
    const pools = [1, 2, 4].map((stage) => select(backtest({ coins, src: 'bn', stage }).rows));
    const prev = readCandidates(), st = readState();
    const frozen = Math.floor(Date.now() / 1000);
    const cells = pickCandidates({ pools, frozen, prevCells: prev?.cells || [], validatedIds: (st?.cells || []).filter((c) => c.validated || c.live).map((c) => c.id) });
    fs.mkdirSync(DIR2, { recursive: true });
    if (prev) writeJ(`${DIR2}/candidates.pre-top1.json`, prev);
    writeCandidates({ at: new Date().toISOString(), frozen_at: frozen, split: report.split, coins, rule: CAND_RULE, cells });
    console.log(`\ncandidates ${cells.length}: ${cells.map((c) => c.id).join(' | ') || 'none'}`);
  }
  const i = process.argv.indexOf('--json');
  if (i > 0) fs.writeFileSync(process.argv[i + 1], JSON.stringify(report, null, 1));
}
