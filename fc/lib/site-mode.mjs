// Commercial mode, split by scope (owner 2026-10-02). Commercial items = referral links, API·pilot
// inquiries, paid notices. Code stays; this file turns them on or off.
//   main = Perp DEX, Traders and Lab pages (/, /venues/, /traders/, /watch/, /positions/, /wallet/, /lab/)
//   more = everything else (Hyperliquid ecosystem, research, stablecoins)
// shared env SWAN_COMMERCIAL: unset/0 = off everywhere, "main" = main only, "1" or "all" = both.
// Restart required. The browser half is assets/swan.js COMMERCIAL_SCOPES (same two flags).
// Before turning a scope on: docs/commercial-2026-10-02/TERMS.md (venue terms) and the methodology
// #money section must match what the site does.
const RAW = String(process.env.SWAN_COMMERCIAL || '').trim().toLowerCase();
export const COMMERCIAL_MAIN = RAW === 'main' || RAW === '1' || RAW === 'all';
export const COMMERCIAL_MORE = RAW === '1' || RAW === 'all';
export function commercialFor(scope) { return scope === 'main' ? COMMERCIAL_MAIN : COMMERCIAL_MORE; }
// Legacy name: the More pages (ecosystem catalog, /vs/, stables) were the only commercial items
// before the split, so COMMERCIAL keeps meaning "more scope".
export const COMMERCIAL = COMMERCIAL_MORE;
// Referral codes on every link that has one (owner 2026-11-04 "링크 변환하거나 될 경우에는 나의 레퍼럴코드로 각각"), apart from
// the commercial switch: paid notices, API inquiries and [data-commercial] items stay off, the DefiLlama hold stays off,
// but ecosystem, HIP-3, stablecoin, catalog and venue links carry the code where lib/referrals.mjs has one. Every page
// footer says so (lib/site-shell.mjs renderFooter) and methodology #money lists it. SWAN_REFERRALS=0 turns it back off.
export const REFERRALS_ON = String(process.env.SWAN_REFERRALS ?? '1').trim() !== '0';
const REF_LIVE = COMMERCIAL_MORE || REFERRALS_ON;

// Referral URL when the More scope is commercial, '' otherwise (callers fall back to the official site).
export function refLink(url) {
  return REF_LIVE ? String(url || '') : '';
}

// A link that may carry a referral code: unchanged when More is commercial, otherwise the bare site
// (origin) so no referral code is sent. Same rule as Swan.plainLink in assets/swan.js.
const REF_RE = /[?&](ref|referral|invite|code|refCode)=|\/(join|refer|referrals|r)\//i;
export function plainLink(url) {
  const u = String(url || '');
  if (REF_LIVE || !u || !REF_RE.test(u)) return u;
  try { return new URL(u).origin + '/'; } catch { return ''; }
}
