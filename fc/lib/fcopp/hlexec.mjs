// Hyperliquid leg of the exec sidecar (owner 2026-11-20 "언제든지 트레이딩할수있도록"). Reads (state, markets) stay in
// node so every HL info call goes through lib/hl-info.mjs and the shared same-IP ledger; only order signing and the
// /exchange post run in python (hyperliquid-python-sdk, scripts/fcexec/fcexec.py), with the meta and master passed in
// so the SDK makes no info calls of its own.
//   state   clearinghouseState(master), weight 2, + spotClearinghouseState (2) on a unified account, mode cached a day
//   markets the meta the scan already fetched this hour (metaAndAssetCtxs), else one meta call (weight 20)
//   order   python, IOC limit, cloid from client_id
// The keys are the agent wallet (Keychain fcvenue-hyperliquid-mainnet: agent_address, agent_private). The master
// account it trades for comes from userRole(agent) once and is cached in FCOPP_DIR/hl_master.json (an address, not a
// secret). Missing keys answer keys_missing like the other venues.
import { hlInfo } from '../hl-info.mjs';
import { fp, readJ, writeJ } from './store.mjs';

const META_TTL_MS = 30 * 60_000;
let metaCache = null; // { meta, at }
export function setHlMeta(meta, at = Date.now()) { if (meta?.universe?.length) metaCache = { meta, at }; }
export const hlMetaCached = () => metaCache;

// HL market spec in the sidecar's shape: size step 10^-szDecimals, price at most 5 significant figures and at most
// (6 - szDecimals) decimals (enforced in python), $10 minimum order value
export function hlMarketRow(u) {
  if (!u || u.isDelisted) return null;
  const d = Number(u.szDecimals);
  if (!Number.isInteger(d) || d < 0) return null;
  const step = Number(`1e-${d}`);
  return { size_step: step, px_step: Number(`1e-${Math.max(0, 6 - d)}`), min_size: step, min_notional: 10, sz_decimals: d, max_leverage: u.maxLeverage ?? null, is_rfq: false };
}

export async function hlMaster(agent, { info = hlInfo, file = fp('hl_master.json') } = {}) {
  const c = readJ(file, null);
  if (c?.agent && c.agent.toLowerCase() === agent.toLowerCase() && /^0x[0-9a-fA-F]{40}$/.test(c.master || '')) return c.master;
  const r = await info({ type: 'userRole', user: agent }, { cls: 'collector', maxWaitMs: 60_000 });
  const master = r?.data?.user ?? r?.user ?? null;
  if (r?.role !== 'agent' || !/^0x[0-9a-fA-F]{40}$/.test(master || '')) throw new Error(`userRole: ${agent.slice(0, 8)}… is not an agent wallet (role ${r?.role ?? 'none'})`);
  writeJ(file, { agent, master, at: new Date().toISOString() });
  return master;
}

// stale while revalidate (2026-11-24 HL decomposition): a meta older than 30 minutes used to be fetched before the order,
// in the collector budget class (up to 60 s wait), so an HL exit took 30 to 98 s instead of 2 s (VVV trail 11-23 decided at
// 69bp, filled at 22bp after 98 s). Size steps barely change, so a cached meta up to META_STALE_MS answers at once and
// one refresh runs behind it; only a missing or very old meta blocks.
const META_STALE_MS = 24 * 3600_000;
let metaRefresh = null;
export async function meta(info, now = Date.now()) {
  const age = metaCache ? now - metaCache.at : Infinity;
  if (age < META_TTL_MS) return metaCache.meta;
  const load = () => (metaRefresh ||= info({ type: 'meta' }, { cls: 'collector', maxWaitMs: 60_000 })
    .then((m) => { setHlMeta(m); return m; })
    .finally(() => { metaRefresh = null; }));
  if (age < META_STALE_MS) { load().catch(() => {}); return metaCache.meta; }
  return load();
}

// clearinghouseState -> the sidecar state shape {equity, available, positions: {coin: {size (signed), entry_px}}}
// fc-plan stage 1 item 4: an answer without the account value or the position list is a failed read (미확인), never
// equity 0 or "no positions"; the throw becomes ok:false in hlSidecar and every caller treats ok:false as unknown
export function hlStateOf(cs) {
  if (!Number.isFinite(Number(cs?.marginSummary?.accountValue)) || !Array.isArray(cs?.assetPositions)) throw new Error('state unknown: clearinghouseState without accountValue or assetPositions');
  const positions = {};
  for (const a of cs?.assetPositions || []) {
    const p = a?.position;
    const sz = Number(p?.szi);
    if (p?.coin && Number.isFinite(sz) && sz !== 0) positions[p.coin] = { size: sz, entry_px: Number(p.entryPx) || null, lev: p.leverage?.value ?? null };
  }
  const eq = Number(cs?.marginSummary?.accountValue), av = Number(cs?.withdrawable);
  return { equity: eq, available: Number.isFinite(av) ? av : null, positions };
}

