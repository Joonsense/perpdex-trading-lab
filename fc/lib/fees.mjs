// Fee schedules and points programs for /venues/fees/ (owner 2026-10-01, docs/fees-points-2026-10-01/DESIGN.md).
//
// Sources, in the order of the "no manual numbers" rule:
//   Hyperliquid  POST /info {type:'userFees'} (no auth): the whole tier table, staking tiers,
//                maker rebates and referral discount. Refreshed once a day by collect-venues
//                (collector class of the weight ledger) into HL_FILE. The doc values below are the
//                fallback until that file exists.
//   Variational  GET /metadata/stats base_spread_bps per listing: the volume-weighted average is
//                the spread estimate. Written every hour by collect-venues into VAR_FILE.
//   the rest     official docs only (no public API): constants below with the URL and the day they
//                were read (FEES_DOCS_CHECKED_ON). watchFeeDocs() hashes each page once a day and
//                sends one Telegram message when a page changes; a person reads the page and edits
//                these constants. Nothing parses a fee out of a doc page by itself.
//
// Rates are basis points (1 bp = 0.01%). Discounts are fractions (0.04 = 4%).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import https from 'node:https';
import { isEnabledVenue, pickEnabled } from './venue-config.mjs';

// Global date all pages were last read together. A FEE_DOCS entry may carry its own checked_on when only that page was reread
// (2026-11-20: lighter-withdraw, bybit-fees, bybit-withdraw). This stays 10-02 until the other changed pages are reread.
export const FEES_DOCS_CHECKED_ON = '2026-10-02';
const SHARED = process.env.SWAN_SHARED_DIR || path.join(os.homedir(), '.perpdex-lab/shared');
export const FEES_DIR = path.join(SHARED, 'fees');
export const HL_FILE = path.join(FEES_DIR, 'hl-userfees.json');
export const VAR_FILE = path.join(FEES_DIR, 'variational-spread.json');
export const DOCS_FILE = path.join(FEES_DIR, 'doc-hashes.json');

// Pages watched for changes. `md` is the Markdown copy (GitBook serves one for every page).
export const FEE_DOCS = [
  { id: 'hl-fees', venue: 'hyperliquid', what: 'fee tiers', url: 'https://hyperliquid.gitbook.io/hyperliquid-docs/trading/fees' },
  { id: 'hl-referrals', venue: 'hyperliquid', what: 'referral discount', url: 'https://hyperliquid.gitbook.io/hyperliquid-docs/referrals' },
  { id: 'lighter-fees', venue: 'lighter', what: 'account types and LIT staking', url: 'https://docs.lighter.xyz/trading/trading-fees' },
  { id: 'lighter-referrals', venue: 'lighter', what: 'referral program', url: 'https://docs.lighter.xyz/referral-program' },
  { id: 'lighter-points', venue: 'lighter', what: 'points program', url: 'https://docs.lighter.xyz/programs' },
  { id: 'extended-fees', venue: 'extended', what: 'fees and maker rebates', url: 'https://docs.extended.exchange/extended-resources/trading/trading-fees-and-rebates' },
  { id: 'extended-referrals', venue: 'extended', what: 'referral discount', url: 'https://docs.extended.exchange/extended-resources/referrals-and-affiliates' },
  { id: 'extended-points', venue: 'extended', what: 'points program', url: 'https://docs.extended.exchange/extended-resources/points-program' },
  { id: 'variational-fees', venue: 'variational', what: 'fees', url: 'https://docs.variational.io/omni/trading/fees' },
  { id: 'variational-tiers', venue: 'variational', what: 'reward tiers', url: 'https://docs.variational.io/omni/rewards' },
  { id: 'variational-points', venue: 'variational', what: 'points program', url: 'https://docs.variational.io/omni/rewards/points' },
  // transfer fees (TRANSFER below)
  { id: 'hl-withdraw', venue: 'hyperliquid', what: 'withdrawal fee', url: 'https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/exchange-endpoint' },
  // 2026-11-20: the apidocs page now 301s to an index with no withdrawal text (that redirect was the 11-20 hash change); same content lives on docs.lighter.xyz
  { id: 'lighter-withdraw', venue: 'lighter', what: 'withdrawals', url: 'https://docs.lighter.xyz/developers/integration-guides/deposits-transfers-and-withdrawals',
    moved_from: 'https://apidocs.lighter.xyz/docs/deposits-transfers-and-withdrawals', checked_on: '2026-11-20' },
  { id: 'extended-withdraw', venue: 'extended', what: 'deposits and withdrawals', url: 'https://docs.extended.exchange/extended-resources/account-operations/deposits-and-withdrawals' },
  { id: 'pacifica-fees', venue: 'pacifica', what: 'fee tiers', url: 'https://docs.pacifica.fi/trading-on-pacifica/trading-fees' },
  { id: 'pacifica-referrals', venue: 'pacifica', what: 'referral program', url: 'https://docs.pacifica.fi/programs/referral-and-affiliate-program' },
  { id: 'pacifica-points', venue: 'pacifica', what: 'points program', url: 'https://docs.pacifica.fi/programs/points-program' },
  { id: 'pacifica-withdraw', venue: 'pacifica', what: 'deposits and withdrawals', url: 'https://docs.pacifica.fi/trading-on-pacifica/deposits-and-withdrawals' },
  // Bybit (first CEX, 2026-10-09): help-center pages, HTML hashed
  { id: 'bybit-fees', venue: 'bybit', what: 'derivatives fee structure', url: 'https://www.bybit.com/en/help-center/article/Trading-Fee-Structure', md: false, checked_on: '2026-11-20' }, // 11-20: VIP0 perp taker 0.055% maker 0.02%, unchanged
  { id: 'backpack-fees', venue: 'backpack', what: 'trading fee tiers', url: 'https://support.backpack.exchange/exchange/trading-fees', md: false },
  // 11-20: from this machine (KR IP) every Bybit withdrawal help page answers "This article is currently not supported on this site"
  // (likely a region block, estimate); that notice is the hash change. TRANSFER.bybit carries no number, so nothing to correct.
  { id: 'bybit-withdraw', venue: 'bybit', what: 'withdrawal fees', url: 'https://www.bybit.com/en/help-center/article/Bybit-Withdrawal-Fees', md: false, checked_on: '2026-11-20' },
  // dYdX docs have no Markdown copy (.md is 404): the HTML page is hashed (md: false)
  { id: 'dydx-fees', venue: 'dydx', what: 'fee tiers and staking discounts', url: 'https://docs.dydx.xyz/concepts/trading/rewards', md: false },
  { id: 'dydx-withdraw', venue: 'dydx', what: 'deposits and withdrawals', url: 'https://docs.dydx.xyz/interaction/deposits-withdrawals/overview', md: false },
];

