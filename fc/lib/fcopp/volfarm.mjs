// vf-1 hedged volume farm, paper only (owner 2026-11-30 "포인트 농사가 개마음에들고, 거래량을 늘려야하고 계속해서 해야함").
// Two points venues, one coin, opposite sides: long on one, short on the other, so price moves cancel and both legs
// earn points on their own venue (Pacifica: weekly pool, formula not published; Ondo: share of weekly volume and OI).
// Each step closes the pair opened at the previous step and opens a new one with the sides swapped, so the book keeps
// making volume on both venues while net exposure stays near zero. It books what each fill would cost against the live
// top of book: fee (venue fee table) + the spread crossed, and the basis change between the two venues.
// Pure. No key, no signature, no order path. A live farm needs the owner's size approval and a separate commit.
import { takerOf } from './config.mjs';

export const VOLFARM = Object.freeze({
  version: 'vf-1',
  venues: ['pacifica', 'ondo'],
  coins: ['BTC', 'ETH', 'SOL', 'XRP', 'HYPE'],  // listed on both, deepest books; the step picks the cheapest spread
  leg_usd: 100,              // paper notional per leg
  maker_bps: { pacifica: 1.5, ondo: 2.0 },      // venue tables (lib/venues.mjs pacifica makerBps, config SPEC_TAKER ondo maker 0.0002)
  // measured round trip per leg, scalp/cost_measured.json 2026-11-30 (fee x2 + execution extra). Signal driven entries,
  // so the execution part is likely higher than a neutral farm pays. Used only for the plan table, not the paper book.
  rt_measured_bps: { pacifica: 13.66, ondo: 13.64 },
  keep_closed: 500,
});

// vf-2 (owner 2026-11-30 "전략도 함께 사용하면서 수익도 창출되면서 약간씩"): same farm, but the pair earns the funding gap.
// Coin and direction come from the hourly funding of both venues: long where funding is lower, short where it is higher,
// so the hedge receives the gap while both legs keep making volume. Direction is kept while the gap points the same way
// (no swap), and funding is booked on the held notional. Assumes both venues quote a per hour rate and longs pay a
// positive rate (Pacifica funding/1h; Ondo funding_rates interval ends hourly, 11-30 check). Paper only.
export const VOLFARM2 = Object.freeze({ ...VOLFARM, version: 'vf-2', mode: 'carry', score_h: 24 });

const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
const mid = (q) => (q.bid + q.ask) / 2;
const sprBps = (q) => ((q.ask - q.bid) / mid(q)) * 1e4;

// cost per $1 of volume in bp. taker = fee + half spread per fill; maker = maker fee, no spread (optimistic: assumes the
// resting order fills and nothing moves against it).
export function fillCostBps(venue, q, mode = 'taker', V = VOLFARM) {
  if (mode === 'maker') return V.maker_bps[venue] ?? takerOf(venue).bps;
  return takerOf(venue).bps + sprBps(q) / 2;
}

// plan for a daily volume target on both venues together. rt = round trip bp per leg (open + close) for one notional.
// One cycle = open + close on both legs = 4 x leg_usd volume.
export function volPlan({ day_usd, leg_usd = VOLFARM.leg_usd, rt_bps = VOLFARM.rt_measured_bps, V = VOLFARM } = {}) {
  const perUsd = V.venues.reduce((a, v) => a + (rt_bps[v] ?? 0), 0) / (2 * V.venues.length); // bp per $ volume
  const cycles = day_usd / (4 * leg_usd);
  return {
    day_usd, leg_usd, bp_per_usd: r2(perUsd), cycles_per_day: r2(cycles), every_min: cycles > 0 ? r2(1440 / cycles) : null,
    per_venue_day_usd: r2(day_usd / V.venues.length), cost_day: r2(day_usd * perUsd / 1e4), cost_week: r2(day_usd * perUsd / 1e4 * 7),
  };
}

export const newVolBook = (now = Date.now(), V = VOLFARM) => ({ version: V.version, started: now, open: null, closed: [], tot: newTot(), days: {} });
const newTot = () => ({ cycles: 0, vol: {}, fee: 0, spread: 0, basis: 0, maker_fee: 0, funding: 0 });

