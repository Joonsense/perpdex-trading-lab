// Self rewriting scalp rules (owner 2026-11-22 "규칙을 스스로 고쳐쓰는 방식을 나는 원한다"). DETERMINISTIC, no LLM.
// Every EVOLVE_RULE.every_h hours the runner calls step(), which rewrites the active cell list:
//   mutate  parents = cells (base or evolved) whose forward paper on HL or Lighter has n_ev >= parent_min_ev and avg > 0,
//           scored avg x sqrt(n), top `parents`. Each parent gets up to `kids` one parameter neighbours in the fixed order
//           T, L, Z, X, fam, R, S (ordered keys step one notch either way, categorical keys take every other value). T first
//           (owner 2026-11-22 "실제 보유수익이 중요함"): tp = the cell's take profit, trail = no take profit, close 15bp under the
//           peak once 25bp in profit (rules.mjs TRAIL, owner 2026-11-22 "적절하게 이익실현", "승률과 익절이 계속", so trail is
//           born before hold), hold = no take profit, run to stop or time.
//   seed    bigmove lift_top rows (scripts/fcscalp/bigmove.mjs, reference only) map to cells: btc15 / btc60 -> mom R btc1h,
//           big5 -> mom, ret5 / ret60 -> rev L30, up_pct >= 60 long only, <= 40 short only. Rows with no mapping
//           (vol60, hour, ...) are journaled as skipped.
//   retire  a cell not live and not picked for exploration is dropped when HL n_ev >= retire_n with avg < 0 and either
//           Lighter n_ev >= retire_n with avg < 0, or Lighter too thin and HL avg < retire_hl_bad. An evolved cell older
//           than stale_d days with fewer than stale_ev events is dropped too. A retired id never comes back.
//   caps    at most max_new new cells per step, at most max_cells active cells. New ids already seen are skipped.
// What it never does: lower SCALP_GATE, widen a money cap, or promote. An evolved cell goes live only through the same
// SCALP_GATE plus min_span_d (tightening only: more cells tried = more chances for luck to pass, so it must hold for days).
// Its paper and verdicts are the ordinary paper ones; the journal (scalp/evolve.jsonl) records every birth and retirement.
import { allCells, isCrashCell, isLowVolCell, SCALP_GATE } from './rules.mjs';
import { isHourCell } from './hourfix.mjs';
import { seedOfLab } from './labseed.mjs';

export const EVOLVE_RULE = Object.freeze({
  every_h: 6, max_cells: 140, max_new: 8, parents: 3, kids: 4, parent_min_ev: 10,
  retire_n: 30, retire_hl_bad: -9, stale_d: 7, stale_ev: 5, min_span_d: 3,
});
export const SPACE = Object.freeze({
  L: [3, 6, 12, 30, 60],
  Z: [2, 2.5, 3, 4, 5],
  X: ['X60s', 'X5m', 'X30m', 'X2h', 'X4h'],
  fam: ['mom', 'rev'],
  R: ['none', 'btc24', 'btc1h'],
  S: [0, 1, -1],
  T: ['tp', 'trail', 'hold'],
});
const ORDERED = new Set(['L', 'Z', 'X']);
const KEYS = ['T', 'L', 'Z', 'X', 'fam', 'R', 'S'];

export const evoGate = (g = SCALP_GATE) => ({ ...g, min_span_d: EVOLVE_RULE.min_span_d });
export const isEvolved = (id) => String(id).startsWith('scalp E ');
export const evoId = (c) => `scalp E ${c.fam} L${c.L} z${c.Z} ${c.X} ${c.R}${c.S === 1 ? ' long' : c.S === -1 ? ' short' : ''}${c.T === 'hold' || c.T === 'trail' ? ` ${c.T}` : ''}`;
const mk = (c, from) => {
  const cell = { fam: c.fam, L: c.L, Z: c.Z, X: c.X, R: c.R || 'none', S: c.S || 0, T: c.T || 'tp' };
  return { ...cell, id: evoId(cell), from };
};

// one parameter neighbours of a cell, in the fixed key order
export function neighbours(cell) {
  const base = { fam: cell.fam, L: cell.L, Z: cell.Z, X: cell.X, R: cell.R || 'none', S: cell.S || 0, T: cell.T || 'tp' };
  const out = [];
  for (const k of KEYS) {
    const vals = SPACE[k];
    const i = vals.indexOf(base[k]);
    const next = ORDERED.has(k) ? (i < 0 ? [] : [vals[i - 1], vals[i + 1]].filter((v) => v !== undefined)) : vals.filter((v) => v !== base[k]);
    for (const v of next) out.push(mk({ ...base, [k]: v }, cell.id));
  }
  return out;
}

