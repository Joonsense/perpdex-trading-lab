// Referral links (owner 2026-10-01). These used to sit as tables inside the page scripts of
// /dashboard/, /ecosystem/tvl/ and /hip3/ (and /vaults/, /yield-scan/, /ecosystem/map/, api/hl/stables.js), so every visitor got the codes in the page source even
// in non-commercial mode (Swan.plainLink only stripped them when a link was opened).
// Now they live here and reach the browser only through GET /api/site/referrals, which answers
// with empty tables unless SWAN_COMMERCIAL=1 (lib/site-mode.mjs). Pages keep the plain official
// URL as their default and lay these over it (Swan.referrals() in assets/swan.js).

import { COMMERCIAL_MORE, COMMERCIAL_MAIN, REFERRALS_ON } from './site-mode.mjs';

const REFERRALS = {
  // Public build: no referral codes ship with this repo. Put your own links here if you want them.
  eco: {}, hip3: {}, hl: '', stables: {}, venues: {}, projects: {},
};

// What a referred user gets, shown next to a venue referral link only. Official sources only
// (the same pages lib/fees.mjs FEE_DOCS hashes daily); a venue without a referee benefit has none.
export const REFERRAL_BENEFIT = {
  hyperliquid: { text: '4% off fees on your first $25M', source: 'https://hyperliquid.gitbook.io/hyperliquid-docs/referrals' },
  lighter: { text: 'first week of Premium fees back, up to $10M', source: 'https://docs.lighter.xyz/referral-program' },
  extended: { text: '10% off fees on your first $50M', source: 'https://docs.extended.exchange/extended-resources/referrals-and-affiliates' },
  pacifica: { text: '5% points bonus, no fee discount', source: 'https://docs.pacifica.fi/programs/referral-and-affiliate-program' },
};

const EMPTY_MORE = { eco: {}, hip3: {}, hl: '', stables: {} };

// /api/site/referrals body. `projects` stays server side (the catalog fills referral_link itself),
// `venues` too (pages get venue links from /api/venues/links, already resolved).
export function referrals() {
  if (!COMMERCIAL_MORE && !REFERRALS_ON) return { ...EMPTY_MORE, projects: {} };
  const { projects, venues, ...pub } = REFERRALS;
  return { ...pub, projects: {}, hosts: REFERRALS_ON ? referralHostRules() : {} };
}

// Link conversion (owner 2026-11-04 "링크 변환하거나 될 경우에는 나의 레퍼럴코드로"): one rule per host, read from the referral
// URLs above, so a new code pasted above converts links too. Query codes (?ref= ?referral= ?refCode= ?code= ?invite=) are
// added to any link to that host that has none; path codes (/join/X, /r/X, /refer/X, /@X) replace only a link to the
// host's front page or /trade (a deep link keeps its page). assets/swan.js applies the rules when a link is opened.
const REF_PARAMS = ['ref', 'referral', 'refCode', 'code', 'invite'];
export function referralHostRules(table = REFERRALS) {
  const urls = [table.hl, ...Object.values(table.eco), ...Object.values(table.hip3), ...Object.values(table.stables), ...Object.values(table.venues), ...Object.values(table.projects)];
  const rules = {};
  for (const raw of urls) {
    let u; try { u = new URL(String(raw || '')); } catch { continue; }
    if (u.protocol !== 'https:') continue;
    const host = u.hostname.replace(/^www\./, '');
    if (rules[host]) continue;
    const p = REF_PARAMS.find((k) => u.searchParams.get(k));
    if (p) rules[host] = { param: p, value: u.searchParams.get(p) };
    else if (/\/(join|r|refer|referrals)\/|\/@/.test(u.pathname) || u.searchParams.size) rules[host] = { url: u.href };
  }
  return rules;
}

// Referral URL for a catalog project, '' in non-commercial mode or when there is none. The
// referral_link stored in the DB (seeded from older projects.json) is never used.
export function projectReferral(id) {
  return COMMERCIAL_MORE || REFERRALS_ON ? REFERRALS.projects[id] || '' : '';
}

// Venues whose referral button is live even while the commercial switch stays off (owner 2026-10-02:
// "switch off, only the HL and Lighter referral buttons active"). Each shows "Referral link" and the
// official referee benefit (REFERRAL_BENEFIT). Everything else in the main scope follows the switch.
export const VENUE_REFERRAL_LIVE = Object.freeze(['hyperliquid', 'lighter']);

// Venue referral URL: https only, live venue or main scope on, '' otherwise.
export function venueReferral(id) {
  if (!COMMERCIAL_MAIN && !REFERRALS_ON && !VENUE_REFERRAL_LIVE.includes(id)) return '';
  const u = String(REFERRALS.venues[id] || '').trim();
  try { return new URL(u).protocol === 'https:' ? u : ''; } catch { return ''; }
}
export const VENUE_REFERRAL_IDS = Object.keys(REFERRALS.venues);