// funding per hour in bp for a coin on both venues, or null
const fundOf = (quotes, c, V) => {
  const f = V.venues.map((v) => quotes?.funding?.[v]?.[c]);
  return f.every((x) => Number.isFinite(x)) ? f.map((x) => x * 1e4) : null;
};
// gap in bp per hour the pair receives when long sits on the lower funding venue
export const fundGapBph = (quotes, c, V = VOLFARM2) => { const f = fundOf(quotes, c, V); return f ? Math.max(...f) - Math.min(...f) : null; };

// pick the coin with the smallest summed spread that both venues quote. carry mode: the largest funding gap over
// score_h hours minus the summed spread (coins without funding on both fall back to spread only, gap 0)
export function pickCoin(quotes, V = VOLFARM) {
  let best = null;
  for (const c of V.coins) {
    const qs = V.venues.map((v) => quotes?.[v]?.[c]);
    if (qs.some((q) => !(q?.bid > 0 && q?.ask > q.bid))) continue;
    const s = qs.reduce((a, q) => a + sprBps(q), 0);
    const score = V.mode === 'carry' ? (fundGapBph(quotes, c, V) ?? 0) * V.score_h - s : -s;
    if (!best || score > best.score) best = { coin: c, score };
  }
  return best?.coin ?? null;
}
// carry mode: the venue to be long on (lower funding), null when unknown or equal
function carryLong(quotes, c, V) {
  const f = fundOf(quotes, c, V);
  if (!f || f[0] === f[1]) return null;
  return V.venues[f.indexOf(Math.min(...f))];
}

// one fill: side +1 buys at ask, -1 sells at bid. returns {px, usd, fee, spread} (spread = $ paid vs mid)
function fill(venue, q, side, usd) {
  const px = side > 0 ? q.ask : q.bid;
  return { venue, side, px, usd, fee: usd * takerOf(venue).bps / 1e4, spread: Math.abs(px - mid(q)) / mid(q) * usd, maker_fee: usd * (VOLFARM.maker_bps[venue] ?? 0) / 1e4 };
}

// one step: close the open pair (if its coin is quoted), then open a new pair with sides swapped.
// returns {book, events}
export function stepVolBook(book, quotes, now = Date.now(), V = VOLFARM) {
  const b = structuredClone(book), ev = [];
  const day = new Date(now).toISOString().slice(0, 10);
  const D = (b.days[day] ||= newTot());
  const add = (f) => {
    for (const t of [b.tot, D]) { t.vol[f.venue] = r2((t.vol[f.venue] || 0) + f.usd); t.fee = r2(t.fee + f.fee); t.spread = r2(t.spread + f.spread); t.maker_fee = r2(t.maker_fee + f.maker_fee); }
  };
  let longOn = V.venues[0];
  if (b.open) {
    const o = b.open, qs = o.legs.map((l) => quotes?.[l.venue]?.[o.coin]);
    if (qs.every((q) => q?.bid > 0 && q?.ask > 0)) {
      const exits = o.legs.map((l, i) => fill(l.venue, qs[i], -l.side, l.usd));
      exits.forEach(add);
      // basis P&L at mid (the spread part is already in spread): sum of side x (exit mid - entry mid) / entry mid x usd
      const basis = o.legs.reduce((a, l, i) => a + l.side * (mid(qs[i]) - l.mid) / l.mid * l.usd, 0);
      // funding on the held notional (income > 0): longs pay a positive rate. Rates read at close, held hours since open.
      const fr = fundOf(quotes, o.coin, V), held_h = (now - o.at) / 3.6e6;
      const funding = fr ? o.legs.reduce((a, l, i) => a - l.side * fr[V.venues.indexOf(l.venue)] / 1e4 * l.usd * held_h, 0) : 0;
      for (const t of [b.tot, D]) { t.basis = r2(t.basis + basis); t.funding = Math.round(((t.funding || 0) + funding) * 1e4) / 1e4; t.cycles++; }
      b.closed.push({ coin: o.coin, at: o.at, out: now, basis: r2(basis), legs: o.legs.map((l, i) => ({ venue: l.venue, side: l.side, in: l.px, out: exits[i].px })) });
      if (b.closed.length > V.keep_closed) b.closed.splice(0, b.closed.length - V.keep_closed);
      ev.push({ kind: 'close', coin: o.coin, basis: r2(basis), ...(V.mode === 'carry' ? { funding: Math.round(funding * 1e4) / 1e4 } : {}) });
      longOn = V.mode === 'carry' ? o.legs.find((l) => l.side > 0).venue : o.legs.find((l) => l.side < 0).venue; // carry keeps, vf-1 swaps
      b.open = null;
    } else { ev.push({ kind: 'wait', why: `${o.coin} not quoted on both` }); return { book: b, events: ev }; }
  }
  const coin = pickCoin(quotes, V);
  if (!coin) { ev.push({ kind: 'skip', why: 'no coin quoted on both venues' }); return { book: b, events: ev }; }
  if (V.mode === 'carry') longOn = carryLong(quotes, coin, V) ?? longOn;
  const legs = V.venues.map((v) => {
    const q = quotes[v][coin], side = v === longOn ? 1 : -1, f = fill(v, q, side, V.leg_usd);
    add(f);
    return { venue: v, side, px: f.px, mid: mid(q), usd: V.leg_usd };
  });
  b.open = { coin, at: now, legs };
  ev.push({ kind: 'open', coin, long: longOn });
  return { book: b, events: ev };
}