// ---------- Hyperliquid (doc fallback; the API file replaces it) ----------
const HL_DOC = {
  source: 'https://hyperliquid.gitbook.io/hyperliquid-docs/trading/fees',
  taker_bps: 4.5, maker_bps: 1.5,
  // 14-day weighted volume above min_14d (spot counts double)
  tiers: [[5e6, 4.0, 1.2], [25e6, 3.5, 0.8], [100e6, 3.0, 0.4], [500e6, 2.8, 0], [2e9, 2.6, 0], [7e9, 2.4, 0]]
    .map(([min_14d, taker_bps, maker_bps]) => ({ min_14d, taker_bps, maker_bps })),
  staking: [[10, 0.05, 'Wood'], [100, 0.10, 'Bronze'], [1000, 0.15, 'Silver'], [10000, 0.20, 'Gold'], [100000, 0.30, 'Platinum'], [500000, 0.40, 'Diamond']]
    .map(([min_hype, discount, name]) => ({ min_hype, discount, name })),
  maker_rebates: [[0.005, -0.1], [0.015, -0.2], [0.03, -0.3]].map(([min_maker_share, maker_bps]) => ({ min_maker_share, maker_bps })),
  referral: { discount: 0.04, cap_usd: 25e6, source: 'https://hyperliquid.gitbook.io/hyperliquid-docs/referrals' },
};
// Base (tier 0) taker rate from the docs: the cost assumption of the cohort expectancy (lib/cohorts.mjs).
export const HL_BASE_TAKER_BPS = HL_DOC.taker_bps;
const HYPE_MAX_SUPPLY = 1e9; // userFees gives staking tiers as bps of max supply
const STAKING_NAMES = ['Wood', 'Bronze', 'Silver', 'Gold', 'Platinum', 'Diamond'];
const bp = (x) => Math.round(Number(x) * 1e4 * 1e6) / 1e6; // fraction → bp, float noise off

// userFees answer → the same shape as HL_DOC. Throws when the answer is not what we expect,
// so a changed API never writes a half-read table.
export function hlFromUserFees(r) {
  const s = r?.feeSchedule;
  if (!s || s.cross == null || s.add == null || !Array.isArray(s.tiers?.vip)) throw new Error('userFees: no feeSchedule');
  const out = {
    source: 'api.hyperliquid.xyz/info userFees',
    taker_bps: bp(s.cross), maker_bps: bp(s.add),
    tiers: s.tiers.vip.map((t) => ({ min_14d: Number(t.ntlCutoff), taker_bps: bp(t.cross), maker_bps: bp(t.add) })),
    staking: (s.stakingDiscountTiers || []).filter((t) => Number(t.discount) > 0)
      .map((t, i) => ({ min_hype: Number(t.bpsOfMaxSupply) * HYPE_MAX_SUPPLY / 1e4, discount: Number(t.discount), name: STAKING_NAMES[i] || `Tier ${i + 1}` })),
    maker_rebates: (s.tiers.mm || []).map((t) => ({ min_maker_share: Number(t.makerFractionCutoff), maker_bps: bp(t.add) })),
    referral: { discount: Number(s.referralDiscount), cap_usd: HL_DOC.referral.cap_usd, source: HL_DOC.referral.source },
  };
  const bad = [out.taker_bps, out.maker_bps, out.referral.discount, ...out.tiers.flatMap((t) => [t.min_14d, t.taker_bps, t.maker_bps])]
    .some((x) => !Number.isFinite(x));
  if (bad || !out.tiers.length || out.taker_bps <= 0 || out.taker_bps > 20) throw new Error('userFees: unexpected numbers');
  return out;
}

