// Design tokens for server renderers (OG images, board captions) and scripts/build-tokens.mjs.
// Source = lib/design-tokens.json (owner 2026-10-08 [1/6] item 2). Browser code reads the same values
// from CSS custom properties (assets/swan.css) or window.SwanTokens (assets/swan.js).
import fs from 'node:fs';

const FILE = new URL('./design-tokens.json', import.meta.url);
const strip = (o) => Object.fromEntries(Object.entries(o || {}).filter(([k]) => !k.startsWith('$')));

// "{name}" → that colour's value (chains allowed, cycles rejected)
export function resolveTokens(raw = JSON.parse(fs.readFileSync(FILE, 'utf8'))) {
  const color = strip(raw.color);
  const get = (k, seen = new Set()) => {
    const v = color[k];
    if (v == null) throw new Error(`design-tokens: unknown colour {${k}}`);
    const m = /^\{([\w-]+)\}$/.exec(v);
    if (!m) return v;
    if (seen.has(k)) throw new Error(`design-tokens: cycle at {${k}}`);
    seen.add(k);
    return get(m[1], seen);
  };
  const resolved = Object.fromEntries(Object.keys(color).map((k) => [k, get(k)]));
  const alias = strip(raw.alias);
  for (const [k, to] of Object.entries(alias)) if (!(to in resolved)) throw new Error(`design-tokens: alias ${k} → unknown ${to}`);
  return { color: resolved, alias, venue: strip(raw.venue), type: strip(raw.type), tracking: strip(raw.tracking || {}), space: strip(raw.space),
    radius: strip(raw.radius), layout: strip(raw.layout), motion: strip(raw.motion) };
}

export const TOKENS = resolveTokens();
// Light theme (owner 2026-11-04): lib/design-tokens.light.json on top of the dark colours, resolved the same way.
// Returns only the colours whose resolved value differs from the dark set (what the light CSS block overrides).
const LIGHT_FILE = new URL('./design-tokens.light.json', import.meta.url);
export function resolveLight(darkRaw = JSON.parse(fs.readFileSync(FILE, 'utf8')), lightRaw = JSON.parse(fs.readFileSync(LIGHT_FILE, 'utf8'))) {
  const dark = resolveTokens(darkRaw).color;
  const merged = resolveTokens({ ...darkRaw, color: { ...darkRaw.color, ...strip(lightRaw.color) } }).color;
  return Object.fromEntries(Object.entries(merged).filter(([k, v]) => dark[k] !== v));
}
export const C = TOKENS.color;
export const VENUE_COLOR = TOKENS.venue;
// CSS custom properties for a server-rendered HTML page (OG renderers): ":root{--bg:#…;…}"
export function rootCss() {
  return ':root{' + Object.entries(C).map(([k, v]) => `--${k}:${v}`).join(';') + ';' +
    Object.entries(TOKENS.alias).map(([k, to]) => `--${k}:${C[to]}`).join(';') + '}';
}
