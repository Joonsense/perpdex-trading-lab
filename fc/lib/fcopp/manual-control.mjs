// Variational manual signals as a control group, mctl-1 (owner 2026-11-20 "텔레그램 알림 끄고 journal에만 기록(대조군 라벨
// 'manual_variational_control'). 기록된 신호마다 5분·30분·4시간 뒤 가격차와, Variational RFQ 실제 견적 스프레드를 함께 기록해서
// '예측 bp 대 실제 따라갔을 때 bp'를 쌓아. 실제 bp의 day-t ≥ 2(최소 30일) 전까지 알림 재활성 금지.").
//
// Every row of manual.jsonl (scan.mjs writes one per manual signal per scan hour) becomes one follow record:
//   +5m   fetch both legs again: mid gap, touch prices, Variational RFQ quotes (base, size_1k, size_100k) and their spreads.
//         The follow enters here at executable prices: buy the long leg at its ask, sell the short leg at its bid.
//   +30m  same snapshot; exit at executable prices (long sold at bid, short bought at ask) = actual_30m_bp.
//   +4h   same snapshot; exit = actual_4h_bp, the primary "actual" next to the signal's predicted net_bps.
// actual bp = price change of both legs at touch prices minus taker fees on four fills (takerOf, same table as the scan).
// Funding over the hold is not in actual bp; funding_est_bp (from the f1h seen at entry) rides along, an ESTIMATE.
// A checkpoint fired more than late_ms after its time keeps its record with late=true and stays out of the stats.
//
// Alerts: manualAlertText stays silent until controlGate(book).on: at least 30 UTC days with a 4h result and the t value
// of the daily means (mean / (sd / sqrt(days))) at least 2. Pure functions here; scripts/fcopp/manual-control.mjs fetches and writes.
import { takerOf } from './config.mjs';

export const MCTL = Object.freeze({
  version: 'mctl-1', label: 'manual_variational_control',
  horizons_min: [5, 30, 240], entry_min: 5, primary_min: 240,
  late_ms: 20 * 60_000,          // a checkpoint taken more than 20 min after its time is kept but not counted
  give_up_ms: 6 * 3_600_000,     // a checkpoint still missing 6 h after its time is closed as missed
  reenable: { min_days: 30, min_t: 2 },
});

const r1 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10) / 10);
const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
const num = (x) => { const v = Number(x); return Number.isFinite(v) && v > 0 ? v : null; };
const mid = (q) => (q?.bid > 0 && q?.ask > 0 ? (q.bid + q.ask) / 2 : null);
export const spreadBps = (bid, ask) => (bid > 0 && ask > 0 && ask >= bid ? ((ask - bid) / ((ask + bid) / 2)) * 1e4 : null);

export const idOf = (s) => `${s.key}@${s.at}`;

// Variational RFQ quotes for one ticker from GET metadata/stats, all three sizes, with their age. No age filter here: a stale
// quote is recorded as stale (age_s), the leg price uses size_1k (what a small manual order gets, as in livebook).
export function variationalRfq(stats, ticker, at) {
  const l = (stats?.listings || []).find((x) => x.ticker === ticker);
  if (!l) return null;
  const qt = l.quotes || {};
  const one = (k) => { const b = num(qt[k]?.bid), a = num(qt[k]?.ask); return b && a ? { bid: b, ask: a, spread_bps: r2(spreadBps(b, a)) } : null; };
  const ts = Date.parse(qt.updated_at || '');
  return { at, age_s: Number.isFinite(ts) ? Math.round((at - ts) / 1000) : null, base: one('base'), size_1k: one('size_1k'), size_100k: one('size_100k'),
    mark: num(l.mark_price) };
}

