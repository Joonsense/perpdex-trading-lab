// gr-3 gaprec RWA order path (owner 2026-12-01 "gaprec 실주문 경로 준비 (권장)", "자동 승격, 소액부터 (권장)",
// "$20, 상한 $100 (권장)"). Follows the gaprec-1 recorder (lib/fcgap/rec.mjs, launchd com.perpdexlab.fcgap-rec) on its RWA
// pairs Extended x Lighter: when the recorder opens a fresh RWA position (state.json open), this book opens the same pair
// with taker IOC legs (long A at A ask, short B at B bid); when the recorder closes it (gap closed, take profit, max hold)
// this book closes too. Leg size starts at $20 and compounds by realized net up to $100.
// Guards (owner approved): day net <= -$5 = no new entry that day; drop of $15 from the cumulative net peak = STOP.
// Mode file gaplive_mode.json {mode: off|dry|live, auto_promote}. In dry nothing is sent: the sidecar only signs and fills
// are taken at the touch. A ledger row gaprec-1:rwa-fwd = PASS (out of sample oj-1) only yields a proposal (grPromote); live is manual.
// Any leg mismatch writes gaplive.STOP; stepDir (lib/fcopp/direxec.mjs) counts live gr-3 legs as wanted on Extended and
// Lighter, so the scalp books there do not read them as strays, and a mismatch on gr-3 keys stops only this runner.
// `call` = sidecar(req, {live}) injected (tests pass a fake). Nothing here reads keys.
import { takerOf } from '../fcopp/config.mjs';
import { vfLegSize } from '../fcopp/vflive.mjs';

export const GR3 = Object.freeze({
  version: 'gr-3',
  base: 'gaprec-1',
  cat: 'RWA',
  gate: 'gaprec-1:rwa-fwd',
  venues: ['extended', 'lighter'],
  leg_usd: 20,              // owner 2026-12-01 "$20, 상한 $100"
  cap_usd: 100,
  day_loss_usd: 5,          // owner approved, no new entry for the rest of the UTC day
  peak_dd_usd: 15,          // owner approved, STOP
  poor_n: 10,               // owner 2026-12-01 "추천하고 적절한 것으로 진행" (recommended kept): n >= poor_n closed rows of this mode with mean net < 0 = STOP
  max_open: 3,              // owner 2026-12-01 "추천하고 적절한 것으로 진행" (recommended kept): open pairs at once
  fresh_ms: 120_000,        // owner 2026-12-01 "추천하고 적절한 것으로 진행" (recommended kept): follow a recorder entry only this long after its entry (state.json saves every 60 s)
  excess_bp: 10,            // same as GAPREC.excess_bp: touch gap - round trip fee must still clear it at our entry
  suspect_bp: 300,          // same as GAPREC.suspect_bp
  max_hold_h: 24,           // same as GAPREC.max_hold_h, a fallback when the recorder never closes
  tob_stale_ms: 15_000,     // quote age limit for an order (tob.json written every second)
  ioc_caps_bps: [15, 30, 60],
  busy_ms: 120_000,
});
export const GR_BOOK = 'gaplive_book.json', GR_MODE = 'gaplive_mode.json', GR_STOP = 'gaplive.STOP';

const r4 = (x) => Math.round(x * 1e4) / 1e4;
const dayOf = (t) => new Date(t).toISOString().slice(0, 10);
const dec = (x) => { const s = String(x); return s.includes('.') ? s.split('.')[1].length : 0; };
const fmt = (x, step) => Number(x).toFixed(Math.min(10, dec(step)));
const roundPx = (px, step, dir) => { const s = Number(step) || 0; if (!s) return px; const n = px / s; return Number(((dir > 0 ? Math.ceil(n - 1e-9) : Math.floor(n + 1e-9)) * s).toFixed(10)); };
const posOf = (st, sym) => Number(st?.result?.positions?.[sym]?.size ?? 0) || 0;

export const newGrBook = (now = Date.now(), mode = 'dry') => ({ version: GR3.version, mode, started: now, open: {}, closed: [], tot: {}, days: {}, busy: null, last: null });
const totOf = (book, mode) => (book.tot[mode] ||= { n: 0, net: 0, fees: 0, vol: 0, peak: 0 });

// leg size: $20 plus realized net of this mode, clamped to [$20, $100]
export function grLegUsd(book, mode = book.mode, G = GR3) {
  const net = book.tot?.[mode]?.net ?? 0;
  return Math.floor(Math.min(G.cap_usd, Math.max(G.leg_usd, G.leg_usd + net)) * 100) / 100;
}

