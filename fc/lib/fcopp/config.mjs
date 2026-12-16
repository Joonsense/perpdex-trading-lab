// Opportunity engine config. Paper only: nothing here can place an order, sign, move funds or call SWAN.
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { VENUE_INFO } from '../venues.mjs';

export const HOUR = 3_600_000, DAY = 86_400_000;
import fs from 'node:fs';
// 2026-12-03: a test run (node --test sets NODE_TEST_CONTEXT) that imports this module before it set FCOPP_DIR used to
// resolve the live folder and wrote fixture books and trades into it (08:41 KST). Under the test runner an unset
// FCOPP_DIR now gives a fresh temp folder, never the live one.
const LIVE_FCOPP_DIR = path.join(os.homedir(), '.perpdex-lab', 'fcopp');
export const FCOPP_DIR = process.env.FCOPP_DIR
  || (process.env.NODE_TEST_CONTEXT ? fs.mkdtempSync(path.join(os.tmpdir(), 'fcopp-unset-test-')) : LIVE_FCOPP_DIR);
export const ENGINE_VERSION = 'opp-1';

// fc-plan stage 1 item 3: every real trade carries the version of the rules that made it.
// entry / exit / cost = short hash of the inputs that decide that part (same inputs = same version, any change = new one),
// code = the commit the running process loaded (read once at start; a later checkout is not picked up until a restart).
const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
export const ruleHash = (o) => createHash('sha256').update(JSON.stringify(canon(o ?? null))).digest('hex').slice(0, 10);
let codeSha0;
export function codeSha() {
  if (codeSha0 !== undefined) return codeSha0;
  try { codeSha0 = execFileSync('git', ['rev-parse', '--short=10', 'HEAD'], { cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null; }
  catch { codeSha0 = null; }
  return codeSha0;
}
export const ruleVersion = ({ entry, exit, cost }) => ({ entry: ruleHash(entry), exit: ruleHash(exit), cost: ruleHash(cost), code: codeSha() });

// Fixed rules, chosen before looking at outcomes and never tuned on them. Changing a value is a new ENGINE_VERSION.
export const RULES = Object.freeze({
  history_days: 30,            // look back window for "has this happened before"
  min_episodes: 5,             // fewer past episodes than this = data insufficient for the history questions
  max_per_detector: 25,        // record at most this many per detector per scan (sorted by net edge)
  stale_h: 2,                  // a reading older than this many hours is stale
  notional_usd: 1_000,         // per opportunity paper notional
  perp_margin: 1 / 3,          // capital per perp leg = notional / 3 (3x margin), ASSUMPTION
  // price gap between two perp venues (executable bid vs ask)
  pg_suspect_bps: 300,         // larger executable gaps are treated as a probable identity mismatch
  pg_max_hold_h: 24,
  // spot / perp basis and carry (index price used as the spot reference)
  sp_hold_h: 24,               // funding horizon counted in the entry edge
  sp_max_hold_h: 72,
  sp_min_oi_usd: 1_000_000,
  // funding carry (cross venue hedged pair)
  fc_hold_h: 24, fc_max_hold_h: 72,
  // stablecoin peg
  st_threshold_bps: 20, st_max_hold_h: 168,
  // shocks
  shock_oi_pct: 25, shock_px_pct: 5, shock_min_oi_usd: 2_000_000, shock_follow_h: 4,
  // shock stop loss on the hourly mark (owner 2026-11-18); only positions tagged rule='shock_stop50' use it
  shock_stop_bps: 50,
  // on chain yields
  y_min_tvl_usd: 10_000_000, y_spike_pp: 3,
  // paper validation bar for a strategy type (forward or replay paper trades, delay 1 h, costs on)
  val_min_trades: 30, val_min_episodes: 10,
});

// Control groups (owner 2026-11-19 "기각된 장부는 '대조군' 라벨을 달고 신규 진입 한도를 낮춰 노이즈를 줄여줘, 삭제 금지").
// Rejected snapshot families keep running as a baseline, at a lower rate: at most new_per_hour queued per scan and
// max_open live positions. Positions already open above the cap run to their normal exit; nothing is deleted.
export const CONTROL_GROUP = Object.freeze({
  label: '대조군',
  types: Object.freeze({
    price_gap: Object.freeze({ new_per_hour: 2, max_open: 20, why: 'snapshot mid fills, 1h delay: rejected (gap closes before the fill)' }),
    funding_carry: Object.freeze({ new_per_hour: 2, max_open: 20, why: 'snapshot funding carry: rejected (ev table no, fees eat the carry)' }),
  }),
});

// Taker fees (bps). Site venues come from lib/venues.mjs. Others are the public base tier, ASSUMED (no VIP, no rebates).
const EXT_TAKER = { binance: 5.0, bybit: 5.5, okx: 5.0, bitget: 6.0, gate: 5.0, kucoin: 6.0, mexc: 2.0, htx: 5.0, apex: 5.0, paradex: 2.0, dydx: 5.0 };
// Taker fees read from the venue's own market spec (not assumed). Paradex: GET /v1/markets fee_config, checked 2026-11-19:
// interactive (UI) taker 0, api taker 0.0002 = 2bp. An automated desk trades through the API, so 2bp.
export const SPEC_TAKER = { paradex: { bps: 2.0, checked_on: '2026-11-19', source: 'api.prod.paradex.trade/v1/markets fee_config.api_fee.taker_fee' },
  ondo: { bps: 5.0, checked_on: '2026-11-24', source: 'api.ondoperps.xyz/v1/markets takerFee 0.0005 (maker 0.0002)' } };
export const SPOT_TAKER_BPS = 10.0; // spot leg, base tier ASSUMED
// What THIS account actually pays, measured from its own fills (journal.db real_fills, fee_usd / usd on taker fills).
// Checked before the venue table: lib/venues.mjs lighter takerBps 0 is the site's Standard tier, but this account is on
// Premium (API orders) and pays 0.028%. Measured 2026-11-22: 27 Lighter fills, 2.80bp. A higher fee only tightens gates.
export const ACCOUNT_TAKER = { lighter: { bps: 2.8, checked_on: '2026-11-22', source: 'journal.db real_fills, 27 taker fills, Premium 0.028%' } };
export function takerOf(venue, category = null) {
  if (ACCOUNT_TAKER[venue]) return { bps: ACCOUNT_TAKER[venue].bps, basis: 'account_measured' };
  const v = VENUE_INFO[venue];
  if (v) return { bps: venue === 'extended' && category && /rwa|tradfi|forex|commodit|equit|index/i.test(category) && v.rwaTakerBps != null ? v.rwaTakerBps : v.takerBps, basis: 'venue_table' };
  if (SPEC_TAKER[venue]) return { bps: SPEC_TAKER[venue].bps, basis: 'venue_market_spec' };
  if (EXT_TAKER[venue] != null) return { bps: EXT_TAKER[venue], basis: 'assumed_base_tier' };
  return { bps: 6.0, basis: 'assumed_unknown_venue' };
}
export const orderApi = (venue) => (VENUE_INFO[venue] ? !!VENUE_INFO[venue].orderApi : ['binance', 'okx', 'bybit', 'bitget', 'gate', 'kucoin', 'mexc', 'htx', 'paradex', 'ondo'].includes(venue));
export const feeKnown = (t) => t.basis === 'account_measured' || t.basis === 'venue_table' || t.basis === 'venue_market_spec';

export const TYPES = ['funding_carry', 'price_gap', 'spot_perp', 'stable_peg', 'shock', 'vol_premium', 'yield_spike'];
export const STATUSES = ['new', 'analyzing', 'paper_ready', 'validated', 'unprofitable', 'insufficient'];
