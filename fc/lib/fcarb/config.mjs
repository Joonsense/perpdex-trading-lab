// fcarb: cross venue perp arbitrage paper engine (owner 2026-11-25 "차익거래 봇 ... 깃허브 인사이트를 파악해서 적용").
// Separate from fcscalp (directional). Paper only: this package never signs or sends an order.
//
// Why a new engine and not fcgap-rec (Extended x Lighter, gaprec-1): that recorder enters when the executable gap is
// wide against ZERO and pays 4 taker legs. Its forward record (11-23..11-24, 157 entries) is −3..−10bp because most
// cross venue gaps are persistent venue premia (index/mark construction, funding pressure), not mispricing, and the
// round trip of 4 taker legs is 10bp+. fcarb changes the three things that decide the result:
//   1. fair offset: the signal is the deviation of the gap from the pair's own EWMA mean, with an online AR(1) half
//      life (a deviation that does not mean revert inside the hold is not traded);
//   2. maker first: the leg on the cheaper venue rests as maker and only the other leg pays taker (Hummingbot XEMM
//      logic, re-implemented), so a round trip is about 2 taker fees instead of 4;
//   3. honest fills: maker fills only when the book trades through the price (queue at the touch is never assumed
//      filled, hftbacktest style), order and cancel latency per venue, hedge priced on the live book after the latency.
// Sources are cited as logic only (feedback_strategy_reference_logic_only): no external code was downloaded or run.
import os from 'node:os';
import path from 'node:path';

export const VERSION = 'fcarb-2';   // fcarb-2 (2026-11-25): spot venues, spot x perp basis, spot x spot, KRW premium tracking
export const ARB_DIR = process.env.FCARB_DIR || path.join(process.env.FCOPP_DIR || path.join(os.homedir(), '.perpdex-lab', 'fcopp'), 'arb');

// Fees in bp per leg. taker: measured on this account where we have fills (lib/fcopp/config.mjs ACCOUNT_TAKER and
// docs/fc-plan/02-verdict.md "실측 비용표", 2026-11-22), else the venue's base tier. maker: base tier, ASSUMED unless
// noted. src says which. A higher fee only makes the engine stricter.
export const FEES = Object.freeze({
  hyperliquid: { taker: 3.69, maker: 1.5, src: 'taker measured 53 fills; maker base tier 0.015% assumed' },
  lighter: { taker: 2.8, maker: 0.4, src: 'taker measured Premium 0.028%; maker assumed 0.004% (Premium), verify' },
  extended: { taker: 2.5, maker: 0.0, src: 'taker base 0.025% (measured 2.37); maker 0% base tier' },
  pacifica: { taker: 4.0, maker: 1.5, src: 'base tier 0.04% / 0.015% assumed' },
  binance: { taker: 4.0, maker: 0.0, src: 'USDC-M base tier assumed (taker 0.04%, maker 0)' },
  bybit: { taker: 5.5, maker: 2.0, src: 'base tier 0.055% / 0.02%' },
  // spot (owner 2026-11-25 "현물차익도"): base tier, ASSUMED, never measured on this account
  binance_spot: { taker: 10.0, maker: 10.0, src: 'spot base tier 0.1% / 0.1% (7.5 with BNB) assumed' },
  bybit_spot: { taker: 10.0, maker: 10.0, src: 'spot base tier 0.1% / 0.1% assumed' },
  hl_spot: { taker: 7.0, maker: 4.0, src: 'HL spot base tier 0.070% / 0.040% assumed' },
  upbit: { taker: 5.0, maker: 5.0, src: 'KRW market 0.05%; tracking only, never traded' },
});

// Order path latency from this Mac mini (ms): order → resting on the book, and cancel → gone. Conservative values
// until measured (fcreal fills give taker latency; see docs). Lighter adds its 300 ms taker delay on top of the net.
export const LATENCY = Object.freeze({
  hyperliquid: { order: 350, cancel: 350, taker: 350 },
  lighter: { order: 400, cancel: 400, taker: 700 },
  extended: { order: 450, cancel: 450, taker: 450 },
  pacifica: { order: 450, cancel: 450, taker: 450 },
  binance: { order: 300, cancel: 300, taker: 300 },
  bybit: { order: 300, cancel: 300, taker: 300 },
  binance_spot: { order: 300, cancel: 300, taker: 300 },
  bybit_spot: { order: 300, cancel: 300, taker: 300 },
  hl_spot: { order: 350, cancel: 350, taker: 350 },
  upbit: { order: 400, cancel: 400, taker: 400 },
});

// perp: shortable, funding. spot: long only (no borrow), no funding. track: census only (KRW books priced in USDT
// through KRW-USDT; a persistent premium of several percent would trip the cross venue outlier guard).
export const VENUE_KIND = Object.freeze({
  hyperliquid: 'perp', lighter: 'perp', extended: 'perp', pacifica: 'perp', binance: 'perp', bybit: 'perp',
  binance_spot: 'spot', bybit_spot: 'spot', hl_spot: 'spot', upbit: 'track',
});

