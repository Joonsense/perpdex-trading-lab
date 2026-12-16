// State = fold of the event log. Nothing else is persisted, so replaying the same log always yields the
// same state (restart safety, spec 4).

export function emptyState() {
  return { trades: new Map(), signals: new Set(), lastTick: null, ticks: 0, realizedUsd: 0, manual: new Set(), meta: null };
}

export function apply(st, e) {
  const t = e.trade_id ? st.trades.get(e.trade_id) : null;
  switch (e.type) {
    case 'run_meta': st.meta = e; break;
    case 'tick': st.lastTick = Math.max(st.lastTick ?? -Infinity, e.T); st.ticks++; break;
    case 'signal_rejected': case 'signal_accepted': st.signals.add(e.signal_id); break;
    case 'trade_fill_failed':
      st.trades.set(e.trade_id, { ...base(e), status: 'FILL_FAILED', fail: e });
      break;
    case 'trade_hedge_failed':
      st.trades.set(e.trade_id, { ...base(e), status: 'HEDGE_FAILED', fail: e, realized: e.realized, closed_T: e.T });
      st.realizedUsd += e.realized.net_usd;
      break;
    case 'trade_open':
      st.trades.set(e.trade_id, {
        ...base(e), status: 'OPEN', entry_T: e.T, hold_h: e.hold_h, planned_exit_T: e.planned_exit_T,
        legs: { long: { ...e.legs.long, open: true, last_settle_T: e.T }, short: { ...e.legs.short, open: true, last_settle_T: e.T } },
        expected: e.expected, entry_px_gap_bps: e.entry_px_gap_bps ?? null, partial: e.partial, funding: [], marks: 0, missing_run: 0, last_mark: null,
      });
      break;
    case 'funding': {
      if (!t) break;
      t.funding.push(e);
      t.legs[e.leg].last_settle_T = Math.max(t.legs[e.leg].last_settle_T, e.S);
      break;
    }
    case 'funding_verify': {
      if (!t) break;
      const f = t.funding.find((x) => x.S === e.S && x.leg === e.leg);
      if (f) { f.class = 'settled_verified'; f.amount_usd = e.amount_usd; f.rate = e.rate; f.verified_late = true; }
      break;
    }
    case 'mark':
      if (!t) break;
      t.last_mark = e; t.marks++; t.missing_run = e.missing ? t.missing_run + 1 : 0;
      break;
    case 'manual_close_request': st.manual.add(e.trade_id); break;
    case 'exit_decision':
      if (!t) break;
      t.status = 'EXIT_PENDING'; t.exit_reason = e.reason; t.exit_detail = e.detail; t.exit_decided_T = e.T;
      break;
    case 'exit_leg_fill':
      if (!t) break;
      t.legs[e.leg].open = false; t.legs[e.leg].exit = e.fill; t.legs[e.leg].exit_T = e.T;
      break;
    case 'exit_unfilled': if (t) t.exit_waits = (t.exit_waits || 0) + 1; break;
    case 'trade_abnormal': if (t) t.abnormal = e.reason; break;
    case 'trade_closed':
      if (!t) break;
      t.status = 'CLOSED'; t.closed_T = e.T; t.realized = e.realized;
      st.realizedUsd += e.realized.net_usd;
      break;
    default: break;
  }
  return st;
}

function base(e) {
  return { trade_id: e.trade_id, signal_id: e.signal_id, canonical: e.canonical, long_venue: e.long_venue, short_venue: e.short_venue, signal_T: e.signal_T ?? e.T };
}

export function foldEvents(events) {
  const st = emptyState();
  for (const e of events) apply(st, e);
  return st;
}

export const isLive = (t) => t.status === 'OPEN' || t.status === 'EXIT_PENDING';
