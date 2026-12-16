// Continuous discovery (owner 2026-11-18 "계속해서 기회를 찾을수있도록"). Runs once a day after the replay is rolled
// forward to the latest hour, so the history grows by 24 hours every day and new buckets can surface.
//
// What it does, all pure (input = closed paper trades, output = rows + state transitions):
//   1. Splits every replay trade into finer buckets than the EV gate: type x tier x signal band, crossed with up to
//      two of venue, side and UTC session. Outcome fields (exit reason, hold) are never used to bucket.
//   2. Discovery half: the older 2/3 of replay time. A bucket passes only with n >= 30, a one sided t on the mean
//      excess (pnl minus capital opportunity cost) above the Bonferroni bar for the number of buckets tested, and a
//      positive mean after removing its single best coin (one coin can not carry it).
//   3. Confirmation: the newer 1/3 of replay time, untouched by step 2. n >= 15 and bootstrap P(excess > 0) >= 0.9.
//   4. A bucket that passes both is "found" and its forward record starts at that moment: only forward paper trades
//      entered after found_at count. 30 forward trades with P >= 0.8 makes it a "candidate" (still owner approval before
//      any real order). 30 forward trades with P < 0.5, or failing the replay test on a later day, retires it.
// Every bar is fixed here and never tuned on outcomes. Changing one is a new DISCOVER.version.
import { evStats, hurdleBps, tierOf, bandOf } from './ev.mjs';
import { evidence } from '../fcgrid/weight.mjs';

export const DISCOVER = Object.freeze({
  version: 'disc-1',
  dims: ['venue', 'side', 'session'],
  max_dims: 2,
  disc_frac: 2 / 3,          // older share of replay time used to search
  disc_min_n: 30, alpha: 0.05,
  conf_min_n: 15, conf_min_p: 0.9,
  fwd_min_n: 30, fwd_go_p: 0.8, fwd_fail_p: 0.5,
  clean_only: true,          // flagged trades can not be executed for real, so they are never searched
  // candidate pool (owner 2026-11-20 "그 후보들은 계속해서 누적하도록"): buckets that do not pass yet but lean positive are kept
  // across days instead of being forgotten. pool_min_t / stale_days are agent proposed (2026-11-20), not tuned on outcomes.
  pool_min_t: 1, pool_stale_days: 7,
});

const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);

// features from the opportunity key and the entry time only
export function features(t) {
  const parts = String(t.key || '').split(':');
  const venue = parts[1] ?? null;
  const side = parts[2] ?? (typeof t.side === 'string' ? t.side : null);
  const h = new Date(t.entry_T ?? t.signal_T ?? 0).getUTCHours();
  const session = h < 8 ? 'asia' : h < 16 ? 'europe' : 'us';
  return { venue, side, session };
}

function subsets(arr, k) {
  const out = [[]];
  for (const x of arr) for (const s of out.slice()) if (s.length < k) out.push([...s, x]);
  return out;
}
const SUBS = subsets(DISCOVER.dims, DISCOVER.max_dims);

// every bucket key a trade belongs to: "type|tier|band" plus "|dim=value" parts in fixed dim order
export function bucketsOf(t) {
  const tier = t.tier ?? tierOf(t.flags), band = bandOf(t.edge_bps);
  const f = features(t);
  const base = `${t.type}|${tier}|${band}`;
  const keys = [];
  for (const s of SUBS) {
    if (s.some((d) => f[d] == null)) continue;
    keys.push(s.length ? `${base}|${s.map((d) => `${d}=${f[d]}`).join('|')}` : base);
  }
  return keys;
}

const excess = (t) => t.pnl_bps - hurdleBps(t.type, t.held_h ?? 1);