// one checkpoint from fresh quotes. legs = { long: quote|null, short: quote|null } (livebook quote shape, canonical prices),
// rfq = variationalRfq() of the signal's coin.
export function snapAt(sig, h, at, legs, rfq) {
  const L = legs.long, S = legs.short;
  const lm = mid(L), sm = mid(S);
  return {
    h, at, lag_s: Math.round((at - ((sig.signal_at ?? sig.at) + h * 60_000)) / 1000), // record (signal_at) or raw signal (at)
    long: L ? { venue: L.venue, bid: L.bid, ask: L.ask, spread_bps: r2(spreadBps(L.bid, L.ask)), f1h: L.f1h ?? null } : null,
    short: S ? { venue: S.venue, bid: S.bid, ask: S.ask, spread_bps: r2(spreadBps(S.bid, S.ask)), f1h: S.f1h ?? null } : null,
    gap_bps: lm && sm ? r1(((sm - lm) / lm) * 1e4) : null,
    exec_gap_bps: L?.ask > 0 && S?.bid > 0 ? r1(((S.bid - L.ask) / L.ask) * 1e4) : null, // what entering now would lock in
    rfq,
  };
}

export function feeBps(sig) { return 2 * (takerOf(sig.long.venue).bps + takerOf(sig.short.venue).bps); }

// follow pnl from the entry snapshot to an exit snapshot, at touch prices, minus four taker fills
export function followBps(sig, entry, exit) {
  const eL = entry?.long?.ask, eS = entry?.short?.bid, xL = exit?.long?.bid, xS = exit?.short?.ask;
  if (!(eL > 0 && eS > 0 && xL > 0 && xS > 0)) return null;
  return r1(((xL - eL) / eL - (xS - eS) / eS) * 1e4 - feeBps(sig));
}

// funding the pair collects over the hold from the rates seen at entry (long pays f1h, short receives it), ESTIMATE
export function fundingEstBps(entry, hours) {
  const fl = entry?.long?.f1h, fs = entry?.short?.f1h;
  if (fl == null || fs == null) return null;
  return r1((fs - fl) * hours * 1e4);
}

export const newRecord = (sig) => ({
  id: idOf(sig), label: MCTL.label, version: MCTL.version, key: sig.key, c: sig.c, dir: sig.dir ?? null, signal_at: sig.at, T: sig.T ?? null,
  long: sig.long, short: sig.short, pred_gap_bps: sig.gap_bps, pred_net_bps: sig.net_bps, fee_bps: feeBps(sig),
  snaps: {}, actual: {}, status: 'open',
});

// which checkpoints are due now (time reached, not taken, not given up)
export function due(rec, now) {
  return MCTL.horizons_min.filter((h) => !(h in rec.snaps) && now >= rec.signal_at + h * 60_000);
}

// write one checkpoint into the record and settle actual values; returns the record (mutated copy)
export function applySnap(rec, snap, now) {
  const r = { ...rec, snaps: { ...rec.snaps, [snap.h]: snap }, actual: { ...rec.actual } };
  const late = (s) => s && s.lag_s * 1000 > MCTL.late_ms;
  const entry = r.snaps[MCTL.entry_min];
  for (const h of MCTL.horizons_min.filter((x) => x > MCTL.entry_min)) {
    const x = r.snaps[h];
    if (!x || r.actual[h] !== undefined) continue;
    r.actual[h] = { bp: followBps(r, entry, x), funding_est_bp: fundingEstBps(entry, (h - MCTL.entry_min) / 60), late: !!(late(entry) || late(x)) };
  }
  r.status = MCTL.horizons_min.every((h) => h in r.snaps) ? 'closed' : 'open';
  r.updated_at = now;
  return r;
}

// a checkpoint missed for give_up_ms is closed as missing (no snapshot, no actual)
export function giveUp(rec, now) {
  const missed = MCTL.horizons_min.filter((h) => !(h in rec.snaps) && now >= rec.signal_at + h * 60_000 + MCTL.give_up_ms);
  if (!missed.length) return rec;
  const r = { ...rec, snaps: { ...rec.snaps }, actual: { ...rec.actual } };
  for (const h of missed) { r.snaps[h] = { h, missed: true }; if (h !== MCTL.entry_min && r.actual[h] === undefined) r.actual[h] = { bp: null, missed: true }; }
  if (missed.includes(MCTL.entry_min)) for (const h of MCTL.horizons_min.filter((x) => x > MCTL.entry_min)) if (r.actual[h]?.bp == null) r.actual[h] = { bp: null, missed: true };
  r.status = MCTL.horizons_min.every((h) => h in r.snaps) ? 'closed' : 'open';
  return r;
}

