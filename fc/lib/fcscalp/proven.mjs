// pv-1 proven route (owner 2026-12-07 "A로 진행하고 금액을 적절하게 올려도 좋다 ... 너가 판단하고 데이터, 승리전략을
// 판단해서 포지션을 진입 ... 3번마다 포지션이 진입 또는 닫히면 자동으로 복기").
//
// Why: 12-05 the bet route went short on the owner's read of the trend and lost (-$29.87). This route has no side of its own.
// A key is cell x side (the E cells trade both sides, each side is judged apart), so long or short comes from the data.
//
// 1. Lock. Every relock_every_ms, keys whose last 7 days of paper pass the in-sample bar (n, mean > 0, t, mean without
//    the best 3 > 0) are locked with their own locked_at. In-sample numbers are kept for the record, never counted.
// 2. Forward judge. Only paper trades of that key entered after its locked_at, one per coin x entry hour.
//    pass = n >= 30, span >= 7 days, mean > 0, event t >= 2, daily mean t >= 2, mean without the best 3 > 0.
//    fail = n >= 30 and mean <= 0 -> retired. Otherwise collecting. A passed key stays live only while its last
//    recent_n forward events still average > 0 (turns itself off when the edge fades, back on when it returns).
// 3. Live. A paper signal of a live key goes to the cheapest venue that holds the money (no transfer). Pot = budget +
//    realized pv pnl (compounds). Size = risk_pct of the pot at the stop distance, clamped to [min_usd, max_usd], times
//    the review's size_mult. Stops: pot <= budget - kill_loss_usd, KST day loss >= day_loss_usd. At most max_side open
//    on one side, so one wrong market read cannot stack up.
// 4. Review. Every 3 pv events (open or close fills), a deterministic review reads the live pv fills and the paper
//    twin of each close, and changes only what the numbers support (notes say why):
//    - key with 2 live losses in a row -> paused review_pause_ms
//    - side whose last 6 live closes sum < 0 while the other side's sum >= 0 -> that side paused
//    - venue whose live closes trail their paper twins by > slip_bps on >= 3 closes -> venue paused
//    - size_mult: last 6 closes sum > 0 and >= 4 wins -> x1.25 (cap 2); sum < 0 -> x0.7 (floor 0.5)
//    - breakeven lock: >= 2 of the last 3 losers had peaked >= be_peak_bps -> be lock on (close at cost + be_margin)
//    It never raises the pot, the caps or the day stop above PV.
// Revert: PV.on false.
import { closeNet } from '../fcopp/direxec.mjs';

export const PV = Object.freeze({
  on: true,
  version: 'pv-1',
  approved_by_owner: '2026-12-07 A (전진 잠금 통과 칸만, 금액 상향 허용, 방향은 데이터, 3건마다 복기)',
  budget_usd: 200,
  start_at: Date.parse('2026-12-06T17:00:00Z'),   // owner 12-07 02:00 KST: enter now
  kill_loss_usd: 40,
  day_loss_usd: 12,
  max_open: 3,
  max_side: 2,
  risk_pct: 0.015,          // 1.5 % of the pot lost at the stop ($3 on $200)
  min_usd: 25,
  max_usd: 150,
  lev_cap: 5,
  venue_skip: Object.freeze(['hyperliquid']),
  relock_every_ms: 24 * 3600e3,
  insample: Object.freeze({ window_ms: 7 * 86400e3, min_n: 30, min_t: 1.0 }),
  fwd: Object.freeze({ min_n: 30, min_span_d: 7, min_t: 2, min_day_t: 2, recent_n: 10 }),
  // pv-1e (owner 2026-12-07 "재시작하고 실거래 진입해라 허락한다"): before any key passes, keys whose in sample t >= min_t
  // trade at the floor size, 1x, one open at a time. A key leaves the early tier once its forward record says no
  // (n >= stop_n and mean <= 0) and is retired on the normal fail. The forward proof still decides the full size.
  early: Object.freeze({ on: true, min_t: 2, usd: 25, lev: 1, max_open: 1, stop_n: 10, recent_ms: 24 * 3600e3, recent_n: 8 }),   // and the key's own last 24 h paper must be > 0 (12-07: E rev short went -57bp in a day)
  review: Object.freeze({ every_events: 3, key_loss_run: 2, side_n: 6, venue_n: 3, slip_bps: 25, pause_ms: 6 * 3600e3,
    up_wins: 4, up_x: 1.25, down_x: 0.7, mult_max: 2, mult_min: 0.5, be_losers: 3, be_hits: 2, be_peak_bps: 60, be_margin_bps: 5 }),
});

