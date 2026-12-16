// vf-4 live legs. Taker in, taker out: extended and bybit take no post only order through the sidecar, and a carry that
// pays 1..4 bp/h does not need the maker rebate to clear its gate (the gate already charges 2 taker fees a leg).
// Open: both legs IOC at the touch + cap, read what filled, make the legs equal (top up the short leg with wider caps,
// last try trims the long leg reduce only). Anything left unequal stops vf-4 (vf4_live.STOP) and closes what it can.
// Close: reduce only IOC, caps widen per try; not flat after the last try stops vf-4.
// `call` = sidecar(req, {live}) injected (tests pass a fake). No keys here.
import { VF4, vf4Sym } from './vf4.mjs';
import { vfLegSize, vfLiqDist, vfLegCheck, VFGUARD } from './vflive.mjs';
import { takerOf } from './config.mjs';

const dec = (x) => { const s = String(x); return s.includes('.') ? s.split('.')[1].length : 0; };
const fmt = (x, step) => Number(x).toFixed(Math.min(10, dec(step)));
const roundPx = (px, step, dir) => { const s = Number(step) || 0; if (!s) return px; const k = px / s; return Number(((dir > 0 ? Math.ceil(k - 1e-9) : Math.floor(k + 1e-9)) * s).toFixed(10)); };
const posOf = (st, sym) => Number(st?.result?.positions?.[sym]?.size ?? 0) || 0;
const r4 = (x) => Math.round(x * 1e4) / 1e4;

async function markets(call, legs) {
  const mk = {};
  for (const l of legs) {
    const m = await call({ cmd: 'markets', venue: l.venue, syms: [l.sym] }, { live: false });
    const r = m?.result?.[l.sym];
    if (!m?.ok || !r) return { why: `${l.venue} markets: ${m?.error || 'no row'}` };
    if (r.is_rfq) return { why: `${l.venue} ${l.sym} is an RFQ market` };
    mk[l.venue] = r;
  }
  return { mk };
}

