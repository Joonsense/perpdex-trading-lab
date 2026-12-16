// vf-4 public reads: funding (bp/h, longs pay positive) and top of book for the 5 venues. No keys, no orders.
// One call per venue per run (HL metaAndAssetCtxs once, 10 min apart, inside its budget); Pacifica books only for the
// candidate coins; Lighter books from the gap recorder's 1 s tob.json (Lighter REST books sit behind a WAF here).
import { fp, readJ } from './store.mjs';
import { pacificaSpread } from '../venues.mjs';

const getJ = async (u, o = {}) => {
  const r = await fetch(u, { signal: AbortSignal.timeout(12000), ...o });
  if (!r.ok) throw new Error(`${r.status} ${u.slice(0, 60)}`);
  return r.json();
};
const n = (x) => { const v = Number(x); return Number.isFinite(v) ? v : null; };
const k1000 = (s) => s.replace(/^k([A-Z])/, '1000$1');

// {t, f: {venue: {coin: bph}}, q: {venue: {coin: {bid, ask}}}, crypto: [coins], errors: {venue: msg}}
export async function readVf4Market(now = Date.now()) {
  const f = {}, q = {}, crypto = new Set(), errors = {};
  const setF = (v, c, bph) => { if (Number.isFinite(bph)) (f[v] ||= {})[c] = Math.round(bph * 1e4) / 1e4; };
  const setQ = (v, c, bid, ask) => { if (bid > 0 && ask > bid) (q[v] ||= {})[c] = { bid, ask }; };
  const T = {
    hyperliquid: async () => {
      const [m, ctx] = await getJ('https://api.hyperliquid.xyz/info', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'metaAndAssetCtxs' }) });
      m.universe.forEach((u, i) => {
        if (u.isDelisted || /^k[A-Z]/.test(u.name)) return;
        const c = k1000(u.name), x = ctx[i];
        crypto.add(c);
        setF('hyperliquid', c, n(x.funding) * 1e4);
        const ip = x.impactPxs || [];
        setQ('hyperliquid', c, n(ip[0]), n(ip[1]));
      });
    },
    extended: async () => {
      for (const x of (await getJ('https://api.starknet.extended.exchange/api/v1/info/markets')).data || []) {
        if (x.status !== 'ACTIVE' || x.isRfq || x.isOffHours || !/-USD$/.test(x.name)) continue;
        const c = x.name.replace(/-USD$/, '');
        if (x.category === 'Crypto') crypto.add(c); else continue;   // equities, FX, commodities are not carried
        setF('extended', c, n(x.marketStats?.fundingRate) * 1e4);
        setQ('extended', c, n(x.marketStats?.bidPrice), n(x.marketStats?.askPrice));
      }
    },
    pacifica: async () => { for (const x of (await getJ('https://api.pacifica.fi/api/v1/info/prices')).data || []) setF('pacifica', x.symbol, n(x.funding) * 1e4); },
    bybit: async () => {
      for (const x of (await getJ('https://api.bybit.com/v5/market/tickers?category=linear')).result?.list || []) {
        if (!x.symbol.endsWith('USDT')) continue;
        const c = x.symbol.replace(/USDT$/, '');
        setF('bybit', c, n(x.fundingRate) * 1e4 / (n(x.fundingIntervalHour) || 8));
        setQ('bybit', c, n(x.bid1Price), n(x.ask1Price));
      }
    },
    lighter: async () => {
      const r = await getJ('https://mainnet.zklighter.elliot.ai/api/v1/funding-rates');
      for (const x of r.funding_rates || []) if (x.exchange === 'lighter') setF('lighter', x.symbol, n(x.rate) * 1e4 / 8);
      const tob = readJ(fp('gaprec/tob.json'), null);
      if (tob && now - tob.at < 60e3) for (const [c, row] of Object.entries(tob.q || {})) if (row.lighter && row.cat === 'Crypto') setQ('lighter', c, row.lighter.bid, row.lighter.ask);
    },
  };
  await Promise.all(Object.entries(T).map(async ([v, fn]) => { try { await fn(); } catch (e) { errors[v] = String(e.message || e).slice(0, 120); } }));
  // venue maps keep crypto coins only (HL main dex or extended Crypto category)
  for (const v of Object.keys(f)) for (const c of Object.keys(f[v])) if (!crypto.has(c)) delete f[v][c];
  return { t: now, f, q, crypto: [...crypto], errors };
}

// Pacifica books for the coins asked (only the candidate pairs need them)
export async function addPacificaQuotes(q, coins) {
  for (const c of coins) {
    try { const s = await pacificaSpread(c); if (s.bid > 0 && s.ask > s.bid) (q.pacifica ||= {})[c] = { bid: s.bid, ask: s.ask }; } catch { /* unquoted = not carried */ }
  }
  return q;
}