// summary: volume, cost per $1M, and the same if both legs had rested as maker (optimistic bound)
export function volSummary(t) {
  const vol = Object.values(t.vol || {}).reduce((a, x) => a + x, 0);
  const fund = t.funding || 0, taker = t.fee + t.spread - t.basis - fund;
  return {
    cycles: t.cycles, vol: r2(vol), vol_by_venue: t.vol, taker_cost: r2(taker), basis: t.basis, funding: Math.round(fund * 1e4) / 1e4,
    taker_per_1m: vol > 0 ? r2(taker / vol * 1e6) : null,
    maker_per_1m: vol > 0 ? r2((t.maker_fee - t.basis - fund) / vol * 1e6) : null,
  };
}

// vf-3 (owner 2026-11-30 "A로 진행해 ... 수수료나 뭐 이런것들을 감안하더라도 약간씩 수익이 나야한다"): the carry pair goes
// live, maker first, $100 per leg. It opens only when the funding it expects over gate_h hours pays the maker round trip
// of both legs times margin, plus the basis it pays to enter (long venue mid above short venue mid). It closes when the
// gap turns the other way or after max_hold_h (24h or less, short holding rule). margin 1.5 waits for the owner's approval.
// tp_bps (owner 2026-11-30 "적절하게 이익이 발생되면 그것이 익절로"): take profit as soon as the pair would close at
// tp_bps or more of one leg notional AFTER every fee (entry maker both legs + exit maker both legs) and the basis marked
// at the exit mid. tp_bps 5 is a PROPOSAL until owner approves the level. null turns the take profit off.
// grow (owner 2026-11-30 option A "A로 진행해"): once min_cycles pairs have closed and the realized net is positive, the
// leg grows by the realized net (compound), capped at cap_usd. A net at or below 0 falls back to the base leg_usd.
export const VOLFARM3 = Object.freeze({ ...VOLFARM2, version: 'vf-3', margin: 1.5, gate_h: 24, max_hold_h: 24, tp_bps: 5,
  grow: Object.freeze({ min_cycles: 3, cap_usd: 200 }) });

// leg notional for the next open from the book totals {cycles, net}
export function vfLegUsd(tot, V = VOLFARM3) {
  const g = V.grow, base = V.leg_usd;
  if (!g || !((tot?.cycles || 0) >= g.min_cycles) || !((tot?.net || 0) > 0)) return base;
  return Math.round(Math.min(g.cap_usd, base + tot.net) * 100) / 100;
}

