// Lighter `fundings` history sign check (owner 2026-09-29, rule tightened the same day).
//
// Reference = the hourly live snapshots this site stores from Lighter's funding-rates endpoint
// (funding_raw ÷ 8, cross-checked against Hyperliquid, D2). For the busiest markets it pulls
// the same hours from `fundings` and scores two readings of `direction`:
//   long_is_positive  direction 'long' = longs pay (positive funding)
//   long_is_negative  direction 'long' = shorts pay
// at two alignments (history stamp = snapshot hour, or snapshot hour + 1h).
//
// Confirmed only when all of these hold:
//   the live snapshots cover at least `hours` distinct hours (default 24)
//   points with |live| in the bottom 10% are left out (near zero, the sign flips on noise)
//   at least 100 points remain
//   one reading agrees on sign in ≥ 95% of the remaining points
// Read-only: public GETs and a SELECT. The confirmed rule is written by the caller
// (scripts/check-lighter-funding-sign.mjs --write) to SIGN_FILE, which lib/venues.mjs reads.

import os from 'node:os';
import path from 'node:path';

const LIGHTER = 'https://mainnet.zklighter.elliot.ai/api/v1';
export const SIGN_FILE = process.env.LIGHTER_SIGN_FILE
  || path.join(os.homedir(), '.perpdex-lab/shared/lighter-history-sign.json');
export const RULE = { hours: 24, minPoints: 100, agree: 0.95, trim: 0.10 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function checkLighterSign(sql, { markets = 20, hours = RULE.hours } = {}) {
  const live = await sql`SELECT venue_symbol, ts, funding_1h FROM venue_market_hourly
    WHERE venue = 'lighter' AND funding_field = 'funding-rates/8h' AND funding_1h IS NOT NULL
      AND ts > now() - make_interval(hours => ${hours + 2})`;
  const liveHours = new Set(live.map((r) => r.ts.getTime())).size;
  const [latest] = await sql`SELECT max(ts) AS ts FROM venue_market_hourly WHERE venue = 'lighter'`;
  const top = await sql`SELECT venue_symbol FROM venue_market_hourly WHERE venue = 'lighter' AND ts = ${latest.ts}
    AND funding_1h IS NOT NULL ORDER BY oi_usd DESC NULLS LAST LIMIT ${markets}`;

  const det = await (await fetch(`${LIGHTER}/orderBookDetails`)).json();
  const idOf = new Map((det.order_book_details || []).map((m) => [m.symbol, m.market_id]));
  const liveBy = new Map(live.map((r) => [`${r.venue_symbol}|${r.ts.getTime()}`, r.funding_1h]));

  const end = Math.floor(Date.now() / 1000), start = end - (hours + 3) * 3600;
  const pts = { 0: [], 1: [] };
  const errors = [];
  for (const { venue_symbol: sym } of top) {
    const id = idOf.get(sym);
    if (id == null) continue;
    let hist = [];
    try {
      const d = await (await fetch(`${LIGHTER}/fundings?market_id=${id}&resolution=1h&start_timestamp=${start}&end_timestamp=${end}&count_back=${hours + 3}`)).json();
      hist = d.fundings || [];
    } catch (e) { errors.push(`${sym}: ${e.message}`); }
    await sleep(1100);
    for (const h of hist) {
      const mag = Number(h.rate) / 100;
      if (!(mag > 0)) continue;
      for (const shift of [0, 1]) {
        const at = (h.timestamp - shift * 3600) * 1000;
        const f = liveBy.get(`${sym}|${at}`);
        if (f == null || f === 0) continue; // exact zero has no sign
        pts[shift].push({ sym, ts: new Date(at), live: f, mag, direction: h.direction, histTs: new Date(h.timestamp * 1000) });
      }
    }
  }

  const score = (list) => {
    const sorted = list.slice().sort((a, b) => Math.abs(a.live) - Math.abs(b.live));
    const drop = Math.floor(sorted.length * RULE.trim);
    const kept = sorted.slice(drop);
    const cutoff = drop ? Math.abs(sorted[drop - 1].live) : 0;
    const agreePos = (p) => Math.sign(p.live) === (p.direction === 'long' ? 1 : -1);
    const pos = kept.filter(agreePos).length;
    const rule = pos >= kept.length - pos ? 'long_is_positive' : 'long_is_negative';
    const share = kept.length ? Math.max(pos, kept.length - pos) / kept.length : 0;
    const bad = kept.filter((p) => agreePos(p) !== (rule === 'long_is_positive'));
    const ratios = kept.map((p) => p.mag / Math.abs(p.live)).sort((a, b) => a - b);
    return {
      all: list.length, kept: kept.length, dropped: drop, cutoff, rule, share,
      medianRatio: ratios.length ? ratios[Math.floor(ratios.length / 2)] : null,
      mismatches: bad.sort((a, b) => a.ts - b.ts),
    };
  };
  const s0 = score(pts[0]), s1 = score(pts[1]);
  const best = s1.kept > s0.kept || (s1.kept === s0.kept && s1.share > s0.share) ? 1 : 0;
  const s = best ? s1 : s0;
  const reasons = [];
  if (liveHours < hours) reasons.push(`live snapshots cover ${liveHours} of ${hours} hours`);
  if (s.kept < RULE.minPoints) reasons.push(`${s.kept} of ${RULE.minPoints} points after the bottom-10% cut`);
  if (s.share < RULE.agree) reasons.push(`best reading agrees on ${(s.share * 100).toFixed(1)}%, needs ${RULE.agree * 100}%`);
  return {
    confirmed: !reasons.length, reasons, liveHours, hours, shift_h: best, ...s,
    byShift: { 0: s0, 1: s1 }, errors, checked_at: new Date().toISOString(),
  };
}
