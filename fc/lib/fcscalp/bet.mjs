// bt-1 B bet route (owner 2026-12-05 "합리적으로 전략적으로 ... 송금은 하지않는다 각각 거래소의 보유량으로 최대한 활용").
// A separate pot that follows the one converging edge at a high but bounded leverage, toward the 12-10 goal:
//   K rev L30 z2.5 X4h long in a fast or coin guard: live n18 +67.9bp (t1.60), paper 14d n317 +27.3bp, replay n487
//   +41.7bp t2.53; negative in calm / slow, so it only fires under a fast or coin guard.
// No transfer: the pot is an accounting budget. Each order takes its margin from the venue that already holds the money
// (cheapest round trip first, cellStop drops kept, venue equity must cover the margin).
// Shorts: the K short paper in the same regimes is -3.1bp on 86 events (12-05), so no short is bet. A short cell joins
// by itself only when its own paper record in the bet regimes passes short_proof (n, mean, t), no hand edit needed.
// Risk:
//   margin = pot / max_open, lev = min(lev_cap, floor(stop_risk / stop distance), venue setting) -> a stop loses at most
//   stop_risk x margin (20 % of the pot per position, 40 % with both open)
//   pot = budget + realized bet pnl (closeNet, fees in). pot <= kill_usd or now >= end_at -> no new bet entry
//   bet closes stay out of the cumulative dd stop and the account day guard (their own pot is the stop), exits unchanged
// bt-2 (owner 2026-12-05 "숏의 신호는 전혀없나? ... 기회가 있다면 무엇이든 진행 ... 3번마다 또는 3시간마다 개선"):
//   shorts: any K short cell with a 2h or 4h hold joins on its own paper proof in the bet regimes, bar lowered to
//   n 12, mean > 0, t 2.5 and the last 8 events still > 0 (12-05 crash: mom L6 X4h n17 +280bp t4.4, rev L30 X4h n13
//   +374bp; all from one crash day, so the recent bar turns a cell off by itself when the move reverses). Short lev <= 3.
//   slots 2 -> 3 with margin pot / 3, so the worst case with every slot stopped stays 40 % of the pot.
//   betReview: every 3 bet closes or 3 hours, a deterministic review pauses a cell after 3 losses in a row, a venue after
//   2 losses in a row costing over 10 % of the pot, and steps lev_cap down as the pot shrinks (back up when it recovers).
//   It only takes risk away or gives back the base, never above BET.
// Revert: BET.on false.
import { closeNet } from '../fcopp/direxec.mjs';

