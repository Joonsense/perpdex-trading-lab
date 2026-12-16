// Network side of the vault comparison. One public read per vault per run, no keys. HL goes through the shared
// same-IP weight ledger (lib/hl-info.mjs) like every other HL call on this machine.
import { hlInfo } from '../hl-info.mjs';
import { hlpIndex, llpIndex, pdxIndex, annVol, DAY_MS } from './vaults.mjs';

const HLP = '0xdfc24b077bc1425ad1dea75bcb6f8158e10df303';
const LIGHTER = 'https://mainnet.zklighter.elliot.ai/api/v1';
const LLP_INDEX = 281474976710654;
const LIT_MARKET = 120;
const EXT = 'https://api.starknet.extended.exchange/api/v1/vault/public';
const PDX = 'https://api.prod.paradex.trade/v1';
const PDX_LP = '0x5f43c92dbe4e995115f351254407e7e84abf04cbe32a536345b9d6c36bc750f';

async function getJ(url, ms = 20000) {
  const r = await fetch(url, { signal: AbortSignal.timeout(ms), headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`${r.status} ${url.split('?')[0]}`);
  return r.json();
}

// Merge a coarse long series with a finer recent one (finer wins where they overlap).
const merge = (coarse, fine) => { const t0 = fine.length ? fine[0].t : Infinity; return [...coarse.filter((p) => p.t < t0), ...fine]; };
// Rebase a sub series so its first point sits on the long series level at that time.
function rebase(long, sub) {
  if (!long.length || !sub.length) return sub;
  let base = null; for (const p of long) { if (p.t <= sub[0].t) base = p; else break; }
  if (!base) return sub;
  const k = base.v / sub[0].v; return sub.map((p) => ({ t: p.t, v: p.v * k }));
}

export async function fetchHlp() {
  const d = await hlInfo({ type: 'vaultDetails', vaultAddress: HLP }, { cls: 'collector' });
  const pf = Object.fromEntries(d.portfolio || []);
  const all = hlpIndex(pf.allTime), month = rebase(all, hlpIndex(pf.month));
  const pts = merge(all, month);
  return { pts, tvl: (pf.day?.accountValueHistory?.at(-1) || [])[1], deposits_open: d.allowDeposits !== false && !d.isClosed,
    headline_apr: d.apr, last_index: pts.at(-1)?.v, last_t: pts.at(-1)?.t };
}
export async function fetchLlp() {
  const d = await getJ(`${LIGHTER}/account?by=index&value=${LLP_INDEX}`);
  const pi = d.accounts?.[0]?.pool_info;
  if (!pi) throw new Error('lighter pool_info missing');
  const pts = llpIndex(pi);
  return { pts, tvl: d.accounts[0].total_asset_value, deposits_open: pi.status === 0, headline_apr: pi.annual_percentage_yield / 100,
    extra: { sharpe: pi.sharpe_ratio }, last_index: pts.at(-1)?.v, last_t: pts.at(-1)?.t };
}
export async function fetchXvs() {
  const s = (await getJ(`${EXT}/summary`)).data;
  const perf = {};
  for (const i of ['WEEK', 'MONTH', 'ALL']) perf[i] = (await getJ(`${EXT}/performance?interval=${i}`)).data;
  return { pts: [], tvl: s.equity, deposits_open: true, headline_apr: Number(s.last30dApr),
    base_apr: Number(s.aprBreakdown?.baseApr), apr_7d: perf.WEEK?.aprPercentage, apr_30d: perf.MONTH?.aprPercentage,
    apr_all: perf.ALL?.aprPercentage, mdd_30d: perf.MONTH?.maxDrawdown != null ? -Number(perf.MONTH.maxDrawdown) : null,
    mdd_all: perf.ALL?.maxDrawdown != null ? -Number(perf.ALL.maxDrawdown) : null,
    extra: { max_extra_apr: Number(s.aprBreakdown?.maxExtraApr), depositors: s.numberOfDepositors, age_days: s.ageDays } };
}
export async function fetchPdx() {
  const [sum, all, h8] = await Promise.all([
    getJ(`${PDX}/vaults/summary?address=${PDX_LP}`),
    getJ(`${PDX}/vaults/history?address=${PDX_LP}&type=price&resolution=alltime`),
    getJ(`${PDX}/vaults/history?address=${PDX_LP}&type=price&resolution=8h`),
  ]);
  const s = sum.results?.[0] || {};
  const pts = merge(pdxIndex(all.results?.[0]), pdxIndex(h8.results?.[0]));
  return { pts, tvl: s.tvl, deposits_open: true, headline_apr: s.roi_30d != null ? Number(s.roi_30d) * 365 / 30 : null,
    extra: { vtoken_price: Number(s.vtoken_price), depositors: s.num_depositors }, last_index: pts.at(-1)?.v, last_t: pts.at(-1)?.t };
}
export async function fetchLit(now = Date.now()) {
  const d = await getJ(`${LIGHTER}/candles?market_id=${LIT_MARKET}&resolution=1d&start_timestamp=${now - 91 * DAY_MS}&end_timestamp=${now}&count_back=91`);
  const pts = (d.c || []).map((c) => ({ t: c.t, v: c.c })).filter((p) => p.v > 0);
  if (!pts.length) throw new Error('LIT candles empty');
  // Short side funding, 7 day mean. Lighter `fundings` sign rule checked 2026-09-30 (lib/lighter-sign.mjs):
  // direction 'long' = longs pay = shorts receive. rate is a percent per hour.
  let short_funding_apr = null;
  try {
    const s = Math.floor(now / 1000);
    const f = (await getJ(`${LIGHTER}/fundings?market_id=${LIT_MARKET}&resolution=1h&start_timestamp=${s - 7 * 86400}&end_timestamp=${s}&count_back=200`)).fundings || [];
    const sg = f.map((x) => (Number(x.rate) / 100) * (x.direction === 'long' ? 1 : -1)).filter(Number.isFinite);
    if (sg.length >= 24) short_funding_apr = sg.reduce((a, b) => a + b, 0) / sg.length * 24 * 365;
  } catch { /* hedge yield then counts funding as 0 */ }
  return { price: pts.at(-1).v, vol_ann: annVol(pts), points: pts.length, short_funding_apr };
}

export const SOURCES = { hlp: fetchHlp, llp: fetchLlp, xvs: fetchXvs, pdx: fetchPdx };
export async function fetchAll(now = Date.now()) {
  const out = {}, errors = [];
  await Promise.all(Object.entries(SOURCES).map(async ([k, f]) => { try { out[k] = await f(); } catch (e) { errors.push(`${k}: ${e.message}`); } }));
  let lit = null; try { lit = await fetchLit(now); } catch (e) { errors.push(`lit: ${e.message}`); }
  return { src: out, lit, errors };
}