// {entry: bool, why?, stop?}. stop = write the STOP file (owner checks by hand); entry false alone = wait (next day)
export function grGuard(book, mode = book.mode, now = Date.now(), G = GR3) {
  const t = book.tot?.[mode] || { n: 0, net: 0, peak: 0 };
  if ((t.peak ?? 0) - t.net >= G.peak_dd_usd) return { entry: false, stop: `peak drop $${r4(t.peak - t.net)} >= $${G.peak_dd_usd} (${mode})` };
  const rows = (book.closed || []).filter((r) => r.mode === mode);
  if (rows.length >= G.poor_n) {
    const mean = rows.reduce((a, r) => a + r.net, 0) / rows.length;
    if (mean < 0) return { entry: false, stop: `poor record: ${rows.length} closed, mean net $${r4(mean)} < 0 (${mode})` };
  }
  const d = book.days?.[dayOf(now)]?.[mode];
  if (d && d.net <= -G.day_loss_usd) return { entry: false, why: `day net $${d.net} <= -$${G.day_loss_usd}` };
  return { entry: true };
}

// "COIN:A>B" -> {c, A, B}
export const keyParts = (key) => { const [c, ab] = String(key).split(':'); const [A, B] = String(ab || '').split('>'); return { c, A, B }; };
export const grSym = (tob, venue, coin) => tob?.q?.[coin]?.[venue]?.sym || (venue === 'lighter' ? coin : null);

// what to do now. base = recorder state.json, tob = tob.json, skip = Set of coins other books hold or are busy on.
// opens: fresh recorder RWA entries on the two venues, still clearing excess_bp at the touch; closes: our pairs the
// recorder no longer holds (or holds a newer entry of), or past max hold.
export function grPlan(book, base, tob, now = Date.now(), { skip = new Set(), entry = true } = {}, G = GR3) {
  const opens = [], closes = [], skipped = [];
  for (const [k, o] of Object.entries(book.open || {})) {
    const b = base?.open?.[k];
    if (!b || b.entry_T !== o.base_entry_T) closes.push({ key: k, why: 'recorder closed' });
    else if (now - o.at > G.max_hold_h * 3.6e6) closes.push({ key: k, why: 'max hold' });
  }
  if (!entry) return { opens, closes, skipped };
  let n = Object.keys(book.open || {}).length - closes.length;
  for (const b of Object.values(base?.open || {})) {
    const { c, A, B } = keyParts(b.key);
    if (b.cat !== G.cat || book.open?.[b.key] || ![A, B].every((v) => G.venues.includes(v)) || A === B) continue;
    if (!(now - b.entry_T <= G.fresh_ms)) continue;
    const why = (() => {
      if (skip.has(c)) return 'coin held or busy on another book';
      if (Object.values(book.open || {}).some((o) => o.c === c)) return 'coin already open here';
      if (n >= G.max_open) return `max open ${G.max_open}`;
      const qa = tob?.q?.[c]?.[A], qb = tob?.q?.[c]?.[B];
      if (!(qa?.ask > 0 && qb?.bid > 0) || !(now - qa.ts <= G.tob_stale_ms) || !(now - qb.ts <= G.tob_stale_ms)) return 'quote missing or stale';
      const mid = (qa.ask + qb.bid) / 2, gap = (qb.bid - qa.ask) / mid * 1e4;
      const fee = 2 * (takerOf(A, G.cat).bps + takerOf(B, G.cat).bps);
      if (!(gap - fee >= G.excess_bp) || !(gap < G.suspect_bp)) return `touch gap ${r4(gap)}bp - fee ${fee}bp < ${G.excess_bp}bp`;
      return null;
    })();
    if (why) { skipped.push({ key: b.key, why }); continue; }
    opens.push({ key: b.key, c, A, B, base_entry_T: b.entry_T, funding_bps: b.funding_bps ?? 0 });
    n++;
  }
  return { opens, closes, skipped };
}

const feeBps = (venue, G) => takerOf(venue, G.cat).bps;