// ---------- the others (official docs, read FEES_DOCS_CHECKED_ON) ----------
const LIGHTER = {
  source: 'https://docs.lighter.xyz/trading/trading-fees',
  accounts: {
    standard: { name: 'Standard', maker_bps: 0, taker_bps: 0, taker_latency_ms: 300, maker_latency_ms: 0, note: 'Default account. Free, with a 300 ms taker delay and 300 ms on cancels and modifies; makers have no delay.' },
    premium: { name: 'Premium', maker_bps: 0.4, taker_bps: 2.8, taker_latency_ms: 140, maker_latency_ms: 0, note: 'Opt-in. Lower latency; fees drop with LIT staked.' },
    plus: { name: 'Plus', maker_bps: 0.5, taker_bps: 0.5, taker_latency_ms: 300, maker_latency_ms: 200, note: 'Opt-in. Higher API rate limits, same delay as Standard.' },
  },
  // Premium only; the discount applies to maker and taker
  staking: [[1000, 0.025], [3000, 0.05], [10000, 0.10], [30000, 0.15], [100000, 0.20], [300000, 0.25], [500000, 0.30]]
    .map(([min_lit, discount]) => ({ min_lit, discount })),
  referral: {
    kind: 'first_week_rebate', cap_usd: 10e6, days: 7, source: 'https://docs.lighter.xyz/referral-program',
    text: 'Referred users get their first week of Premium fees rebated, on up to $10M of volume.',
  },
};
const EXTENDED = {
  source: 'https://docs.extended.exchange/extended-resources/trading/trading-fees-and-rebates',
  taker_bps: 2.5, maker_bps: 0, rwa_taker_bps: 1.0,
  // share of the exchange's 30-day maker volume → rebate (RWA markets get 40% of these)
  maker_rebates: [[0.005, -0.2], [0.01, -0.4], [0.025, -0.6], [0.05, -1.0]].map(([min_maker_share, maker_bps]) => ({ min_maker_share, maker_bps })),
  maker_rebate_min_usd_day: 10,
  referral: { discount: 0.10, cap_usd: 50e6, source: 'https://docs.extended.exchange/extended-resources/referrals-and-affiliates' },
};
const VARIATIONAL = {
  source: 'https://docs.variational.io/omni/trading/fees',
  taker_bps: 0, maker_bps: 0, transfer_fee_usd: 0.1,
  // 30-day volume tiers: fees stay 0, only the points boost changes
  tiers: [['Iron', 0, 0], ['Bronze', 1e6, 0.005], ['Silver', 5e6, 0.01], ['Gold', 25e6, 0.02], ['Platinum', 100e6, 0.03], ['Diamond', 750e6, 0.04], ['Infinity', 2.5e9, 0.05]]
    .map(([name, min_30d, points_boost]) => ({ name, min_30d, points_boost })),
  tiers_source: 'https://docs.variational.io/omni/rewards',
};

const PACIFICA = {
  source: 'https://docs.pacifica.fi/trading-on-pacifica/trading-fees',
  taker_bps: 4.0, maker_bps: 1.5,
  // 30-day rolling volume above min_30d (subaccounts count toward the master account)
  tiers: [[5e6, 3.8, 1.2], [10e6, 3.6, 0.9], [25e6, 3.4, 0.6], [50e6, 3.2, 0.3], [100e6, 3.0, 0], [250e6, 2.9, 0], [500e6, 2.8, 0]]
    .map(([min_30d, taker_bps, maker_bps]) => ({ min_30d, taker_bps, maker_bps })),
  tier_names: ['Tier 2', 'Tier 3', 'Tier 4', 'Tier 5', 'VIP 1', 'VIP 2', 'VIP 3'],
  referral: { kind: 'points_only', source: 'https://docs.pacifica.fi/programs/referral-and-affiliate-program',
    text: 'Referred users get a 5% points bonus and referrers 10% of their points. No fee discount.' },
  transfer_fee_usd: 1,
};

const DYDX = {
  source: 'https://docs.dydx.xyz/concepts/trading/rewards',
  taker_bps: 5.0, maker_bps: 1.0,
  // 30-day trailing volume at or above min_30d (governance can change it)
  tiers: [[1e6, 4.5, 1.0], [5e6, 4.0, 0.5], [25e6, 3.5, 0], [50e6, 3.0, 0], [100e6, 2.5, -0.7], [200e6, 2.5, -1.1]]
    .map(([min_30d, taker_bps, maker_bps]) => ({ min_30d, taker_bps, maker_bps })),
  referral: { kind: 'affiliate', source: 'https://docs.dydx.xyz/concepts/trading/rewards',
    text: 'Staked DYDX can lower the fee by tier (not counted here). Trading rewards are off: governance set C to 0.' },
};

// Bybit USDT perpetuals, non-VIP (2026-10-09). VIP tiers (by 30-day volume or assets) lower both rates but their thresholds
// are not copied here: a figure typed from memory would break the "machine source or null" rule, so tiers stays empty.
const BYBIT = {
  source: 'https://www.bybit.com/en/help-center/article/Trading-Fee-Structure',
  taker_bps: 5.5, maker_bps: 2.0,
  tiers: [], tier_names: [],
  referral: { kind: 'none', source: 'https://www.bybit.com/en/help-center/article/Trading-Fee-Structure', text: 'Referral terms vary by campaign and are not modelled; non-VIP rates are used.' },
};

