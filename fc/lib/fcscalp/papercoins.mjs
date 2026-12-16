// pe-1 paper only coins (owner 2026-12-06 "페이퍼트레이딩 횟수를 조금더 늘려라", A 승인): more coins on paper so the
// cell proofs (one row per cell, coin, hour) fill faster. These coins never send a real order: the entries they open are
// tagged paper_only, left out of every live route, and tryLive / tryLiveV refuse them. A coin that later joins the dir2
// universe is a normal coin again (live eligible) because paper_only = not in the universe.
// List = HL perps 16..26 by 24 h volume on 2026-12-06 03:00Z (local venue_market_hourly), outside the 15 coin universe,
// MEME left out (spread 25.9bp).
export const PAPER_EXTRA = Object.freeze(['TRUMP', 'kPEPE', 'ENA', 'XPL', 'FARTCOIN', 'AAVE', 'ADA', 'LINK', 'UNI', 'SUI']);
export const PAPER_COINS_VERSION = 'pe-1';

// universe (live coins) + the paper only extras, universe first, no duplicates
export function paperCoins(universe = [], extra = PAPER_EXTRA) {
  return [...new Set([...universe, ...extra])];
}

// true when the coin is not a live coin (not in the universe)
export function isPaperOnly(coin, liveSet) {
  return !liveSet || !liveSet.has(coin);
}