// 2026-12-06 owner "A로 진행해": bet pot paused after 12-05 -$29.87 (same side re-entries stopped 7x in one rebound,
// long notional ~5x pot). Paper check of the 3 guard rules runs in scripts/fcscalp/betrules.mjs. Revert: on true.
export const BET = Object.freeze({
  on: false,
  version: 'bt-8',
  approved_by_owner: '2026-12-05 B (엔진 신호 따름, 합리적으로, 송금 없음)',
  budget_usd: 150,
  start_at: Date.parse('2026-12-05T00:00:00Z'),
  end_at: Date.parse('2026-12-10T00:00:00Z'),
  kill_usd: 10,
  max_open: 3,
  lev_cap: 10,
  stop_risk: 0.4,                       // margin x lev x stop <= 0.4 x margin ... = 13 % of the pot per slot at max_open 3
  cells: Object.freeze(['scalp K rev L30 z2.5 X4h long']),
  guard_kinds: Object.freeze(['fast', 'coin']),
  short_cells: Object.freeze(['scalp K mom L6 z2.5 X4h short', 'scalp K rev L6 z2.5 X4h short', 'scalp K rev L6 z4 X4h short']),
  // bt-5 (owner 2026-12-05 "숏으로 해서 먹을수있으면 단발성이라도 이익을 취해라"): short lev 3 -> 5 (a stop still
  // costs at most stop_risk x margin: 440bp x 5 x $41 = $9, 7 % of the pot), and a short accepts a venue entry up to
  // short_gap_bps worse than HL mid (12-05 13:14-13:46 TRUMP 13bp, XPL 9.2bp, NEAR 8.2bp on Bybit were dropped at 6bp
  // against short targets of 100-400bp); longs keep the 6bp bar.
  short_lev_cap: 5,
  short_gap_bps: 15,
  // bt-3: a venue whose own leverage setting cuts the bet under min_lev is skipped (12-05 11:49 ETH went to Ondo at 1x:
  // $73 of a $147 pot moved ~$1.4 per 2 %); a venue that cuts it less is tried only after the uncut venues
  min_lev: 3,
  // bt-4 (owner 2026-12-05 "롱해서 자꾸 다 뒤지노 숏을 갈만할때 좀 가자"): longs hold at most long_max_open slots, so a
  // passing short always finds room; shorts are tried before longs in the same bar. The per-venue day loss cap of the
  // regular route is not applied to bet orders (12-05 12:55 SOL and 13:00 XMR shorts on Bybit were skipped by it
  // because it counted the bet's own NEAR loss); the pot kill line and the review stay the bet's stops.
  long_max_open: 3,                    // bt-7: longs and shorts pass the same forward bar, no slot kept for one side
  // bt-6 (owner 2026-12-05 "이익횟수로 매우 자주 이익을 취해보자", "하루치라도 파악해도 괜찮다"): 30 minute short cells join
  // under the same short_proof (12-05 rev L30 z4 X30m short n14 +148bp 100 % win), more short closes per day without a
  // tighter exit (a 30/50bp take profit on the 7 day short paper made win 91 % but mean -12bp, the trail holds +117bp).
  // The long cell must pass long_proof on its own last day of paper (12-05 n72 -204bp, win 17 %), else no long bet.
  short_pattern: /^scalp K (mom|rev) L\d+ z[\d.]+ X(30m|2h|4h) short$/,
  long_proof: Object.freeze({ window_ms: 24 * 3600e3, min_n: 8, min_mean_bps: 0, recent_n: 8, recent_min_bps: 0 }),
  short_proof: Object.freeze({ min_n: 12, min_mean_bps: 0, min_t: 2.5, recent_n: 8, recent_min_bps: 0 }),
  // bt-7 (owner 2026-12-06 "A로 가고 롱이건 숏이건 승률 더 올리고 ... 신호만 있을때 중점적 진입"): a cell that passed
  // the paper proof only after its run had happened kept losing (12-05 10-20 UTC: 186 short trades taken while their
  // cell was proven, mean -118bp, win 41 %). Now any K cell, long or short, bets only when the paper trades it made
  // WHILE proven (forward, out of sample) reach fwd_proof: n 12 and mean > 0. Same bar for both sides.
  bet_pattern: /^scalp K (mom|rev) L\d+ z[\d.]+ X(30m|2h|4h) (long|short)$/,
  fwd_proof: Object.freeze({ min_n: 12, min_mean_bps: 0 }),
  review: Object.freeze({ every_closes: 3, every_ms: 3 * 3600e3, cell_loss_run: 3, venue_loss_run: 2, venue_loss_pot: 0.1,
    lev_steps: Object.freeze([[0.35, 3], [0.6, 5]]) }),   // pot / budget below 0.35 -> lev 3, below 0.6 -> lev 5
  venue_skip: Object.freeze(['hyperliquid']),
  // bt-8 (owner 2026-12-06 "A로 적용해라", after "이익날만할때만 진입 ... 이익을 취하고 ... 손절 느낌나면 빠르게 손절"):
  // live bet losers peaked at 18-130bp and rode on to the 290-340bp stop; the 150bp trail never armed. 1m bar replay of
  // the bet pattern paper (cells chosen on the first half, scored on the second, n561): current -45.8bp win 53 %,
  // this exit -8.3bp win 81 %. Stop 200bp, breakeven lock once the peak reached 40bp (close at +20bp), trail from 80bp.
  // Sizing still uses the cell's own stop, so the tighter stop only lowers the risk per bet.
  exit: Object.freeze({ stop_bps: 200, be_act: 40, be_bps: 20, trail_act: 80, trail_give: 8, trail_frac: 0.3 }),
});

