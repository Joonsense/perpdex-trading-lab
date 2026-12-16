// vf-4 multi venue funding carry (owner 2026-12-07 "신호라도 없으면 델타뉴트럴이라도 ... 델타뉴트럴하면서 펀딩비 먹는방식으로").
// Long the venue that pays least, short the venue that pays most, same coin, same size: price moves cancel, the funding
// gap is collected. vf-3 only looked at Pacifica x Ondo on 5 majors and entered twice in a week; vf-4 looks at every coin
// on extended, bybit, pacifica, hyperliquid and lighter.
//
// Rule (walk forward on fcarb carry_hist 11-24..12-02, 7.7 days, perp x perp on these venues, funding only, a coin
// missing from a poll credited 0): enter the top pairs whose gap stayed >= 1 bp/h in >= 80% of the last 3 h of polls,
// hold while it keeps paying, at most 72 h. win 2..6 h, min 1 bp/h, hold 72 h, 13 bp cost: +43..+54 bp a trade, t 3.6..3.8,
// 64..84% positive. The study has no basis term and a week of data, so the live size starts at $100 a leg (estimate).
// Live gate on top: expected funding over exp_h >= live round trip cost x margin + basis paid at entry.
//
// Live orders only on venues whose state read works here (extended, bybit, pacifica; lighter state answers 405 and the
// hyperliquid sidecar read hangs, 2026-12-07). The paper book runs every venue so the other venues build a record.
// Pure functions here; IO in scripts/fcopp/vf4.mjs.
import { takerOf } from './config.mjs';

export const VF4 = Object.freeze({
  version: 'vf-4',
  venues: ['extended', 'bybit', 'pacifica', 'hyperliquid', 'lighter'],
  live_venues: ['extended', 'bybit', 'pacifica'],
  poll_ms: 10 * 60e3,
  keep_h: 12,            // funding history kept on disk
  win_h: 3,              // persistence window
  min_polls: 4,          // >= 30 min of 10 min polls (owner 12-07 "지금 포지션이 없잖아": 2 h warm up cut)
  min_bph: 1.0,          // gap the legs must pay (bp per hour, short rate - long rate)
  max_bph: 10,           // above: a delisting or a broken print far more often than carry
  persist: 0.8,          // share of window polls with gap >= min_bph
  exp_h: 24,             // expected hold for the gate = the hold cap
  margin: 1.0,           // expected funding must cover cost (owner 12-07: positions now, was 1.2)
  max_spread_bps: 25, max_basis_bps: 100,    // per leg, wider books are not carried
  max_hold_h: 24,        // owner 12-07 "무조건 단타로 보류": the 24 h hold cap applies to carry too
  exit_bph: 0.1,         // mean gap over the last exit_polls polls below this: decayed, close
  exit_polls: 6,
  flip_bph: -0.2,        // gap below this for flip_polls polls in a row: flipped, close
  flip_polls: 2,
  stop_bps: -80,         // marked net below this (bp of one leg): close
  liq_frac: 0.08,        // a leg within 8% of its liquidation: close both
  leg_usd: 100,          // live leg notional (owner 12-07 "금액 적절히 올려도 좋다"; venues hold ~$95 each)
  max_open: 3,
  max_per_venue: 2,
  paper_leg_usd: 100,
  paper_max_open: 8,
  cooldown_h: 6,         // a coin rests after a close
  ioc_caps_bps: [15, 30, 60],
  close_caps_bps: [15, 30, 60, 150],
  busy_ms: 180e3,
});

const r2 = (x) => Math.round(x * 100) / 100;
const r3 = (x) => Math.round(x * 1000) / 1000;
const r4 = (x) => Math.round(x * 1e4) / 1e4;
export const COIN_OK = (c) => /^[A-Z][A-Z0-9]{1,9}$/.test(c) && !c.startsWith('1000');
export const vf4Sym = (venue, coin) => (venue === 'extended' ? `${coin}-USD` : venue === 'bybit' ? `${coin}USDT` : coin);
export const pairId = (coin, L, S) => `${coin}|${L}|${S}`;
const mid = (q) => (q.bid + q.ask) / 2;
const quoted = (q) => q?.bid > 0 && q?.ask > q.bid;