// Backpack perpetuals, Tier 1 (2026-11-17, support page marked "subject to change"). Tiers by 30-day volume; VIP by
// staked BP or assets held is not modelled.
const BACKPACK = {
  source: 'https://support.backpack.exchange/exchange/trading-fees',
  taker_bps: 5.0, maker_bps: 2.0,
  tiers: [[5e5, 4.5, 1.9], [1e6, 4.0, 1.8], [5e6, 3.5, 1.6], [1e7, 3.0, 1.3], [2.5e7, 2.8, 1.0], [5e7, 2.6, 1.0], [1e8, 2.4, 0], [1.5e8, 2.2, 0], [2e8, 2.0, 0], [3e8, 1.8, 0]]
    .map(([min_30d, taker_bps, maker_bps]) => ({ min_30d, taker_bps, maker_bps })),
  tier_names: ['Tier 2', 'Tier 3', 'Tier 4', 'Tier 5', 'Tier 6', 'VIP1', 'VIP2', 'VIP3', 'VIP4', 'VIP5'],
  referral: { kind: 'none', source: 'https://support.backpack.exchange/exchange/trading-fees', text: 'Lower tiers can also be reached by staking BP or by assets held (VIP); not modelled.' },
};

// ---------- transfer fees (owner 2026-10-01: shown per withdrawal, never in the ranking) ----------
// usd = the published flat fee; null with status 'unknown' when the official pages give no number.
const TRANSFER = {
  hyperliquid: { usd: 1, status: 'fee', text: '$1 per USDC withdrawal to Arbitrum ("at the time of this writing").',
    source: 'https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/exchange-endpoint' },
  lighter: { usd: null, status: 'unknown', text: 'Secure withdrawals (settled on Ethereum, minimum 1 USDC) list no fee. Fast withdrawals (minimum 4 USDC) charge a fee on top of the amount, returned only by an authenticated API, so no public number. Transfers between accounts: minimum 1 USDC.',
    source: 'https://docs.lighter.xyz/developers/integration-guides/deposits-transfers-and-withdrawals' },
  extended: { usd: null, status: 'unknown', text: 'The deposits and withdrawals page lists limits and times but no fee; the terms say users pay the gas.',
    source: 'https://docs.extended.exchange/extended-resources/account-operations/deposits-and-withdrawals' },
  variational: { usd: VARIATIONAL.transfer_fee_usd, status: 'fee', text: '$0.10 per deposit or withdrawal.', source: VARIATIONAL.source },
  dydx: { usd: null, status: 'range', text: 'Depends on the route: Skip Go withdrawals about $0.10 to $7 plus gas, direct IBC about $0.10 to $0.50 (docs table).',
    source: 'https://docs.dydx.xyz/interaction/deposits-withdrawals/overview' },
  pacifica: { usd: PACIFICA.transfer_fee_usd, status: 'fee', text: '$1 per USDC withdrawal (gas). Deposits: network gas only.',
    source: 'https://docs.pacifica.fi/trading-on-pacifica/deposits-and-withdrawals' },
  bybit: { usd: null, status: 'range', text: 'Depends on the coin and network (the withdrawal fee page lists each). Deposits are free.',
    source: 'https://www.bybit.com/en/help-center/article/Bybit-Withdrawal-Fees' },
  backpack: { usd: null, status: 'range', text: 'Depends on the coin and network; the official pages give no single number.',
    source: 'https://support.backpack.exchange/exchange/trading-fees' },
};

// ---------- points programs ----------
// Extended publishes its running total on the points page. Each row is one reading of that page
// (date on the page, total, how it was read). The weekly figure is the difference of the last two
// 'page' readings; until there are two, the estimate uses the weekly cap and says so.
export const EXTENDED_POINTS_READINGS = [
  { as_of: '2026-09-29', total: 68734321, how: 'page', read_on: '2026-10-01' },
  { as_of: '2026-11-03', total: 69985805, how: 'page', read_on: '2026-11-04' }, // "Weekly points distributions have ended"
];
const EXTENDED_WEEKLY_CAP = 600000;

export function extendedWeeklyPoints() {
  const pages = EXTENDED_POINTS_READINGS.filter((r) => r.how === 'page').sort((a, b) => a.as_of.localeCompare(b.as_of));
  if (pages.length >= 2) {
    const [a, b] = pages.slice(-2);
    const weeks = (Date.parse(b.as_of) - Date.parse(a.as_of)) / (7 * 864e5);
    if (weeks >= 0.5) return { points: Math.round((b.total - a.total) / weeks), basis: 'observed', from: a.as_of, to: b.as_of };
  }
  return { points: EXTENDED_WEEKLY_CAP, basis: 'cap' };
}

