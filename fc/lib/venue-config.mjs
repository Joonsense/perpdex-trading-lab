// The one list of venues the site shows (owner 2026-10-01): venues.config.json at the repo root.
// A venue that is not in the file is not collected, not in any API response, page, sitemap entry or
// static text. Its fetcher, constants and older DB rows stay (code is kept, nothing is deleted).
// owner is the only one who adds a venue: put its id in the file, rebuild the pages, deploy.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMMERCIAL_MAIN } from './site-mode.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CONFIG_FILE = process.env.VENUES_CONFIG || path.join(ROOT, 'venues.config.json');

// Every venue with code behind it (fetcher, fee constants, brand). Display names for text built from the list.
export const KNOWN_VENUES = {
  hyperliquid: 'Hyperliquid',
  lighter: 'Lighter',
  extended: 'Extended',
  variational: 'Variational',
  pacifica: 'Pacifica',
  dydx: 'dYdX',
  bybit: 'Bybit',
  backpack: 'Backpack',
};

// Asset pages live at /venues/<asset>/. A slug that is already a venue page or a tool page (/venues/cost/,
// /venues/fees/, /venues/points/) moves the asset to /venues/<asset>-coin/ (LIGHTER, COST = Costco on
// Variational). One rule for the server, the Pages build, the sitemap and assets/venues.js (VENUE_SLUGS there).
export const VENUE_TOOL_SLUGS = Object.freeze(['cost', 'fees', 'rules', 'points', 'gaps', 'papertrade']);
const TAKEN = new Set([...Object.keys(KNOWN_VENUES), ...VENUE_TOOL_SLUGS]);
export const coinSlug = (coin) => { const s = String(coin).toLowerCase(); return TAKEN.has(s) ? `${s}-coin` : s; };
// slug → canonical asset ('cost-coin' → 'COST'); null when the slug is a venue or tool page.
export function coinFromSlug(raw) {
  const s = String(raw || '').trim().toLowerCase();
  const m = s.match(/^(.+)-coin$/);
  if (m && TAKEN.has(m[1])) return m[1].toUpperCase();
  if (TAKEN.has(s)) return null;
  return s.toUpperCase();
}

function readCfg() { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); }
function load() {
  const cfg = readCfg();
  const list = Array.isArray(cfg?.venues) ? cfg.venues : null;
  if (!list?.length) throw new Error(`${CONFIG_FILE}: "venues" must be a non-empty array`);
  for (const v of list) if (!KNOWN_VENUES[v]) throw new Error(`${CONFIG_FILE}: unknown venue "${v}" (no code for it in lib/venue-config.mjs KNOWN_VENUES)`);
  if (new Set(list).size !== list.length) throw new Error(`${CONFIG_FILE}: duplicate venue`);
  return Object.freeze([...list]);
}

// Venues whose terms do not clear commercial reuse (docs/commercial-2026-10-02/TERMS.md, owner decides):
// venues.config.json "commercial_hold". While the main commercial scope is on they leave every page,
// API and sitemap (ENABLED_VENUES), but collection goes on (COLLECTED_VENUES) so history has no gap.
function loadHold(list) {
  const h = readCfg()?.commercial_hold;
  if (h == null) return Object.freeze([]);
  if (!Array.isArray(h)) throw new Error(`${CONFIG_FILE}: "commercial_hold" must be an array`);
  for (const v of h) if (!list.includes(v)) throw new Error(`${CONFIG_FILE}: commercial_hold "${v}" is not in "venues"`);
  return Object.freeze([...h]);
}
// Announced venues (venues.config.json "planned"): one "Coming soon" line under the venue tables, nothing
// else. Not collected, never in VENUES/ENABLED_VENUES, no fetcher. https URL only.
function loadPlanned(list) {
  const p = readCfg()?.planned;
  if (p == null) return Object.freeze([]);
  if (!Array.isArray(p)) throw new Error(`${CONFIG_FILE}: "planned" must be an array`);
  return Object.freeze(p.map((x) => {
    if (!x?.id || !x?.name) throw new Error(`${CONFIG_FILE}: planned entries need id and name`);
    if (list.includes(x.id)) throw new Error(`${CONFIG_FILE}: planned "${x.id}" is already in "venues"`);
    let url = '';
    try { url = new URL(x.url).protocol === 'https:' ? x.url : ''; } catch {}
    return Object.freeze({ id: String(x.id), name: String(x.name), url, note: String(x.note || '') });
  }));
}
export const COLLECTED_VENUES = load();
export const PLANNED_VENUES = loadPlanned(COLLECTED_VENUES);
export const COMMERCIAL_HOLD = loadHold(COLLECTED_VENUES);
export const ENABLED_VENUES = COMMERCIAL_MAIN ? Object.freeze(COLLECTED_VENUES.filter((v) => !COMMERCIAL_HOLD.includes(v))) : COLLECTED_VENUES;
export const DISABLED_VENUES = Object.freeze(Object.keys(KNOWN_VENUES).filter((v) => !ENABLED_VENUES.includes(v)));
export const isEnabledVenue = (v) => ENABLED_VENUES.includes(v);
// "Hyperliquid, Lighter, Extended and Pacifica"
export function venueNameList(ids = ENABLED_VENUES) {
  const n = ids.map((v) => KNOWN_VENUES[v]);
  return n.length < 2 ? n.join('') : `${n.slice(0, -1).join(', ')} and ${n[n.length - 1]}`;
}
// keep only the enabled venues' keys of an object keyed by venue id
export function pickEnabled(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  return Object.fromEntries(Object.entries(obj).filter(([k]) => !KNOWN_VENUES[k] || isEnabledVenue(k)));
}