// One open. Returns {ok, open?, events, stop?}. g = vf4Gate row (coin, long, short, ...).
export async function vf4Open(g, quotes, { call, live, now = Date.now(), V = VF4, tag = now, usd = V.leg_usd }) {
  const ev = [], coin = g.coin;
  const legs = [{ venue: g.long, side: 1 }, { venue: g.short, side: -1 }].map((l) => ({ ...l, sym: vf4Sym(l.venue, coin) }));
  const { mk, why } = await markets(call, legs);
  if (!mk) return { ok: false, events: [{ kind: 'skip', why }] };
  const before = {};
  for (const l of legs) {
    const st = await call({ cmd: 'state', venue: l.venue }, { live: false });
    if (!st?.ok) return { ok: false, events: [{ kind: 'skip', why: `${l.venue} state: ${st?.error || 'not ok'}` }] };
    const free = Number(st.result?.free ?? st.result?.available ?? st.result?.equity);
    if (Number.isFinite(free) && free < usd * 0.3) return { ok: false, events: [{ kind: 'skip', why: `${l.venue} free $${r4(free)} < $${usd * 0.3}` }] };
    before[l.venue] = posOf(st, l.sym);
    if (before[l.venue] !== 0) return { ok: false, events: [{ kind: 'skip', why: `${l.venue} already holds ${l.sym} ${before[l.venue]}` }] };
  }
  const q = (v) => quotes[v][coin];
  const mid = (q(g.long).bid + q(g.long).ask + q(g.short).bid + q(g.short).ask) / 4;
  const size = vfLegSize(usd, mid, legs.map((l) => mk[l.venue].size_step));
  if (!(size > 0)) return { ok: false, events: [{ kind: 'skip', why: `size 0 at $${usd} (steps ${legs.map((l) => mk[l.venue].size_step).join('/')})` }] };
  for (const l of legs) {
    const mn = Number(mk[l.venue].min_notional) || 0, ms = Number(mk[l.venue].min_size) || 0;
    if (size * mid < mn || size < ms) return { ok: false, events: [{ kind: 'skip', why: `${l.venue} min order ${mn || ms} > ${r4(size)} ($${r4(size * mid)})` }] };
  }
  const cap0 = V.ioc_caps_bps[0] / 1e4;
  for (const l of legs) l.px = roundPx(l.side > 0 ? q(l.venue).ask * (1 + cap0) : q(l.venue).bid * (1 - cap0), mk[l.venue].px_step, l.side);
  if (!live) {
    return { ok: true, dry: true, events: [{ kind: 'open_dry', size }], open: openRow(g, legs.map((l) => ({ ...l, fill: l.side > 0 ? q(l.venue).ask : q(l.venue).bid })), size, now) };
  }
  // both legs at once so the market cannot move between them
  const res = await Promise.all(legs.map((l) => call({ cmd: 'order', venue: l.venue, orders: [{ sym: l.sym, side: l.side > 0 ? 'buy' : 'sell', size: fmt(size, mk[l.venue].size_step), limit_px: String(l.px), reduce_only: false, client_id: `v4${tag}${l.venue[0]}o` }] }, { live })));
  legs.forEach((l, i) => {
    const r = res[i]?.result?.[0];
    l.fill = Number(r?.avg_px) > 0 ? Number(r.avg_px) : (l.side > 0 ? q(l.venue).ask : q(l.venue).bid);
    ev.push({ kind: 'ioc', venue: l.venue, side: l.side, size, px: l.px, status: r?.status ?? res[i]?.error, avg_px: r?.avg_px ?? null });
  });
  const got = {};
  const readGot = async () => { for (const l of legs) { const st = await call({ cmd: 'state', venue: l.venue }, { live: false }); if (!st?.ok) return false; got[l.venue] = Math.max(0, (posOf(st, l.sym) - before[l.venue]) * l.side); } return true; };
  if (!(await readGot())) return { ok: false, stop: 'state read failed after the entry orders', events: ev, legs: legs.map((l) => ({ venue: l.venue, sym: l.sym, side: l.side })) };
  ev.push({ kind: 'filled', got: { ...got } });
  const tol = Math.max(...legs.map((l) => Number(mk[l.venue].size_step) / 2));
  for (let i = 1; i <= V.ioc_caps_bps.length && Math.abs(got[legs[0].venue] - got[legs[1].venue]) > tol; i++) {
    const trim = i === V.ioc_caps_bps.length;
    const [a, b] = legs, d = got[a.venue] - got[b.venue];
    const lo = d > 0 ? b : a, hi = d > 0 ? a : b;
    const l = trim ? hi : lo, side = trim ? -l.side : l.side, qty = Math.abs(d), cap = V.ioc_caps_bps[Math.min(i, V.ioc_caps_bps.length - 1)] / 1e4;
    const px = roundPx(side > 0 ? q(l.venue).ask * (1 + cap) : q(l.venue).bid * (1 - cap), mk[l.venue].px_step, side);
    const r = await call({ cmd: 'order', venue: l.venue, orders: [{ sym: l.sym, side: side > 0 ? 'buy' : 'sell', size: fmt(qty, mk[l.venue].size_step), limit_px: String(px), reduce_only: trim, client_id: `v4${tag}${l.venue[0]}e${i}` }] }, { live });
    ev.push({ kind: trim ? 'trim' : 'topup', venue: l.venue, qty, px, status: r?.result?.[0]?.status ?? r?.error });
    if (!(await readGot())) return { ok: false, stop: 'state read failed while equalizing', events: ev };
  }
  const filled = Math.min(got[legs[0].venue], got[legs[1].venue]);
  if (Math.abs(got[legs[0].venue] - got[legs[1].venue]) > tol) {
    return { ok: false, stop: `legs not equal after IOC: ${JSON.stringify(got)}`, events: ev,
      partial: openRow(g, legs, 0, now, legs.map((l) => got[l.venue])) };
  }
  if (!(filled > tol)) return { ok: false, events: [...ev, { kind: 'no_fill', why: 'neither leg filled, nothing held' }] };
  return { ok: true, events: ev, open: openRow(g, legs, filled, now) };
}

function openRow(g, legs, size, now, sizes = null) {
  const L = legs.map((l, i) => ({ venue: l.venue, sym: l.sym, size: l.side * (sizes ? sizes[i] : size), px: l.fill ?? l.px }));
  const fee_in = r4(L.reduce((a, l) => a + Math.abs(l.size) * l.px * takerOf(l.venue).bps / 1e4, 0));
  return { coin: g.coin, long: g.long, short: g.short, at: now, fund_at: now, legs: L, funding: 0, fee_in, gate: g, mode: 'live' };
}