// bt-8: the bet exit on top of the cell's own exit (never a wider stop, never a later trail)
export function betExit(pe, X = BET.exit) {
  return { ...pe, sl_bps: Math.min(pe.sl_bps, X.stop_bps), tp_bps: null, be_act: X.be_act, be_bps: X.be_bps,
    trail_act: pe.trail_act > 0 ? Math.min(pe.trail_act, X.trail_act) : X.trail_act,
    trail_give: pe.trail_give > 0 ? pe.trail_give : X.trail_give, trail_frac: pe.trail_frac > 0 ? pe.trail_frac : X.trail_frac, bet_exit: BET.version };
}

const r2 = (x) => Math.round(x * 100) / 100;
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
const tstat = (a) => {
  if (a.length < 2) return 0;
  const m = mean(a), sd = Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1));
  return sd > 0 ? (m / sd) * Math.sqrt(a.length) : 0;
};

// paper proof of each short cell in the bet regimes: trades = paper trade rows, deduped coin x hour
export const isShortCell = (c, B = BET) => B.short_cells.includes(c) || !!(B.short_pattern && B.short_pattern.test(c || ''));
export function shortProof(trades = [], B = BET) {
  const by = {}, seen = new Set();
  const rows = [...trades].sort((a, b) => Number(a?.ts_in) - Number(b?.ts_in));
  for (const t of rows) {
    if (!isShortCell(t?.cell, B) || !B.guard_kinds.includes(t.guard_kind)) continue;
    const ts = Number(t.ts_in), bps = Number(t.bps);
    if (!Number.isFinite(ts) || !Number.isFinite(bps)) continue;
    const k = `${t.cell}|${t.coin}|${Math.floor(ts / 3600)}`;
    if (seen.has(k)) continue;
    seen.add(k);
    (by[t.cell] ||= []).push(bps);
  }
  const out = {};
  const P = B.short_proof;
  for (const c of new Set([...B.short_cells, ...Object.keys(by)])) {
    const a = by[c] || [], m = mean(a), t = tstat(a);
    const rn = P.recent_n || 0, rec = rn ? a.slice(-rn) : a, rm = mean(rec);
    const recentOk = !rn || (rec.length >= rn && rm > (P.recent_min_bps ?? 0));
    out[c] = { n: a.length, mean_bps: r2(m), t: r2(t), recent_bps: r2(rm), ok: a.length >= P.min_n && m > P.min_mean_bps && t >= P.min_t && recentOk };
  }
  return out;
}

// bt-6: the long cells' proof on their last window_ms of paper in the bet regimes (one row per cell, coin, hour)
export function longProof(trades = [], now = Date.now(), B = BET) {
  const P = B.long_proof, by = {}, seen = new Set();
  const rows = [...trades].sort((a, b) => Number(a?.ts_in) - Number(b?.ts_in));
  for (const t of rows) {
    if (!B.cells.includes(t?.cell) || !B.guard_kinds.includes(t.guard_kind)) continue;
    const ts = Number(t.ts_in), bps = Number(t.bps);
    if (!Number.isFinite(ts) || !Number.isFinite(bps)) continue;
    const ms = ts < 1e12 ? ts * 1000 : ts;
    if (now - ms > P.window_ms || ms > now) continue;
    const k = `${t.cell}|${t.coin}|${Math.floor(ms / 3600e3)}`;
    if (seen.has(k)) continue;
    seen.add(k);
    (by[t.cell] ||= []).push(bps);
  }
  const out = {};
  for (const c of B.cells) {
    const a = by[c] || [], m = mean(a), rec = a.slice(-P.recent_n), rm = mean(rec);
    out[c] = { n: a.length, mean_bps: r2(m), t: r2(tstat(a)), recent_bps: r2(rm), win_pct: a.length ? Math.round(100 * a.filter((x) => x > 0).length / a.length) : 0,
      ok: a.length >= P.min_n && m > P.min_mean_bps && rec.length >= P.recent_n && rm > P.recent_min_bps, long: true };
  }
  return out;
}

