// Audits of results that look profitable. Read only on the research store; no network.
//
// basisAudit   is the basis_xv OOS edge real? latency sweep, event clustering, the gap at the moment of the
//              entry fill (not at the signal close), the share of P&L earned inside the first bar, and how
//              fast the market was moving when the gap appeared (trade close desync on 1m bars).
// fundingAudit the old fcpaper engine booked funding from the hourly reading taken before each settlement.
//              Re-price every settlement the venue publishes, keep the unverifiable ones separate, and show
//              the before / after net side by side. Also measures the selection effect (extreme readings
//              were the reason to enter, and extreme readings regress before the settlement).

import { bars, clearCache, HOUR, MIN } from './panel.mjs';
import { simulate, metrics, slim } from './backtest.mjs';
import { STRATEGIES } from './strategies.mjs';

const r = (v, d = 2) => (v == null || !Number.isFinite(v) ? null : +v.toFixed(d));
const sum = (a) => a.reduce((x, y) => x + y, 0);

// ---------------- basis_xv ----------------
export function basisAudit(result, trades, { U, latencies = [0, 1, 2, 3, 5] } = {}) {
  const S = STRATEGIES.find((s) => s.id === 'basis_xv');
  if (!result || !result.params || !trades) return { status: 'no_run' };
  const P = result.params;
  const items = S.items(U || []).filter((it) => (result.items_run || []).includes(it.key));
  // 1. latency sweep on the chosen parameters (OOS and IS), same entries, fill k bars later
  const sweep = [];
  const entriesBy = items.map((it) => ({ it, en: S.entries(it, P) }));
  for (const lat of latencies) {
    const is = [], oos = [];
    for (const { it, en } of entriesBy) {
      const { trades: tr } = simulate(en.map((e) => ({ ...e })), { latency: lat });
      for (const t of tr) (t.t_signal < it.split ? is : oos).push(t);
    }
    const mi = metrics(is, { boot: 0 }), mo = metrics(oos, { boot: 500 });
    sweep.push({ latency_bars: lat, latency_note: lat ? `${lat} bar(s) after the next open` : 'next bar open (base)', is_n: mi.n || 0, is_bps: mi.n ? r(mi.mean / 1000 * 1e4) : null, oos_n: mo.n || 0, oos_bps: mo.n ? r(mo.mean / 1000 * 1e4) : null, oos_ci95_bps: mo.ci95 ? mo.ci95.map((x) => r(x / 1000 * 1e4)) : null, oos_win: mo.n ? r(mo.win, 3) : null });
  }

  // 2. per trade: what the market looked like at the signal, at the entry fill, and how the P&L was earned
  const rows = [];
  for (const side of ['is', 'oos']) for (const t of trades[side] || []) {
    const [la, lb] = t.legs;
    if (!la || !lb) continue;
    const res = t.slot.includes('hyperliquid') ? '1h' : '1m';
    const step = res === '1m' ? MIN : HOUR;
    const A = bars(la.venue, t.sym, res, t.t_signal - 30 * step, t.t_exit + 5 * step);
    const B = bars(lb.venue, t.sym, res, t.t_signal - 30 * step, t.t_exit + 5 * step);
    if (!A || !B) continue;
    const i = A.index(t.t_signal - step), e = A.index(t.t_entry);
    const gap = (k, f) => (Number.isFinite(A[f][k]) && Number.isFinite(B[f][k]) ? Math.log(B[f][k] / A[f][k]) * 1e4 : null);
    const gSig = gap(i, 'c'), gOpen = gap(e, 'o'), gEntryClose = gap(e, 'c');
    // speed of the market in the signal bar (both venues) vs their own recent typical 1 bar move
    const mv = (X, k) => (Number.isFinite(X.c[k]) && Number.isFinite(X.o[k]) ? Math.abs(Math.log(X.c[k] / X.o[k])) * 1e4 : null);
    const typ = [];
    for (let k = Math.max(1, i - 30); k < i; k++) { const m = mv(A, k); if (m != null) typ.push(m); }
    typ.sort((x, y) => x - y);
    const typMed = typ.length ? typ[typ.length >> 1] : null;
    const range = (X, k) => (Number.isFinite(X.h[k]) ? (X.h[k] / X.l[k] - 1) * 1e4 : null);
    const firstBarPnl = (() => { // what the hedge earned between the entry open and the entry bar close
      if (![A.o[e], A.c[e], B.o[e], B.c[e]].every(Number.isFinite)) return null;
      const pa = la.side * (A.c[e] / A.o[e] - 1), pb = lb.side * (B.c[e] / B.o[e] - 1);
      return (pa + pb) * 1000;
    })();
    rows.push({
      side, slot: t.slot, sym: t.sym, t_signal: t.t_signal, net: r(t.net, 3), gross: r(t.gross, 3), hours: r(t.hours, 3),
      gap_at_signal_close_bps: r(gSig), gap_at_entry_open_bps: r(gOpen), gap_at_entry_close_bps: r(gEntryClose),
      gap_left_at_entry_share: gSig ? r(gOpen / gSig, 3) : null,
      signal_bar_move_bps: r(mv(A, i)), signal_bar_range_bps: r(range(A, i)), typical_bar_move_bps: r(typMed),
      speed_x: typMed ? r(mv(A, i) / typMed, 1) : null, first_bar_pnl: r(firstBarPnl, 3), res,
    });
  }
  clearCache();

  // 3. clustering: trades whose signals fall within 10 minutes of each other are one market event
  const oos = rows.filter((x) => x.side === 'oos').sort((a, b) => a.t_signal - b.t_signal);
  const events = [];
  for (const x of oos) {
    const ev = events.at(-1);
    if (ev && x.t_signal - ev.last <= 10 * MIN) { ev.trades.push(x); ev.last = x.t_signal; } else events.push({ first: x.t_signal, last: x.t_signal, trades: [x] });
  }
  const evOut = events.map((ev) => ({ at: ev.first, n: ev.trades.length, net: r(sum(ev.trades.map((t) => t.net)), 3), syms: ev.trades.map((t) => t.sym), max_speed_x: r(Math.max(...ev.trades.map((t) => t.speed_x ?? 0)), 1) }));
  const netOOS = sum(oos.map((t) => t.net));
  const topEvent = evOut.reduce((a, b) => (b.net > (a?.net ?? -Infinity) ? b : a), null);
  const lat1 = sweep.find((s) => s.latency_bars === 1);
  const fast = oos.filter((t) => (t.speed_x ?? 0) >= 5);
  const firstBar = sum(oos.map((t) => t.first_bar_pnl ?? 0)), gross = sum(oos.map((t) => t.gross));
  const leftShare = oos.map((t) => t.gap_left_at_entry_share).filter(Number.isFinite).sort((a, b) => a - b);
  const closeShare = oos.filter((t) => t.gap_at_signal_close_bps && t.gap_at_entry_close_bps != null).map((t) => Math.abs(t.gap_at_entry_close_bps / t.gap_at_signal_close_bps)).sort((a, b) => a - b);

  const findings = [
    `OOS ${oos.length} trades come from ${evOut.length} market events (signals within 10 min merged); the independent sample is ${evOut.length}, not ${oos.length}.`,
    topEvent ? `The largest event (${new Date(topEvent.at).toISOString().slice(0, 16)}Z, ${topEvent.n} symbols) carries ${r((topEvent.net / netOOS) * 100, 0)} % of OOS net.` : null,
    `${fast.length} of ${oos.length} OOS signals fired in a bar moving at least 5x its 30 bar median; on 1m trade closes the two venues' last prints are seconds apart, so a fast market alone creates a "gap".`,
    `Median gap still on the tape at the entry open: ${r((leftShare[leftShare.length >> 1] ?? NaN) * 100, 0)} % of the signal gap; one minute later (entry bar close) only ${r((closeShare[closeShare.length >> 1] ?? NaN) * 100, 0)} % is left. The base fill is the first print of the next minute, which still carries the stale quote of the slower venue.`,
    gross ? `${r((firstBar / gross) * 100, 0)} % of OOS gross P&L is earned inside the first bar after entry (open to close of one minute).` : null,
    lat1 ? `Filling one bar later turns ${sweep[0].oos_bps} bp into ${lat1.oos_bps} bp per trade.` : null,
  ].filter(Boolean);
  const illusion = (lat1?.oos_bps ?? 0) <= 0 && evOut.length < 5;
  return {
    status: 'done', strategy: 'basis_xv', params: P, latency_sweep: sweep, events: evOut, trades: rows,
    verdict: illusion ? 'not_realizable' : 'unresolved',
    verdict_text: illusion
      ? 'Not a realizable profit. The edge exists only at the very next print after a fast move, disappears with one bar of delay, and rests on a handful of events. Trade closes are not executable quotes.'
      : 'Unresolved: more events or quote data needed.',
    findings,
    needed_to_resolve: 'Synchronized best bid/ask on both venues at sub second resolution around the events (Tardis quotes / own recorder).',
  };
}