// One close (reduce only IOC). Returns {ok, outPx?, events, stop?}. fast = wider caps (lost leg or near liquidation).
export async function vf4Close(o, quotes, { call, live, now = Date.now(), V = VF4, tag = now, fast = false }) {
  const ev = [], coin = o.coin;
  const { mk, why } = await markets(call, o.legs);
  if (!mk) return { ok: false, events: [{ kind: 'wait', why: `${why}, close later` }] };
  const outPx = {};
  for (const l of o.legs) { const qq = quotes?.[l.venue]?.[coin]; outPx[l.venue] = qq ? (l.size > 0 ? qq.bid : qq.ask) : l.px; }
  if (!live) return { ok: true, dry: true, outPx, events: [{ kind: 'close_dry' }] };
  const left = {};
  const readLeft = async () => { for (const l of o.legs) { const st = await call({ cmd: 'state', venue: l.venue }, { live: false }); if (!st?.ok) return false; const p = posOf(st, l.sym); left[l.venue] = Math.sign(p) === Math.sign(l.size) ? Math.min(Math.abs(p), Math.abs(l.size)) : 0; } return true; };
  if (!(await readLeft())) return { ok: false, events: [{ kind: 'wait', why: 'state read failed before the close, retry' }] };
  const caps = fast ? VFGUARD.liq_caps_bps.concat(V.close_caps_bps.slice(-1)) : V.close_caps_bps;
  for (let i = 0; i < caps.length; i++) {
    const rest = o.legs.filter((l) => left[l.venue] > Number(mk[l.venue].size_step) / 2);
    if (!rest.length) break;
    const cap = caps[i] / 1e4;
    await Promise.all(rest.map(async (l) => {
      const qq = quotes?.[l.venue]?.[coin] || { bid: l.px, ask: l.px }, sell = l.size > 0;
      const px = roundPx(sell ? qq.bid * (1 - cap) : qq.ask * (1 + cap), mk[l.venue].px_step, sell ? -1 : 1);
      const r = await call({ cmd: 'order', venue: l.venue, orders: [{ sym: l.sym, side: sell ? 'sell' : 'buy', size: fmt(left[l.venue], mk[l.venue].size_step), limit_px: String(px), reduce_only: true, client_id: `v4${tag}${l.venue[0]}x${i}` }] }, { live });
      const res = r?.result?.[0];
      if (Number(res?.avg_px) > 0) { const share = left[l.venue] / Math.abs(l.size); outPx[l.venue] = outPx[l.venue] * (1 - share) + Number(res.avg_px) * share; }
      ev.push({ kind: 'ioc_close', venue: l.venue, qty: left[l.venue], px, status: res?.status ?? r?.error });
    }));
    if (!(await readLeft())) return { ok: false, stop: 'state read failed after the IOC close', events: ev };
  }
  const still = o.legs.filter((l) => left[l.venue] > Number(mk[l.venue].size_step) / 2);
  if (still.length) return { ok: false, stop: `not flat after close: ${JSON.stringify(left)}`, events: ev };
  return { ok: true, outPx, events: ev };
}

// guard read for one live pair: {act: 'ok'|'lost'|'near'|'wait', why}
export async function vf4Check(o, quotes, call, V = VF4) {
  const pos = {}, sts = {};
  for (const l of o.legs) {
    const st = await call({ cmd: 'state', venue: l.venue }, { live: false });
    if (!st?.ok) return { act: 'wait', why: `${l.venue} state read failed` };
    pos[l.venue] = posOf(st, l.sym); sts[l.venue] = st.result;
  }
  const c = vfLegCheck(o, pos);
  if (!c.ok) return { act: 'lost', why: `leg lost on ${c.lost.join(',')} (${JSON.stringify(pos)})`, lost: c.lost };
  const d = vfLiqDist(o, sts, quotes);
  if (d.min != null && d.min < V.liq_frac) return { act: 'near', why: `liquidation distance ${Math.round(d.min * 1e4) / 100}% < ${V.liq_frac * 100}%` };
  return { act: 'ok', dist: d.min };
}