// bt-7: proof per K cell (long and short) with its forward record. Stage 1 = short_proof rule on the trades closed
// before each entry; stage 2 = the trades entered while stage 1 held (forward). ok = stage 1 now and stage 2 passes.
export function gatedProof(trades = [], B = BET) {
  const P = B.short_proof, F = B.fwd_proof, rn = P.recent_n || 0, by = {}, seen = new Set();
  const sec = (x) => (x > 1e12 ? x / 1000 : x);
  const rows = [...trades].sort((a, b) => Number(a?.ts_in) - Number(b?.ts_in));
  for (const t of rows) {
    if (!B.bet_pattern.test(t?.cell || '') || !B.guard_kinds.includes(t.guard_kind)) continue;
    const ti = sec(Number(t.ts_in)), to = sec(Number(t.ts_out)), bps = Number(t.bps);
    if (!Number.isFinite(ti) || !Number.isFinite(to) || !Number.isFinite(bps)) continue;
    const k = `${t.cell}|${t.coin}|${Math.floor(ti / 3600)}`;
    if (seen.has(k)) continue;
    seen.add(k);
    (by[t.cell] ||= []).push({ ti, to, bps });
  }
  const out = {};
  for (const [c, a] of Object.entries(by)) {
    const outs = [...a].sort((x, y) => x.to - y.to);
    let j = 0, n = 0, s = 0, ss = 0;
    const rec = [];
    const add = (b) => { n++; s += b; ss += b * b; rec.push(b); if (rn && rec.length > rn) rec.shift(); };
    const ok1 = () => {
      if (n < P.min_n) return false;
      const m = s / n, v = n > 1 ? (ss - n * m * m) / (n - 1) : 0, t = v > 0 ? (m / Math.sqrt(v)) * Math.sqrt(n) : 0;
      return m > P.min_mean_bps && t >= P.min_t && (!rn || (rec.length >= rn && mean(rec) > (P.recent_min_bps ?? 0)));
    };
    const fwd = [];
    for (const x of a) {
      while (j < outs.length && outs[j].to <= x.ti) add(outs[j++].bps);
      if (ok1()) fwd.push(x.bps);
    }
    while (j < outs.length) add(outs[j++].bps);
    const all = a.map((x) => x.bps), now1 = ok1(), fm = mean(fwd);
    out[c] = { side: c.endsWith(' long') ? 'long' : 'short', n: all.length, mean_bps: r2(mean(all)), t: r2(tstat(all)), recent_bps: r2(mean(rec)),
      proof_ok: now1, fwd_n: fwd.length, fwd_mean_bps: r2(fm), fwd_win_pct: fwd.length ? Math.round(100 * fwd.filter((x) => x > 0).length / fwd.length) : 0,
      ok: now1 && fwd.length >= F.min_n && fm > F.min_mean_bps, long: c.endsWith(' long'), gated: true };
  }
  return out;
}

// bt-4: shorts before longs, then the larger |z|
export function betOrder(cands = []) {
  return [...cands].sort((a, b) => (a.tier === 'short' ? 0 : 1) - (b.tier === 'short' ? 0 : 1) || Math.abs(b.p.z) - Math.abs(a.p.z));
}
// bt-4: may this tier take a slot, given the open bet positions
export function tierRoom(tier, openBets = [], B = BET) {
  if (openBets.length >= B.max_open) return false;
  if (tier === 'long') return openBets.filter((o) => o.side === 1).length < (B.long_max_open ?? B.max_open);
  return true;
}

