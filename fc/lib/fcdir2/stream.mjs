// dir2 second by second watch (owner 2026-11-21 "들어가면 그것이 초당 계속 그 포지션과 가격을 보면서 ... 청산구조를 계속보면서 ...
// 시장상황이나 거래등을 트랙킹 실시간으로"): pure pieces for scripts/fcopp/dirwatch.mjs.
// One HL WebSocket (wss://api.hyperliquid.xyz/ws, outside the REST hl-info budget) streams allMids for every coin and trades
// for the held coins and BTC. Every second dirwatch asks direxec planDir (watchOnly) the same exit question the minute tick
// asked, on the streamed mid: hard stop, the cell's ATR stop, hold time, trail. A close goes through stepDir (IOC reduce only).
// No new decision rules here: these helpers only parse, keep rolling windows and describe a position for the snapshot.
import { favBps } from '../fcopp/direxec.mjs';

export const WS_URL = 'wss://api.hyperliquid.xyz/ws';
// numbers for the stream, not for trading decisions
export const STREAM = Object.freeze({
  tick_ms: 1000,          // exit check while a position is held
  snap_ms: 2000,          // dir2/live.json
  stale_ms: 10_000,       // a held coin's price older than this = no 1 s exit check for it (the minute tick still checks)
  mids_stale_ms: 30_000,  // allMids baseline: HL pushes it about every 8 s here (measured 2026-11-21), so held coins
                          // and BTC get their per second price from bbo (best bid / ask) and trades instead
  bbo_pref_ms: 2_000,     // a trade price does not replace a bbo mid younger than this
  ping_ms: 30_000,        // HL drops a silent socket after 60 s
  flow_keep_ms: 300_000,  // trade windows 60 s and 5 m
  big_usd: 100_000,       // one print at least this notional = a large print
  peak_write_ms: 10_000,  // persist a new peak at most this often (also on every close)
});

const r2 = (x) => Math.round(x * 100) / 100;

// HL ws message -> {kind:'mids', mids} | {kind:'trades', trades:[{coin, buy, px, sz, usd, t}]} | {kind:'pong'} | null
export function parseMsg(raw) {
  let m;
  try { m = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return null; }
  if (!m || typeof m !== 'object') return null;
  if (m.channel === 'pong') return { kind: 'pong' };
  if (m.channel === 'allMids' && m.data?.mids) {
    const mids = {};
    for (const [c, v] of Object.entries(m.data.mids)) { const x = Number(v); if (x > 0) mids[c] = x; }
    return { kind: 'mids', mids };
  }
  if (m.channel === 'bbo' && m.data?.coin && Array.isArray(m.data.bbo)) {
    const bid = Number(m.data.bbo[0]?.px), ask = Number(m.data.bbo[1]?.px);
    if (!(bid > 0) || !(ask > 0)) return null;
    return { kind: 'bbo', coin: m.data.coin, bid, ask, mid: (bid + ask) / 2, t: Number(m.data.time) || Date.now() };
  }
  if (m.channel === 'trades' && Array.isArray(m.data)) {
    const trades = [];
    for (const x of m.data) {
      const px = Number(x.px), sz = Number(x.sz);
      if (!(px > 0) || !(sz > 0) || !x.coin) continue;
      trades.push({ coin: x.coin, buy: x.side === 'B', px, sz, usd: px * sz, t: Number(x.time) || Date.now() });
    }
    return { kind: 'trades', trades };
  }
  return null;
}

export const subMsg = (sub, on = true) => JSON.stringify({ method: on ? 'subscribe' : 'unsubscribe', subscription: sub });

// which trade feeds to hold: held coins + BTC (market). Returns {add, drop} against the current set.
export function tradeSubs(cur, held) {
  const want = new Set(['BTC', ...held]);
  return { want, add: [...want].filter((c) => !cur.has(c)), drop: [...cur].filter((c) => !want.has(c)) };
}