// One open. legs: long A (buy), short B (sell), taker IOC at the touch + ioc_caps_bps[0]. Returns {ok, open?, events, stop?}
export async function grOpen(p, tob, { call, live, legUsd, now = Date.now(), tag = now, G = GR3 }) {
  const ev = [];
  const legs = [{ venue: p.A, side: 1 }, { venue: p.B, side: -1 }].map((l) => ({ ...l, sym: grSym(tob, l.venue, p.c) }));
  if (legs.some((l) => !l.sym)) return { ok: false, events: [{ kind: 'skip', why: 'no venue symbol in tob' }] };
  const mk = {}, before = {};
  for (const l of legs) {
    const m = await call({ cmd: 'markets', venue: l.venue, syms: [l.sym] }, { live: false });
    const r = m?.result?.[l.sym];
    if (!m?.ok || !r) return { ok: false, events: [{ kind: 'skip', why: `${l.venue} markets: ${m?.error || 'no row'}` }] };
    if (r.is_rfq) return { ok: false, events: [{ kind: 'skip', why: `${l.venue} ${l.sym} is an RFQ market` }] };
    mk[l.venue] = r;
    if (live) {
      const st = await call({ cmd: 'state', venue: l.venue }, { live: false });
      if (!st?.ok || !st.result?.positions) return { ok: false, events: [{ kind: 'skip', why: `${l.venue} state: ${st?.error || 'unreadable'}` }] };
      const free = Number(st.result.available ?? st.result.free ?? st.result.equity);
      if (Number.isFinite(free) && free < legUsd * 0.25) return { ok: false, events: [{ kind: 'skip', why: `${l.venue} free $${free} < $${legUsd * 0.25}` }] };
      before[l.venue] = posOf(st, l.sym);
    }
  }
  const q = (v) => tob.q[p.c][v];
  const mid = (q(p.A).ask + q(p.B).bid) / 2;
  const size = vfLegSize(legUsd, mid, legs.map((l) => mk[l.venue].size_step));
  const small = legs.find((l) => !(size >= Number(mk[l.venue].min_size || 0)) || (mk[l.venue].min_notional && size * mid < Number(mk[l.venue].min_notional)));
  if (!(size > 0) || small) return { ok: false, events: [{ kind: 'skip', why: `size ${size} at $${legUsd} below ${small?.venue || ''} min (steps ${legs.map((l) => mk[l.venue].size_step).join('/')})` }] };
  const cap0 = G.ioc_caps_bps[0] / 1e4;
  for (const l of legs) {
    l.touch = l.side > 0 ? q(l.venue).ask : q(l.venue).bid;
    l.lim = roundPx(l.side > 0 ? l.touch * (1 + cap0) : l.touch * (1 - cap0), mk[l.venue].px_step, l.side);
  }
  const res = await Promise.all(legs.map((l) => call({ cmd: 'order', venue: l.venue, orders: [{ sym: l.sym, side: l.side > 0 ? 'buy' : 'sell', size: fmt(size, mk[l.venue].size_step), limit_px: String(l.lim), reduce_only: false, client_id: `gr${tag}${l.venue[0]}o` }] }, { live })));
  legs.forEach((l, i) => { const r = res[i]?.result?.[0]; l.fill_px = Number(r?.avg_px) > 0 ? Number(r.avg_px) : l.touch; ev.push({ kind: 'ioc_open', venue: l.venue, sym: l.sym, side: l.side, size, lim: l.lim, status: r?.status ?? res[i]?.error }); });
  const mkOpen = (filled) => ({ key: p.key, c: p.c, A: p.A, B: p.B, mode: live ? 'live' : 'dry', at: now, base_entry_T: p.base_entry_T, funding_bps: p.funding_bps,
    legs: legs.map((l) => ({ venue: l.venue, sym: l.sym, size: l.side * filled, px: l.fill_px })),
    fee_in: r4(legs.reduce((a, l) => a + filled * l.fill_px * feeBps(l.venue, G) / 1e4, 0)), usd: r4(filled * mid) });
  if (!live) return { ok: true, dry: true, events: ev, open: mkOpen(size) };
  const got = {};
  const readGot = async () => { for (const l of legs) { const st = await call({ cmd: 'state', venue: l.venue }, { live: false }); if (!st?.ok) return false; got[l.venue] = (posOf(st, l.sym) - before[l.venue]) * l.side; } return true; };
  if (!(await readGot())) return { ok: false, stop: 'state read failed after the open legs', events: ev };
  ev.push({ kind: 'fill', got: { ...got } });
  const eq = await grEqualize(legs, got, mk, tob, p.c, { call, live, tag, G, readGot, ev });
  if (!eq) return { ok: false, stop: `legs not equal after IOC: ${JSON.stringify(got)}`, events: ev };
  const filled = Math.min(...legs.map((l) => got[l.venue]));
  if (!(filled > 0)) return { ok: false, events: [...ev, { kind: 'no_fill', why: 'IOC legs did not fill, nothing held' }] };
  return { ok: true, events: ev, open: mkOpen(filled) };
}