// which bet tier a paper signal is: 'long' | 'short' | null. proof = shortProof() result.
export function betTier(p, proof = {}, B = BET) {
  if (!p || !p.guard || !B.guard_kinds.includes(p.guard_kind)) return null;
  // bt-7: any K cell on its own side, only with a passing gated proof (long and short alike)
  const side = p.side === 1 ? 'long' : p.side === -1 ? 'short' : null;
  if (side && B.bet_pattern?.test(p.cell || '') && p.cell.endsWith(` ${side}`) && proof[p.cell]?.gated) return proof[p.cell].ok ? side : null;
  if (B.cells.includes(p.cell) && p.side === 1) return (!B.long_proof || proof[p.cell]?.ok) ? 'long' : null;
  if (isShortCell(p.cell, B) && p.side === -1 && proof[p.cell]?.ok) return 'short';
  return null;
}

// pot state from live ledger rows (dir_trades.jsonl) and the open bet positions of every book
export function betState(rows = [], books = [], now = Date.now(), B = BET) {
  let realized = 0, n = 0, wins = 0;
  for (const r of rows) {
    if (!r?.bet || r.mode === 'dry' || r.kind !== 'close' || !(r.at >= B.start_at)) continue;
    const net = closeNet(r).pnl_usd;
    if (!Number.isFinite(net)) continue;
    realized += net; n++; if (net > 0) wins++;
  }
  const open = books.flatMap((b) => Object.values(b?.open || {}).filter((o) => o?.bet));
  const pot = r2(B.budget_usd + realized);
  let why = null;
  if (!B.on) why = 'bet off';
  else if (now < B.start_at) why = 'bet not started';
  else if (now >= B.end_at) why = `bet window ended ${new Date(B.end_at).toISOString().slice(0, 10)}`;
  else if (pot <= B.kill_usd) why = `bet pot $${pot} <= kill $${B.kill_usd}`;
  return { version: B.version, on: B.on, budget_usd: B.budget_usd, realized_usd: r2(realized), pot_usd: pot, closes: n, wins,
    open_n: open.length, open: open.map((o) => ({ coin: o.coin, venue: o.venue, side: o.side, px: o.px, lev_pick: o.lev_pick ?? null })),
    room: !why && open.length < B.max_open, why, end_at: B.end_at };
}

// size for one bet entry: margin x lev, lev from the signal's stop distance. setLev = venue leverage setting (null unknown)
export function betSize(pot, sl_bps, tier, setLev = null, B = BET) {
  const margin = r2(Math.max(0, pot) / B.max_open);
  const cap = tier === 'short' ? B.short_lev_cap : B.lev_cap;
  const byStop = Number(sl_bps) > 0 ? Math.floor(B.stop_risk / (Number(sl_bps) / 1e4)) : 1;
  let lev = Math.max(1, Math.min(cap, byStop));
  if (Number(setLev) > 0) lev = Math.max(1, Math.min(lev, Math.floor(Number(setLev))));
  return { margin_usd: margin, lev, usd: r2(margin * lev), risk_usd: r2(margin * lev * (Number(sl_bps) || 0) / 1e4) };
}

// bt-3: 0 = the venue setting does not cut the size, 1 = cut but still >= min_lev (fallback), null = cut under min_lev (skip)
export function levRank(sl_bps, tier, setLev, B = BET) {
  const want = betSize(B.max_open, sl_bps, tier, null, B).lev;
  const got = betSize(B.max_open, sl_bps, tier, setLev, B).lev;
  if (got >= want) return 0;
  return got >= Math.min(want, B.min_lev) ? 1 : null;
}

// venues for this bet, cheapest round trip first: not skipped, equity covers the margin (10 % spare), quote fresh
export function betVenues(xs = [], margin, B = BET) {
  return xs.filter((x) => !B.venue_skip.includes(x.v) && Number(x.eq) >= margin * 1.1)
    .sort((a, b) => (Number(a.cost) || 99) - (Number(b.cost) || 99));
}

