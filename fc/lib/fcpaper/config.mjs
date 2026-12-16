// Funding carry paper engine (fcpaper): settings. Every number here is a virtual test setting, not money.
// owner 2026-11-18 spec "Short-Horizon Funding Carry Paper Trading Engine": 8 h max hold by default,
// holds 1/2/4/8 compared, 12/24 only in a separate experiment config, taker fills, 1x.
//
// SAFETY: this engine reads stored market data and writes its own event log. It never places orders,
// never signs, never touches exec/carry.jsonl or the SWAN bridge (scripts/fcpaper.test.mjs checks it).

import os from 'node:os';
import path from 'node:path';

export const STRATEGY_VERSION = 'fc-st-1';

export const DEFAULTS = Object.freeze({
  capital_usd: 10_000,
  leg_notional_usd: 1_000,
  max_pairs: 2,
  leverage: 1,
  fill_mode: 'taker',          // 'maker' is an interface only (lib/fcpaper/fill.mjs makerFill)
  holds_h: [1, 2, 4, 8],       // holds the engine may pick from
  scan_holds_h: [1, 2, 4, 8, 12, 24], // holds shown in the scanner for comparison (12/24 are not tradable by default)
  max_hold_h: 8,
  fixed_hold_h: null,          // Strategy Lab: force one hold (still capped by max_hold_h)
  min_edge_usd: 0,             // expected net after all four fills must be above this
  // entry validation
  max_leg_spread_bps: 20,      // = lib/venues.mjs MAX_SPREAD_BPS
  max_px_gap_bps: 50,          // the two legs' quote mids must agree this closely (contract / price basis check)
  min_leg_vol24_usd: 500_000,
  min_oi_usd: 1_000_000,       // = lib/venues.mjs MIN_GAP_OI_USD
  oi_drop_abnormal: 0.5,       // OI below half its 24 h median = abnormal
  min_hist_h: 12,              // readings needed in the last 24 h to judge direction
  min_run_h: 3,                // the gap must have held its direction this many hours (funding_gap_hourly.run_h)
  stale_tick_min: 90,          // forward: data older than this opens nothing
  depth_max_age_h: 1,
  min_quote_coverage_24h: 0.75, // both legs need a stored book top in this share of the last 24 h, or the position could not be marked or exited
  exit_legs_together: true,    // exit only when both books exist (stays hedged while waiting); false = legs exit one by one
  max_fill_slip_bps: 25,       // a fill worse than this past the touch fails
  excluded_venues: ['variational'], // RFQ venue, no order API, settlement interval not always known
  // exits
  take_profit_bps: 25,         // of one leg's notional, after estimated exit cost
  stop_loss_bps: 50,
  divergence_bps: 100,         // leg mid gap widening past entry gap by this much
  imbalance_frac: 0.05,
  margin_loss_frac: 0.5,       // at 1x, a leg losing half its margin
  missing_hours_risk: 2,       // a leg without data this many hours in a row = risk event
  exit_pending_max_h: 24,      // after this the trade is marked ABNORMAL (still unconfirmed, never priced)
});

export const EXPERIMENT_LONG_HOLDS = Object.freeze({ holds_h: [12, 24], max_hold_h: 24 });

export function makeConfig(over = {}) {
  const c = { ...DEFAULTS, ...over };
  if (c.max_hold_h > 8 && !over.experiment) throw new Error('max_hold_h above 8 needs experiment:true (spec 2.1)');
  c.holds_h = c.holds_h.filter((h) => h <= c.max_hold_h);
  if (c.fixed_hold_h != null) c.holds_h = [c.fixed_hold_h];
  return Object.freeze(c);
}

export const FCPAPER_DIR = process.env.FCPAPER_DIR || path.join(os.homedir(), '.perpdex-lab', 'fcpaper');
export const HOUR = 3_600_000;