// Points programs, read from the official pages on POINTS_CHECKED_ON (docs/venues-points-2026-10-01/REPORT.md).
// season / ends / scoring / weekly are shown on /venues/points/. weekly_points is set only where a weekly
// pool is published; only those venues get a points-per-volume estimate.
// 2026-10-12: full read of all five points pages (docs/rewards-tool-2026-10-13/m1/out-5.json, M1); changes in POINTS_HISTORY
export const POINTS_CHECKED_ON = '2026-10-12';
// When points are credited, as structured fields (2026-10-13, REWARDS_PROGRESS.md D10 area 1-3): cadence 'weekly' | 'none',
// day 0 (Sunday) to 6 or null when the programme's docs state no day, time_utc 'HH:MM' or null. The /rewards/ week calendar and
// next-credit column read these fields; the `weekly` text every page shows is composed from `pool` + `credit` (creditText), so
// editing a sentence can no longer move or drop a programme in the calendar.
const NO_CREDIT = Object.freeze({ cadence: 'none', day: null, time_utc: null });
export const WEEKDAY_NAMES = Object.freeze(['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']);
// Next credit day of a weekly programme (UTC midnight of the next `day`, strictly after `now`): one function for the
// /rewards/ week calendar, the perp points table and /venues/points/ (round 3 P11-12; lib/rewards.mjs re-exports it).
export function nextWeekday(day, now = Date.now()) {
  if (day == null) return null;
  const d = new Date(now), add = (day - d.getUTCDay() + 7) % 7 || 7;
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + add);
}
export const nextCredit = (credit, now = Date.now()) => (credit && credit.cadence === 'weekly' && Number.isInteger(credit.day) ? nextWeekday(credit.day, now) : null);
export function creditText(pool, credit) {
  if (!credit || credit.cadence !== 'weekly') return pool;
  if (credit.day == null) return `${pool} (credit day not stated in the docs)`;
  return `${pool} (${WEEKDAY_NAMES[credit.day]}s${credit.time_utc ? ` ${credit.time_utc} UTC` : ''})`;
}
// has_program: false = the venue has nothing to describe on /venues/points/ (no programme now and none whose terms are shown).
// Every other venue has one (Lighter: ended season + Robinhood Chain programme). /venues/points/ builds a section per venue from
// this field, not from the `weekly` text (D20, owner 2026-10-13).
export const pointsSectionVenues = (ids) => ids.filter((v) => POINTS[v] && POINTS[v].has_program !== false);
// Value changes of the venue points terms above, newest first (same shape as lib/points-facts.mjs history; shown in /rewards/ recent changes).
export const POINTS_HISTORY = Object.freeze([
  { on: '2026-11-04', venue: 'extended', field: 'status', from: 'Up to 600,000 points a week (estimate)', to: 'Weekly points ended (69,985,805 of 70M out by Nov 3, 2026)', kind: 'change', source: 'https://docs.extended.exchange/extended-resources/points-program', why: 'The page now says "Weekly points distributions have ended." The 600,000 weekly cap sentence is gone.' },
  { on: '2026-10-12', venue: 'extended', field: 'season', from: 'Running since Apr 29, 2025 (no season label)', to: 'Running (no season label; start date not stated in the docs)', kind: 'reread', source: 'https://docs.extended.exchange/extended-resources/points-program', why: 'Full read 2026-10-12: no official page states the start date' },
  { on: '2026-10-12', venue: 'variational', field: 'scoring', from: '"Multiple activity metrics", not public', to: '"A variety of activity metrics" (stated for the 3M retroactive points), not public', kind: 'reread', source: 'https://docs.variational.io/omni/rewards/points', why: 'Full read 2026-10-12: exact wording on the docs page' },
  { on: '2026-10-13', venue: 'extended', field: 'credit day', from: 'Tuesdays 00:00 UTC', to: 'Not stated in the docs', kind: 'reread', source: 'https://docs.extended.exchange/extended-resources/points-program', why: 'owner D9: the current points page states no day or time' },
]);
const POINTS = {
  hyperliquid: { status: 'none', has_program: false, label: 'No points program', text: 'Hyperliquid ran points from November 2023 to November 2024. None since.', source: 'https://hyperliquid.gitbook.io/hyperliquid-docs/points',
    season: 'Ended (Phase 1 Nov 2023 to May 2024, Phase 2 to Nov 2024, token live)', ends: 'Ended', scoring: 'Past programs only.', pool: 'None', credit: NO_CREDIT, weekly_points: null },
  lighter: {
    status: 'none', label: 'No active program',
    text: 'Season 2 ended on December 26, 2025 and no Season 3 terms are published. The separate Robinhood Chain program does not publish its formula or totals, so no number is shown.',
    source: 'https://docs.lighter.xyz/programs',
    season: 'Season 2 ended Dec 26, 2025. A separate Robinhood Chain points program runs (first distribution Aug 21, 2026)', ends: 'Not announced',
    scoring: 'Season 2: volume, open interest, funding, liquidations and PnL, non-linear, weights not public. Robinhood Chain: not public.',
    pool: 'Not public (Season 2 retail was 200,000 a week)', credit: NO_CREDIT, weekly_points: null,
  },
  // credit.day null since 2026-10-13 (owner, D9): the current points page states no day or time (POINTS_HISTORY below)
  extended: {
    status: 'none', label: 'Weekly points ended',
    text: 'Weekly distributions have ended: 69,985,805 of 70,000,000 points were out by November 3, 2026. A final distribution follows the Final Arc trading competition.',
    source: 'https://docs.extended.exchange/extended-resources/points-program',
    season: 'Weekly distributions ended (69,985,805 of 70M points out by Nov 3, 2026)', ends: 'Ended; final distribution after the Final Arc trading competition',
    scoring: 'Trading, liquidity, referrals and test feedback. Weights may not be disclosed.', pool: '70,000,000 in total (69,985,805 distributed by Nov 3, 2026)', credit: NO_CREDIT, weekly_points: null,
  },
  variational: {
    status: 'structure', label: 'Tier boost only',
    text: 'Weekly points until the end of Q4 2026; 32% of the token supply goes to points holders. Weekly totals are not published, so no number is shown. Tiers add +0.5% to +5%.',
    source: 'https://docs.variational.io/omni/rewards/points', supply_source: 'https://docs.variational.io/token/usdvar',
    supply_share: 0.32,
    season: 'Running since Dec 17, 2025 (3M points back-dated)', ends: 'By the end of Q4 2026',
    scoring: '"A variety of activity metrics" (stated for the 3M retroactive points), not public. Referrals 1 pt per 10 pts, 30-day volume tier boost 0 to +5%.', pool: 'Not public', credit: { cadence: 'weekly', day: 5, time_utc: '00:00' }, weekly_points: null,
  },
  dydx: { status: 'none', has_program: false, label: 'No points program', text: 'No points program. DYDX trading rewards exist in the protocol but governance set them to zero (C = 0).', source: 'https://docs.dydx.xyz/concepts/trading/rewards/trading-rewards',
    season: 'None', ends: '—', scoring: 'Trading rewards set to zero by governance.', pool: 'None', credit: NO_CREDIT, weekly_points: null },
  bybit: { status: 'none', has_program: false, label: 'No points program', text: 'Centralised exchange: promotions and VIP programmes, no on-chain points.', source: 'https://www.bybit.com/en/help-center/article/Trading-Fee-Structure',
    season: 'None', ends: '—', scoring: 'No points.', pool: 'None', credit: NO_CREDIT, weekly_points: null },
  backpack: {
    status: 'structure', label: 'Seasonal, formula private',
    text: 'Seasonal points paid weekly. The support page lists Season 4 from November 20, 2025 with no end date; the formula is "intentionally opaque" and weekly totals are not published, so no number is shown.',
    source: 'https://support.backpack.exchange/exchange/programs/points',
    season: 'Season 4 from Nov 20, 2025 (support page; later seasons not confirmed)', ends: 'Not stated',
    scoring: 'Activity across all products. Criteria "continuously updated and intentionally opaque".', pool: 'Not public', credit: { cadence: 'weekly', day: 5, time_utc: '02:00' }, weekly_points: null,
  },
  pacifica: {
    status: 'structure', label: 'Weekly pool, formula private',
    text: '10,000,000 points a week since September 4, 2025, split among eligible users. The formula is not public ("dynamic and opaque by design"), so no number is shown.',
    source: 'https://docs.pacifica.fi/programs/points-program', weekly_points: 10e6,
    season: 'Running since Sep 4, 2025', ends: 'Not announced',
    scoring: 'Real trading through the app or API, feedback and promotion. "Dynamic and opaque by design", updated weekly.', pool: '10,000,000', credit: { cadence: 'weekly', day: 4, time_utc: null },
  },
};