// make the legs equal: top up the smaller with a capped IOC, on the last try trim the bigger reduce only
async function grEqualize(legs, got, mk, tob, coin, { call, live, tag, G, readGot, ev }) {
  const tol = Math.max(...legs.map((l) => Number(mk[l.venue].size_step) / 2));
  for (let i = 0; i < G.ioc_caps_bps.length; i++) {
    const [a, b] = legs, d = got[a.venue] - got[b.venue];
    if (Math.abs(d) <= tol) return true;
    const lo = d > 0 ? b : a, hi = d > 0 ? a : b, cap = G.ioc_caps_bps[i] / 1e4;
    const trim = i === G.ioc_caps_bps.length - 1;
    const l = trim ? hi : lo, side = l.side * (trim ? -1 : 1);
    // floor to the leg's step so a top up or trim never overshoots (0.095 on a 0.01 step would round to 0.1)
    const stp = Number(mk[l.venue].size_step), qty = Math.floor(Math.abs(d) / stp + 1e-9) * stp;
    if (!(qty > 0)) return Math.abs(d) < Math.max(...legs.map((x) => Number(mk[x.venue].size_step)));
    const qq = tob.q[coin][l.venue];
    const px = roundPx(side > 0 ? qq.ask * (1 + cap) : qq.bid * (1 - cap), mk[l.venue].px_step, side);
    const r = await call({ cmd: 'order', venue: l.venue, orders: [{ sym: l.sym, side: side > 0 ? 'buy' : 'sell', size: fmt(qty, mk[l.venue].size_step), limit_px: String(px), reduce_only: trim, client_id: `gr${tag}${l.venue[0]}e${i}` }] }, { live });
    ev.push({ kind: trim ? 'trim' : 'topup', venue: l.venue, qty, px, status: r?.result?.[0]?.status ?? r?.error });
    if (!(await readGot())) return false;
  }
  return Math.abs(got[legs[0].venue] - got[legs[1].venue]) <= tol;
}

// One close: reduce only IOC on both legs, caps widen per try. Returns {ok, row?, events, stop?}
export async function grClose(o, tob, why, { call, live, now = Date.now(), tag = now, G = GR3 }) {
  const ev = [], mk = {};
  for (const l of o.legs) {
    const m = await call({ cmd: 'markets', venue: l.venue, syms: [l.sym] }, { live: false });
    if (!m?.ok || !m.result?.[l.sym]) return { ok: false, events: [{ kind: 'wait', why: `${l.venue} markets: ${m?.error || 'no row'}, close later` }] };
    mk[l.venue] = m.result[l.sym];
  }
  const q = (v) => tob?.q?.[o.c]?.[v];
  if (!o.legs.every((l) => q(l.venue)?.bid > 0 && q(l.venue)?.ask > 0 && now - q(l.venue).ts <= G.tob_stale_ms)) return { ok: false, events: [{ kind: 'wait', why: 'quote missing or stale, close later' }] };
  const outPx = {};
  if (!live) {
    for (const l of o.legs) outPx[l.venue] = l.size > 0 ? q(l.venue).bid : q(l.venue).ask;
    return { ok: true, dry: true, events: [{ kind: 'close_dry', why }], row: grCloseRow(o, outPx, now, why, G) };
  }
  const left = {};
  const readLeft = async () => { for (const l of o.legs) { const st = await call({ cmd: 'state', venue: l.venue }, { live: false }); if (!st?.ok) return false; const p = posOf(st, l.sym); left[l.venue] = Math.sign(p) === Math.sign(l.size) ? Math.min(Math.abs(p), Math.abs(l.size)) : 0; } return true; };
  if (!(await readLeft())) return { ok: false, events: [{ kind: 'wait', why: 'state read failed before the close, retry' }] };
  for (const l of o.legs) outPx[l.venue] = l.size > 0 ? q(l.venue).bid : q(l.venue).ask;
  for (let i = 0; i < G.ioc_caps_bps.length; i++) {
    const rest = o.legs.filter((l) => left[l.venue] > Number(mk[l.venue].size_step) / 2);
    if (!rest.length) break;
    const cap = G.ioc_caps_bps[i] / 1e4;
    const res = await Promise.all(rest.map((l) => {
      const sell = l.size > 0, t = sell ? q(l.venue).bid : q(l.venue).ask;
      const px = roundPx(sell ? t * (1 - cap) : t * (1 + cap), mk[l.venue].px_step, sell ? -1 : 1);
      ev.push({ kind: 'ioc_close', venue: l.venue, qty: left[l.venue], px });
      return call({ cmd: 'order', venue: l.venue, orders: [{ sym: l.sym, side: sell ? 'sell' : 'buy', size: fmt(left[l.venue], mk[l.venue].size_step), limit_px: String(px), reduce_only: true, client_id: `gr${tag}${l.venue[0]}x${i}` }] }, { live });
    }));
    rest.forEach((l, j) => {
      const r = res[j]?.result?.[0];
      if (Number(r?.avg_px) > 0) { const share = left[l.venue] / Math.abs(l.size); outPx[l.venue] = outPx[l.venue] * (1 - share) + Number(r.avg_px) * share; }
      ev.push({ kind: 'ioc_result', venue: l.venue, status: r?.status ?? res[j]?.error });
    });
    if (!(await readLeft())) return { ok: false, stop: 'state read failed after the IOC close', events: ev };
  }
  const still = o.legs.filter((l) => left[l.venue] > Number(mk[l.venue].size_step) / 2);
  if (still.length) return { ok: false, stop: `not flat after close: ${JSON.stringify(left)}`, events: ev };
  return { ok: true, events: ev, row: grCloseRow(o, outPx, now, why, G) };
}