// last price per coin from bbo (mid) and trades (last print), stamped with the local receive time
export function makeLast({ pref_ms = STREAM.bbo_pref_ms } = {}) {
  const m = new Map();
  return {
    set(coin, px, at, kind) {
      if (!(px > 0)) return;
      const o = m.get(coin);
      if (kind === 'trade' && o?.kind === 'bbo' && at - o.at < pref_ms) return;
      m.set(coin, { px, at, kind });
    },
    age: (coin, now) => (m.has(coin) ? now - m.get(coin).at : Infinity),
    get: (coin) => m.get(coin)?.px ?? null,
    // base mids with every coin whose own price is younger than max_ms laid over it
    over(base, now, max_ms) {
      const out = { ...base };
      for (const [c, o] of m) if (now - o.at < max_ms) out[c] = o.px;
      return out;
    },
    drop(keep) { const s = new Set(keep); for (const c of [...m.keys()]) if (!s.has(c)) m.delete(c); },
  };
}

// taker flow per coin over rolling windows: buy (taker buys = 'B'), sell, net, prints, large prints
// Best favourable move per open position, seen every second in memory. The book on disk is written at most every
// peak_write_ms, so a spike past the trail arm that reverses inside that gap would be lost without this: the 1 s exit
// check and the book re-read under the lock both take max(book, memory). Keyed by coin + side + entry price so a new
// position on the same coin starts from zero.
export function makePeaks(fav) {
  const m = new Map();
  const key = (p) => `${p.coin}:${p.side}:${p.px}`;
  return {
    see(p, mid) { const k = key(p); const v = Math.max(m.get(k) || 0, p.peak_bps || 0, mid > 0 ? fav(p, mid) : 0); m.set(k, v); return v; },
    get: (p) => Math.max(m.get(key(p)) || 0, p.peak_bps || 0),
    // lay the memory peaks onto book positions (rounded like the book)
    apply(open) { for (const p of Object.values(open)) p.peak_bps = Math.round(Math.max(p.peak_bps || 0, m.get(key(p)) || 0) * 100) / 100; return open; },
    keep(open) { const s = new Set(Object.values(open).map(key)); for (const k of [...m.keys()]) if (!s.has(k)) m.delete(k); },
    size: () => m.size,
  };
}

// Trade flow per coin, kept as one bucket per second (not one object per trade): a busy BTC tape is tens of trades a
// second, so 5 minutes is at most 300 buckets a coin whatever the rate. Each push drops buckets older than keep_ms.
export function makeFlow({ keep_ms = STREAM.flow_keep_ms, big_usd = STREAM.big_usd } = {}) {
  const m = new Map();
  const keepS = Math.ceil(keep_ms / 1000);
  const win = (xs, from) => {
    const o = { buy_usd: 0, sell_usd: 0, n: 0, big: 0, big_buy: 0 };
    const fromS = Math.floor(from / 1000);
    for (const x of xs) {
      if (x.s < fromS) continue;
      o.n += x.n; o.buy_usd += x.buy_usd; o.sell_usd += x.sell_usd; o.big += x.big; o.big_buy += x.big_buy;
    }
    o.net_usd = o.buy_usd - o.sell_usd;
    o.buy_share = o.buy_usd + o.sell_usd > 0 ? r2(o.buy_usd / (o.buy_usd + o.sell_usd)) : null;
    for (const k of ['buy_usd', 'sell_usd', 'net_usd']) o[k] = Math.round(o[k]);
    return o;
  };
  const trim = (a, nowS) => { while (a.length && a[0].s < nowS - keepS) a.shift(); };
  return {
    push(trades) {
      for (const x of trades) {
        const sec = Math.floor(x.t / 1000);
        const a = m.get(x.coin) || [];
        let k = a.length - 1;
        while (k >= 0 && a[k].s > sec) k--;   // trades come in order; a late one walks back a step or two
        if (k < 0 || a[k].s !== sec) { a.splice(k + 1, 0, { s: sec, n: 0, buy_usd: 0, sell_usd: 0, big: 0, big_buy: 0 }); k++; }
        const g = a[k];
        g.n++;
        if (x.buy) g.buy_usd += x.usd; else g.sell_usd += x.usd;
        if (x.usd >= big_usd) { g.big++; if (x.buy) g.big_buy++; }
        trim(a, a.at(-1).s);
        m.set(x.coin, a);
      }
    },
    prune(now) { for (const [c, a] of m) { trim(a, Math.floor(now / 1000)); if (!a.length) m.delete(c); } },
    stats(coin, now) {
      const a = m.get(coin) || [];
      return { s60: win(a, now - 60_000), s300: win(a, now - 300_000) };
    },
    coins: () => [...m.keys()],
    size: () => [...m.values()].reduce((n, a) => n + a.length, 0),
  };
}

