// lb-1 lab -> paper bridge (owner 2026-12-16 "A 로 진행": 연구실의 거의 통과한 결과를 모의 칸으로 자동으로).
// The headless lab (~/fcquant-lab, scripts/fcquant/labrun/bt.py) writes one row per hypothesis to
// lab/results.jsonl. A row may carry `best.live` = the live cell its best config maps to ({fam, L, Z, X, R, S, T}).
// This module turns such rows into evolve seed cells. DETERMINISTIC, no LLM, paper only: a seeded cell is an ordinary
// evolved cell, it reaches real money only through the same evoGate (SCALP_GATE + min_span_d) as every other cell.
//   near pass = verdict pass, or (n >= 30, net > 0, cost x1.5 > 0, excess over drift > 0, one coin < 60%);
//               t, top3 and halves may fail, the forward paper decides those.
//   skip      = no live mapping, a mapping outside evolve SPACE, or a K / V regime row (those cells are a fixed
//               grid already in paper, rules.mjs CRASH_GRID / low vol grid).
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const LAB_RESULTS = process.env.FCQUANT_RESULTS || join(homedir(), 'fcquant-lab', 'lab', 'results.jsonl');
export const LAB_RULE = Object.freeze({ min_n: 30, max_conc: 0.6, version: 'lb-1' });

export function nearPass(row, r = LAB_RULE) {
  if (row?.verdict === 'pass') return true;
  const b = row?.best || {};
  return (b.n ?? 0) >= r.min_n && b.net_bps > 0 && b.cost15_bps > 0 && b.excess_bps > 0 && (b.coin_conc ?? 1) < r.max_conc;
}

// space = evolve SPACE. -> {cell} | {skip}
export function seedOfLab(row, space) {
  const live = row?.best?.live;
  if (!live) return { skip: 'no live mapping' };
  if (live.regime === 'K' || live.regime === 'V') return { skip: `${live.regime} regime, fixed grid already in paper` };
  const c = { fam: live.fam, L: live.L, Z: live.Z, X: live.X, R: live.R || 'none', S: live.S || 0, T: live.T || 'tp' };
  for (const k of Object.keys(c)) if (!space[k].includes(c[k])) return { skip: `${k}=${c[k]} outside SPACE` };
  return { cell: c };
}

export function readLabRows(path = LAB_RESULTS) {
  let txt;
  try { txt = readFileSync(path, 'utf8'); } catch { return []; }
  const out = [];
  for (const l of txt.split('\n')) { if (!l.trim()) continue; try { out.push(JSON.parse(l)); } catch { /* torn line */ } }
  return out;
}

// near pass rows, newest last, one row per hypothesis id (the last one)
export function labCandidates(rows) {
  const by = new Map();
  for (const r of rows) if (r?.id) by.set(r.id, r);
  return [...by.values()].filter((r) => nearPass(r));
}
