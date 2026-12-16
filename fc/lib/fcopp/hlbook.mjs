// Hyperliquid in the live snapshot (owner 2026-11-20 "그것들이 모두 적용할수있도록 ... 언제든지 트레이딩할수있도록").
// One metaAndAssetCtxs call per scan (weight 20, through lib/hl-info.mjs only, class collector, never repeated) gives
// every perp's impact prices, mark, funding, open interest and day volume at one moment. impactPxs are the prices a
// taker gets for HL's impact notional on each side, so they are a slightly conservative stand in for the touch (the
// gap they show is never wider than the real book's). Read only, no keys, no orders.
import { canonicalize } from '../venues.mjs';
import { hlInfo } from '../hl-info.mjs';

const num = (v) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
const spreadBps = (bid, ask) => (bid > 0 && ask > 0 && ask >= bid ? ((ask - bid) / ((ask + bid) / 2)) * 1e4 : null);

// [meta, ctxs] -> live_bbo quotes, same shape as livebook.mjs q() (prices per canonical unit, kPEPE divided by 1000)
export function hyperliquidQuotes(res, at) {
  const [meta, ctxs] = Array.isArray(res) ? res : [];
  const uni = meta?.universe || [];
  const out = [];
  uni.forEach((u, i) => {
    const x = ctxs?.[i];
    if (!x || u?.isDelisted) return;
    const c = canonicalize('hyperliquid', u.name);
    if (!c || c.session) return;
    const m = c.multiplier || 1, per = (v) => (v == null ? null : v / m);
    const mid = num(x.midPx);
    const imp = Array.isArray(x.impactPxs) ? x.impactPxs.map(num) : [];
    const bid = per(imp[0] > 0 ? imp[0] : mid), ask = per(imp[1] > 0 ? imp[1] : mid);
    if (!(bid > 0) || !(ask > 0) || bid > ask) return;
    const mark = num(x.markPx);
    out.push({ src: 'live_bbo', venue: 'hyperliquid', sym: u.name, c: c.canonical, ts: at, mark: per(mark), index: per(num(x.oraclePx)), bid, ask,
      f1h: num(x.funding), oi: num(x.openInterest) != null && mark != null ? num(x.openInterest) * mark : null, vol: num(x.dayNtlVlm),
      spread: spreadBps(bid, ask), spread_src: imp[0] > 0 && imp[1] > 0 ? 'impact' : 'mid', cat: null });
  });
  return out;
}

// one call per scan; the ledger may refuse (LedgerBusyError) and the part then reports an error, never retries
export async function fetchHyperliquidQuotes(info = hlInfo) {
  const res = await info({ type: 'metaAndAssetCtxs' }, { cls: 'collector', maxWaitMs: 60_000 });
  const at = Date.now();
  return { at, quotes: hyperliquidQuotes(res, at), meta: res?.[0] ?? null };
}