const r1 = (x) => Math.round(x * 10) / 10;
const r2 = (x) => Math.round(x * 100) / 100;
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
const tstat = (a) => {
  if (a.length < 2) return 0;
  const m = mean(a), sd = Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1));
  return sd > 0 ? (m / sd) * Math.sqrt(a.length) : 0;
};
const sec = (x) => (Number(x) > 1e12 ? Number(x) / 1000 : Number(x));
export const pvKey = (cell, side) => `${cell}|${Number(side) === 1 ? 1 : -1}`;
export const sideName = (s) => (Number(s) === 1 ? 'long' : 'short');

// one event per key x coin x entry hour, sorted by entry
export function pvEvents(trades = [], { from_s = 0, to_s = Infinity } = {}) {
  const by = new Map(), seen = new Set();
  const rows = [...trades].filter((t) => t && t.cell && (t.side === 1 || t.side === -1)).sort((a, b) => sec(a.ts_in) - sec(b.ts_in));
  for (const t of rows) {
    const ts = sec(t.ts_in), bps = Number(t.bps);
    if (!Number.isFinite(ts) || !Number.isFinite(bps) || ts < from_s || ts >= to_s) continue;
    const key = pvKey(t.cell, t.side), k = `${key}|${t.coin}|${Math.floor(ts / 3600)}`;
    if (seen.has(k)) continue;
    seen.add(k);
    if (!by.has(key)) by.set(key, []);
    by.get(key).push({ ts_in: ts, coin: t.coin, bps });
  }
  return by;
}

export function pvJudge(ev = [], F = PV.fwd) {
  const b = ev.map((e) => e.bps), n = b.length, m = mean(b), t = tstat(b);
  const exTop = n > 3 ? mean([...b].sort((x, y) => x - y).slice(0, n - 3)) : null;
  const span_d = n ? (ev[n - 1].ts_in - ev[0].ts_in) / 86400 : 0;
  const days = new Map();
  for (const e of ev) { const d = Math.floor(e.ts_in / 86400); if (!days.has(d)) days.set(d, []); days.get(d).push(e.bps); }
  const dm = [...days.values()].map(mean), day_t = dm.length > 2 ? tstat(dm) : 0;
  const rec = b.slice(-F.recent_n), recent_bps = mean(rec);
  const checks = { n: n >= F.min_n, span: span_d >= F.min_span_d, mean: m > 0, t: t >= F.min_t, day_t: day_t >= F.min_day_t, ex_top3: exTop != null && exTop > 0 };
  let verdict = 'collecting';
  if (Object.values(checks).every(Boolean)) verdict = 'pass';
  else if (n >= F.min_n && m <= 0) verdict = 'fail';
  return { n, mean_bps: r1(m), t: r2(t), day_t: r2(day_t), days: dm.length, days_pos: dm.filter((x) => x > 0).length, span_d: r1(span_d),
    ex_top3_bps: exTop == null ? null : r1(exTop), recent_bps: r1(recent_bps), win_pct: n ? Math.round(100 * b.filter((x) => x > 0).length / n) : 0,
    checks, missing: Object.entries(checks).filter(([, ok]) => !ok).map(([k]) => k), verdict,
    live: verdict === 'pass' && rec.length >= F.recent_n && recent_bps > 0 };
}