// Account mode (userAbstraction, weight 20) changes only when the owner switches it in the HL app, so it is read once a
// day and cached next to the master. the owner's account is unifiedAccount (2026-11-20): spot USDC is the perp collateral and
// clearinghouseState alone reads $0, so for unified / portfolio margin the state adds the spot USDC.
const MODE_TTL_MS = 24 * 3600_000;
// state reads are light (weight 2) but the collector class is often full during the hourly scan; 2026-11-20 06:20 the
// exec step lost HL's state inside 60s, so state waits up to 150s (one call, the ledger still decides)
const STATE_WAIT_MS = 150_000;
export const UNIFIED_MODES = Object.freeze(['unifiedAccount', 'portfolioMargin']);
export async function hlMode(master, { info = hlInfo, file = fp('hl_mode.json'), now = Date.now() } = {}) {
  const c = readJ(file, null);
  if (c?.master === master && typeof c.mode === 'string' && now - (c.at_ms || 0) < MODE_TTL_MS) return c.mode;
  const m = await info({ type: 'userAbstraction', user: master }, { cls: 'collector', maxWaitMs: 60_000 });
  const mode = typeof m === 'string' ? m : 'unknown';
  writeJ(file, { master, mode, at_ms: now, at: new Date(now).toISOString() });
  return mode;
}

// unified: equity = spot USDC total + perp account value (unrealized pnl side), available = spot USDC not on hold
// (estimate: HL does not return one unified withdrawable number here)
export function hlUnifiedState(st, spot, mode) {
  if (!UNIFIED_MODES.includes(mode)) return { ...st, mode };
  if (!Array.isArray(spot?.balances)) throw new Error('state unknown: spotClearinghouseState without balances');
  const u = (spot?.balances || []).find((b) => b.coin === 'USDC');
  const tot = Number(u?.total) || 0, hold = Number(u?.hold) || 0;
  return { ...st, equity: tot + (st.equity || 0), available: Math.max(0, tot - hold) + (st.available || 0), spot_usdc: tot, mode };
}

// one sidecar request for venue hyperliquid. env = trade keys, py = the python sidecar call (orders only)
export async function hlSidecar(req, { env = {}, live = false, py, info = hlInfo, modeFile = null } = {}) {
  const t0 = Date.now();
  const done = (result) => ({ ok: true, venue: 'hyperliquid', cmd: req.cmd, send: false, ms: Date.now() - t0, result });
  try {
    if (req.cmd === 'markets') {
      const m = await meta(info);
      const by = Object.fromEntries((m?.universe || []).map((u) => [u.name, u]));
      return done(Object.fromEntries((req.syms || []).map((s) => [s, hlMarketRow(by[s])])));
    }
    const miss = ['HYPERLIQUID_AGENT_ADDRESS', ...(['order', 'trigger', 'trigcancel'].includes(req.cmd) ? ['HYPERLIQUID_AGENT_PRIVATE'] : [])].filter((k) => !env[k]);
    if (req.cmd === 'state') {
      if (miss.length) return done({ keys_missing: miss });
      const master = await hlMaster(env.HYPERLIQUID_AGENT_ADDRESS, { info });
      const st = hlStateOf(await info({ type: 'clearinghouseState', user: master }, { cls: 'collector', maxWaitMs: STATE_WAIT_MS }));
      const mode = await hlMode(master, { info, ...(modeFile ? { file: modeFile } : {}) });
      if (!UNIFIED_MODES.includes(mode)) return done({ ...st, mode });
      return done(hlUnifiedState(st, await info({ type: 'spotClearinghouseState', user: master }, { cls: 'collector', maxWaitMs: STATE_WAIT_MS }), mode));
    }
    if (['order', 'trigger', 'trigcancel'].includes(req.cmd)) {  // trigger = exchange side reduce only stop (2026-12-15)
      if (miss.length) return done((req.orders || []).map((o) => ({ client_id: o.client_id, status: 'unsigned', keys_missing: miss })));
      const [master, m] = await Promise.all([hlMaster(env.HYPERLIQUID_AGENT_ADDRESS, { info }), meta(info)]);
      return py({ ...req, master, meta: { universe: m.universe } }, { live });
    }
    throw new Error(`unknown cmd ${req.cmd}`);
  } catch (e) {
    return { ok: false, venue: 'hyperliquid', cmd: req.cmd, send: false, error: String(e?.message || e).slice(0, 300) };
  }
}
