// fcarb carry paper book (owner 2026-11-25 "적은 수익이더라도 계속 적용"): hold a delta neutral pair and collect the
// funding spread. perp_perp = long the venue that pays least (or is paid) and short the one that pays most;
// spot_perp = buy spot and short the perp (cash and carry). Logic only, from public write ups (hummingbot
// v2_funding_rate_arb, vooi 12..96 h holds, Ethena style cash and carry); no external code read or run.
//
// What is real and what is modelled:
//   prices   entry and exit at live VWAP for notional on both books (taker both legs, conservative)
//   funding  settled discretely at each venue's funding times (UTC multiples of its interval) with the rate known
//            at that moment, so a close one minute before an 8 h Binance settlement does not collect it
//   fees     FEES table (measured taker where we have fills, else base tier). maker entry cost is reported as an
//            estimate only (carry is not urgent, so a live version would rest both legs as maker)
// Entry needs persistence (the same legs paid at least min_bph in persist_min of the last 24 h of polls), a cap on
// the rate (over max_bph is a delisting or a broken print far more often than carry), a live cost that pays back
// in payback_max_h, and depth. Exit on decay, flip, a stop on the marked loss, a stale leg, or max hold.
import { fee } from './edge.mjs';
import { ACCOUNT_VENUES } from './config.mjs';

export const CP = Object.freeze({
  notional_usd: 100,      // per leg, same as the engine
  min_bph: 0.3,           // funding spread the legs must pay to be considered (bp per hour, ≈ 26 % APR)
  max_bph: 10,            // above this: check, not carry (11-25: ACE 37, INIT 26)
  persist_min: 0.8,       // share of the last 24 h of polls where the same legs paid ≥ min_bph
  persist_polls: 12,      // at least 2 h of polls (10 min each) before a pair is trusted
  hist_ms: 24 * 3600_000,
  payback_max_h: 24,      // round trip cost / current spread
  exp_hold_h: 24,         // expected hold for the entry test: bph × exp_hold_h × persistence − cost ≥ min_net_bp
  min_net_bp: 5,
  depth_mult: 5,          // top 10 levels on each book must hold this many times the notional
  max_book_age_ms: 5_000,
  exit_bph: 0.05,         // held legs pay below this for exit_polls polls in a row → decay
  exit_polls: 3,
  flip_bph: -0.2,         // held legs pay us negative this much (we pay) for flip_polls polls → flip
  flip_polls: 2,
  stop_bp: -80,           // marked net (basis + funding − fees) below this → stop (delisting, basis blow out)
  stale_ms: 30 * 60_000,  // a leg unpriced this long → close at the last mark
  max_hold_h: 168,
  max_open: 8,
  max_per_venue: 4,
  cooldown_h: 6,          // a coin rests after a close
});

const BP = 1e4;
const keyOf = (coin, kind, L, S) => `${coin}|${kind}|${L}|${S}`;
// funding times: every venue here settles on UTC multiples of its interval (1 h DEXs, 1/4/8 h CEX)
export const settlementsBetween = (t0, t1, intervalH) => {
  const step = intervalH * 3600_000; const out = [];
  for (let t = Math.floor(t0 / step) * step + step; t <= t1; t += step) out.push(t);
  return out;
};