// maker round trip of both legs in bp of one leg notional (open + close on each venue)
export const carryCostBps = (V = VOLFARM3) => V.venues.reduce((a, v) => a + 2 * (V.maker_bps[v] ?? takerOf(v).bps), 0);

// the profit gate for one coin. quotes as stepVolBook takes them. long = venue to be long on (lower funding).
// basis_bps = (long mid - short mid) / short mid: paid on entry when positive, so it is added to the need (a negative
// basis is not counted as income, conservative).
export function carryGate(quotes, coin, V = VOLFARM3) {
  const f = fundOf(quotes, coin, V);
  const qs = V.venues.map((v) => quotes?.[v]?.[coin]);
  const cost = carryCostBps(V);
  if (!f) return { ok: false, coin, why: 'funding missing', cost_bps: cost };
  if (qs.some((q) => !(q?.bid > 0 && q?.ask > q.bid))) return { ok: false, coin, why: 'not quoted on both', cost_bps: cost };
  if (f[0] === f[1]) return { ok: false, coin, why: 'no funding gap', cost_bps: cost, gap_bph: 0 };
  const li = f.indexOf(Math.min(...f)), si = 1 - li;
  const gap = f[si] - f[li], basis = (mid(qs[li]) - mid(qs[si])) / mid(qs[si]) * 1e4;
  const exp = gap * V.gate_h, need = cost * V.margin + Math.max(0, basis);
  const r3 = (x) => Math.round(x * 1000) / 1000;
  return { ok: exp >= need, coin, long: V.venues[li], short: V.venues[si], gap_bph: r3(gap), exp_bps: r2(exp), cost_bps: r2(cost), basis_bps: r2(basis), need_bps: r2(need), edge_bps: r2(exp - need), why: exp >= need ? null : `expected ${r2(exp)}bp < need ${r2(need)}bp` };
}

// basis of a pair now in bp: (long mid - short mid) / short mid. Negative = the long leg is the cheaper venue (bought
// low, sold high), which pays back if the two prices meet again. null when either side is unquoted.
export function pairBasisBps(quotes, coin, long, short) {
  const ql = quotes?.[long]?.[coin], qs = quotes?.[short]?.[coin];
  if (!(ql?.bid > 0 && ql?.ask > ql.bid && qs?.bid > 0 && qs?.ask > qs.bid)) return null;
  return r2((mid(ql) - mid(qs)) / mid(qs) * 1e4);
}

// bc-1 (owner 2026-12-01 "이제부터 진입할때는 그렇게하도록해라"): among coins, a passing gate always beats a failing one,
// then rank_bps = edge + favorable basis (the part of the price gap that is in our favor at entry). The gate itself does
// not change: favorable basis still counts 0 toward passing until closed rows (basis_in_bps vs basis_out_bps) show how
// much of it really comes back. Returns the gate row (ok or not) of the best, or null when none can be scored.
export function pickCarry(quotes, V = VOLFARM3, skip = new Set()) {
  let best = null;
  for (const c of V.coins) {
    if (skip.has(c)) continue;
    const g = carryGate(quotes, c, V);
    if (g.edge_bps == null) continue;
    g.fav_basis_bps = r2(Math.max(0, -g.basis_bps));
    g.rank_bps = r2(g.edge_bps + g.fav_basis_bps);
    if (!best || (g.ok && !best.ok) || (g.ok === best.ok && g.rank_bps > best.rank_bps)) best = g;
  }
  return best;
}

