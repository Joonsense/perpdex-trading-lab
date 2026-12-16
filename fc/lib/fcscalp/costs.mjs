// fc-plan step C4 (owner 2026-11-22 승인): round trip cost per venue for the scalp paper books and the order route.
// Until a venue has COST_MIN_N measured real round trips (lib/fcjournal/verdict.mjs costTable status '실측'),
// the conservative value from docs/fc-plan/02-verdict.md is charged. After that the measured round trip replaces it
// automatically. The measured table is written by `node scripts/fcjournal.mjs costs` (also run hourly by sync-real)
// to FCOPP/scalp/cost_measured.json; fcscalp re-reads it every minute.
import fs from 'node:fs';
import { fp } from '../fcopp/store.mjs';

// 02-verdict.md "1. 거래소별 실측 비용표" 보수 제안 column, approved 2026-11-22. Pacifica has no approved value
// (no real trips yet): it keeps 2 x taker + 2 x slip until owner approves one or 20 trips are measured.
export const ROUND_TRIP_BPS = Object.freeze({ hyperliquid: 22.1, lighter: 18.7, extended: 18.1, binance: 23.1, bybit: 24.1 });
export const COST_FILE = () => fp('scalp', 'cost_measured.json');
export const COST_VERSION = 'cost-1';
export const MEASURED_MAX_AGE_MS = 3 * 86_400_000;   // an older measured table is ignored (conservative value instead)

export function readMeasured(file = COST_FILE(), now = Date.now()) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!j?.rows || !(now - Date.parse(j.at) <= MEASURED_MAX_AGE_MS)) return null;
    return j;
  } catch { return null; }
}

// round trip bp for one venue: measured when that venue reached '실측', else the approved conservative value,
// else null (caller keeps its own 2 x taker + 2 x slip)
export function roundTripBps(venue, measured = null) {
  const r = measured?.rows?.[venue];
  if (r?.status === '실측' && Number.isFinite(r.measured_rt) && r.measured_rt > 0) return { bps: r.measured_rt, src: `실측 ${r.trips}건` };
  if (ROUND_TRIP_BPS[venue] != null) return { bps: ROUND_TRIP_BPS[venue], src: '보수값 (owner 2026-11-22)' };
  return null;
}

// the file body from a verdict costTable() result
export function costRecord(cost, at = new Date().toISOString()) {
  const rows = {};
  for (const [v, r] of Object.entries(cost?.rows || {})) rows[v] = { trips: r.trips, fee_fills: r.fee_fills, fee_bp: r.fee_bp, exec_extra_bp: r.exec_extra_bp, measured_rt: r.measured_rt, conservative_rt: r.conservative_rt, status: r.status };
  return { version: COST_VERSION, at, rows };
}
