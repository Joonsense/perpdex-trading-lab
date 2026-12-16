// Points score board, read only (owner 2026-11-30 "각 거래소마다 주는 포인트나 비율이 다른데 그런것들도 비교").
// One row per points program: status, weekly pool, what it pays for, 24h venue volume, our share of the weekly volume
// per $1k traded, points per $1k where the pool is published, fee cost per $1k and fee cost per 1 ppm of weekly share.
// Points have no USD value here (owner 2026-11-30 option A: value 0, tie break only), so nothing converts to dollars.
// Pure. Inputs come from the runner (scripts/fcopp/oppboard.mjs): vol24 {venue: usd|null}, fees {venue: {maker, taker}}.
import { PROGRAMS } from './points.mjs';

export const PB_VERSION = 'pb-1';
const num = (x) => (x == null || x === '' || !Number.isFinite(Number(x)) ? null : Number(x));
const r = (x, d = 2) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10 ** d) / 10 ** d);

// '10,000,000 per week' -> 10000000; anything else -> null
export function poolPerWeek(s) {
  if (typeof s !== 'string' || !/week/i.test(s)) return null;
  const n = Number(s.replace(/[^0-9.]/g, ''));
  return n > 0 ? n : null;
}

export function pointsBoard(vol24 = {}, fees = {}, programs = PROGRAMS, now = Date.now()) {
  const rows = [];
  for (const [id, p] of Object.entries(programs)) {
    const v = p.venue, vol = num(vol24[v]), pool = poolPerWeek(p.pool);
    const f = fees[v] || {}, maker = num(f.maker), taker = num(f.taker);
    const vol7 = vol != null && vol > 0 ? vol * 7 : null;
    const active = p.status === 'active' && !(p.ended_at && now >= Date.parse(p.ended_at));
    const share = active && vol7 ? (1e6 * 1000) / vol7 : null;          // ppm of the weekly volume per $1k traded
    const pts = active && vol7 && pool ? (pool * 1000) / vol7 : null;   // points per $1k, volume only (other factors unknown)
    const cost = (bps) => (bps == null ? null : bps / 10);              // $ fee per $1k traded
    rows.push({
      id, venue: v, name: p.name, status: active ? 'active' : p.status, pool_week: pool,
      pays_for: p.pays_for || null, vol24_usd: vol == null ? null : Math.round(vol),
      vol_src: vol == null ? '미확인' : 'measured',
      share_ppm_per_1k: r(share, 3), pts_per_1k: r(pts, 2),
      maker_bps: maker, taker_bps: taker, cost_maker_per_1k: cost(maker), cost_taker_per_1k: cost(taker),
      // $ fee per ppm of weekly share at maker fill: lower is cheaper farming (null when free or unknown)
      usd_per_ppm_maker: share && maker ? r(cost(maker) / share, 3) : null,
      note: p.note || null, checked_on: p.checked_on || null,
    });
  }
  // rank: active first, then the larger share per $1k (the volume pool is the only published common factor)
  rows.sort((a, b) => (b.status === 'active') - (a.status === 'active') || (b.share_ppm_per_1k ?? -1) - (a.share_ppm_per_1k ?? -1));
  rows.forEach((x, i) => { x.rank = x.status === 'active' ? i + 1 : null; });
  return { version: PB_VERSION, at: now, usd_value: 0, rows };
}