// unrealized net of an open pair if it closed now, in $ and in bp of one leg notional. Works on paper legs
// {venue, side, px, mid, usd} and live legs {venue, sym, size (signed), px}. Basis is marked from the entry reference
// (paper: entry mid, as stepCarryBook books it; live: the entry fill px) to the exit MID, not the touch, so a maker exit
// that fills at the touch only adds to it (conservative). Fees = fee_in + exit maker on both legs. null when unquoted.
export function carryUpnl(open, quotes, V = VOLFARM3) {
  if (!open?.legs?.length) return null;
  let basis = 0, fee_out = 0, notional = 0;
  for (const l of open.legs) {
    const q = quotes?.[l.venue]?.[open.coin];
    if (!(q?.bid > 0 && q?.ask > q.bid)) return null;
    const side = l.side ?? Math.sign(Number(l.size) || 0), ref = l.mid ?? l.px;
    const usd = l.usd ?? Math.abs(Number(l.size) || 0) * l.px;
    if (!(ref > 0 && usd > 0)) return null;
    basis += side * (mid(q) - ref) / ref * usd;
    fee_out += usd * (V.maker_bps[l.venue] ?? 0) / 1e4;
    notional = Math.max(notional, usd);
  }
  const net = (open.funding || 0) + basis - (open.fee_in || 0) - fee_out;
  const r4 = (x) => Math.round(x * 1e4) / 1e4;
  return { net: r4(net), net_bps: r2(net / notional * 1e4), funding: r4(open.funding || 0), basis: r4(basis), fees: r4((open.fee_in || 0) + fee_out) };
}

// what to do with the book now: {act:'close', why} | {act:'hold', why} | {act:'open', gate} | {act:'wait', why, best}
// open = {coin, at, long, short, legs?, funding?, fee_in?}. A missing funding read never closes (hold); a flipped gap,
// max hold or a take profit (legs given and tp_bps set) does.
export function carryDecide(open, quotes, now = Date.now(), V = VOLFARM3, skip = new Set()) {
  if (open) {
    const held_h = (now - open.at) / 3.6e6;
    if (held_h >= V.max_hold_h) return { act: 'close', why: `held ${r2(held_h)}h >= ${V.max_hold_h}h` };
    const u = V.tp_bps != null ? carryUpnl(open, quotes, V) : null;
    if (u && u.net_bps >= V.tp_bps) return { act: 'close', why: `take profit: net ${u.net_bps}bp >= ${V.tp_bps}bp after fees ($${u.net})`, upnl: u };
    const f = fundOf(quotes, open.coin, V);
    if (!f) return { act: 'hold', why: 'funding missing, keep' };
    const fl = f[V.venues.indexOf(open.long)], fs = f[V.venues.indexOf(open.short)];
    if (fl > fs) return { act: 'close', why: `gap flipped: long ${open.long} ${r2(fl)} > short ${open.short} ${r2(fs)} bp/h` };
    return { act: 'hold', why: `gap ${Math.round((fs - fl) * 1000) / 1000} bp/h${u ? `, net now ${u.net_bps}bp` : ''}`, ...(u ? { upnl: u } : {}) };
  }
  const g = pickCarry(quotes, V, skip);
  if (g?.ok) return { act: 'open', gate: g };
  return { act: 'wait', why: g ? g.why : 'no coin scored', best: g };
}