for (const p of Object.values(POINTS)) p.weekly = creditText(p.pool, p.credit);

// Weekly pools a programme states in its own docs (home Now board, 2026-10-08): Extended's weekly cap, Pacifica's weekly
// pool. A programme without a published figure is absent here on purpose (no estimate).
export const POINTS_WEEKLY = Object.fromEntries(Object.entries(POINTS).map(([v, p]) => [v, p.weekly_cap ?? p.weekly_points ?? null]).filter(([, n]) => n != null));

// Every published fact of one programme, for static copy built from this file (the per-venue sections of
// /venues/points/, scripts/build-venues-pages.mjs, 2026-10-11). Same strings the table shows; nothing computed.
export function pointsFacts(id) {
  const p = POINTS[id];
  return p ? { status: p.status, label: p.label, text: p.text, season: p.season || null, ends: p.ends || null, scoring: p.scoring || null,
    weekly: p.weekly || null, weekly_n: POINTS_WEEKLY[id] ?? null, credit: p.credit, next: nextCredit(p.credit), source: p.source, checked_on: POINTS_CHECKED_ON } : null;
}

// Short points status per venue for the home venue table (status + label only).
export function pointsBrief(id) {
  const p = POINTS[id];
  return p ? { status: p.status, label: p.label, source: p.source, checked_on: POINTS_CHECKED_ON } : null;
}
// Full terms per venue for the compare scanner /opportunities/ (2026-10-09): pointsBrief plus season, end, weekly text and the
// published weekly figure (POINTS_WEEKLY) when there is one.
export function pointsTerms(id) {
  const p = POINTS[id];
  return p ? { ...pointsBrief(id), season: p.season || null, ends: p.ends || null, weekly: p.weekly || null, weekly_n: POINTS_WEEKLY[id] ?? null, credit: p.credit, next: nextCredit(p.credit) } : null;
}

// ---------- 7-day volume samples (points estimates) ----------
// Pure part of api/venues/fees.js weekVolumes (round 3 P11-04): rows = { venue, v (mean hourly 24h volume), hours (distinct
// hours) } over the last 168 hours, prevRows = the same aggregation over the 168 hours before that. week_usd = mean × 7;
// ready once WEEK_READY_HOURS distinct hours are stored (owner 2026-10-01 "7-day sample first"). prev_week_usd is null until
// the earlier window is as complete, so "vs last week" never compares a full week with a partial one.
export const WEEK_READY_HOURS = 160;
export function weekVolumesFrom(rows, prevRows, venues) {
  const out = {};
  for (const id of venues) out[id] = { week_usd: null, hours: 0, days: 0, ready: false, need_hours: WEEK_READY_HOURS, prev_week_usd: null, prev_hours: 0 };
  for (const r of rows || []) {
    if (!out[r.venue]) continue;
    const hours = Math.min(168, Number(r.hours) || 0), v = r.v == null ? null : Number(r.v);
    out[r.venue] = { ...out[r.venue], week_usd: v == null ? null : Math.round(v * 7), hours, days: Math.floor(hours / 24), ready: hours >= WEEK_READY_HOURS && v > 0 };
  }
  for (const r of prevRows || []) {
    if (!out[r.venue]) continue;
    const hours = Math.min(168, Number(r.hours) || 0), v = r.v == null ? null : Number(r.v);
    out[r.venue].prev_hours = hours;
    out[r.venue].prev_week_usd = hours >= WEEK_READY_HOURS && v > 0 ? Math.round(v * 7) : null;
  }
  return out;
}

