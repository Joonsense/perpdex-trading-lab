// Performance and data-quality figures from one run's event log (spec 4). Realized figures come only
// from finished trades (CLOSED, HEDGE_FAILED); open trades are reported apart as unrealized.

import { HOUR } from './config.mjs';
import { foldEvents, isLive } from './state.mjs';

const sum = (a, f) => a.reduce((s, x) => s + (f(x) ?? 0), 0);
export function median(a) { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; }
const round = (x, d = 4) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10 ** d) / 10 ** d);

function group(trades, key) {
  const m = new Map();
  for (const t of trades) { const k = key(t); if (!m.has(k)) m.set(k, []); m.get(k).push(t); }
  return [...m.entries()].map(([k, ts]) => ({ key: k, n: ts.length, net_usd: round(sum(ts, (t) => t.realized.net_usd)), wins: ts.filter((t) => t.realized.net_usd > 0).length, funding_usd: round(sum(ts, (t) => t.realized.funding_usd)), cost_usd: round(sum(ts, (t) => t.realized.fees_usd + (t.realized.slip_usd || 0))) }))
    .sort((a, b) => b.n - a.n);
}

export function inPeriod(T, period) { return (!period?.from || T >= period.from) && (!period?.to || T <= period.to); }

// Hours from entry until booked funding covered the four-fill cost (null = never within the trade).
function recoveryHours(t) {
  const L = t.legs.long, S = t.legs.short;
  const cost = [L.entry, S.entry, L.exit, S.exit].reduce((a, f) => a + (f ? f.fee_usd + f.slip_usd : 0), 0);
  let acc = 0;
  for (const f of [...t.funding].sort((a, b) => a.S - b.S)) { acc += f.amount_usd ?? 0; if (acc >= cost) return (f.S - t.entry_T) / HOUR; }
  return null;
}