// market: view(v, c, now) → book view (vbuy, vsell, mid, depthUsd, age) | null
// fundInfo(v, c) → { bph, intervalH } | null (bp per hour, positive = long pays); spot venues return null
export function createCarry({ market, fundInfo, p = CP, onTrade = () => {}, onEvent = () => {}, saved = null }) {
  const st = saved || { positions: [], cooldown: {}, counters: { opens: 0, closes: 0, settles: 0, skipped: {} } };
  st.counters.skipped ||= {};
  const hist = [];                                   // [{t, m: Map(key → bph)}] last 24 h of polls
  let seq = st.counters.opens;

  function observe(now, rows) {
    const m = new Map(); for (const r of rows) m.set(keyOf(r.coin, r.kind, r.L, r.S), r.bp_h);
    hist.push({ t: now, m });
    while (hist.length && hist[0].t < now - p.hist_ms) hist.shift();
  }
  function persistence(k) {
    if (!hist.length) return { share: 0, polls: 0 };
    const held = hist.filter((h) => (h.m.get(k) ?? -1) >= p.min_bph).length;
    return { share: held / hist.length, polls: hist.length };
  }
  const spreadOf = (pos) => {                         // what the held legs pay us now, bp per hour
    const fS = fundInfo(pos.S, pos.coin)?.bph; if (fS == null) return null;
    if (pos.kind === 'spot_perp') return fS;
    const fL = fundInfo(pos.L, pos.coin)?.bph; return fL == null ? null : fS - fL;
  };
  const legsCost = (L, S) => 2 * fee(L, 'taker') + 2 * fee(S, 'taker');
  const crossBp = (vL, vS) => ((vL.vbuy - vL.mid) / vL.mid + (vS.mid - vS.vsell) / vS.mid) * BP;   // half spread + impact, entry

  function mark(pos, now) {
    const vL = market.view(pos.L, pos.coin, now), vS = market.view(pos.S, pos.coin, now);
    const ok = (v) => v && v.vsell != null && v.vbuy != null && v.age <= p.max_book_age_ms;
    if (ok(vL) && ok(vS)) { pos.last = { t: now, Lout: vL.vsell, Sout: vS.vbuy, gap: Math.log(vL.mid / vS.mid) * BP }; }
    if (!pos.last) return null;
    const basisUsd = pos.qL * (pos.last.Lout - pos.inL) + pos.qS * (pos.inS - pos.last.Sout);
    const feeUsd = (pos.qL * pos.inL * fee(pos.L, 'taker') + pos.qS * pos.inS * fee(pos.S, 'taker') + pos.qL * pos.last.Lout * fee(pos.L, 'taker') + pos.qS * pos.last.Sout * fee(pos.S, 'taker')) / BP;
    const net = basisUsd + pos.fundUsd - feeUsd;
    return { basisUsd, feeUsd, net, bp: (net / p.notional_usd) * BP, fresh: pos.last.t === now };
  }

  function settle(pos, now) {
    // each leg on its own clock; a spot leg pays and receives nothing
    for (const [leg, side] of [[pos.L, 'L'], [pos.S, 'S']]) {
      const fi = fundInfo(leg, pos.coin); if (!fi) continue;
      const from = pos.settled[side] ?? pos.t_open;
      for (const t of settlementsBetween(from, now, fi.intervalH)) {
        const bp = fi.bph * fi.intervalH;              // positive = long pays
        const usd = side === 'L' ? -(pos.qL * pos.inL * bp) / BP : (pos.qS * pos.inS * bp) / BP;
        pos.fundUsd += usd; pos.nSettle++; st.counters.settles++;
        pos.settled[side] = t;
      }
      if (pos.settled[side] == null) pos.settled[side] = from;
    }
  }

  function close(pos, now, reason) {
    const m = mark(pos, now);
    const hold_h = (now - pos.t_open) / 3600_000;
    const t = {
      v: 'carry-1', mode: 'CARRY', cls: pos.kind, coin: pos.coin, L: pos.L, S: pos.S, id: pos.id,
      t_open: pos.t_open, t_close: now, hold_s: Math.round(hold_h * 3600), hold_h: +hold_h.toFixed(2), reason,
      fund_usd: +pos.fundUsd.toFixed(5), fund_bp: +((pos.fundUsd / p.notional_usd) * BP).toFixed(2), n_settle: pos.nSettle,
      basis_bp: m ? +((m.basisUsd / p.notional_usd) * BP).toFixed(2) : null, fee_bp: m ? +((m.feeUsd / p.notional_usd) * BP).toFixed(2) : null,
      pnl_usd: m ? +m.net.toFixed(5) : 0, pnl_bp: m ? +m.bp.toFixed(2) : 0,
      entry: pos.entry, gap_in: pos.gapIn, gap_out: pos.last?.gap ?? null, live_possible: pos.live_possible,
      maker_cost_est_bp: pos.entry.maker_cost_bp,
    };
    st.positions = st.positions.filter((x) => x !== pos);
    st.cooldown[pos.coin] = now + p.cooldown_h * 3600_000;
    st.counters.closes++;
    onTrade(t);
  }

  function open(r, now, vL, vS, pers, cost) {
    const qL = p.notional_usd / vL.vbuy, qS = p.notional_usd / vS.vsell;
    const pos = {
      id: `C-${r.coin}-${++seq}`, coin: r.coin, kind: r.kind, L: r.L, S: r.S, t_open: now, qL, qS, inL: vL.vbuy, inS: vS.vsell,
      gapIn: Math.log(vL.mid / vS.mid) * BP, fundUsd: 0, nSettle: 0, settled: { L: null, S: null }, low: 0, flip: 0, last: null,
      live_possible: ACCOUNT_VENUES.includes(r.L) && ACCOUNT_VENUES.includes(r.S),
      entry: { bp_h: r.bp_h, persist: +pers.share.toFixed(2), polls: pers.polls, cost_bp: +cost.toFixed(2), payback_h: +(cost / r.bp_h).toFixed(1),
        maker_cost_bp: +(2 * fee(r.L, 'maker') + 2 * fee(r.S, 'maker')).toFixed(2) },
    };
    st.positions.push(pos); st.counters.opens++;
    onEvent({ t: now, ev: 'open', id: pos.id, coin: r.coin, kind: r.kind, L: r.L, S: r.S, ...pos.entry });
  }

  // every funding poll: rows = carry.json rows (sorted, any order is fine)
  function poll(now, rows) {
    observe(now, rows);
    // held positions first: settle, then decide exits on the legs actually held
    for (const pos of [...st.positions]) {
      settle(pos, now);
      const m = mark(pos, now);
      const sp = spreadOf(pos);
      pos.low = sp != null && sp < p.exit_bph ? pos.low + 1 : 0;
      pos.flip = sp != null && sp < p.flip_bph ? pos.flip + 1 : 0;
      pos.spread_now = sp;
      if (m && m.bp <= p.stop_bp) close(pos, now, 'stop');
      else if (pos.last && now - pos.last.t > p.stale_ms) close(pos, now, 'stale');
      else if (pos.flip >= p.flip_polls) close(pos, now, 'flip');
      else if (pos.low >= p.exit_polls) close(pos, now, 'decay');
      else if (now - pos.t_open >= p.max_hold_h * 3600_000) close(pos, now, 'max_hold');
    }
    // entries, best payback first
    const skip = (why) => { st.counters.skipped[why] = (st.counters.skipped[why] || 0) + 1; };
    const cands = rows.filter((r) => r.bp_h >= p.min_bph).sort((a, b) => b.bp_h - a.bp_h);
    for (const r of cands) {
      if (st.positions.length >= p.max_open) break;
      if (r.bp_h > p.max_bph) { skip('rate_cap'); continue; }
      if (st.positions.some((x) => x.coin === r.coin)) continue;
      if ((st.cooldown[r.coin] ?? 0) > now) { skip('cooldown'); continue; }
      const perVenue = (v) => st.positions.filter((x) => x.L === v || x.S === v).length;
      if (perVenue(r.L) >= p.max_per_venue || perVenue(r.S) >= p.max_per_venue) { skip('venue_cap'); continue; }
      const pers = persistence(keyOf(r.coin, r.kind, r.L, r.S));
      if (pers.polls < p.persist_polls) { skip('history'); continue; }
      if (pers.share < p.persist_min) { skip('persist'); continue; }
      const vL = market.view(r.L, r.coin, now), vS = market.view(r.S, r.coin, now);
      if (!vL || !vS || vL.vbuy == null || vS.vsell == null || vL.age > p.max_book_age_ms || vS.age > p.max_book_age_ms) { skip('book'); continue; }
      if (vL.depthUsd < p.depth_mult * p.notional_usd || vS.depthUsd < p.depth_mult * p.notional_usd) { skip('depth'); continue; }
      const cost = legsCost(r.L, r.S) + 2 * Math.max(0, crossBp(vL, vS));   // fees 4 legs + crossing in and (assumed same) out
      if (cost / r.bp_h > p.payback_max_h) { skip('payback'); continue; }
      if (r.bp_h * p.exp_hold_h * pers.share - cost < p.min_net_bp) { skip('net'); continue; }
      open(r, now, vL, vS, pers, cost);
    }
  }

  function snapshot(now) {
    return {
      t: now, params: p, counters: st.counters, hist_polls: hist.length,
      positions: st.positions.map((pos) => {
        const m = mark(pos, now);
        return { id: pos.id, coin: pos.coin, kind: pos.kind, L: pos.L, S: pos.S, held_h: +((now - pos.t_open) / 3600_000).toFixed(2), spread_now: pos.spread_now ?? null,
          fund_bp: +((pos.fundUsd / p.notional_usd) * BP).toFixed(2), n_settle: pos.nSettle, mark_bp: m ? +m.bp.toFixed(2) : null,
          basis_bp: m ? +((m.basisUsd / p.notional_usd) * BP).toFixed(2) : null, live_possible: pos.live_possible, entry: pos.entry };
      }),
    };
  }
  // what is saved across restarts (the bot exits daily; a carry hold is hours to days)
  const save = () => ({ positions: st.positions, cooldown: st.cooldown, counters: st.counters });
  const loadHist = (polls) => { for (const h of polls) hist.push({ t: h.t, m: new Map(h.rows.map(([c, k, L, S, b]) => [keyOf(c, k, L, S), b])) }); };
  return { poll, snapshot, save, loadHist, persistence, _st: st };
}
