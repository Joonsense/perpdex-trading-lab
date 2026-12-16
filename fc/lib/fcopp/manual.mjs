// Manual trade alerts for pairs with a leg that has no order API (Variational), man-1 (owner 2026-11-20 "좋은 신호면 자주 진입").
// The live paper book (paper_live.json) fills every live gap one hour after detection at that hour's touch prices, so a hand
// entry made within the hour is no slower than what the record already assumes.
// Why per direction: on 2026-11-19..20 the manual pairs closed 159 paper trades at +9.9bp mean, but the two directions differ:
// long Variational (Variational priced below the other venue) 77 trades +21.6bp, 74% wins, 17 entry hours 82% positive;
// short Variational 82 trades -1.1bp. One pooled gate sent both, so half the alerts carried no edge.
// Each direction now needs its own record: at least min_n closed trades, a positive mean, and a positive mean over the
// last recent_n (so a direction whose edge fades turns itself off).
// Exits: an alerted pair is watched until the paper book closes that pair (gap closed or max hold); then an exit alert says
// close both legs, and the pair may be alerted again on its next signal (no 24 h wait after a closed round).
// Pure functions; scan.mjs calls them, run.mjs sends the text.
import { RULES } from './config.mjs';

export const MANUAL = Object.freeze({ version: 'man-1', min_n: 20, recent_n: 20, repeat_ms: 24 * 3_600_000, watch_max_h: RULES.pg_max_hold_h + 6 });

const pairOf = (key) => String(key).split(':')[1]?.split('>') || [];
const r1 = (x) => (x == null ? null : Math.round(x * 10) / 10);
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

// 'variational:long' when the first leg (long) is the venue with no order API, 'variational:short' when the second is
export function dirOf(key, orderApi) {
  const [a, b] = pairOf(key);
  if (a && !orderApi(a)) return `${a}:long`;
  if (b && !orderApi(b)) return `${b}:short`;
  return null;
}

export function dirGates(trades, orderApi) {
  const by = {};
  for (const t of trades || []) {
    if (t.type !== 'price_gap') continue;
    const d = dirOf(t.key, orderApi);
    if (d) (by[d] ||= []).push(t);
  }
  const out = {};
  for (const [d, ts] of Object.entries(by)) {
    ts.sort((x, y) => x.exit_T - y.exit_T);
    const all = ts.map((t) => t.pnl_bps ?? 0), recent = all.slice(-MANUAL.recent_n);
    const m = mean(all), rm = mean(recent);
    out[d] = { n: all.length, mean_bps: r1(m), recent_mean_bps: r1(rm), win: Math.round((all.filter((x) => x > 0).length / all.length) * 100) / 100,
      on: all.length >= MANUAL.min_n && m > 0 && rm > 0 };
  }
  return out;
}

// One hourly step of the alert state. prev = { sent, watching } from manual.json; sigs = manualSignals() of this hour;
// trades = live paper book trades after this hour's step; T = scan hour.
export function manualStep(prev, sigs, trades, T, orderApi, now = Date.now()) {
  const gates = dirGates(trades, orderApi);
  const sent = Object.fromEntries(Object.entries(prev?.sent || {}).filter(([, t]) => now - t < MANUAL.repeat_ms));
  const watching = { ...(prev?.watching || {}) };
  const exits = [], expired = [];
  for (const [key, w] of Object.entries(watching)) {
    const done = (trades || []).filter((t) => t.key === key && t.exit_T > w.T).sort((a, b) => a.exit_T - b.exit_T)[0];
    if (done) {
      exits.push({ ...w, key, exit_T: done.exit_T, reason: done.reason, pnl_bps: done.pnl_bps, held_h: Math.round((done.exit_T - w.T) / 3_600_000) });
      delete watching[key]; delete sent[key];
    } else if (T - w.T >= MANUAL.watch_max_h * 3_600_000) {
      expired.push({ ...w, key });
      delete watching[key]; delete sent[key];
    }
  }
  const fresh = [];
  for (const s of sigs || []) {
    const d = dirOf(s.key, orderApi);
    const g = gates[d];
    if (!g?.on || s.key in sent || s.key in watching) continue;
    const a = { ...s, dir: d, rec: { n: g.n, mean_bps: g.mean_bps, recent_mean_bps: g.recent_mean_bps, win: g.win } };
    fresh.push(a);
    sent[s.key] = now;
    watching[s.key] = { T, at: now, c: s.c, dir: d, long: s.long, short: s.short, net_bps: s.net_bps };
  }
  return { version: MANUAL.version, gates, fresh, exits, expired, sent, watching };
}

const leg = (x) => `${x.venue} ${x.side === 'long' ? '롱' : '숏'} ${x.px}`;
const sgn = (x) => (x == null ? '?' : `${x > 0 ? '+' : ''}${x}`);

// scan.mjs reports the step as live_gap.manual_fresh / manual_exits / manual_expired; manualAlertText reads fresh / exits /
// expired. From 70d5214b to 2026-11-20 run.mjs passed live_gap straight in, so the text was always empty and no manual
// telegram (entry or exit) ever went out.
export function manualOfScan(ev) {
  return { fresh: ev?.manual_fresh || [], exits: ev?.manual_exits || [], expired: ev?.manual_expired || [] };
}

export function manualAlertText(m) {
  if (!m) return null;
  const out = [];
  const f = m.fresh || [];
  if (f.length) {
    out.push(`수동 진입 ${f.length}건 (Variational 은 손으로, 이번 시간 안에. 기록은 1시간 늦은 체결 기준)`);
    for (const x of f.slice(0, 6)) out.push(`${x.c}: ${leg(x.long)} / ${leg(x.short)} · 차 ${x.gap_bps}bp · 비용 뺀 ${x.net_bps}bp\n  이 방향 ${x.rec.n}건 평균 ${sgn(x.rec.mean_bps)}bp, 최근 ${Math.min(x.rec.n, MANUAL.recent_n)}건 ${sgn(x.rec.recent_mean_bps)}bp, 승률 ${Math.round(x.rec.win * 100)}%`);
    if (f.length > 6) out.push(`외 ${f.length - 6}건`);
  }
  const e = m.exits || [];
  if (e.length) {
    out.push(`수동 청산 ${e.length}건 (양쪽 다 닫기)`);
    for (const x of e) out.push(`${x.c}: ${x.long.venue} 롱 / ${x.short.venue} 숏 닫기 · ${x.reason === 'gap_closed' ? '갭 닫힘' : x.reason} · 페이퍼 ${sgn(x.pnl_bps)}bp · ${x.held_h}시간`);
  }
  const ex = m.expired || [];
  if (ex.length) out.push(`청산 신호 못 받은 ${ex.length}건 (${MANUAL.watch_max_h}시간 지남, 열려 있으면 직접 닫기): ${ex.map((x) => x.c).join(', ')}`);
  return out.length ? out.join('\n') : null;
}