export function computeMetrics(events, cfg, period = null) {
  const st = foldEvents(events);
  const ticks = events.filter((e) => e.type === 'tick' && inPeriod(e.T, period));
  const rejects = events.filter((e) => e.type === 'signal_rejected' && inPeriod(e.T, period));
  const accepts = events.filter((e) => e.type === 'signal_accepted' && inPeriod(e.T, period));
  const all = [...st.trades.values()];
  const closed = all.filter((t) => t.status === 'CLOSED' && inPeriod(t.closed_T, period));
  const hedgeFailed = all.filter((t) => t.status === 'HEDGE_FAILED' && inPeriod(t.closed_T, period));
  const fillFailed = all.filter((t) => t.status === 'FILL_FAILED' && inPeriod(t.signal_T, period));
  const live = all.filter(isLive);
  const realizedSet = [...closed, ...hedgeFailed].sort((a, b) => a.closed_T - b.closed_T);

  const reasons = {};
  for (const r of rejects) for (const x of r.reasons) { const k = x.split(':')[0]; reasons[k] = (reasons[k] || 0) + 1; }
  const funnel = {};
  for (const t of ticks) for (const [k, v] of Object.entries(t.funnel || {})) if (typeof v === 'number') funnel[k] = (funnel[k] || 0) + v;

  // drawdown on cumulative realized P&L in close order
  let cum = 0, peak = 0, mdd = 0;
  const curve = [];
  for (const t of realizedSet) { cum += t.realized.net_usd; peak = Math.max(peak, cum); mdd = Math.min(mdd, cum - peak); curve.push({ T: t.closed_T, cum_usd: round(cum) }); }
  // equity (realized + unrealized) per tick, for the open-position view only
  let eqPeak = 0, eqDd = 0;
  for (const t of ticks) { const eq = (t.realized_usd ?? 0) + (t.unrealized_usd ?? 0); eqPeak = Math.max(eqPeak, eq); eqDd = Math.min(eqDd, eq - eqPeak); }

  const held = closed.map((t) => t.realized.held_h);
  const net = sum(realizedSet, (t) => t.realized.net_usd);
  const heldTotal = sum(closed, (t) => t.realized.held_h);
  const fundClasses = {};
  for (const t of [...closed, ...live]) for (const f of t.funding) if (inPeriod(f.S, period)) fundClasses[f.class] = (fundClasses[f.class] || 0) + 1;
  const errs = closed.map((t) => t.realized.error_usd).filter((x) => x != null);
  const pairHours = sum(ticks, (t) => (t.open || 0) + (t.exit_pending || 0));
  const tradedNotional = sum(closed, (t) => [t.legs.long.entry, t.legs.short.entry, t.legs.long.exit, t.legs.short.exit].reduce((a, f) => a + f.notional_usd, 0));
  const marks = events.filter((e) => e.type === 'mark' && inPeriod(e.T, period));
  const rec = closed.map(recoveryHours);
  const bins = [-100, -50, -25, -10, -5, 0, 5, 10, 25, 50, 100];
  const hist = bins.map((b, i) => ({ lo: i ? bins[i - 1] : null, hi: b, n: 0 })).concat([{ lo: 100, hi: null, n: 0 }]);
  for (const t of closed) { const b = t.realized.ret_on_notional_bps * 2; const i = bins.findIndex((x) => b < x); hist[i === -1 ? hist.length - 1 : i].n++; }

  return {
    period: { from: period?.from ?? null, to: period?.to ?? null, first_tick: ticks[0]?.T ?? null, last_tick: ticks.at(-1)?.T ?? null, hours: ticks.length },
    engine: { last_tick: st.lastTick, stale_ticks: ticks.filter((t) => t.stale).length },
    signals: { pairs_seen: funnel.all_pairs ?? null, clean: funnel.clean ?? null, prescreen: funnel.prescreen ?? null, validated: rejects.length + accepts.length, accepted: accepts.length, rejected: rejects.length, rejected_after_validation_capacity: rejects.filter((r) => r.passed_validation).length, reasons },
    funnel,
    trades: { closed: closed.length, hedge_failed: hedgeFailed.length, fill_failed: fillFailed.length, open: live.filter((t) => t.status === 'OPEN').length, exit_pending: live.filter((t) => t.status === 'EXIT_PENDING').length, abnormal: all.filter((t) => t.abnormal).length, partial: all.filter((t) => t.partial).length },
    realized: {
      n: realizedSet.length, wins: realizedSet.filter((t) => t.realized.net_usd > 0).length,
      win_rate: realizedSet.length ? round(realizedSet.filter((t) => t.realized.net_usd > 0).length / realizedSet.length) : null,
      net_usd: round(net), fees_usd: round(sum(realizedSet, (t) => t.realized.fees_usd)), slip_usd: round(sum(realizedSet, (t) => t.realized.slip_usd)),
      funding_usd: round(sum(closed, (t) => t.realized.funding_usd)), funding_verified_usd: round(sum(closed, (t) => t.realized.funding_verified_usd)), funding_estimate_usd: round(sum(closed, (t) => t.realized.funding_estimate_usd)),
      mid_move_usd: round(sum(closed, (t) => t.realized.mid_move_usd)), hedge_fail_usd: round(sum(hedgeFailed, (t) => t.realized.net_usd)),
      held_avg_h: held.length ? round(heldTotal / held.length, 2) : null, held_median_h: round(median(held), 2),
      net_per_pair_hour_usd: heldTotal ? round(sum(closed, (t) => t.realized.net_usd) / heldTotal) : null,
      ret_on_capital_bps: round((net / cfg.capital_usd) * 1e4, 2),
      max_drawdown_usd: round(mdd), equity_max_drawdown_usd: round(eqDd),
      verified_trades: closed.filter((t) => t.realized.verified).length,
      size_verified_trades: closed.filter((t) => t.realized.fill_basis === 'size_verified').length,
      funding_verified_trades: closed.filter((t) => t.realized.funding_basis === 'settled_verified').length,
      no_settlement_trades: closed.filter((t) => t.realized.funding_basis === 'no_settlement').length,
      expected_error_mean_usd: errs.length ? round(sum(errs, (x) => x) / errs.length) : null,
      expected_error_mae_usd: errs.length ? round(sum(errs, (x) => Math.abs(x)) / errs.length) : null,
      recovery_median_h: round(median(rec.filter((x) => x != null)), 2), recovery_never: rec.filter((x) => x == null).length,
      curve, hist,
    },
    unrealized: { usd: round(sum(live, (t) => t.last_mark?.unrealized_usd)), complete: live.every((t) => t.last_mark?.unrealized_usd != null), n: live.length },
    utilization: { avg_capital_used_frac: ticks.length ? round((pairHours / ticks.length) * 2 * cfg.leg_notional_usd / cfg.capital_usd) : null, turnover_x: round(tradedNotional / cfg.capital_usd, 3), pair_hours: pairHours },
    by_pair: group(closed, (t) => `${t.long_venue}→${t.short_venue}`),
    by_asset: group(closed, (t) => t.canonical),
    by_hold: group(closed, (t) => t.hold_h),
    by_exit: group(closed, (t) => t.exit_reason),
    data: {
      marks: marks.length, marks_missing: marks.filter((m) => m.missing).length,
      missing_frac: marks.length ? round(marks.filter((m) => m.missing).length / marks.length) : null,
      exit_waits: events.filter((e) => e.type === 'exit_unfilled' && inPeriod(e.T, period)).length,
      funding_classes: fundClasses,
    },
    maker_hypothetical: {
      label: 'assumption only: fills at mid with maker fees; no queue data, never a verified result',
      net_usd: round(sum(closed, (t) => t.realized.net_usd + t.realized.slip_usd + t.realized.fees_usd - makerFees(t))),
    },
  };
}

function makerFees(t) {
  return ['long', 'short'].reduce((a, s) => {
    const leg = t.legs[s];
    const mb = leg.entry.maker_bps ?? 0;
    return a + (leg.entry.notional_usd + (leg.exit?.notional_usd ?? 0)) * (mb / 1e4);
  }, 0);
}

export function tradeRows(events) {
  const st = foldEvents(events);
  return [...st.trades.values()];
}