// bigmove lift row -> a seed cell, or null with the reason
// ev-2 (owner 2026-11-29 "전략은 계속해서 쓸만한거 쌓이고 ... 누적"): a row with up_pct 40..60 (a big move after which the
// coin went either way) used to be skipped (84 rows by gen 28). The move itself still marks a tradable moment, only the
// side is open, so it now seeds both a long and a short child and the paper book decides. Per side the mapping is the same.
const seedCell = (row, side, from) => {
  if (row.feat === 'btc15' || row.feat === 'btc60') return mk({ fam: 'mom', L: 6, Z: 2.5, X: 'X30m', R: 'btc1h', S: side }, from);
  if (row.feat === 'big5') return mk({ fam: 'mom', L: 6, Z: 2.5, X: 'X5m', R: 'none', S: side }, from);
  if (row.feat === 'ret5' || row.feat === 'ret60') return mk({ fam: 'rev', L: 30, Z: 2.5, X: 'X30m', R: 'none', S: side }, from);
  return null;
};
export function seedOf(row) {
  const side = row.up_pct >= 60 ? 1 : row.up_pct <= 40 ? -1 : 0;
  const from = `lift ${row.feat} ${row.bucket}`;
  if (!seedCell(row, 1, from)) return { skip: `no mapping for ${row.feat}` };
  if (!side) return { cells: [seedCell(row, 1, `${from} both`), seedCell(row, -1, `${from} both`)] };
  return { cell: seedCell(row, side, from) };
}

const sc = (v) => (v && v.n_ev >= EVOLVE_RULE.parent_min_ev && v.avg_bps > 0 ? v.avg_bps * Math.sqrt(v.n_ev) : null);

// state {gen, last_at, born: [cell], retired: {id: {at, why}}} -> active cells (base not retired + born not retired)
export function activeCells(state, base = allCells()) {
  const ret = state?.retired || {};
  return [...base.filter((c) => !ret[c.id]), ...(state?.born || []).filter((c) => !ret[c.id])];
}

// one step. verdicts / verdictsL: id -> judgeRegimes (A stats at top level) on HL and Lighter paper.
// keep: ids that must stay (live or picked). -> {state, born, retired, skipped}
export function step({ state, verdicts = {}, verdictsL = {}, lift = [], lab = [], keep = new Set(), now = Date.now(), base = allCells(), r = EVOLVE_RULE }) {
  const st = { gen: state?.gen ?? 0, last_at: state?.last_at ?? 0, born: [...(state?.born || [])], retired: { ...(state?.retired || {}) } };
  const active = activeCells(st, base);
  const seen = new Set([...base.map((c) => c.id), ...st.born.map((c) => c.id), ...Object.keys(st.retired)]);
  const at = new Date(now).toISOString();
  const retired = [], born = [], skipped = [];

  // retire first so the freed room can be used this step. K cells are judged on their own regime, never retired here.
  for (const c of active) {
    if (keep.has(c.id) || isCrashCell(c.id) || isLowVolCell(c.id) || isHourCell(c.id)) continue;   // K, V and H are measured on their own band
    const h = verdicts[c.id], l = verdictsL[c.id];
    let why = null;
    if (h && h.n_ev >= r.retire_n && h.avg_bps < 0) {
      if (l && l.n_ev >= r.retire_n) { if (l.avg_bps < 0) why = `HL ${h.n_ev}건 ${h.avg_bps}bp, Lighter ${l.n_ev}건 ${l.avg_bps}bp`; }
      else if (h.avg_bps < r.retire_hl_bad) why = `HL ${h.n_ev}건 ${h.avg_bps}bp < ${r.retire_hl_bad}`;
    }
    if (!why && isEvolved(c.id) && c.born_at && now - c.born_at >= r.stale_d * 86400e3 && (h?.n_ev ?? 0) < r.stale_ev && (l?.n_ev ?? 0) < r.stale_ev) why = `${r.stale_d}일 ${h?.n_ev ?? 0}건`;
    if (why) { st.retired[c.id] = { at, why }; retired.push({ id: c.id, why }); }
  }

  // candidates: parent neighbours (best parent first), then seeds
  const parents = active.filter((c) => !st.retired[c.id] && !isCrashCell(c.id) && !isLowVolCell(c.id) && !isHourCell(c.id))
    .map((c) => ({ c, s: Math.max(sc(verdicts[c.id]) ?? -Infinity, sc(verdictsL[c.id]) ?? -Infinity) }))
    .filter((x) => x.s > -Infinity).sort((a, b) => (b.s - a.s) || (a.c.id < b.c.id ? -1 : 1)).slice(0, r.parents);
  const cand = [];
  // lb-1: near pass lab rows go first (lib/fcscalp/labseed.mjs), they were already judged on a held out 40%
  for (const row of lab) {
    const s = seedOfLab(row, SPACE);
    if (s.cell) cand.push(mk(s.cell, `lab ${row.id}`)); else skipped.push({ row: `lab ${row.id}`, why: s.skip });
  }
  for (const { c } of parents) cand.push(...neighbours(c).filter((k) => !seen.has(k.id)).slice(0, r.kids));
  for (const row of lift) {
    const s = seedOf(row);
    if (s.cell) cand.push(s.cell); else if (s.cells) cand.push(...s.cells); else skipped.push({ row: `${row.feat} ${row.bucket}`, why: s.skip });
  }
  let room = Math.min(r.max_new, r.max_cells - activeCells(st, base).filter((c) => !isLowVolCell(c.id) && !isHourCell(c.id)).length);   // V and H cells sit outside the cap
  for (const k of cand) {
    if (room <= 0) break;
    if (seen.has(k.id)) continue;
    seen.add(k.id);
    const cell = { ...k, born_at: now, gen: st.gen + 1 };
    st.born.push(cell); born.push(cell); room--;
  }
  st.gen += 1; st.last_at = now;
  return { state: st, born, retired, skipped };
}

export const due = (state, now = Date.now(), r = EVOLVE_RULE) => !state?.last_at || now - state.last_at >= r.every_h * 3600e3;