// ---------------- funding over-estimate in the old fcpaper engine ----------------
// diag = diagnosis.json (scripts/fcresearch/diagnose.mjs). Each trade carries the engine's funding legs and,
// where the venue publishes settled history, the settled amount for the same settlement.
export function fundingAudit(diag) {
  if (!diag?.runs?.length) return { status: 'no_diagnosis' };
  const out = { status: 'done', runs: [] };
  for (const run of diag.runs) {
    const trades = [];
    const pairs = []; // reading vs settled (per settlement, per interval rate)
    const phantoms = []; // engine booked a settlement at an hour the venue did not settle (public amount 0)
    for (const t of run.trades) {
      let engineVer = 0, publicVer = 0, unver = 0, phantom = 0, phantomN = 0;
      for (const L of t.legs) {
        if (L.status === 'settled') { engineVer += L.amount_usd; publicVer += L.settled_amount_usd; pairs.push({ venue: L.venue, sym: L.sym, reading: L.rate, settled: L.settled_rate, engine_usd: L.amount_usd, public_usd: L.settled_amount_usd }); }
        else if (L.status === 'no_settlement_at_time') { engineVer += L.amount_usd; phantom += L.amount_usd; phantomN++; phantoms.push({ trade_id: t.trade_id, at: L.S, venue: L.venue, sym: L.sym, reading: L.rate, engine_usd: L.amount_usd }); }
        else unver += L.amount_usd ?? 0;
      }
      const missed = sum((t.missed || []).map((m) => m.amount_usd));
      const before = t.decomposition.net;
      const after = before - engineVer + publicVer + missed; // replace verifiable legs with public settled amounts
      const afterStrict = after - unver;                     // and drop funding nobody can verify
      trades.push({
        trade_id: t.trade_id, canonical: t.canonical, long: t.long, short: t.short, hold_h: t.hold_h,
        net_before: r(before, 4), net_after: r(after, 4), net_verified_only: r(afterStrict, 4),
        funding_before: r(t.decomposition.funding, 4), funding_after: r(t.decomposition.funding - engineVer + publicVer + missed, 4),
        engine_on_verifiable: r(engineVer, 4), public_on_verifiable: r(publicVer, 4), unverifiable_funding: r(unver, 4), missed_settlements_usd: r(missed, 4),
        phantom_usd: r(phantom, 4), phantom_n: phantomN,
        price_and_costs: r(t.decomposition.mid_move - t.decomposition.slip - t.decomposition.fees, 4),
      });
    }
    if (!trades.length) { out.runs.push({ run: run.run, trades_n: 0 }); continue; }
    const tot = (k) => r(sum(trades.map((x) => x[k] ?? 0)), 4);
    const eng = sum(pairs.map((x) => x.engine_usd)), pub = sum(pairs.map((x) => x.public_usd));
    // selection effect: the engine entered because the reading was extreme. Compare |reading| and |settled|.
    const absR = pairs.map((x) => Math.abs(x.reading)), absS = pairs.map((x) => Math.abs(x.settled));
    const slope = (() => { // least squares settled = b * reading (no intercept)
      const sxy = sum(pairs.map((x) => x.reading * x.settled)), sxx = sum(pairs.map((x) => x.reading ** 2));
      return sxx ? sxy / sxx : null;
    })();
    const byVenue = {};
    for (const x of pairs) { const v = (byVenue[x.venue] ||= { n: 0, engine_usd: 0, public_usd: 0 }); v.n++; v.engine_usd += x.engine_usd; v.public_usd += x.public_usd; }
    for (const v of Object.values(byVenue)) { v.ratio = v.public_usd ? r(v.engine_usd / v.public_usd, 2) : null; v.engine_usd = r(v.engine_usd, 4); v.public_usd = r(v.public_usd, 4); }
    const bySym = {};
    for (const x of pairs) { const k = `${x.venue}:${x.sym}`; const v = (bySym[k] ||= { n: 0, engine_usd: 0, public_usd: 0 }); v.n++; v.engine_usd += x.engine_usd; v.public_usd += x.public_usd; }
    const gapBySym = Object.entries(bySym).map(([k, v]) => ({ key: k, n: v.n, engine_usd: r(v.engine_usd, 4), public_usd: r(v.public_usd, 4), excess_usd: r(v.engine_usd - v.public_usd, 4) })).sort((a, b) => b.excess_usd - a.excess_usd);
    const phantomUsd = sum(phantoms.map((x) => x.engine_usd));
    const excess = eng - pub;
    out.runs.push({
      run: run.run, trades_n: trades.length,
      totals: { net_before: tot('net_before'), net_after: tot('net_after'), net_verified_only: tot('net_verified_only'), funding_before: tot('funding_before'), funding_after: tot('funding_after'), price_and_costs: tot('price_and_costs') },
      verifiable: { settlements: pairs.length, engine_usd: r(eng, 4), public_usd: r(pub, 4), ratio: pub ? r(eng / pub, 2) : null },
      phantom: { settlements: phantoms.length, engine_usd: r(phantomUsd, 4), rows: phantoms, note: 'engine scheduled a settlement at an hour the venue did not settle; the public amount is 0' },
      verifiable_all: { settlements: pairs.length + phantoms.length, engine_usd: r(eng + phantomUsd, 4), public_usd: r(pub, 4), ratio: pub ? r((eng + phantomUsd) / pub, 2) : null },
      unverifiable: { settlements: run.funding_public_check?.unverifiable ?? null, usd: tot('unverifiable_funding'), note: 'Lighter / Extended publish no settled history: these amounts stay estimates and are dropped in the verified only column' },
      selection: { median_abs_reading_bp: r(med(absR) * 1e4, 3), median_abs_settled_bp: r(med(absS) * 1e4, 3), settled_on_reading_slope: r(slope, 3), sign_agreement: r(pairs.filter((x) => Math.sign(x.reading) === Math.sign(x.settled)).length / pairs.length, 3) },
      by_venue: byVenue, by_symbol: gapBySym,
      top_excess_share: excess ? r((sum(gapBySym.slice(0, 1).map((g) => g.excess_usd)) / excess) * 100, 0) : null,
      trades,
    });
  }
  const main = out.runs.find((x) => x.trades_n) || null;
  out.cause = main ? [
    `Booked funding on settlements the venues publish: engine ${main.verifiable.engine_usd} USD vs settled ${main.verifiable.public_usd} USD (x${main.verifiable.ratio}).`,
    main.phantom.settlements ? `Second cause: ${main.phantom.settlements} settlements booked at hours the venue did not settle (interval mismatch), ${main.phantom.engine_usd} USD with a public amount of 0. Including them the verifiable over statement is x${main.verifiable_all.ratio}.` : null,
    `The engine priced each settlement with the hourly reading taken the hour before (class observed_estimate). Entries were chosen because that reading was extreme: median |reading| ${main.selection.median_abs_reading_bp} bp vs median |settled| ${main.selection.median_abs_settled_bp} bp, slope settled/reading ${main.selection.settled_on_reading_slope}. Extreme readings regress before the settlement (selection on a noisy estimate).`,
    `${main.by_symbol[0]?.key ?? '?'} alone explains ${main.top_excess_share} % of the excess; hourly Bybit settlements on a small cap with a very volatile premium.`,
    `Fix: settled history replaces every reading it covers, settlements are scheduled from the venue's own interval; amounts nobody publishes (Lighter, Extended) stay labelled estimates and are excluded from the verified only total; expected funding at entry is shrunk by the measured slope.`,
  ].filter(Boolean) : [];
  return out;
}
const med = (a) => { const s = a.filter(Number.isFinite).sort((x, y) => x - y); return s.length ? s[s.length >> 1] : NaN; };