// new keys from the last insample.window_ms of paper (in sample, recorded but never counted forward)
export function pvCandidates(trades = [], now = Date.now(), I = PV.insample) {
  const nowS = now / 1000, by = pvEvents(trades, { from_s: nowS - I.window_ms / 1000, to_s: nowS });
  const out = [];
  for (const [key, ev] of by) {
    const b = ev.map((e) => e.bps), n = b.length;
    if (n < I.min_n) continue;
    const m = mean(b), t = tstat(b), exTop = mean([...b].sort((x, y) => x - y).slice(0, n - 3));
    if (m > 0 && t >= I.min_t && exTop > 0) out.push({ key, n, mean_bps: r1(m), t: r2(t), ex_top3_bps: r1(exTop) });
  }
  return out.sort((a, b) => b.t - a.t);
}

// lock = { version, keys: { key: { locked_at, insample, retired_at? } }, relock_at }. Adds new candidates, retires fails.
export function pvRelock(lock, trades = [], now = Date.now(), P = PV) {
  const L = { version: P.version, keys: { ...(lock?.keys || {}) }, relock_at: lock?.relock_at ?? 0 };
  const added = [];
  if (now - L.relock_at >= P.relock_every_ms) {
    for (const c of pvCandidates(trades, now, P.insample)) {
      if (L.keys[c.key]) continue;
      L.keys[c.key] = { locked_at: now, insample: { n: c.n, mean_bps: c.mean_bps, t: c.t, ex_top3_bps: c.ex_top3_bps } };
      added.push(c.key);
    }
    L.relock_at = now;
  }
  return { lock: L, added };
}

// forward verdict of every locked key (retired keys stay retired)
export function pvProof(lock, trades = [], now = Date.now(), P = PV) {
  const keys = Object.entries(lock?.keys || {});
  if (!keys.length) return {};
  const minFrom = Math.min(...keys.map(([, k]) => k.locked_at)) / 1000;
  const by = pvEvents(trades, { from_s: minFrom });
  const E = P.early;
  const rec = E?.on ? pvEvents(trades, { from_s: (now - E.recent_ms) / 1000 }) : new Map();
  const out = {};
  for (const [key, k] of keys) {
    const ev = (by.get(key) || []).filter((e) => e.ts_in >= k.locked_at / 1000);
    const j = pvJudge(ev, P.fwd);
    if (k.retired_at) { out[key] = { ...j, verdict: 'retired', live: false, locked_at: k.locked_at }; continue; }
    const r = rec.get(key) || [];
    const recent_n = r.length, recent_bps = recent_n ? Math.round(r.reduce((a, e) => a + e.bps, 0) / recent_n * 10) / 10 : null;
    const base = !!E?.on && !j.live && j.verdict === 'collecting' && (k.insample?.t ?? 0) >= E.min_t && (j.n < E.stop_n || j.mean_bps > 0);
    const early = base && recent_n >= E.recent_n && recent_bps > 0;
    out[key] = { ...j, early, early_wait: base && !early, early_recent: { n: recent_n, bps: recent_bps }, locked_at: k.locked_at };
  }
  return out;
}
export function pvRetire(lock, proof, now = Date.now()) {
  const keys = { ...(lock?.keys || {}) }, retired = [];
  for (const [key, v] of Object.entries(proof || {})) if (v.verdict === 'fail' && keys[key] && !keys[key].retired_at) { keys[key] = { ...keys[key], retired_at: now }; retired.push(key); }
  return { lock: { ...lock, keys }, retired };
}