// net = price move - taker fees both ways + funding estimate (the recorder's funding_bps at our last look, of one leg's
// notional; the recorder accrues short f1h - long f1h hourly, so this is an estimate and marked funding_est)
export function grCloseRow(o, outPx, now, why, G = GR3) {
  let mark = 0, feeOut = 0, vol = 0;
  for (const l of o.legs) {
    mark += l.size * (outPx[l.venue] - l.px);
    feeOut += Math.abs(l.size) * outPx[l.venue] * feeBps(l.venue, G) / 1e4;
    vol += Math.abs(l.size) * (l.px + outPx[l.venue]);
  }
  const funding = r4((o.funding_bps || 0) / 1e4 * (o.usd || 0));
  const fees = r4(o.fee_in + feeOut);
  return { key: o.key, c: o.c, mode: o.mode, at: o.at, out: now, legs: o.legs.map((l) => ({ ...l, out: outPx[l.venue] })), mark: r4(mark), fees, funding_est: funding, vol: Math.round(vol * 100) / 100, usd: o.usd, net: r4(mark - fees + funding), why };
}

export function grBookClose(book, row) {
  const D = ((book.days[dayOf(row.out)] ||= {})[row.mode] ||= { n: 0, net: 0, fees: 0, vol: 0 });
  const T = totOf(book, row.mode);
  for (const t of [T, D]) { t.n++; t.net = r4(t.net + row.net); t.fees = r4(t.fees + row.fees); t.vol = r4(t.vol + row.vol); }
  T.peak = Math.max(T.peak ?? 0, T.net);
  book.closed.push(row);
  if (book.closed.length > 500) book.closed.splice(0, book.closed.length - 500);
  delete book.open[row.key];
}

// promotion proposal (R08, plan_opus_20261203_0121): when the ledger row is PASS this only returns a proposal for owner.
// It never switches the mode to live and never writes approval words; going live stays a manual
// `--mode live --owner "<the owner's words>"`. modeFile = {mode, auto_promote}, board = opp_board.json
export function grPromote(modeFile, board, stopped, now = Date.now(), G = GR3) {
  if (modeFile?.mode !== 'dry' || !modeFile.auto_promote || stopped) return null;
  const row = (board?.ledger || []).find((r) => r.version === G.gate);
  if (row?.verdict !== 'PASS') return null;
  return { kind: 'proposal', from: 'dry', to: 'live', needs: 'owner_approval', mode: modeFile.mode, proposed_at: now,
    promoted_on: { version: row.version, n: row.n, mean_net_bps: row.mean_net_bps, days: row.days, t_day: row.t_day } };
}

// ── for the scalp reconcile (lib/fcopp/direxec.mjs stepDir) ──
// live gr-3 legs as wanted signed size per `${venue}:${sym}` on venue V; dry pairs never reach a venue
export function grWantOn(book, V) {
  const w = {};
  for (const o of Object.values(book?.open || {})) {
    if (o.mode !== 'live') continue;
    for (const l of o.legs || []) if (l.venue === V && l.size) w[`${V}:${l.sym}`] = (w[`${V}:${l.sym}`] || 0) + Number(l.size);
  }
  return w;
}
export function grBusyKeys(book, V, now = Date.now()) {
  return new Set(book?.busy?.until > now ? (book.busy.keys || []).filter((k) => k.startsWith(`${V}:`)) : []);
}
// coins the runner holds live or is placing orders on right now: the scalp books keep off them
export function grBusyCoins(book, now = Date.now()) {
  const s = new Set();
  for (const o of Object.values(book?.open || {})) if (o.mode === 'live') s.add(o.c);
  if (book?.busy?.until > now) for (const c of book.busy.coins || []) s.add(c);
  return s;
}
