// fcarb paper engine: per venue pair basis model, entry, maker quoting, hedge, exit. Deterministic for a given
// sequence of (now, books): the runner calls sample(now) every P.sample_ms and step(now) every P.tick_ms.
//
// Two modes run side by side on every pair, each with its own positions, so the record compares them directly:
//   TT  taker both legs at entry and exit (the gaprec-1 baseline, but against the fair offset, not zero)
//   MT  maker leg rests at the price that clears every cost, the hedge is an IOC limit after the fill
//       (Hummingbot XEMM logic; partial fills are not modelled, a fill is all or nothing on a trade through)
//
// Honesty rules (hftbacktest RiskAverse queue, re-implemented on the book feed):
//   a resting quote fills only when the other side of the book goes THROUGH its price (an ask strictly under our bid);
//   a quote is live from placed + order latency until cancel + cancel latency, so it can fill while being pulled;
//   every taker leg fills at the VWAP of the live book after that venue's taker latency, and an IOC hedge that would
//   fill worse than hedge_cap_bps from the price seen when it was sent does not fill (retry, then orphan unwind).
import { P } from './config.mjs';
import { makeBasis, update as basisUpdate, ready, sigma, sigma1s, zOf, expectedGap } from './basis.mjs';
import { lnBp, fee, lat, evTT, makerQuote, pickMaker, pnlUsd, floorTick, ceilTick } from './edge.mjs';
import { ACTIONS_PER_MIN, VERSION } from './config.mjs';

export const MODES = ['TT', 'MT'];
const LN2 = Math.LN2;