// one sided t of the mean excess
function tStat(xs) {
  const n = xs.length;
  if (n < 2) return null;
  const m = xs.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (n - 1));
  return sd > 0 ? m / (sd / Math.sqrt(n)) : (m > 0 ? Infinity : 0);
}
// inverse standard normal (Acklam), enough for a Bonferroni bar
export function zOf(p) {
  const a = [-39.6968302866538, 220.946098424521, -275.928510446969, 138.357751867269, -30.6647980661472, 2.50662827745924];
  const b = [-54.4760987982241, 161.585836858041, -155.698979859887, 66.8013118877197, -13.2806815528857];
  const c = [-0.00778489400243029, -0.322396458041136, -2.40075827716184, -2.54973253934373, 4.37466414146497, 2.93816398269878];
  const d = [0.00778469570904146, 0.32246712907004, 2.445134137143, 3.75440866190742];
  const lo = 0.02425;
  if (p < lo) { const q = Math.sqrt(-2 * Math.log(p)); return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  if (p > 1 - lo) return -zOf(1 - p);
  const q = p - 0.5, r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

// mean excess after dropping the coin with the largest total excess
function withoutBestCoin(trades) {
  const by = new Map();
  for (const t of trades) by.set(t.c, (by.get(t.c) || 0) + excess(t));
  if (by.size < 2) return { coins: by.size, mean: null, top: [...by.keys()][0] ?? null };
  const top = [...by.entries()].sort((a, b) => b[1] - a[1])[0][0];
  const rest = trades.filter((t) => t.c !== top).map(excess);
  return { coins: by.size, top, mean: r2(rest.reduce((a, b) => a + b, 0) / rest.length) };
}

const groupBy = (trades) => { const m = new Map(); for (const t of trades) for (const k of bucketsOf(t)) (m.get(k) || m.set(k, []).get(k)).push(t); return m; };

// Search the replay book. Returns every tested bucket with its discovery and confirmation numbers.
export function search(replayTrades) {
  const R = replayTrades.filter((t) => Number.isFinite(t.pnl_bps) && Number.isFinite(t.entry_T) && (!DISCOVER.clean_only || (t.tier ?? tierOf(t.flags)) === 'clean'));
  if (!R.length) return { split_T: null, tested: 0, z_bar: null, rows: [] };
  const ts = R.map((t) => t.entry_T).sort((a, b) => a - b);
  const split_T = ts[0] + (ts.at(-1) - ts[0]) * DISCOVER.disc_frac;
  const D = groupBy(R.filter((t) => t.entry_T < split_T)), C = groupBy(R.filter((t) => t.entry_T >= split_T));
  const tested = [...D.entries()].filter(([, v]) => v.length >= DISCOVER.disc_min_n);
  const z_bar = tested.length ? zOf(1 - DISCOVER.alpha / tested.length) : null;
  const rows = tested.map(([key, dt]) => {
    const xs = dt.map(excess), t = tStat(xs), loo = withoutBestCoin(dt);
    const conf = evStats(C.get(key) || []);
    const why = [];
    if (!(t >= z_bar)) why.push('disc_t_below_bar');
    if (!(loo.mean > 0)) why.push('one_coin_carries');
    if (!(conf.n >= DISCOVER.conf_min_n)) why.push('conf_thin');
    else if (!(conf.p_beats_hurdle >= DISCOVER.conf_min_p)) why.push('conf_failed');
    return { key, disc: { n: dt.length, excess_bps: r2(xs.reduce((a, b) => a + b, 0) / xs.length), t: r2(t), coins: loo.coins, top_coin: loo.top, excess_wo_top_bps: loo.mean }, conf, pass: !why.length, why };
  });
  rows.sort((a, b) => (b.pass - a.pass) || (b.disc.t ?? -1e9) - (a.disc.t ?? -1e9));
  return { split_T: new Date(split_T).toISOString(), tested: tested.length, z_bar: r2(z_bar), rows };
}

// Advance the persistent state with today's search and the forward book. Pure: returns { state, events }.
export function advance(prev, found, forwardTrades, now = Date.now()) {
  const state = { version: DISCOVER.version, items: { ...(prev?.items || {}) } };
  const events = [];
  const ev = (kind, it, extra = {}) => events.push({ at: new Date(now).toISOString(), kind, key: it.key, ...extra });
  const passing = new Map(found.rows.filter((r) => r.pass).map((r) => [r.key, r]));
  for (const [key, r] of passing) {
    const old = state.items[key];
    if (!old || old.status === 'retired') {
      state.items[key] = { key, status: 'found', found_at: now, disc: r.disc, conf: r.conf, forward: { n: 0 }, history: [...(old?.history || []), { at: now, status: 'found' }] };
      ev('found', state.items[key], { disc: r.disc, conf: r.conf });
    } else { old.disc = r.disc; old.conf = r.conf; old.replay_ok = true; }
  }
  const F = groupBy(forwardTrades.filter((t) => Number.isFinite(t.pnl_bps) && Number.isFinite(t.entry_T)));
  for (const it of Object.values(state.items)) {
    if (it.status === 'retired') continue;
    const fw = evStats((F.get(it.key) || []).filter((t) => t.entry_T >= it.found_at));
    it.forward = fw;
    const set = (status, why) => { it.status = status; it.why = why; it.history = [...(it.history || []), { at: now, status, why }]; ev(status, it, { forward: fw, why }); };
    if (!passing.has(it.key)) { set('retired', 'replay_no_longer_passes'); continue; }
    if (fw.n >= DISCOVER.fwd_min_n) {
      if (fw.p_beats_hurdle >= DISCOVER.fwd_go_p && it.status !== 'candidate') set('candidate', 'forward_confirms');
      else if (fw.p_beats_hurdle < DISCOVER.fwd_fail_p) set('retired', 'forward_fails');
    }
  }
  state.pool = pool(prev?.pool, found, F, now);
  return { state, events };
}

// Near misses accumulate: positive mean excess and t >= pool_min_t in the discovery half, not passing yet. Each keeps when it
// was first and last seen, how many daily runs saw it, the current run of consecutive days, the latest numbers and an
// evidence weight from the forward book (lib/fcgrid/weight.mjs, recency weighted, shrunk). Nothing is deleted: a bucket not
// seen for pool_stale_days becomes 'stale' and comes back to 'watch' when seen again. A pool entry never orders anything;
// it only says where to look and how much the live record already supports it.
export function pool(prevPool, found, F, now = Date.now()) {
  const out = {};
  for (const [k, v] of Object.entries(prevPool || {})) out[k] = { ...v };
  const DAY = 86_400_000;
  const seen = new Set();
  for (const r of found.rows || []) {
    if (r.pass || !(r.disc?.excess_bps > 0) || !(r.disc?.t >= DISCOVER.pool_min_t)) continue;
    seen.add(r.key);
    const o = out[r.key];
    const consecutive = o && now - o.last_at <= 1.5 * DAY;
    out[r.key] = { key: r.key, first_at: o?.first_at ?? now, last_at: now, seen: (o?.seen ?? 0) + 1, streak: consecutive ? (o.streak ?? 1) + 1 : 1,
      disc: r.disc, conf: r.conf ? { n: r.conf.n, excess_bps: r.conf.excess_bps, p_beats_hurdle: r.conf.p_beats_hurdle } : null, why: r.why, status: 'watch' };
  }
  for (const it of Object.values(out)) {
    if (!seen.has(it.key)) { it.streak = 0; if (now - it.last_at > DISCOVER.pool_stale_days * DAY) it.status = 'stale'; }
    const fw = ((F && F.get(it.key)) || []).filter((t) => t.entry_T >= it.first_at);
    const e = evidence(fw.map((t) => ({ bps: excess(t), T: t.exit_T ?? t.entry_T })), { now });
    it.forward = { n: e.n, n_eff: e.n_eff, mean_bps: e.mean_bps, shrunk_bps: e.shrunk_bps, p: e.p, weight: e.weight, stage: e.stage, why: e.why };
  }
  return out;
}

// pool rows ranked for a screen: live weight first, then how often it showed up, then discovery t
export function poolRank(p) {
  return Object.values(p || {}).sort((a, b) => (a.status === 'stale') - (b.status === 'stale') || (b.forward?.weight ?? 0) - (a.forward?.weight ?? 0)
    || (b.seen ?? 0) - (a.seen ?? 0) || (b.disc?.t ?? 0) - (a.disc?.t ?? 0));
}

export const DISCOVER_REASON = {
  disc_t_below_bar: { ko: '탐색 구간 t 값이 다중 검정 기준 미달', en: 'discovery t below the multiple testing bar' },
  one_coin_carries: { ko: '가장 많이 번 코인 하나를 빼면 평균이 0 이하', en: 'mean is not positive without its best coin' },
  conf_thin: { ko: `확인 구간 거래 ${DISCOVER.conf_min_n}건 미만`, en: `fewer than ${DISCOVER.conf_min_n} confirmation trades` },
  conf_failed: { ko: `확인 구간 양수 확률 ${DISCOVER.conf_min_p * 100}% 미만`, en: `confirmation P below ${DISCOVER.conf_min_p * 100}%` },
  replay_no_longer_passes: { ko: '늘어난 과거 자료에서 더는 통과 못 함', en: 'no longer passes on the longer history' },
  forward_fails: { ko: `실시간 페이퍼 ${DISCOVER.fwd_min_n}건 이상에서 양수 확률 ${DISCOVER.fwd_fail_p * 100}% 미만`, en: 'forward record fails' },
  forward_confirms: { ko: '실시간 페이퍼가 확인함 (실주문은 운영자 승인 뒤)', en: 'forward record confirms (real orders still need owner)' },
};

// one Telegram line per event, Korean, no emojis
export function eventText(e) {
  const fw = e.forward?.n ? ` 실시간 ${e.forward.n}건 기대값 ${e.forward.excess_bps}bp P ${e.forward.p_beats_hurdle}` : '';
  if (e.kind === 'found') return `새 기회 묶음 발견 ${e.key}: 탐색 ${e.disc.n}건 ${e.disc.excess_bps}bp t ${e.disc.t}, 확인 ${e.conf.n}건 ${e.conf.excess_bps}bp P ${e.conf.p_beats_hurdle}. 지금부터 실시간 페이퍼로 추적`;
  if (e.kind === 'candidate') return `실주문 후보 승격 ${e.key}:${fw}. 실주문은 승인 전까지 안 함`;
  if (e.kind === 'retired') return `기회 묶음 탈락 ${e.key}: ${DISCOVER_REASON[e.why]?.ko || e.why}.${fw}`;
  return `${e.kind} ${e.key}`;
}