const kstDay = (t) => new Date(t + 9 * 3600e3).toISOString().slice(0, 10);
// pot from live ledger rows (dir_trades.jsonl) and the open pv positions of every book
export function pvState(rows = [], books = [], now = Date.now(), P = PV) {
  let realized = 0, n = 0, wins = 0, day = 0;
  const today = kstDay(now);
  for (const r of rows) {
    if (!r?.pv || r.mode === 'dry' || r.kind !== 'close' || !(r.at >= P.start_at)) continue;
    const net = closeNet(r).pnl_usd;
    if (!Number.isFinite(net)) continue;
    realized += net; n++; if (net > 0) wins++;
    if (kstDay(r.at) === today) day += net;
  }
  const open = books.flatMap((b) => Object.values(b?.open || {}).filter((o) => o?.pv));
  const pot = r2(P.budget_usd + realized);
  let why = null;
  if (!P.on) why = 'pv off';
  else if (now < P.start_at) why = 'pv not started';
  else if (pot <= P.budget_usd - P.kill_loss_usd) why = `pv pot $${pot} <= kill $${P.budget_usd - P.kill_loss_usd}`;
  else if (day <= -P.day_loss_usd) why = `pv day loss $${r2(day)} <= -$${P.day_loss_usd}`;
  return { version: P.version, on: P.on, budget_usd: P.budget_usd, realized_usd: r2(realized), day_usd: r2(day), pot_usd: pot, closes: n, wins,
    open_n: open.length, open_long: open.filter((o) => o.side === 1).length, open_short: open.filter((o) => o.side === -1).length,
    open: open.map((o) => ({ coin: o.coin, venue: o.venue, side: o.side, px: o.px, vid: o.vid ?? null })), room: !why && open.length < P.max_open, why };
}

export function sideRoom(st, side, P = PV) {
  if (!st || st.open_n >= P.max_open) return false;
  return (side === 1 ? st.open_long : st.open_short) < P.max_side;
}

// notional for one entry: risk_pct of the pot at the stop, clamped, times the review multiplier; lev = notional / margin
export function pvSize(pot, sl_bps, mult = 1, setLev = null, P = PV) {
  const stop = Number(sl_bps) > 0 ? Number(sl_bps) / 1e4 : 0.03;
  let usd = Math.max(P.min_usd, Math.min(P.max_usd, (Math.max(0, pot) * P.risk_pct) / stop)) * Math.max(P.review.mult_min, Math.min(P.review.mult_max, mult || 1));
  usd = Math.min(usd, P.max_usd);
  const margin = r2(Math.max(0, pot) / P.max_open);
  let lev = Math.max(1, Math.min(P.lev_cap, Math.ceil(usd / Math.max(1, margin))));
  if (Number(setLev) > 0) lev = Math.max(1, Math.min(lev, Math.floor(Number(setLev))));
  usd = Math.min(usd, margin * lev);
  return { usd: r2(usd), margin_usd: r2(usd / lev), lev, risk_usd: r2(usd * stop) };
}

export function pvVenues(xs = [], margin, P = PV) {
  return xs.filter((x) => !P.venue_skip.includes(x.v) && Number(x.eq) >= margin * 1.1)
    .sort((a, b) => (Number(a.cost) || 99) - (Number(b.cost) || 99));
}

// paper twin bps of a live close: same cell, side, coin, paper entry within 15 min of the live open
export function twinBps(close, trades = []) {
  const at = sec(close.lab_ts ?? close.at);
  let best = null;
  for (const t of trades) {
    if (t.cell !== close.vid || t.coin !== close.coin || t.side !== close.side) continue;
    const d = Math.abs(sec(t.ts_in) - at);
    if (d <= 900 && (!best || d < best.d)) best = { d, bps: Number(t.bps) };
  }
  return best ? best.bps : null;
}

