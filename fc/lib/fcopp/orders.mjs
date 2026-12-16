// fc-plan stage 3 item 1: which strategy families may place NEW real orders.
// One file, FCOPP/orders.json, read every loop (no restart needed to change it):
//   { "version": 1, "allow": ["funding_carry", "points"], "approved": "owner 2026-11-xx", "note": "..." }
// No file = every family allowed (today's behavior), so shipping this code changes nothing live.
// A file that exists but cannot be read = every family blocked (fail closed: the file means someone meant to limit).
// It only blocks new live entries. Exits, paper books and collection keep running.
import fs from 'node:fs';
import { fp } from './store.mjs';

// every order path that can open a real position, keyed by the family name the allowlist uses
export const FAMILIES = Object.freeze({
  price_gap: 'pair price gap (exec.mjs runExec, fcopp-scan and fcpulse)',
  scalp_explore: '10s bar scalp exploration (fcscalp explore books)',
  scalp_gate: '10s bar scalp gate cells (fcscalp dir_book_<venue>)',
  dir: 'directional 1h gate (dirwatch)',
  dir2: 'directional fund cells (fcdir2)',
  funding_carry: 'funding carry pair (no real order path yet)',
  spot_perp: 'spot perp basis (paper only, spreal.mjs uses public endpoints)',
  points: 'delta neutral points engine (points.mjs, paper until approved)',
  scalp_measure: 'fill measurement mode (fcscalp, fixed $11, scalp/measure.json caps, pnl outside promotion)',
});

// proposed allowlist from 02-verdict.md: only families that are not a failed price prediction. NOT applied until owner writes orders.json
export const ORDERS_PROPOSED = Object.freeze({ version: 1, allow: ['funding_carry', 'spot_perp', 'points'] });

export function readOrders(file = fp('orders.json')) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { return e?.code === 'ENOENT' ? null : { broken: `orders.json 읽기 실패: ${e?.code || e?.message}` }; }
  try {
    const j = JSON.parse(raw);
    if (!Array.isArray(j?.allow)) return { broken: 'orders.json 에 allow 배열 없음' };
    return j;
  } catch (e) { return { broken: `orders.json 깨짐: ${String(e?.message || e).slice(0, 80)}` }; }
}

// null = allowed, string = why this family may not open a new real position
export function familyStop(family, cfg = readOrders()) {
  if (!cfg) return null;
  if (cfg.broken) return `${cfg.broken} (신규 실주문 전부 차단)`;
  if (!FAMILIES[family]) return `알 수 없는 전략 가족 ${family} (신규 실주문 차단)`;
  return cfg.allow.includes(family) ? null : `orders.json: ${family} 신규 실주문 허용 목록 밖`;
}

// fc-plan 04 item 6 (owner 2026-11-22 승인): the five cells the 02 verdict failed never send a real order on that venue.
// orders.json drop_cells (venue|cell id) adds to this list; it never removes from it.
export const DROP_CELLS = Object.freeze([
  'hyperliquid|scalp K rev L30 z2.5 X4h long',
  'lighter|scalp K mom L6 z2.5 X4h long',
  'lighter|scalp K rev L30 z2.5 X4h long',
]);
// null = may send, string = why this venue and cell may not open a new real position
export function cellStop(venue, cell, cfg = readOrders()) {
  const k = `${venue}|${cell?.id ?? cell}`;
  const extra = Array.isArray(cfg?.drop_cells) ? cfg.drop_cells : [];
  return DROP_CELLS.includes(k) || extra.includes(k) ? `탈락 칸 ${k} (02-verdict, 주문 경로 밖)` : null;
}

// the account guard and the family allowlist share one entry block slot (accountStop) in every planner
export const entryStop = (accountWhy, family, cfg) => accountWhy || familyStop(family, cfg);