// day pnl of the bet on a KST day (realized closes + unrealized of open bets at marks), for the account guard offset
export function betDayUsd(rows = [], books = [], mids = {}, now = Date.now()) {
  const kst = (t) => new Date(t + 9 * 3600e3).toISOString().slice(0, 10), day = kst(now);
  let usd = 0;
  for (const r of rows) if (r?.bet && r.mode !== 'dry' && r.kind === 'close' && kst(r.at) === day) usd += closeNet(r).pnl_usd || 0;
  for (const b of books) for (const o of Object.values(b?.open || {})) {
    if (!o?.bet) continue;
    const m = Number(mids[`${o.venue}:${o.coin}`]);
    if (m > 0) usd += o.side * (m - o.px) * o.size;
  }
  return r2(usd);
}

// sv-1 (owner 2026-12-05 "숏 진행이 안 보여지는 것 같다"): report lines for the bet pot and why no short is live.
// A short cell joins only on its own paper proof in the bet regimes (short_proof); the line shows the closest cell
// against that bar, so a day with 0 shorts reads as "not proven yet", not as silence. Read only, changes no rule.
export function betLine(st = null, proof = {}, B = BET) {
  if (!st) return null;
  const sg = (x) => `${x < 0 ? '−' : '+'}$${Math.abs(x).toFixed(2)}`;
  const P = B.short_proof, nm = (c) => c.replace(/^scalp K /, '').replace(/ short$/, '');
  const pot = `베팅 포트 $${st.pot_usd} (${sg(st.realized_usd)}, ${st.closes}건 이긴 ${st.wins}) · 보유 ${st.open_n}/${B.max_open}${st.why ? ` · 멈춤: ${st.why}` : ''}`;
  const cells = Object.entries(proof || {}).filter(([c]) => isShortCell(c, B));
  const ok = cells.filter(([, v]) => v?.ok);
  let short;
  if (ok.length) short = `숏 실거래 가능 ${ok.length}칸 (${ok.map(([c]) => nm(c)).join(', ')}, 최대 ${B.short_lev_cap}배)`;
  else {
    const best = [...cells].sort((a, b) => (b[1]?.n ?? 0) - (a[1]?.n ?? 0))[0];
    short = best
      ? `숏 실거래 0: 증명 전 · 가장 가까운 ${nm(best[0])} ${best[1].n}/${P.min_n}건 평균 ${best[1].mean_bps}bp t ${best[1].t}/${P.min_t}`
      : '숏 실거래 0: 증명 계산 전';
  }
  const gp = Object.entries(proof || {}).filter(([, v]) => v?.gated);
  if (gp.length) {   // bt-7: one line for both sides against the forward bar
    const F = B.fwd_proof, okc = gp.filter(([, v]) => v.ok), nm7 = (c) => c.replace(/^scalp K /, '');
    if (okc.length) return [pot, `실거래 가능 ${okc.length}칸: ${okc.map(([c, v]) => `${nm7(c)} (전진 ${v.fwd_n}건 ${v.fwd_mean_bps}bp)`).join(', ')}`].join('\n');
    const near = gp.filter(([, v]) => v.fwd_n > 0).sort((a, b) => b[1].fwd_mean_bps - a[1].fwd_mean_bps)[0];
    return [pot, near ? `실거래 0: 전진 기록 통과 칸 없음 · 가장 나은 ${nm7(near[0])} 전진 ${near[1].fwd_n}/${F.min_n}건 평균 ${near[1].fwd_mean_bps}bp` : '실거래 0: 전진 기록 없음 (증명 통과 칸 대기)'].join('\n');
  }
  const lp = Object.entries(proof || {}).filter(([c, v]) => v?.long && B.cells.includes(c));
  const long = lp.map(([c, v]) => `롱 ${c.replace(/^scalp K /, '')}: ${v.ok ? '켜짐' : '꺼짐'} (하루 ${v.n}건 평균 ${v.mean_bps}bp, 이긴 ${v.win_pct}%)`).join('\n');
  return [pot, short, long].filter(Boolean).join('\n');
}