// review: due every PV.review.every_events pv fills (opens and closes). prev = last review state or null.
export function pvReview(rows = [], prev = null, trades = [], now = Date.now(), P = PV) {
  const R = P.review;
  const fills = rows.filter((r) => r?.pv && r.mode !== 'dry' && (r.kind === 'open' || r.kind === 'close') && r.at >= P.start_at).sort((a, b) => a.at - b.at);
  const events = fills.length;
  if (prev && events - (prev.events ?? 0) < R.every_events) return { ...prev, due: false };
  if (!prev && events < R.every_events) return { version: P.version, at: 0, events: prev?.events ?? 0, due: false, size_mult: 1, be: null, pause_keys: {}, pause_sides: {}, pause_venues: {}, notes: [] };
  const closes = fills.filter((r) => r.kind === 'close').map((r) => {
    const net = closeNet(r);
    return { key: pvKey(r.vid, r.side), side: r.side, venue: r.venue, coin: r.coin, at: r.at, usd: net.pnl_usd || 0, bps: Number(net.net_bps ?? r.net_bps ?? r.bps) || 0, peak: Number(r.peak_bps) || 0, twin: twinBps(r, trades) };
  });
  const until = now + R.pause_ms, notes = [];
  const keep = (o) => Object.fromEntries(Object.entries(o || {}).filter(([, t]) => t > now));
  const pause_keys = keep(prev?.pause_keys), pause_sides = keep(prev?.pause_sides), pause_venues = keep(prev?.pause_venues);
  const after = (xs) => xs.filter((c) => c.at > (prev?.at ?? 0));   // only closes the last review has not acted on
  const group = (f) => { const o = {}; for (const c of closes) (o[f(c)] ||= []).push(c); return o; };
  for (const [key, xs] of Object.entries(group((c) => c.key))) {
    const tail = xs.slice(-R.key_loss_run);
    if (tail.length >= R.key_loss_run && tail.every((c) => c.usd < 0) && after(tail).length) { pause_keys[key] = until; notes.push(`칸 쉼 ${key.replace(/^scalp /, '').replace(/\|1$/, ' 롱').replace(/\|-1$/, ' 숏')}: 연속 ${R.key_loss_run}번 손실`); }
  }
  const sideSum = (s) => closes.filter((c) => c.side === s).slice(-R.side_n);
  const L = sideSum(1), S = sideSum(-1), sum = (xs) => xs.reduce((s, c) => s + c.usd, 0);
  if (S.length >= 3 && sum(S) < 0 && sum(L) >= 0 && after(S).length) { pause_sides[-1] = until; notes.push(`숏 쉼: 최근 숏 ${S.length}건 ${sum(S) < 0 ? '−' : '+'}$${Math.abs(r2(sum(S)))} vs 롱 +$${r2(sum(L))}`); }
  if (L.length >= 3 && sum(L) < 0 && sum(S) >= 0 && after(L).length) { pause_sides[1] = until; notes.push(`롱 쉼: 최근 롱 ${L.length}건 −$${Math.abs(r2(sum(L)))} vs 숏 +$${r2(sum(S))}`); }
  for (const [v, xs] of Object.entries(group((c) => c.venue))) {
    const tw = xs.filter((c) => c.twin != null).slice(-R.venue_n);
    if (tw.length < R.venue_n || !after(tw).length) continue;
    const gap = mean(tw.map((c) => c.bps - c.twin));
    if (gap < -R.slip_bps) { pause_venues[v] = until; notes.push(`거래소 쉼 ${v}: 실거래가 페이퍼보다 평균 ${r1(gap)}bp (체결 비용)`); }
  }
  let size_mult = prev?.size_mult ?? 1;
  const last = closes.slice(-R.side_n), ls = sum(last), lw = last.filter((c) => c.usd > 0).length;
  if (last.length >= 3 && after(last).length) {
    if (ls > 0 && lw >= Math.min(R.up_wins, last.length)) { const nm = Math.min(R.mult_max, r2(size_mult * R.up_x)); if (nm !== size_mult) notes.push(`크기 ×${nm} (최근 ${last.length}건 +$${r2(ls)}, 이긴 ${lw})`); size_mult = nm; }
    else if (ls < 0) { const nm = Math.max(R.mult_min, r2(size_mult * R.down_x)); if (nm !== size_mult) notes.push(`크기 ×${nm} (최근 ${last.length}건 −$${Math.abs(r2(ls))})`); size_mult = nm; }
  }
  let be = prev?.be ?? null;
  const losers = closes.filter((c) => c.usd < 0).slice(-R.be_losers), hits = losers.filter((c) => c.peak >= R.be_peak_bps).length;
  if (!be && losers.length >= R.be_hits && hits >= R.be_hits) { be = { act: R.be_peak_bps, margin: R.be_margin_bps }; notes.push(`본전 잠금 켬: 손실 ${losers.length}건 중 ${hits}건이 +${R.be_peak_bps}bp 이상 갔다가 짐`); }
  const key = (o) => Object.keys(o).sort().join(',');
  const changed = !prev || key(pause_keys) !== key(prev.pause_keys || {}) || key(pause_sides) !== key(prev.pause_sides || {}) || key(pause_venues) !== key(prev.pause_venues || {}) || size_mult !== prev.size_mult || !!be !== !!prev.be;
  return { version: P.version, at: now, events, closes: closes.length, wins: closes.filter((c) => c.usd > 0).length, pnl_usd: r2(sum(closes)),
    size_mult, be, pause_keys, pause_sides, pause_venues, notes, changed, due: true };
}