// gap per poll for one pair: short rate - long rate (bp/h), null when either venue lacks the coin in that poll
const gapAt = (p, coin, L, S) => {
  const a = p.f?.[L]?.[coin], b = p.f?.[S]?.[coin];
  return Number.isFinite(a) && Number.isFinite(b) ? b - a : null;
};

// pairs that kept paying over the window, best mean first. hist = [{t, f: {venue: {coin: bph}}}] sorted by t.
export function vf4Candidates(hist, now = Date.now(), { venues = VF4.venues, V = VF4 } = {}) {
  const win = hist.filter((p) => p.t > now - V.win_h * 3600e3 && p.t <= now);
  if (win.length < V.min_polls) return [];
  const last = win[win.length - 1], out = [];
  const coins = new Set();
  for (const v of venues) for (const c of Object.keys(last.f?.[v] || {})) if (COIN_OK(c)) coins.add(c);
  for (const c of coins) {
    const vs = venues.filter((v) => Number.isFinite(last.f?.[v]?.[c]));
    for (const L of vs) for (const S of vs) {
      if (L === S) continue;
      const g0 = gapAt(last, c, L, S);
      if (!(g0 >= V.min_bph)) continue;
      let n = 0, ok = 0, sum = 0;
      for (const p of win) { const g = gapAt(p, c, L, S); n++; if (g != null) { sum += g; if (g >= V.min_bph) ok++; } }
      const mean = sum / n;
      if (ok / n < V.persist || mean < V.min_bph || mean > V.max_bph) continue;
      out.push({ coin: c, long: L, short: S, mean_bph: r3(mean), now_bph: r3(g0), share: r2(ok / n), polls: n });
    }
  }
  return out.sort((a, b) => b.mean_bph - a.mean_bph);
}

// live round trip cost in bp of one leg: 2 taker fees on each leg + the full spread of each book (in at the touch,
// out at the other touch). basis_bps = long mid over short mid: paid at entry when positive.
export function vf4Gate(cand, quotes, V = VF4) {
  const qL = quotes?.[cand.long]?.[cand.coin], qS = quotes?.[cand.short]?.[cand.coin];
  if (!quoted(qL) || !quoted(qS)) return { ...cand, ok: false, why: 'not quoted on both' };
  const sp = (q) => (q.ask - q.bid) / mid(q) * 1e4;
  const spL = sp(qL), spS = sp(qS);
  if (spL > V.max_spread_bps || spS > V.max_spread_bps) return { ...cand, ok: false, why: `spread ${r2(spL)}/${r2(spS)}bp > ${V.max_spread_bps}` };
  const fee = 2 * (takerOf(cand.long).bps + takerOf(cand.short).bps);
  const cost = fee + spL + spS;
  const basis = (mid(qL) - mid(qS)) / mid(qS) * 1e4;
  if (Math.abs(basis) > V.max_basis_bps) return { ...cand, ok: false, basis_bps: r2(basis), why: `basis ${r2(basis)}bp: not the same asset` };
  const exp = cand.mean_bph * V.exp_h, need = cost * V.margin + Math.max(0, basis);
  return { ...cand, ok: exp >= need, cost_bps: r2(cost), basis_bps: r2(basis), exp_bps: r2(exp), need_bps: r2(need), edge_bps: r2(exp - need),
    why: exp >= need ? null : `expected ${r2(exp)}bp < need ${r2(need)}bp` };
}