// bt-2 review (owner 2026-12-05 "3번마다 ... 또는 3시간마다 돌도록 개선"): runs when 3 bet closes landed since the last
// review or 3 h passed. Deterministic, reads the live bet closes only. prev = last review (null first time).
// Returns the next review state; changed = the pauses or lev_cap differ from prev (the only time it is worth a message).
export function betReview(rows = [], prev = null, now = Date.now(), B = BET) {
  const R = B.review;
  const closes = rows.filter((r) => r?.bet && r.mode !== 'dry' && r.kind === 'close' && r.at >= B.start_at)
    .sort((a, b) => a.at - b.at).map((r) => ({ cell: r.vid || r.cell || null, venue: r.venue, coin: r.coin, at: r.at, usd: closeNet(r).pnl_usd || 0 }));
  const due = !prev || closes.length - (prev.closes ?? 0) >= R.every_closes || now - (prev.at ?? 0) >= R.every_ms;
  if (!due) return { ...prev, due: false };
  const pot = r2(B.budget_usd + closes.reduce((s, c) => s + c.usd, 0));
  const tailLoss = (xs, k) => xs.length >= k && xs.slice(-k).every((c) => c.usd < 0);
  const until = now + R.every_ms, notes = [];
  const pause_cells = {}, pause_venues = {};
  const byCell = {}, byVenue = {};
  for (const c of closes) { (byCell[c.cell] ||= []).push(c); (byVenue[c.venue] ||= []).push(c); }
  for (const [cell, xs] of Object.entries(byCell)) {
    // a pause ends at the next review; a run of losses already paused once needs a new close before it pauses again
    const last = xs[xs.length - 1].at;
    if (tailLoss(xs, R.cell_loss_run) && !(prev?.pause_cells?.[cell] && last <= (prev.at ?? 0))) { pause_cells[cell] = until; notes.push(`칸 쉼 ${cell.replace(/^scalp /, '')}: 최근 ${R.cell_loss_run}건 손실`); }
  }
  for (const [v, xs] of Object.entries(byVenue)) {
    const tail = xs.slice(-R.venue_loss_run), lost = tail.reduce((s, c) => s + c.usd, 0);
    const last = xs[xs.length - 1].at;
    if (tailLoss(xs, R.venue_loss_run) && -lost > R.venue_loss_pot * B.budget_usd && !(prev?.pause_venues?.[v] && last <= (prev.at ?? 0))) {
      pause_venues[v] = until; notes.push(`거래소 쉼 ${v}: 최근 ${R.venue_loss_run}건 −$${Math.abs(r2(lost))}`);
    }
  }
  let lev_cap = B.lev_cap;
  for (const [f, cap] of R.lev_steps) if (pot < f * B.budget_usd) { lev_cap = Math.min(lev_cap, cap); break; }
  if (lev_cap < B.lev_cap) notes.push(`배율 상한 ${lev_cap}배 (포트 $${pot} < ${Math.round(R.lev_steps.find(([f]) => pot < f * B.budget_usd)[0] * 100)}%)`);
  const key = (o) => Object.keys(o).sort().join(',');
  const changed = !prev || key(pause_cells) !== key(prev.pause_cells || {}) || key(pause_venues) !== key(prev.pause_venues || {}) || lev_cap !== prev.lev_cap;
  const wins = closes.filter((c) => c.usd > 0).length;
  return { version: B.version, at: now, closes: closes.length, wins, pot_usd: pot, lev_cap, pause_cells, pause_venues, notes, changed, due: true };
}

// what the review leaves open right now
export function reviewAllows(rv, { cell, venue } = {}, now = Date.now()) {
  if (!rv) return true;
  if (cell && rv.pause_cells?.[cell] > now) return false;
  if (venue && rv.pause_venues?.[venue] > now) return false;
  return true;
}

export function reviewLine(rv) {
  if (!rv?.at) return null;
  const t = new Date(rv.at + 9 * 3600e3).toISOString().slice(11, 16);
  return `점검 ${t} KST · ${rv.closes}건 이긴 ${rv.wins} · 배율 상한 ${rv.lev_cap}배${rv.notes?.length ? ` · ${rv.notes.join(' · ')}` : ' · 바꾼 것 없음'}`;
}