// ---------- files written by collect-venues ----------
const readJSON = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
function writeJSON(f, obj) {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 1));
  fs.renameSync(tmp, f);
}
export const ageHours = (iso) => (iso ? (Date.now() - Date.parse(iso)) / 36e5 : Infinity);

// Volume-weighted base_spread_bps over the listings (Variational /metadata/stats answer).
export function variationalSpread(stats) {
  let w = 0, s = 0, n = 0;
  const byTicker = {};
  for (const l of stats?.listings || []) {
    const v = Number(l.volume_24h), b = Number(l.base_spread_bps);
    if (!(v > 0) || !Number.isFinite(b) || b < 0 || b > 500) continue;
    w += v; s += v * b; n++;
    if (['BTC', 'ETH', 'SOL', 'HYPE'].includes(l.ticker)) byTicker[l.ticker] = Math.round(b * 100) / 100;
  }
  if (!w) return null;
  return { bps_vw: Math.round((s / w) * 1000) / 1000, markets: n, vol24_usd: Math.round(w), majors: byTicker };
}
export function saveVariationalSpread(stats, computed = null) {
  const v = computed || variationalSpread(stats);
  if (v) writeJSON(VAR_FILE, { ...v, fetched_at: new Date().toISOString() });
  return v;
}

// Once a day (file older than 23 h): userFees for any address gives the public schedule.
export async function refreshHlFees(hlInfo, { force = false } = {}) {
  const prev = readJSON(HL_FILE);
  if (!force && ageHours(prev?.fetched_at) < 23) return { skipped: true };
  const r = await hlInfo({ type: 'userFees', user: '0x0000000000000000000000000000000000000000' }, { cls: 'collector', maxWaitMs: 60_000 });
  const hl = hlFromUserFees(r);
  const changed = prev?.schedule && JSON.stringify(prev.schedule) !== JSON.stringify(hl);
  writeJSON(HL_FILE, { fetched_at: new Date().toISOString(), schedule: hl, changed_at: changed ? new Date().toISOString() : prev?.changed_at ?? null });
  return { changed: !!changed, schedule: hl };
}