// what to do with one open pair: {act: 'close'|'hold', why}
export function vf4Exit(o, hist, now = Date.now(), upnlBps = null, V = VF4) {
  const held = (now - o.at) / 3600e3;
  if (held >= V.max_hold_h) return { act: 'close', why: `held ${r2(held)}h >= ${V.max_hold_h}h` };
  if (upnlBps != null && upnlBps <= V.stop_bps) return { act: 'close', why: `stop: marked ${r2(upnlBps)}bp <= ${V.stop_bps}bp` };
  const since = hist.filter((p) => p.t > o.at);
  const gaps = since.map((p) => gapAt(p, o.coin, o.long, o.short)).filter((g) => g != null);
  const lastN = gaps.slice(-V.flip_polls);
  if (lastN.length === V.flip_polls && lastN.every((g) => g < V.flip_bph)) return { act: 'close', why: `gap flipped: ${lastN.map(r2).join(',')} bp/h` };
  const tail = gaps.slice(-V.exit_polls);
  if (tail.length === V.exit_polls) {
    const m = tail.reduce((a, b) => a + b, 0) / tail.length;
    if (m < V.exit_bph) return { act: 'close', why: `gap decayed: mean ${r3(m)} bp/h over ${tail.length} polls` };
  }
  return { act: 'hold', why: gaps.length ? `gap ${r3(gaps[gaps.length - 1])} bp/h` : 'no funding read since entry' };
}

// funding since fund_at on the legs at the latest rates (estimate: venues settle at discrete times). Longs pay positive.
export function vf4Accrue(o, last, now) {
  const h = (now - (o.fund_at ?? o.at)) / 3600e3;
  if (!(h > 0)) return 0;
  let inc = 0;
  for (const l of o.legs) {
    const f = last?.f?.[l.venue]?.[o.coin];
    if (!Number.isFinite(f)) return 0;
    inc -= Math.sign(l.size) * f / 1e4 * Math.abs(l.size) * l.px * h;
  }
  o.funding = r4((o.funding || 0) + inc);
  o.fund_at = now;
  return inc;
}

// marked net if the pair closed now at the touch with taker fees, in $ and bp of one leg notional. null when unquoted.
export function vf4Mark(o, quotes) {
  let px = 0, fee = 0, usd = 0;
  for (const l of o.legs) {
    const q = quotes?.[l.venue]?.[o.coin];
    if (!quoted(q)) return null;
    const out = l.size > 0 ? q.bid : q.ask;
    px += l.size * (out - l.px);
    fee += Math.abs(l.size) * out * takerOf(l.venue).bps / 1e4;
    usd = Math.max(usd, Math.abs(l.size) * l.px);
  }
  const net = (o.funding || 0) + px - (o.fee_in || 0) - fee;
  return { net: r4(net), net_bps: r2(net / usd * 1e4), px: r4(px), fee_out: r4(fee) };
}

// which candidates may open given what is open: one pair per coin, per venue cap, max open, cooldown, skip coins
export function vf4Room(book, gates, now, { max_open, max_per_venue = Infinity, skip = new Set(), V = VF4 }) {
  const open = Object.values(book.open || {});
  const coins = new Set(open.map((o) => o.coin)), perV = {};
  for (const o of open) for (const v of [o.long, o.short]) perV[v] = (perV[v] || 0) + 1;
  const out = [];
  for (const g of gates) {
    if (open.length + out.length >= max_open) break;
    if (!g.ok || coins.has(g.coin) || skip.has(g.coin)) continue;
    if ((book.cool?.[g.coin] || 0) > now) continue;
    if ((perV[g.long] || 0) >= max_per_venue || (perV[g.short] || 0) >= max_per_venue) continue;
    out.push(g); coins.add(g.coin); perV[g.long] = (perV[g.long] || 0) + 1; perV[g.short] = (perV[g.short] || 0) + 1;
  }
  return out;
}

export const newVf4Book = (mode, now = Date.now()) => ({ version: VF4.version, mode, started: now, open: {}, closed: [], cool: {}, busy: null,
  tot: { cycles: 0, funding: 0, px: 0, fees: 0, net: 0 }, days: {} });