// 4h actual results that count (on time, both legs priced), grouped by UTC day of the signal
export function dailyStats(records, h = MCTL.primary_min) {
  const by = {};
  for (const r of records || []) {
    const a = r.actual?.[h];
    if (a?.bp == null || a.late) continue;
    const d = new Date(r.signal_at).toISOString().slice(0, 10);
    (by[d] ||= []).push({ act: a.bp, pred: r.pred_net_bps });
  }
  const days = Object.keys(by).sort().map((d) => {
    const xs = by[d];
    return { day: d, n: xs.length, mean_actual_bp: r1(xs.reduce((s, x) => s + x.act, 0) / xs.length), mean_pred_bp: r1(xs.reduce((s, x) => s + (x.pred ?? 0), 0) / xs.length) };
  });
  const m = days.map((d) => d.mean_actual_bp);
  const D = m.length, mean = D ? m.reduce((a, b) => a + b, 0) / D : null;
  const sd = D > 1 ? Math.sqrt(m.reduce((a, b) => a + (b - mean) ** 2, 0) / (D - 1)) : null;
  const t = sd > 0 ? mean / (sd / Math.sqrt(D)) : null;
  const n = days.reduce((a, d) => a + d.n, 0);
  return { h, days: D, n, mean_daily_bp: r1(mean), sd_daily_bp: r1(sd), t: r2(t), mean_pred_bp: n ? r1(days.reduce((a, d) => a + d.mean_pred_bp * d.n, 0) / n) : null, by_day: days };
}

// alerts may come back only when the 4h follow record itself carries a day-level t of at least 2 over at least 30 days
export function controlGate(book) {
  const s = dailyStats(book?.records || []);
  const on = s.days >= MCTL.reenable.min_days && s.t != null && s.t >= MCTL.reenable.min_t;
  return { on, days: s.days, need_days: MCTL.reenable.min_days, t: s.t, need_t: MCTL.reenable.min_t, n: s.n, mean_daily_bp: s.mean_daily_bp, mean_pred_bp: s.mean_pred_bp };
}

// new manual.jsonl rows not yet in the book
export function newSignals(rows, book) {
  const have = new Set((book?.records || []).map((r) => r.id));
  return (rows || []).filter((s) => s?.key && s.at && s.long?.venue && s.short?.venue && !have.has(idOf(s)));
}

// journal rows (lib/fcjournal/db.mjs events shape): open at the +5m entry, close at +4h with the primary actual
export function journalRows(book) {
  const out = [];
  const iso = (t) => (t == null ? null : new Date(t).toISOString());
  for (const r of book?.records || []) {
    const e = r.snaps?.[MCTL.entry_min];
    if (!e || e.missed) continue;
    const id = `${MCTL.label}:${r.id}`;
    out.push({ trade_id: id, kind: 'open', at: iso(e.at), payload: { ledger: MCTL.label, strategy: 'price_gap', version: r.version, group: r.dir,
      signal_at: iso(r.signal_at), entry_at: iso(e.at), venue: `${r.long.venue}>${r.short.venue}`, coin: r.c, side: 'pair',
      inputs: { key: r.key, pred_gap_bps: r.pred_gap_bps, entry_gap_bps: e.gap_bps, entry_exec_gap_bps: e.exec_gap_bps, rfq_entry: e.rfq, control: true },
      pred_edge_bp: r.pred_net_bps, exp_cost_bp: r.fee_bps, entry_px: e.long?.ask ?? null } });
    const x = r.snaps?.[MCTL.primary_min], a = r.actual?.[MCTL.primary_min];
    if (r.status === 'closed' && a) out.push({ trade_id: id, kind: 'close', at: iso(x?.at ?? null), payload: { exit_at: iso(x?.at ?? null), reason: 'TIME',
      reason_raw: a.missed ? 'missed_4h' : 'follow_4h', realized_bp: a.bp, held_h: 4 - MCTL.entry_min / 60,
      parts: { actual_30m_bp: r.actual?.[30]?.bp ?? null, funding_est_bp: a.funding_est_bp ?? null, gap_30m_bps: r.snaps?.[30]?.gap_bps ?? null,
        gap_4h_bps: x?.gap_bps ?? null, rfq_4h: x?.rfq ?? null, late: a.late ?? null } } });
  }
  return out;
}