// ---------- doc change watch → Telegram (a person updates the constants) ----------
function getText(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { family: 4, timeout: 20_000, headers: { 'user-agent': 'swan-fees-watch' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) { res.resume(); return resolve(getText(new URL(res.headers.location, url).href)); }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}`)); }
      let b = ''; res.setEncoding('utf8'); res.on('data', (c) => { b += c; }); res.on('end', () => resolve(b));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}
// HTML page → its visible text (scripts, styles and tags out), for docs without a Markdown copy.
export function stripHtml(html) {
  return String(html).replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, '\n').replace(/&[a-z#0-9]+;/gi, ' ').split('\n').map((l) => l.trim()).filter(Boolean).join('\n');
}
// Hash the page body only: GitBook's first line (index link) and blank lines are not content.
export function docHash(md) {
  const body = md.split('\n').filter((l) => !/^> For the complete documentation index/.test(l) && !/^updatedAt: /.test(l)).map((l) => l.trimEnd()).filter(Boolean).join('\n');
  return crypto.createHash('sha256').update(body).digest('hex').slice(0, 16);
}

function telegramEnv() {
  if (process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID) return;
  try { process.loadEnvFile(path.join(os.homedir(), '.perpdex-lab/telegram.env')); } catch { /* not sent, logged */ }
}
export function telegram(text) {
  telegramEnv();
  const token = process.env.TELEGRAM_BOT_TOKEN, chat = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chat) { console.log(`[no telegram env, not sent]\n${text}`); return Promise.resolve(false); }
  const body = JSON.stringify({ chat_id: chat, text, disable_web_page_preview: true });
  return new Promise((resolve) => {
    const req = https.request({ host: 'api.telegram.org', path: `/bot${token}/sendMessage`, method: 'POST', family: 4, timeout: 15000,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => { res.resume(); resolve(res.statusCode === 200); });
    req.on('timeout', () => req.destroy(new Error('telegram timeout')));
    req.on('error', (e) => { console.error(`telegram send failed: ${e.message}`); resolve(false); });
    req.end(body);
  });
}

// Once a day. First run records the hashes without a message (the constants were read that day).
// A changed page: one message, then the new hash is kept as `seen` so it is not repeated, and the
// page is listed as `pending` until someone confirms (FEES_DOCS_CHECKED_ON moves past it).
export async function watchFeeDocs({ force = false, dry = false } = {}) {
  const prev = readJSON(DOCS_FILE) || { docs: {} };
  if (!force && ageHours(prev.checked_at) < 23) return { skipped: true };
  const docs = { ...prev.docs };
  const changed = [], failed = [];
  for (const d of FEE_DOCS.filter((x) => isEnabledVenue(x.venue))) { // venues.config.json only
    try {
      const h = docHash(d.md === false ? stripHtml(await getText(d.url)) : await getText(`${d.url}.md`));
      const old = docs[d.id];
      // a page whose URL moved (moved_from, or a stored url that differs) gets a quiet new baseline: a new address is not a fee change
      const moved = old && (old.url ? old.url !== d.url : !!d.moved_from);
      if (moved) docs[d.id] = { hash: h, changed_at: old.changed_at ?? null, url: d.url };
      else if (old && old.hash !== h) { changed.push(d); docs[d.id] = { hash: h, changed_at: new Date().toISOString(), prev_hash: old.hash, url: d.url }; }
      else if (!old) docs[d.id] = { hash: h, changed_at: null, url: d.url };
      else if (!old.url) docs[d.id] = { ...old, url: d.url };
    } catch (e) { failed.push(`${d.id}: ${e.message}`); }
  }
  const out = { checked_at: new Date().toISOString(), docs, failed };
  if (changed.length && !dry) {
    await telegram([
      '[swan] 수수료·포인트 공식 문서가 바뀌었습니다. 확인 후 lib/fees.mjs 상수를 고치고 FEES_DOCS_CHECKED_ON 을 올려 주세요.',
      ...changed.map((d) => `· ${d.venue} ${d.what}: ${d.url}`),
    ].join('\n'));
  }
  if (!dry) writeJSON(DOCS_FILE, out);
  return { changed: changed.map((d) => d.id), failed };
}

// ---------- the page payload ----------
// extWeekVolUsd: Extended's volume over the last 7 days (venue_hourly), null when unknown.
// bookSpreads: { hyperliquid|lighter|extended|pacifica|dydx|bybit|backpack: { bps_vw, markets, volume_share } } from the hourly
// book tops collect-venues stores (venue_market_hourly), null when unknown.
const BOOK_SPREAD_SOURCE = 'best bid and ask snapshots from the hourly venue collection (last 24 h, latest per market), weighted by 24h volume';
export function feesPayload({ extWeekVolUsd = null, bookSpreads = null } = {}) {
  const book = (id) => (bookSpreads?.[id] ? { ...bookSpreads[id], source: BOOK_SPREAD_SOURCE } : null);
  const hlFile = readJSON(HL_FILE);
  const hl = hlFile?.schedule || HL_DOC;
  const vs = readJSON(VAR_FILE);
  const docsState = readJSON(DOCS_FILE);
  const pendingDocs = FEE_DOCS.filter((d) => isEnabledVenue(d.venue)).filter((d) => {
    const c = docsState?.docs?.[d.id]?.changed_at;
    return c && c.slice(0, 10) > (d.checked_on || FEES_DOCS_CHECKED_ON); // a page reread on its own date clears only itself
  }).map((d) => ({ id: d.id, venue: d.venue, what: d.what, url: d.url, changed_at: docsState.docs[d.id].changed_at.slice(0, 10) }));
  const week = extendedWeeklyPoints();
  // venues left out of venues.config.json drop out of every venue-keyed part of the payload
  return pickVenues({
    docs_checked_on: FEES_DOCS_CHECKED_ON,
    docs_watch: { checked_at: docsState?.checked_at ?? null, pending: pendingDocs },
    transfer: TRANSFER,
    hyperliquid: { ...hl, spread: book('hyperliquid'), fetched_at: hlFile?.fetched_at ?? null, from_api: !!hlFile?.schedule, doc: HL_DOC.source,
      notes: ['HIP-3 markets can charge more or less: each deployer sets a fee share, and growth mode cuts fees by 90% or more.',
        'Maker rebates need a share of all maker volume on Hyperliquid (0.5% or more over 14 days), so they are left out by default.'] },
    lighter: { ...LIGHTER, spread: book('lighter') },
    extended: { ...EXTENDED, spread: book('extended'), notes: ['Maker rebates start at 0.5% of all maker volume on Extended over 30 days and pay only when a day earns $10 or more, so they are left out.',
      'RWA markets charge 1.0 bp taker. The calculator uses the regular rate.'] },
    pacifica: { ...PACIFICA, spread: book('pacifica') },
    dydx: { ...DYDX, spread: book('dydx') },
    bybit: { ...BYBIT, spread: book('bybit') },
    backpack: { ...BACKPACK, spread: book('backpack') },
    variational: { ...VARIATIONAL, spread: vs ? { bps_vw: vs.bps_vw, markets: vs.markets, majors: vs.majors, fetched_at: vs.fetched_at,
      source: 'omni-client-api.prod.ap-northeast-1.variational.io/metadata/stats base_spread_bps, weighted by 24h volume' } : null },
    points: {
      ...Object.fromEntries(Object.entries(POINTS).map(([v, p]) => [v, { ...p, next: nextCredit(p.credit) }])),
      extended: { ...POINTS.extended, next: nextCredit(POINTS.extended.credit), weekly_points: POINTS.extended.status === 'none' ? null : week.points, weekly_basis: week.basis, weekly_from: week.from ?? null, weekly_to: week.to ?? null,
        readings: EXTENDED_POINTS_READINGS, venue_week_volume_usd: extWeekVolUsd },
      checked_on: POINTS_CHECKED_ON,
    },
  });
}
function pickVenues(p) {
  return { ...pickEnabled(p), transfer: pickEnabled(p.transfer), points: pickEnabled(p.points) };
}