export function createEngine({ market, p = P, onTrade = () => {}, onEvent = () => {}, onOpp = () => {} }) {
  const pairs = new Map();          // key coin|A|B (A < B)
  const coinVenues = new Map();     // coin → Set(venue)
  const pos = new Map();            // id → position (quoting, hedging, open, exiting)
  const coinState = new Map();      // coin → { streak, pausedUntil }
  const tokens = new Map();         // venue → { n, t }
  let events = [];
  let seq = 0;
  let stepCache = { t: -1, views: new Map(), medians: new Map() };
  const counters = { quotes: 0, requotes: 0, cancels: 0, fills: 0, hedgeMiss: 0, orphans: 0, ttEntries: 0, noToken: 0, staleSkips: 0 };

  // opts.track: census only, never quoted or taken (a KRW premium pair, say).
  // opts.noShort: venues that cannot be the short leg (spot without borrow); that direction is never traded or counted.
  // A venue whose market.kind is 'track' (KRW books) sits outside the cross venue median and its outlier check.
  const isTrackVenue = (v) => market.kind?.(v) === 'track';
  function addPair(coin, a, b, cls = 'crypto', opts = {}) {
    const [A, B] = a < b ? [a, b] : [b, a];
    const key = `${coin}|${A}|${B}`;
    if (pairs.has(key)) return pairs.get(key);
    const pr = { key, coin, A, B, cls, track: !!opts.track, rwa: opts.rwa ?? cls === 'rwa', noShort: new Set(opts.noShort || []),
      m: makeBasis(), sig: { dir: 0, since: 0 }, cooldownUntil: 0,
      census: { n: 0, ready: 0, zHit: 0, ttPos: 0, ttBest: null, mtInside: 0, mtGapSum: 0, mtN: 0, blocked: 0, zFar: 0 },
      ev: null, evMin: [], ep: { TT: null, MT: null }, opp: { n: 0, s: 0, best: null } };
    pairs.set(key, pr);
    if (!coinVenues.has(coin)) coinVenues.set(coin, new Set());
    for (const v of [A, B]) if (!isTrackVenue(v)) coinVenues.get(coin).add(v);
    return pr;
  }

  // ---- market views with every guard applied (stale, clock lag, crossed, outlier vs cross venue median)
  function rawView(v, coin, now) {
    if (stepCache.t !== now) stepCache = { t: now, views: new Map(), medians: new Map() };
    const k = `${v}|${coin}`;
    if (stepCache.views.has(k)) return stepCache.views.get(k);
    let x = market.view(v, coin, now);
    if (x && (x.age > p.max_book_age_ms || x.vbuy == null || x.vsell == null)) x = null;
    const lag = market.lag?.(v);
    if (x && lag != null && lag > p.max_feed_lag_ms) x = null;
    stepCache.views.set(k, x);
    return x;
  }
  function median(coin, now) {
    if (stepCache.t === now && stepCache.medians.has(coin)) return stepCache.medians.get(coin);
    const mids = [...(coinVenues.get(coin) || [])].map((v) => rawView(v, coin, now)?.mid).filter((m) => m > 0).sort((a, b) => a - b);
    const med = mids.length >= 2 ? mids[mids.length >> 1] : null;
    stepCache.medians.set(coin, med);
    return med;
  }
  function good(v, coin, now) {
    const x = rawView(v, coin, now);
    if (!x) return null;
    if (isTrackVenue(v)) return x;
    const med = median(coin, now);
    // with only two venues the median is one of them; the 150bp rule then catches a gross split between the two
    if (med && Math.abs(lnBp(x.mid, med)) > p.outlier_bps) return null;
    return x;
  }

  // ---- action budget (token bucket per venue, place and cancel both cost 1)
  function take(v, now, n = 1) {
    const cap = ACTIONS_PER_MIN[v] ?? 30;
    const b = tokens.get(v) || { n: cap, t: now };
    b.n = Math.min(cap, b.n + ((now - b.t) / 60_000) * cap); b.t = now;
    tokens.set(v, b);
    if (b.n < n) return false;
    b.n -= n; return true;
  }

  const at = (t, fn) => { events.push({ t, fn, s: seq++ }); };
  function runDue(now) {
    if (!events.length) return;
    const due = events.filter((e) => e.t <= now).sort((a, b) => a.t - b.t || a.s - b.s);
    if (!due.length) return;
    events = events.filter((e) => e.t > now);
    for (const e of due) e.fn(e.t);
  }

  // orientation: long L, short S; s = ln(S/L) bp; dir +1 means L = A
  const orient = (pr, dir) => (dir > 0 ? { L: pr.A, S: pr.B } : { L: pr.B, S: pr.A });
  const dirAllowed = (pr, dir) => !pr.noShort.has(orient(pr, dir).S);
  const holdS = (m) => Math.max(60, Math.min(2 * (m.hl_s ?? p.hold_target_s), p.hold_target_s));

  function context(pr, dir, now) {
    const { L, S } = orient(pr, dir);
    const vL = good(L, pr.coin, now), vS = good(S, pr.coin, now);
    if (!vL || !vS) return null;
    const m = pr.m, H = holdS(m);
    const vA = L === pr.A ? vL : vS, vB = L === pr.A ? vS : vL;
    const g = lnBp(vB.mid, vA.mid);                    // ln(B/A), the model's own orientation
    const expG = expectedGap(m, g, H);
    return {
      L, S, vL, vS, H, holdH: H / 3600,
      expMid: dir > 0 ? expG : -expG,
      fL: market.funding?.(L, pr.coin) ?? 0, fS: market.funding?.(S, pr.coin) ?? 0,
      sig1s: sigma1s(m), z: zOf(m, g) * dir, g,
    };
  }

  // ---- opportunity episodes: a run of samples where an entry would clear every cost.
//   TT: taker both legs, expected net (evTT) > 0 after fees, exit cross, latency buffer, funding.
//   MT: the maker price that clears every cost sits at or inside the touch while |z| >= z_enter.
// An episode closes after opp_gap_samples misses in a row (or when a book drops out) and is emitted with its length,
// peak and the depth on the thinner leg, so persistence and size are judged, not one print (gaprec lesson: most
// one-sample gaps are a stale side). Track pairs (KRW) are recorded too, flagged, never traded.
  function oppTick(pr, kind, on, val, info, now) {
    let e = pr.ep[kind];
    if (on) {
      if (!e) e = pr.ep[kind] = { kind, t0: now, last: now, n: 0, sum: 0, peak: -Infinity, miss: 0, ...info, zPeak: info.z, depth: info.depth };
      e.n++; e.sum += val; e.last = now; e.miss = 0;
      if (val > e.peak) { e.peak = val; e.L = info.L; e.S = info.S; e.raw = info.raw; }
      if (info.z != null && Math.abs(info.z) > Math.abs(e.zPeak ?? 0)) e.zPeak = info.z;
      if (info.depth != null) e.depth = e.depth == null ? info.depth : Math.min(e.depth, info.depth);
      return;
    }
    if (!e) return;
    if (val !== 'drop' && ++e.miss < p.opp_gap_samples) return;
    pr.ep[kind] = null;
    const dur = Math.max(1, Math.round((e.last - e.t0) / 1000) + 1);
    pr.opp.n++; pr.opp.s += dur; if (pr.opp.best == null || e.peak > pr.opp.best) pr.opp.best = e.peak;
    onOpp({ v: VERSION, kind, key: pr.key, coin: pr.coin, cls: pr.cls, track: pr.track, L: e.L, S: e.S, t0: e.t0, t1: e.last, dur_s: dur, n: e.n,
      peak_bp: round(e.peak, 2), mean_bp: round(e.sum / e.n, 2), raw_bp: round(e.raw, 2), z_peak: round(e.zPeak, 2), depth_usd: e.depth == null ? null : Math.round(e.depth),
      tau_s: Number.isFinite(pr.m.hl_s) ? Math.round(pr.m.hl_s) : null });
  }
  // rolling best expected net per minute (5 slots): how close a pair has come lately, for the near miss board
  function noteEv(pr, ev, now) {
    pr.ev = ev;
    const minute = Math.floor(now / 60_000), a = pr.evMin;
    if (!a.length || a[a.length - 1][0] !== minute) { a.push([minute, ev]); if (a.length > 5) a.shift(); }
    else if (ev > a[a.length - 1][1]) a[a.length - 1][1] = ev;
  }
  const ev5m = (pr, now) => { const m = Math.floor(now / 60_000); let b = null; for (const [k, v] of pr.evMin) if (m - k < 5 && (b == null || v > b)) b = v; return b; };

  // ---- sampling: basis update and opportunity census
  function sample(now) {
    for (const pr of pairs.values()) {
      const vA = good(pr.A, pr.coin, now), vB = good(pr.B, pr.coin, now);
      if (!vA || !vB) { pr.ev = null; oppTick(pr, 'TT', false, 'drop', null, now); oppTick(pr, 'MT', false, 'drop', null, now); continue; }
      const g = lnBp(vB.mid, vA.mid);
      basisUpdate(pr.m, g, now, p);
      const c = pr.census; c.n++;
      if (!ready(pr.m, p)) continue;
      c.ready++;
      const z = zOf(pr.m, g);
      const dir = z >= 0 ? 1 : -1;
      const off = (why) => { pr.ev = null; oppTick(pr, 'TT', false, why, null, now); oppTick(pr, 'MT', false, why, null, now); };
      if (!dirAllowed(pr, dir)) { c.blocked++; off('miss'); continue; }        // e.g. would need to short spot
      if (Math.abs(z) > p.z_max) { c.zFar++; off('miss'); continue; }
      if (Math.abs(z) >= p.z_enter && pr.m.hl_s <= p.max_half_life_s) c.zHit++;
      const cx = context(pr, dir, now);
      if (!cx) { off('drop'); continue; }
      const tt = evTT({ ...cx, p });
      if (tt) { if (tt.ev > p.min_edge_bps) c.ttPos++; if (c.ttBest == null || tt.ev > c.ttBest) c.ttBest = tt.ev; noteEv(pr, tt.ev, now); }
      const depth = Math.min(cx.vL.depthUsd ?? Infinity, cx.vS.depthUsd ?? Infinity);
      const info = { L: cx.L, S: cx.S, z: cx.z, depth: Number.isFinite(depth) ? depth : null,
        raw: tt ? tt.sE - (tt.fees.inL + tt.fees.inS + tt.fees.outL + tt.fees.outS) : null };
      oppTick(pr, 'TT', !!tt && tt.ev > 0, tt ? tt.ev : 'miss', info, now);
      const maker = pickMaker(cx.L, cx.S);
      const q = makerQuote({ maker, ...cx, p });
      if (q) {
        const touch = q.side === 'buy' ? cx.vL.bid : cx.vS.ask;
        // bp the required maker price sits away from the touch: <= 0 means joining or improving the touch is enough
        const gap = q.side === 'buy' ? lnBp(touch, q.req) : lnBp(q.req, touch);
        c.mtN++; c.mtGapSum += gap; if (gap <= 0) c.mtInside++;
        oppTick(pr, 'MT', gap <= 0 && Math.abs(z) >= p.z_enter, gap <= 0 ? -gap : 'miss', info, now);
      } else oppTick(pr, 'MT', false, 'miss', null, now);
    }
  }

  // ---- fills
  function takerPx(v, coin, side, now) {
    const x = good(v, coin, now) || rawView(v, coin, now);
    if (!x) return null;
    return side === 'buy' ? x.vbuy : x.vsell;
  }
  // IOC limit: fills at the live VWAP unless it is worse than ref by more than the cap
  function iocPx(v, coin, side, ref, now) {
    const px = takerPx(v, coin, side, now);
    if (px == null) return null;
    const worse = side === 'buy' ? lnBp(px, ref) : lnBp(ref, px);
    return worse > p.hedge_cap_bps ? null : px;
  }

  function openCount(mode) { let n = 0; for (const x of pos.values()) if (x.mode === mode) n++; return n; }
  // one position per mode, coin and class: a perp basis trade and a spot carry trade on the same coin do not block each other
  function coinBusy(mode, coin, cls) { let n = 0; for (const x of pos.values()) if (x.mode === mode && x.coin === coin && x.cls === cls) n++; return n >= p.max_per_coin; }
  function quoteCount() { let n = 0; for (const x of pos.values()) if (x.state === 'quoting') n++; return n; }

  function newPos(pr, mode, dir, cx, extra) {
    const id = `${mode}-${pr.coin}-${++seq}`;
    const x = { id, mode, key: pr.key, coin: pr.coin, cls: pr.cls, dir, L: cx.L, S: cx.S, state: 'opening', t0: null, tDecide: extra.now,
      legs: { L: { venue: cx.L, qty: null, in: null, out: null, feeIn: null, feeOut: null, tIn: null },
              S: { venue: cx.S, qty: null, in: null, out: null, feeIn: null, feeOut: null, tIn: null } },
      fundUsd: 0, lastAcc: null, qs: [], entry: { z: cx.z, mu: pr.m.mu, sigma: sigma(pr.m), tau: pr.m.hl_s, H: cx.H, ev: extra.ev ?? null,
        fL: cx.fL, fS: cx.fS }, naked: 0, retries: 0, maker: extra.maker ?? null, exit: null };
    pos.set(id, x);
    return x;
  }

  function legFilled(x, side, px, qty, feeBp, now) {
    const leg = x.legs[side];
    leg.in = px; leg.qty = qty; leg.feeIn = feeBp; leg.tIn = now;
    if (x.legs.L.in != null && x.legs.S.in != null) {
      x.state = 'open'; x.t0 = Math.max(x.legs.L.tIn, x.legs.S.tIn); x.lastAcc = x.t0;
      x.naked = Math.abs(x.legs.L.tIn - x.legs.S.tIn);
    }
  }

  // close one leg as taker after its latency; ref null = forced (no cap); retries each tick while the book is missing
  function closeLeg(x, side, now, reason) {
    const leg = x.legs[side];
    if (leg.out != null || leg.closing) return;
    leg.closing = true;
    const sideOut = side === 'L' ? 'sell' : 'buy';
    const fire = (t) => {
      if (!pos.has(x.id)) return;
      const px = takerPx(leg.venue, x.coin, sideOut, t);
      if (px == null) { at(t + p.tick_ms, fire); return; }
      leg.out = px; leg.feeOut = fee(leg.venue, 'taker'); leg.tOut = t;
      maybeDone(x, t, reason);
    };
    at(now + lat(leg.venue, 'taker'), fire);
  }

  function maybeDone(x, now, reason) {
    const { L, S } = x.legs;
    const doneL = L.in == null || L.out != null, doneS = S.in == null || S.out != null;
    if (!doneL || !doneS || !pos.has(x.id)) return;
    accrue(x, now);
    pos.delete(x.id);
    const pr = pairs.get(x.key);
    pr.cooldownUntil = now + p.reentry_cooldown_s * 1000;
    const orphan = L.in == null || S.in == null;
    const N = p.notional_usd;
    let net, gross, feeUsd;
    if (orphan) {
      const leg = L.in != null ? L : S, long = leg === L;
      gross = leg.qty * (long ? leg.out - leg.in : leg.in - leg.out);
      feeUsd = (leg.qty * leg.in * leg.feeIn + leg.qty * leg.out * leg.feeOut) / 1e4;
      net = gross - feeUsd;
    } else ({ net, gross, feeUsd } = pnlUsd(x));
    const cs = coinState.get(x.coin) || { streak: 0, pausedUntil: 0 };
    cs.streak = net < 0 ? cs.streak + 1 : 0;
    if (cs.streak >= p.loss_streak) { cs.pausedUntil = now + p.loss_pause_s * 1000; cs.streak = 0; }
    coinState.set(x.coin, cs);
    const t0 = x.t0 ?? Math.min(...[L.tIn, S.tIn].filter((t) => t != null));
    onTrade({
      v: VERSION, mode: x.mode, coin: x.coin, cls: x.cls, L: x.L, S: x.S, maker: x.maker,
      t_decide: x.tDecide, t_open: t0, t_close: now, hold_s: Math.round((now - t0) / 1000),
      reason: orphan ? 'orphan' : reason, entry: x.entry,
      px: { L_in: L.in, L_out: L.out, S_in: S.in, S_out: S.out },
      pnl_usd: round(net, 5), gross_usd: round(gross, 5), fee_usd: round(feeUsd, 5), fund_usd: round(x.fundUsd, 5),
      pnl_bp: round((net / N) * 1e4, 3), naked_ms: x.naked, retries: x.retries,
    });
  }

  function accrue(x, now) {
    if (x.lastAcc == null) return;
    const dtH = (now - x.lastAcc) / 3_600_000;
    x.lastAcc = now;
    const fL = market.funding?.(x.L, x.coin) ?? 0, fS = market.funding?.(x.S, x.coin) ?? 0;
    x.fundUsd += (p.notional_usd * (fS - fL) * dtH) / 1e4;
  }

  // ---- TT entry: both legs IOC at the VWAP seen now, capped
  function enterTT(pr, dir, cx, tt, now) {
    const x = newPos(pr, 'TT', dir, cx, { now, ev: tt.ev });
    counters.ttEntries++;
    const qty = p.notional_usd / ((cx.vL.mid + cx.vS.mid) / 2);
    const refL = cx.vL.vbuy, refS = cx.vS.vsell;
    const results = {};
    const settle = (t) => {
      if (!('L' in results) || !('S' in results)) return;
      if (results.L == null && results.S == null) { pos.delete(x.id); counters.hedgeMiss++; return; }
      if (results.L == null || results.S == null) {                   // one leg missed: unwind the other (reduce only)
        counters.orphans++;
        const side = results.L != null ? 'L' : 'S';
        x.naked = p.max_leg_naked_ms;
        closeLeg(x, side, t, 'orphan');
      }
    };
    at(now + lat(cx.L, 'taker'), (t) => {
      const px = iocPx(cx.L, pr.coin, 'buy', refL, t);
      results.L = px; if (px != null) legFilled(x, 'L', px, qty, fee(cx.L, 'taker'), t); settle(t);
    });
    at(now + lat(cx.S, 'taker'), (t) => {
      const px = iocPx(cx.S, pr.coin, 'sell', refS, t);
      results.S = px; if (px != null) legFilled(x, 'S', px, qty, fee(cx.S, 'taker'), t); settle(t);
    });
  }

  // ---- MT: quote lifecycle
  function place(x, q, now) {
    if (!take(q.venue, now)) { counters.noToken++; return false; }
    x.qs.push({ side: q.side, venue: q.venue, px: q.px, req: q.req, placedAt: now, activeAt: now + lat(q.venue, 'order'), cancelAt: null, purpose: q.purpose || 'entry' });
    counters.quotes++;
    return true;
  }
  function cancelAll(x, now) {
    for (const q of x.qs) if (q.cancelAt == null) { take(q.venue, now); q.cancelAt = now + lat(q.venue, 'cancel'); counters.cancels++; }
  }
  const liveQ = (x) => x.qs.find((q) => q.cancelAt == null);
  const fillable = (q, now) => q.activeAt <= now && (q.cancelAt == null || now < q.cancelAt);

  function manageQuote(pr, x, now) {
    const cx = context(pr, x.dir, now);
    const z = cx?.z;
    const ok = cx && ready(pr.m, p) && pr.m.hl_s <= p.max_half_life_s && z >= p.z_enter * 0.75 && !offHours(pr, now);
    const cur = liveQ(x);
    if (!ok) { cancelAll(x, now); x.state = 'cancelling'; return; }
    const q = makerQuote({ maker: x.maker, ...cx, p });
    if (!q) { cancelAll(x, now); x.state = 'cancelling'; return; }
    if (!cur) { place(x, q, now); return; }
    const drift = Math.abs(lnBp(q.px, cur.px));
    const age = now - cur.placedAt;
    if ((drift >= p.refresh_bps && age >= p.min_quote_life_ms) || age >= p.quote_max_age_ms) {
      cancelAll(x, now);
      if (place(x, q, now)) counters.requotes++;
    }
  }

  function checkQuoteFills(now) {
    for (const x of [...pos.values()]) {
      if (!x.qs.length) continue;
      x.qs = x.qs.filter((q) => q.cancelAt == null || now < q.cancelAt);   // cancel acknowledged: gone
      if (x.state === 'cancelling' && !x.qs.length) { pos.delete(x.id); continue; }
      for (const q of x.qs) {
        if (!fillable(q, now)) continue;
        const v = good(q.venue, x.coin, now);
        if (!v) continue;
        const through = q.side === 'buy' ? v.ask < q.px : v.bid > q.px;
        if (!through) continue;
        counters.fills++;
        x.qs = [];                                                         // the others are pulled with it
        if (q.purpose === 'entry') onMakerEntryFill(x, q, now);
        else onMakerExitFill(x, q, now);
        break;
      }
    }
  }

  function onMakerEntryFill(x, q, now) {
    const makerSide = q.venue === x.L ? 'L' : 'S', hedgeSide = makerSide === 'L' ? 'S' : 'L';
    const hv = x.legs[hedgeSide].venue;
    const qty = p.notional_usd / q.px;
    legFilled(x, makerSide, q.px, qty, fee(q.venue, 'maker'), now);
    x.state = 'hedging';
    const hSide = hedgeSide === 'L' ? 'buy' : 'sell';
    const send = (tSend) => {
      const ref = takerPx(hv, x.coin, hSide, tSend);
      at(tSend + lat(hv, 'taker'), (t) => {
        if (!pos.has(x.id)) return;
        const px = ref == null ? null : iocPx(hv, x.coin, hSide, ref, t);
        if (px != null) { legFilled(x, hedgeSide, px, qty, fee(hv, 'taker'), t); return; }
        counters.hedgeMiss++; x.retries++;
        if (t - now >= p.max_leg_naked_ms) {                              // orphan: flatten the maker leg (reduce only)
          counters.orphans++; x.naked = t - now; closeLeg(x, makerSide, t, 'orphan');
        } else send(t);
      });
    };
    send(now);
  }

  function onMakerExitFill(x, q, now) {
    const side = q.venue === x.L ? 'L' : 'S';
    const leg = x.legs[side];
    leg.out = q.px; leg.feeOut = fee(q.venue, 'maker'); leg.tOut = now;
    const other = side === 'L' ? 'S' : 'L';
    if (x.pendingTaker) x.pendingTaker = false;
    closeLeg(x, other, now, x.exit?.reason || 'revert');
    maybeDone(x, now, x.exit?.reason || 'revert');
  }

  // ---- exits
  function manageOpen(pr, x, now) {
    accrue(x, now);
    const cx = context(pr, x.dir, now);
    const held = now - x.t0;
    let reason = null;
    if (held >= p.max_hold_s * 1000) reason = 'max_hold';
    else if (cx && cx.z >= p.stop_z) reason = 'stop';
    else if (cx && cx.z <= p.exit_z) reason = 'revert';
    else if (cx) {
      // target: closing now at the live VWAPs already beats what the entry expected
      const { L, S } = x.legs;
      const est = L.qty * (cx.vL.vsell - L.in) + S.qty * (S.in - cx.vS.vbuy)
        - (L.qty * L.in * L.feeIn + S.qty * S.in * S.feeIn + L.qty * cx.vL.vsell * fee(x.L, 'taker') + S.qty * cx.vS.vbuy * fee(x.S, 'taker')) / 1e4 + x.fundUsd;
      const target = Math.max(p.min_edge_bps, x.entry.ev ?? p.min_edge_bps) * p.notional_usd / 1e4;
      if (est >= target) reason = 'target';
    }
    if (!reason) return;
    x.exit = { reason, t: now };
    if (x.mode === 'MT' && (reason === 'revert' || reason === 'target') && cx) {
      // maker exit on the maker venue: improve the touch by one tick, never cross
      const side = x.maker === x.L ? 'L' : 'S';
      const v = side === 'L' ? cx.vL : cx.vS;
      const px = side === 'L' ? ceilTick(Math.max(v.bid + v.tick, v.ask - v.tick), v.tick) : floorTick(Math.min(v.ask - v.tick, v.bid + v.tick), v.tick);
      if (place(x, { side: side === 'L' ? 'sell' : 'buy', venue: x.maker, px, req: px, purpose: 'exit' }, now)) { x.state = 'exiting'; return; }
    }
    x.state = 'closing';
    closeLeg(x, 'L', now, reason); closeLeg(x, 'S', now, reason);
  }

  function manageExiting(pr, x, now) {
    accrue(x, now);
    const cx = context(pr, x.dir, now);
    const timeout = now - x.exit.t >= p.maker_exit_s * 1000;
    const stop = cx && cx.z >= p.stop_z;
    if (!timeout && !stop) return;
    if (stop) x.exit.reason = 'stop';
    else x.exit.reason += '_taker';
    // pull the quote; the maker leg can still fill until the cancel is acknowledged, then it goes taker
    const side = x.maker === x.L ? 'L' : 'S', other = side === 'L' ? 'S' : 'L';
    cancelAll(x, now);
    x.state = 'closing';
    closeLeg(x, other, now, x.exit.reason);
    at(now + lat(x.maker, 'cancel'), (t) => { if (pos.has(x.id) && x.legs[side].out == null) closeLeg(x, side, t, x.exit.reason); });
  }

  const offHours = (pr, now) => p.rwa_hours_only && pr.rwa && (market.offHours?.(pr.A, pr.coin, now) || market.offHours?.(pr.B, pr.coin, now));

  // ---- entries
  function considerEntry(pr, now) {
    if (pr.track) return;
    const m = pr.m;
    if (!ready(m, p) || m.hl_s > p.max_half_life_s) { pr.sig = { dir: 0, since: 0 }; return; }
    const vA = good(pr.A, pr.coin, now), vB = good(pr.B, pr.coin, now);
    if (!vA || !vB) { pr.sig = { dir: 0, since: 0 }; return; }
    const z = zOf(m, lnBp(vB.mid, vA.mid));
    const dir = z >= 0 ? 1 : -1;
    if (Math.abs(z) < p.z_enter || Math.abs(z) > p.z_max || !dirAllowed(pr, dir)) { pr.sig = { dir: 0, since: 0 }; return; }
    if (pr.sig.dir !== dir) { pr.sig = { dir, since: now }; return; }
    if (now - pr.sig.since < p.persist_ms) return;
    if (now < pr.cooldownUntil || offHours(pr, now)) return;
    const cs = coinState.get(pr.coin);
    if (cs && now < cs.pausedUntil) return;
    const cx = context(pr, dir, now);
    if (!cx) return;
    // depth: the notional must be at most depth_frac of what the top levels show (both legs)
    if (cx.vL.depthUsd != null && cx.vL.depthUsd * p.depth_frac < p.notional_usd) return;
    if (cx.vS.depthUsd != null && cx.vS.depthUsd * p.depth_frac < p.notional_usd) return;
    if (openCount('TT') < p.max_open && !coinBusy('TT', pr.coin, pr.cls)) {
      const tt = evTT({ ...cx, p });
      if (tt && tt.ev >= p.min_edge_bps) enterTT(pr, dir, cx, tt, now);
    }
    if (openCount('MT') < p.max_open && !coinBusy('MT', pr.coin, pr.cls) && quoteCount() < p.max_quotes) {
      const maker = pickMaker(cx.L, cx.S);
      const q = makerQuote({ maker, ...cx, p });
      if (q) {
        const x = newPos(pr, 'MT', dir, cx, { now, maker, ev: p.min_edge_bps });
        x.state = 'quoting';
        if (!place(x, q, now)) pos.delete(x.id);
      }
    }
  }

  function step(now) {
    checkQuoteFills(now);
    runDue(now);
    for (const x of [...pos.values()]) {
      const pr = pairs.get(x.key);
      if (x.state === 'quoting') manageQuote(pr, x, now);
      else if (x.state === 'open') manageOpen(pr, x, now);
      else if (x.state === 'exiting') manageExiting(pr, x, now);
    }
    for (const pr of pairs.values()) considerEntry(pr, now);
  }

  function snapshot(now) {
    return {
      v: VERSION, t: now, pairs: pairs.size, counters: { ...counters },
      positions: [...pos.values()].map((x) => ({ id: x.id, mode: x.mode, coin: x.coin, L: x.L, S: x.S, maker: x.maker, state: x.state,
        held_s: x.t0 ? Math.round((now - x.t0) / 1000) : null, quotes: x.qs.map((q) => ({ venue: q.venue, side: q.side, px: q.px, purpose: q.purpose })),
        entry: x.entry, fund_usd: round(x.fundUsd, 5) })),
      paused: [...coinState].filter(([, s]) => s.pausedUntil > now).map(([c, s]) => ({ coin: c, until: s.pausedUntil })),
    };
  }

  function census() {
    return [...pairs.values()].map((pr) => {
      const c = pr.census, m = pr.m;
      return { key: pr.key, coin: pr.coin, A: pr.A, B: pr.B, cls: pr.cls, track: pr.track, n: c.n, ready: c.ready, blocked: c.ready ? round(c.blocked / c.ready, 4) : null, z_far: c.ready ? round(c.zFar / c.ready, 4) : null,
        mu: round(m.mu, 2), sigma: round(sigma(m), 2), sigma1s: round(sigma1s(m), 3), tau_s: m.hl_s == null ? null : Number.isFinite(m.hl_s) ? Math.round(m.hl_s) : 'inf',
        z_hit: c.ready ? round(c.zHit / c.ready, 4) : null, tt_pos: c.ready ? round(c.ttPos / c.ready, 4) : null, tt_best: round(c.ttBest, 2),
        mt_inside: c.mtN ? round(c.mtInside / c.mtN, 4) : null, mt_gap_bp: c.mtN ? round(c.mtGapSum / c.mtN, 2) : null,
        ev_now: round(pr.ev, 2), opp_n: pr.opp.n, opp_s: pr.opp.s, opp_best: round(pr.opp.best, 2) };
    });
  }

  // what is open right now and what came closest, for the live screen (cheap: one pass over the pairs)
  function live(now, top = 40) {
    const open = [], near = [];
    for (const pr of pairs.values()) {
      for (const e of Object.values(pr.ep)) if (e) open.push({ kind: e.kind, key: pr.key, coin: pr.coin, cls: pr.cls, track: pr.track, L: e.L, S: e.S,
        age_s: Math.round((now - e.t0) / 1000), peak_bp: round(e.peak, 2), z: round(e.zPeak, 2), depth_usd: e.depth == null ? null : Math.round(e.depth) });
      if (pr.ev != null) near.push({ key: pr.key, coin: pr.coin, cls: pr.cls, track: pr.track, ev: round(pr.ev, 2), ev5m: round(ev5m(pr, now), 2),
        mu: round(pr.m.mu, 2), sigma: round(sigma(pr.m), 2), tau_s: Number.isFinite(pr.m.hl_s) ? Math.round(pr.m.hl_s) : null, opp_n: pr.opp.n });
    }
    near.sort((a, b) => b.ev - a.ev);
    open.sort((a, b) => b.peak_bp - a.peak_bp);
    return { t: now, open, near: near.slice(0, top), priced: near.length };
  }

  return { addPair, sample, step, snapshot, census, live, pairs, positions: pos, counters, _good: good };
}

function round(x, d) { return x == null || !Number.isFinite(x) ? x ?? null : Math.round(x * 10 ** d) / 10 ** d; }
