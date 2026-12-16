// Venue adapters for contest bots. A venue joins by adding one entry: list (markets with canonical symbol) and book
// (bid/ask for one market). Public keyless endpoints only, all from lib/venues.mjs. orders = 'sidecar' only where
// scripts/fcexec signs (lib/fcopp/exec.mjs EXEC.venues); every other venue runs paper until a signer is added there.
// Hyperliquid is poll: false (the HL budget is shared with SWAN on this IP, no loops); its bots read quotes only on demand.
import { fetchLighter, fetchExtended, fetchPacifica, fetchBackpack, fetchBybit, fetchDydx, lighterSpread, pacificaSpread, backpackSpread, dydxSpread, hlSpread } from '../venues.mjs';
import { EXEC } from '../fcopp/exec.mjs';

const fromRow = async (r) => ({ bid: r.bid_px, ask: r.ask_px });
export const ADAPTERS = {
  lighter: { list: fetchLighter, book: (r) => lighterSpread(r.market_id), poll: true },
  extended: { list: fetchExtended, book: fromRow, poll: true },
  pacifica: { list: fetchPacifica, book: (r) => pacificaSpread(r.venue_symbol), poll: true },
  backpack: { list: fetchBackpack, book: (r) => backpackSpread(r.venue_symbol), poll: true },
  bybit: { list: fetchBybit, book: fromRow, poll: true },
  dydx: { list: fetchDydx, book: (r) => dydxSpread(r.venue_symbol), poll: true },
  hyperliquid: { list: null, book: (r) => hlSpread(r.venue_symbol), poll: false },
};
export const signable = (venue) => EXEC.venues.includes(venue);
export const known = (venue) => !!ADAPTERS[venue];

// quotes[venue][SYM] = {bid, ask} for the asked symbols. One market list call per venue, one book call per symbol.
export async function quotes(want, { onDemand = false } = {}) {
  const out = {}, errors = [];
  for (const [venue, syms] of Object.entries(want)) {
    const a = ADAPTERS[venue];
    out[venue] = {};
    if (!a) { errors.push(`${venue}: no adapter`); continue; }
    if (!a.poll && !onDemand) { errors.push(`${venue}: not polled (shared rate budget)`); continue; }
    try {
      const rows = a.list ? (await a.list()).markets : syms.map((s) => ({ canonical: s, venue_symbol: s }));
      for (const s of syms) {
        const r = rows.find((m) => (m.canonical || '').toUpperCase() === s.toUpperCase());
        if (!r) { errors.push(`${venue}: ${s} not listed`); continue; }
        const q = await a.book(r);
        if (q?.bid > 0 && q?.ask > 0) out[venue][s] = { bid: Number(q.bid), ask: Number(q.ask), venue_symbol: r.venue_symbol, mult: r.multiplier ?? 1 };
        else errors.push(`${venue}: ${s} no book`);
      }
    } catch (e) { errors.push(`${venue}: ${e.message}`); }
  }
  return { quotes: out, errors };
}