// Order action budget per venue per minute for the quoting leg (place + cancel each count 1). Hyperliquid also has an
// address budget of about 1 action per 1 USDC traded after a 10k buffer: a quoting leg that churns there burns it, so
// HL gets the lowest action budget and is preferred as the TAKER (hedge) side.
export const ACTIONS_PER_MIN = Object.freeze({ hyperliquid: 20, lighter: 60, extended: 60, pacifica: 40, binance: 60, bybit: 60, binance_spot: 60, bybit_spot: 60, hl_spot: 20, upbit: 0 });

// Venues where we hold an account (paper still runs every venue; this only labels buckets as live possible).
export const ACCOUNT_VENUES = Object.freeze(['hyperliquid', 'lighter', 'extended', 'pacifica', 'bybit', 'binance']);

export const P = Object.freeze({
  notional_usd: 100,        // per leg, same as gaprec-1 so the two records compare
  tick_ms: 100,             // engine step
  sample_ms: 1_000,         // basis model sample (mid gap)
  ar_sample_ms: 10_000,     // AR(1) half life sample
  mu_half_life_s: 1_800,    // fair offset EWMA half life (30 min)
  var_half_life_s: 1_800,
  ar_window: 360,           // AR(1) samples kept (1 h at 10 s)
  warm_samples: 600,        // basis samples before a pair may trade (10 min)
  ar_min: 60,               // AR samples before a half life is trusted
  max_book_age_ms: 2_000,   // a side older than this (local receive time) is not priced
  max_feed_lag_ms: 1_500,   // venue clock lag (receive − exchange ts, rolling median) above this: venue not traded
  outlier_bps: 150,         // venue mid this far from the cross venue median is a bad quote (fcscalp qg-1 rule)
  // entry
  z_enter: 2.0,             // |deviation| / sigma
  z_max: 12,                // beyond this the gap is a broken quote or a regime break, not noise to fade (smoke 11-24: ETHFI z 30 → orphan −18.9 bp)
  min_edge_bps: 2.0,        // expected net after every cost, at the price we would get
  max_half_life_s: 1_800,   // the deviation must revert on this scale (AR(1))
  hold_target_s: 900,       // expected hold used for the funding term and partial reversion
  // quoting (maker leg)
  refresh_bps: 1.0,         // requote when the required price moves this much (Hummingbot order_refresh_tolerance)
  quote_max_age_ms: 30_000, // a resting quote is refreshed at least this often
  hedge_slip_buffer_bps: 1.0, // extra cushion for the hedge leg on top of its live VWAP (Hummingbot slippage_buffer)
  vol_latency_k: 1.0,       // + k * sigma_1s * sqrt(hedge latency s) for the move during the hedge latency
  // exit
  exit_z: 0.25,             // deviation back within this many sigma of the fair offset: take it
  stop_z: 6.0,              // deviation runs this far the wrong way: close both legs as taker (regime break)
  max_hold_s: 4 * 3600,
  maker_exit_s: 120,        // try the maker exit this long before falling back to taker both legs
  // risk
  max_open: 6,              // pairs open at once (paper)
  max_per_coin: 1,
  max_leg_naked_ms: 3_000,  // a filled maker leg whose hedge has not filled by then is unwound as taker (logged orphan)
  max_quotes: 12,           // resting quotes at once
  // from the GitHub survey (2026-11-25, logic only; see docs/fcarb/insights.md)
  persist_ms: 500,          // signal must hold this long before a quote or taker entry (Entropy-Arb premium_persist_sec)
  min_quote_life_ms: 3_000, // a quote is not moved for drift before this (Hummingbot anti_hysteresis, scaled down)
  hedge_cap_bps: 30,        // hedge is an IOC limit at VWAP +- this, never a market order (Hummingbot slippage_buffer
                            // default 5% is far too loose for thin DEX books)
  depth_frac: 0.5,          // notional may use at most this share of the top 10 levels (Entropy-Arb 50% of crossable)
  reentry_cooldown_s: 120,  // pair rests after a close (Hummingbot next_arbitrage_opening_delay)
  loss_streak: 2,           // this many losses in a row on a coin
  loss_pause_s: 2 * 3600,   // pause the coin (vooi: 2 losses → 48h; shorter here because paper must keep sampling)
  rwa_hours_only: true,
  opp_gap_samples: 3,       // an opportunity episode ends after this many samples in a row without it (1 s each)     // RWA legs are not quoted while a venue marks the market off hours
});

// Coin name mapping across venues (k prefix on HL / Pacifica = 1000 units).
export const kTo1000 = (c) => (/^k[A-Z]/.test(c) ? `1000${c.slice(1)}` : c);