export function pvAllows(rv, { key, side, venue } = {}, now = Date.now()) {
  if (!rv) return true;
  if (key && rv.pause_keys?.[key] > now) return false;
  if (side && rv.pause_sides?.[side] > now) return false;
  if (venue && rv.pause_venues?.[venue] > now) return false;
  return true;
}

// the pv exit: the cell's own exit, plus the review's breakeven lock when it is on
export function pvExit(pe, rv = null, cost = 0) {
  if (!rv?.be) return { ...pe, pv_exit: PV.version };
  return { ...pe, be_act: pe.be_act > 0 ? Math.min(pe.be_act, rv.be.act) : rv.be.act, be_bps: Math.ceil((cost > 0 ? cost : 0) + rv.be.margin), pv_exit: PV.version };
}

const nm = (key) => key.replace(/^scalp /, '').replace(/\|1$/, ' 롱').replace(/\|-1$/, ' 숏');
export function pvLine(st, proof = {}, rv = null) {
  if (!st) return null;
  const sg = (x) => `${x < 0 ? '−' : '+'}$${Math.abs(x).toFixed(2)}`;
  const head = `증명 경로 ${PV.version} 포트 $${st.pot_usd} (${sg(st.realized_usd)}, ${st.closes}건 이긴 ${st.wins}) · 보유 롱 ${st.open_long} 숏 ${st.open_short}${st.why ? ` · 멈춤: ${st.why}` : ''}`;
  const all = Object.entries(proof || {}).filter(([, v]) => v.verdict !== 'retired');
  const live = all.filter(([, v]) => v.live);
  let body;
  const early = all.filter(([, v]) => v.early && !v.live);
  const wait = all.filter(([, v]) => v.early_wait);
  const eb = (early.length ? ` · 조기 단계 ${early.map(([k]) => nm(k)).join(', ')} ($${PV.early.usd} 1배 1개)` : '')
    + (wait.length ? ` · 조기 대기 ${wait.map(([k, v]) => `${nm(k)} (24시간 ${v.early_recent.n}건 ${v.early_recent.bps ?? 0}bp)`).join(', ')}` : '');
  if (live.length) body = `실거래 칸 ${live.length}: ${live.map(([k, v]) => `${nm(k)} (전진 ${v.n}건 ${v.mean_bps}bp)`).join(', ')}`;
  else {
    const near = [...all].sort((a, b) => (b[1].n - a[1].n) || (b[1].mean_bps - a[1].mean_bps)).filter(([, v]) => v.mean_bps > 0)[0];
    body = near ? `실거래 0: 통과 칸 없음 · 가장 가까운 ${nm(near[0])} ${near[1].n}/${PV.fwd.min_n}건 ${near[1].mean_bps}bp ${near[1].span_d}/${PV.fwd.min_span_d}일 일 t ${near[1].day_t}` : `실거래 0: 잠금 ${all.length}칸 전진 기록 쌓는 중`;
  }
  const rl = rv?.at ? `복기 ${new Date(rv.at + 9 * 3600e3).toISOString().slice(5, 16).replace('T', ' ')} · 크기 ×${rv.size_mult}${rv.be ? ' · 본전 잠금' : ''}${rv.notes?.length ? ` · ${rv.notes.join(' · ')}` : ' · 바꾼 것 없음'}` : null;
  return [head, body + eb, rl].filter(Boolean).join('\n');
}