// paper book for vf-3: maker fills (buy rests at bid, sell rests at ask, maker fee), funding accrued every step on the
// held notional at the rates read now, basis at mid on close. Assumes every resting order fills (optimistic on fills,
// the live runner measures the real fill rate).
export const newCarryBook = (now = Date.now(), V = VOLFARM3) => ({ version: V.version, started: now, open: null, closed: [], tot: newCarryTot(), days: {} });
const newCarryTot = () => ({ cycles: 0, vol: {}, maker_fee: 0, basis: 0, funding: 0, net: 0 });
export function stepCarryBook(book, quotes, now = Date.now(), V = VOLFARM3) {
  const b = structuredClone(book), ev = [];
  const D = (b.days[new Date(now).toISOString().slice(0, 10)] ||= newCarryTot());
  const r4 = (x) => Math.round(x * 1e4) / 1e4;
  const book4 = (k, x) => { for (const t of [b.tot, D]) t[k] = r4((t[k] || 0) + x); };
  const vol = (v, usd, fee) => { for (const t of [b.tot, D]) t.vol[v] = r2((t.vol[v] || 0) + usd); book4('maker_fee', fee); book4('net', -fee); };
  if (b.open) {
    const o = b.open, f = fundOf(quotes, o.coin, V);
    if (f) {
      const h = (now - (o.fund_at ?? o.at)) / 3.6e6;
      const inc = o.legs.reduce((a, l) => a - l.side * f[V.venues.indexOf(l.venue)] / 1e4 * l.usd * h, 0);
      o.funding = r4((o.funding || 0) + inc); o.fund_at = now; book4('funding', inc); book4('net', inc);
    }
  }
  const d = carryDecide(b.open, quotes, now, V);
  if (d.act === 'close') {
    const o = b.open, qs = o.legs.map((l) => quotes?.[l.venue]?.[o.coin]);
    if (!qs.every((q) => q?.bid > 0 && q?.ask > 0)) { ev.push({ kind: 'wait', why: `${o.coin} not quoted on both, close later` }); return { book: b, events: ev }; }
    let fees = 0;
    const basis = o.legs.reduce((a, l, i) => a + l.side * (mid(qs[i]) - l.mid) / l.mid * l.usd, 0);
    for (const l of o.legs) { const fee = l.usd * (V.maker_bps[l.venue] ?? 0) / 1e4; fees += fee; vol(l.venue, l.usd, fee); }
    book4('basis', basis); book4('net', basis);
    for (const t of [b.tot, D]) t.cycles++;
    const net = r4((o.funding || 0) + basis - fees - o.fee_in);
    b.closed.push({ coin: o.coin, at: o.at, out: now, long: o.long, funding: o.funding || 0, basis: r4(basis), fees: r4(fees + o.fee_in), net, why: d.why,
      basis_in_bps: o.gate?.basis_bps ?? null, basis_out_bps: pairBasisBps(quotes, o.coin, o.long, o.short) });
    if (b.closed.length > V.keep_closed) b.closed.splice(0, b.closed.length - V.keep_closed);
    ev.push({ kind: 'close', coin: o.coin, net, why: d.why });
    b.open = null;
    const again = carryDecide(null, quotes, now, V);
    if (again.act !== 'open') { ev.push({ kind: 'wait', why: again.why }); return { book: b, events: ev }; }
    Object.assign(d, again);
  }
  if (d.act === 'open') {
    const g = d.gate, usd = vfLegUsd(b.tot, V);
    let fee_in = 0;
    const legs = V.venues.map((v) => {
      const q = quotes[v][g.coin], side = v === g.long ? 1 : -1, fee = usd * (V.maker_bps[v] ?? 0) / 1e4;
      fee_in += fee; vol(v, usd, fee);
      return { venue: v, side, px: side > 0 ? q.bid : q.ask, mid: mid(q), usd };
    });
    b.open = { coin: g.coin, at: now, fund_at: now, long: g.long, short: g.short, legs, funding: 0, fee_in: r4(fee_in), gate: g };
    ev.push({ kind: 'open', coin: g.coin, long: g.long, exp_bps: g.exp_bps, need_bps: g.need_bps });
  } else if (d.act !== 'close') ev.push({ kind: d.act, why: d.why, ...(d.best ? { best: { coin: d.best.coin, exp_bps: d.best.exp_bps, need_bps: d.best.need_bps } } : {}) });
  return { book: b, events: ev };
}

// live vf book (volfarm_live.json) -> wanted signed size per `${venue}:${sym}` on venue V, same shape as pairWantOn.
// open = {coin, legs:[{venue, sym, size (signed)}]}. A book marked dry never reaches the venue.
export function vfWantOn(vfBook, V) {
  const w = {};
  if (!vfBook || vfBook.mode === 'dry') return w;
  for (const l of vfBook.open?.legs || []) if (l.venue === V && l.size) w[`${V}:${l.sym || vfBook.open.coin}`] = (w[`${V}:${l.sym || vfBook.open.coin}`] || 0) + Number(l.size);
  return w;
}
// coins the vf runner holds or is placing orders on right now (busy.until in the future): other books keep off them
export function vfBusyCoins(vfBook, now = Date.now()) {
  const s = new Set();
  if (!vfBook) return s;
  if (vfBook.open?.coin && vfBook.mode !== 'dry') s.add(vfBook.open.coin);
  if (vfBook.busy?.until > now) for (const c of vfBook.busy.coins || []) s.add(c);
  return s;
}