// mid history per coin (one point per second at most): change over N seconds and drop from the high
export function makeMids(keep_ms = 30 * 60_000) {
  const m = new Map();
  return {
    // only = the coins worth a history (held, BTC, the universe); allMids carries ~200 and most are never read
    push(mids, now, only = null) {
      for (const [c, px] of Object.entries(mids)) {
        if (!(px > 0) || (only && !only.has(c))) continue;
        const a = m.get(c) || [];
        if (a.length && now - a.at(-1)[0] < 1000) a[a.length - 1] = [a.at(-1)[0], px];
        else a.push([now, px]);
        while (a.length && a[0][0] < now - keep_ms) a.shift();
        m.set(c, a);
      }
    },
    // keep only coins asked for (allMids carries ~200 coins; the history is for held coins, BTC and the universe)
    size: () => [...m.values()].reduce((n, a) => n + a.length, 0),
    keepOnly(coins) { const s = new Set(coins); for (const c of [...m.keys()]) if (!s.has(c)) m.delete(c); },
    chg(coin, win_s, now) {
      const a = m.get(coin);
      if (!a?.length) return null;
      const from = now - win_s * 1000;
      const first = a.find((x) => x[0] >= from);
      if (!first || first === a.at(-1) || a.at(-1)[0] - first[0] < win_s * 500) return null;   // need at least half the window
      return a.at(-1)[1] / first[1] - 1;
    },
    drop(coin, win_s, now) {
      const xs = (m.get(coin) || []).filter((x) => x[0] >= now - win_s * 1000);
      if (xs.length < 2) return null;
      return xs.at(-1)[1] / Math.max(...xs.map((x) => x[1])) - 1;
    },
  };
}

// one held position against the live mid: where it is and how far each exit is (bp, positive = room left)
export function posView(pos, mid, now, lim) {
  const fav = favBps(pos, mid);
  const peak = Math.max(pos.peak_bps || 0, fav);
  const trailOn = peak >= lim.trail_act_bps;
  const cellRoom = pos.stop > 0 && mid ? pos.side * (mid - pos.stop) / mid * 1e4 : null;
  return {
    coin: pos.coin, side: pos.side, px: pos.px, mid, size: pos.size, usd: mid ? r2(pos.size * mid) : null,
    pnl_bps: r2(fav), pnl_usd: mid ? r2(pos.side * (mid - pos.px) * pos.size) : null, peak_bps: r2(peak),
    held_h: r2((now - pos.at) / 3600e3),
    stop: { at_bps: -lim.stop_bps, room_bps: r2(fav + lim.stop_bps) },
    cell_stop: pos.stop > 0 ? { px: pos.stop, room_bps: r2(cellRoom) } : null,
    time: pos.exit_at ? { at: pos.ext_until || pos.exit_at, left_h: r2(((pos.ext_until || pos.exit_at) - now) / 3600e3), ...(pos.ext_until ? { ext: true } : {}) } : null,
    trail: trailOn ? { on: true, exit_bps: r2(peak - lim.trail_bps), room_bps: r2(fav - (peak - lim.trail_bps)) }
      : { on: false, arm_bps: lim.trail_act_bps, to_arm_bps: r2(lim.trail_act_bps - fav) },
    vid: pos.vid, src: pos.src,
  };
}

// nearest exit of a view (for the one line TUI and logs)
export function nearestExit(v) {
  const c = [['손절', v.stop?.room_bps], ['셀 스톱', v.cell_stop?.room_bps], ['트레일', v.trail?.on ? v.trail.room_bps : null]].filter((x) => x[1] != null);
  if (!c.length) return null;
  c.sort((a, b) => a[1] - b[1]);
  return { what: c[0][0], room_bps: c[0][1] };
}