export function vf4BookClose(book, id, row, now, V = VF4) {
  delete book.open[id];
  book.cool[row.coin] = now + V.cooldown_h * 3600e3;
  const D = (book.days[new Date(now + 9 * 3600e3).toISOString().slice(0, 10)] ||= { cycles: 0, funding: 0, px: 0, fees: 0, net: 0 });
  for (const t of [book.tot, D]) { t.cycles++; for (const k of ['funding', 'px', 'fees', 'net']) t[k] = r4((t[k] || 0) + (row[k] || 0)); }
  book.closed.push(row);
  if (book.closed.length > 300) book.closed.splice(0, book.closed.length - 300);
}

// paper fills at the touch with taker fees, the size the live runner would send
export function vf4PaperOpen(g, quotes, now, usd) {
  const qL = quotes[g.long][g.coin], qS = quotes[g.short][g.coin];
  const m = (mid(qL) + mid(qS)) / 2, size = usd / m;
  const legs = [{ venue: g.long, sym: vf4Sym(g.long, g.coin), size, px: qL.ask }, { venue: g.short, sym: vf4Sym(g.short, g.coin), size: -size, px: qS.bid }];
  const fee_in = legs.reduce((a, l) => a + Math.abs(l.size) * l.px * takerOf(l.venue).bps / 1e4, 0);
  return { coin: g.coin, long: g.long, short: g.short, at: now, fund_at: now, legs, funding: 0, fee_in: r4(fee_in), gate: g, mode: 'paper' };
}
export function vf4CloseRow(o, outPx, now, why, extra = {}) {
  let px = 0, fee = 0;
  for (const l of o.legs) { px += l.size * (outPx[l.venue] - l.px); fee += Math.abs(l.size) * outPx[l.venue] * takerOf(l.venue).bps / 1e4; }
  const fees = r4((o.fee_in || 0) + fee), usd = Math.max(...o.legs.map((l) => Math.abs(l.size) * l.px));
  const net = r4((o.funding || 0) + px - fees);
  return { coin: o.coin, long: o.long, short: o.short, at: o.at, out: now, held_h: r2((now - o.at) / 3600e3), funding: r4(o.funding || 0), px: r4(px), fees, net,
    net_bps: r2(net / usd * 1e4), usd: r2(usd), why, gate_mean_bph: o.gate?.mean_bph ?? null, ...extra };
}

// ── for the scalp reconcile (lib/fcopp/direxec.mjs stepDir), same shape as the gr-3 hooks ──
export const VF4_LIVE_FILE = 'vf4_live.json';
export const VF4_STOP_FILE = 'vf4_live.STOP';
export function vf4WantOn(book, V) {
  const w = {};
  if (!book || book.mode !== 'live') return w;
  for (const o of Object.values(book.open || {})) for (const l of o.legs || []) if (l.venue === V && l.size) w[`${V}:${l.sym}`] = (w[`${V}:${l.sym}`] || 0) + Number(l.size);
  return w;
}
export function vf4BusyKeys(book, V, now = Date.now()) {
  return new Set(book?.busy?.until > now ? (book.busy.keys || []).filter((k) => k.startsWith(`${V}:`)) : []);
}
// coins vf-4 holds on venue V (or is placing orders on): the scalp book on V keeps off them
export function vf4BusyCoins(book, V, now = Date.now()) {
  const s = new Set();
  if (!book || book.mode !== 'live') return s;
  for (const o of Object.values(book.open || {})) if (o.legs?.some((l) => l.venue === V)) s.add(o.coin);
  if (book.busy?.until > now && (book.busy.keys || []).some((k) => k.startsWith(`${V}:`))) for (const c of book.busy.coins || []) s.add(c);
  return s;
}

export function vf4Line(live, paper) {
  const f = (b) => b ? `열린 ${Object.keys(b.open || {}).length} · 닫힌 ${b.tot.cycles} · 순익 $${b.tot.net} (펀딩 $${b.tot.funding})` : '없음';
  return `델타뉴트럴 펀딩 vf-4 실거래 ${f(live)} | 페이퍼 ${f(paper)}`;
}
