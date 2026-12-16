// Funding settlement model. venue_market_hourly.funding_1h is a per-hour reading, not a cash flow
// (2026-11-18 check: the live Hyperliquid reading matches the settled rate ~73% of hours, Lighter ~25%).
// So a paper position books funding only at a real settlement time of that venue, and keeps the class:
//
//   expected           at entry, what the current readings imply over the hold (scenario only)
//   schedule           the settlement times inside the hold (from the venue's interval)
//   observed_estimate  a settlement time passed; amount = the reading taken the hour before it
//   settled_verified   a settlement row exists in funding_history (source swan-collector) for that hour
//   unverifiable       a settlement time passed but no reading exists for it: amount not counted
//
// Nothing is pro-rated by time: a 1 h hold on an 8 h venue that crosses no settlement books zero.

import { HOUR } from './config.mjs';

export function isSettlement(S, intervalH) {
  if (!intervalH) return false;
  return Math.round(S / HOUR) % intervalH === 0;
}

// Settlement hours S with from < S <= to.
export function settlementsBetween(from, to, intervalH) {
  const out = [];
  if (!intervalH) return out;
  for (let S = from + HOUR; S <= to; S += HOUR) if (isSettlement(S, intervalH)) out.push(S);
  return out;
}

// Cash for one leg at one settlement. rate = per-interval rate (funding_1h × interval). Long pays a
// positive rate, short receives it.
export function legFundingUsd(side, ratePerInterval, notionalUsd) {
  const pay = ratePerInterval * notionalUsd;
  return side === 'long' ? -pay : pay;
}

// Expected funding (USD) over hours (T, T+h] for a long/short pair from the current readings,
// scaled by k (0..1, the conservative factor from the 24 h average). Counts only settlements that fall
// inside the window, at each venue's own interval.
export function expectedFunding(longQ, shortQ, T, h, notionalUsd, k = 1) {
  const nL = settlementsBetween(T, T + h * HOUR, longQ.interval_h).length;
  const nS = settlementsBetween(T, T + h * HOUR, shortQ.interval_h).length;
  const longUsd = nL * legFundingUsd('long', longQ.funding_1h * longQ.interval_h, notionalUsd);
  const shortUsd = nS * legFundingUsd('short', shortQ.funding_1h * shortQ.interval_h, notionalUsd);
  return { usd: k * (longUsd + shortUsd), settlements_long: nL, settlements_short: nS };
}
