// Trade journal: when and why every entry happened (owner 2026-11-19 "단발성으로 트레이딩도 진행할수있도록 ... 데이터를
// 쌓아야한다. 언제 왜 진입했는지"). Pure functions; scripts/fcjournal.mjs does the files and quotes.
//
// One entry per trade, from any source:
//   manual  = the owner's one-off trade, added by hand (paper unless owner places it himself)
//   agent   = a one-off an agent proposes
//   desk / paper_live / paper_real = imported from the paper books (sync), so every automated entry has its why too
// A manual or agent entry must say why and how it exits. An entry whose strategy is not on the validated list is marked
// validated:false (재량, no validated edge) and counted apart in stats, so a lucky discretionary trade never reads as edge.
export const JOURNAL = Object.freeze({ version: 'journal-1', sources: ['manual', 'agent', 'desk', 'paper_live', 'paper_real'] });

const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
const iso = (t) => (t == null ? null : new Date(t).toISOString());

export function validateEntry(e) {
  const err = [];
  if (!JOURNAL.sources.includes(e.source)) err.push(`source must be one of ${JOURNAL.sources.join(',')}`);
  if (!e.sym) err.push('sym required');
  if (!e.venue) err.push('venue required');
  if (!['long', 'short', 'pair'].includes(e.side)) err.push('side must be long, short or pair');
  if (!(Number(e.usd) > 0)) err.push('usd must be > 0');
  if (e.source === 'manual' || e.source === 'agent') {
    if (!e.why || String(e.why).trim().length < 5) err.push('why required (at least 5 characters): 왜 들어가는지');
    if (!e.exit_plan || String(e.exit_plan).trim().length < 3) err.push('exit_plan required: 언제 나오는지 (목표·손절·시간)');
  }
  return err;
}

// quote: { bid, ask } at entry time (optional). cost: round trip bp estimate from the venue taker table.
export function newEntry(input, { now = Date.now(), validated = [], quote = null, costBps = null } = {}) {
  const e = { ...input, usd: Number(input.usd) };
  const err = validateEntry(e);
  if (err.length) throw new Error(`refused:\n- ${err.join('\n- ')}`);
  const px = quote ? (e.side === 'short' ? quote.bid : quote.ask) : (Number(e.entry_px) || null);
  const ok = !!e.strategy && validated.includes(e.strategy);
  return {
    id: e.id ?? `${e.source}:${e.sym}:${e.venue}:${now}`, version: JOURNAL.version, source: e.source,
    sym: String(e.sym).toUpperCase(), venue: e.venue, side: e.side, usd: e.usd, mode: e.mode ?? 'paper',
    entry_at: iso(e.entry_at ?? now), entry_px: px, quote: quote ? { bid: quote.bid, ask: quote.ask, at: iso(now) } : null,
    spread_bps: quote ? r2((quote.ask - quote.bid) / ((quote.ask + quote.bid) / 2) * 1e4) : null,
    cost_bps: costBps, why: e.why ?? null, exit_plan: e.exit_plan ?? null, strategy: e.strategy ?? null, signal: e.signal ?? null,
    tags: e.tags ?? [], validated: ok, label: ok ? '검증 전략' : '재량 (검증 전략 없음)', status: 'open',
  };
}

// exit: { px } or { pnl_bps } (paper books give pnl directly). Long pnl = px/entry - 1; short = the reverse; less cost.
export function closeEntry(e, { now = Date.now(), px = null, pnl_bps = null, reason = null } = {}) {
  if (e.status !== 'open') throw new Error(`${e.id} is ${e.status}`);
  let gross = pnl_bps;
  if (gross == null && px != null && e.entry_px) gross = (e.side === 'short' ? e.entry_px / px - 1 : px / e.entry_px - 1) * 1e4;
  if (gross == null) throw new Error('close needs px or pnl_bps');
  const net = pnl_bps != null ? pnl_bps : gross - (e.cost_bps || 0);
  const held = (now - Date.parse(e.entry_at)) / 3_600_000;
  return { ...e, status: 'closed', exit_at: iso(now), exit_px: px, exit_reason: reason, held_h: r2(held), pnl_bps: r2(net), pnl_usd: r2(net * e.usd / 1e4) };
}

// imports: deterministic ids so a re-sync never duplicates; existing entries keep any note owner added
export function fromDeskEvents(events, tradeUsd = null) {
  const open = {}, out = [];
  for (const ev of events) {
    if (ev.kind === 'open') open[ev.id] = ev;
    if (ev.kind === 'reset' && ev.to_trade_usd) tradeUsd = ev.to_trade_usd;
    if (ev.kind === 'open') ev._usd = ev.legs?.[0]?.notional ?? tradeUsd;
  }
  const live = new Set();
  for (const ev of events) {
    if (ev.kind === 'reset') { // positions open at a desk reset were archived with the old book: close them there
      for (const id of live) { const e = out.find((x) => x.id === `desk:${id}`); if (e) Object.assign(e, { status: 'closed', exit_at: ev.at, exit_reason: 'desk_reset' }); }
      live.clear();
      continue;
    }
    if (ev.kind !== 'open' && ev.kind !== 'close') continue;
    if (ev.kind === 'open') live.add(ev.id); else live.delete(ev.id);
    const o = open[ev.id];
    if (!o) continue;
    const id = `desk:${ev.id}`;
    let e = out.find((x) => x.id === id);
    if (!e) {
      e = { id, version: JOURNAL.version, source: 'desk', sym: o.c, venue: (o.legs || []).map((l) => l.venue).join('>'), side: 'pair', usd: o._usd, mode: 'paper',
        entry_at: o.at, entry_px: null, why: `${o.type} edge ${r2(o.edge_bps)}bp`, exit_plan: '규칙 청산 (gap_closed·max_hold)', strategy: o.src ?? null,
        signal: { type: o.type, key: o.key, edge_bps: o.edge_bps }, validated: false, label: '페이퍼 데스크 (검증 대기)', status: 'open' };
      out.push(e);
    }
    if (ev.kind === 'close') Object.assign(e, { status: 'closed', exit_at: ev.at, exit_reason: ev.reason, held_h: ev.held_h, pnl_bps: r2(ev.pnl_bps), pnl_usd: r2(ev.pnl_usd) });
  }
  return out;
}

export function fromBook(book, source) {
  const row = (t, closed) => {
    const venue = t.long && t.short ? `${t.long}>${t.short}` : t.key?.split(':')[1] || t.sym || '?';
    const entryT = t.entry_T ?? t.entry_at ?? t.open_at;
    return { id: `${source}:${t.id}@${entryT}`, version: JOURNAL.version, source, sym: t.c, venue, side: 'pair',
      usd: closed && t.pnl_usd != null && t.pnl_bps ? r2(Math.abs(t.pnl_usd * 1e4 / t.pnl_bps)) : null, mode: 'paper',
      entry_at: iso(entryT), signal_at: iso(t.signal_T ?? null), why: `${t.type ?? source} edge ${r2(t.edge_bps)}bp${t.tier ? ` · ${t.tier}` : ''}${t.flags?.length ? ` · ${t.flags.join(',')}` : ''}`,
      exit_plan: '규칙 청산', strategy: t.type ?? source, signal: { key: t.key, edge_bps: t.edge_bps, tier: t.tier ?? null }, cost_bps: t.cost_bps ?? t.fee ?? null,
      validated: false, label: '전진 페이퍼 (검증 대기)', status: closed ? 'closed' : 'open',
      ...(closed ? { exit_at: iso(t.exit_T), exit_reason: t.reason, held_h: t.held_h, pnl_bps: r2(t.pnl_bps), pnl_usd: r2(t.pnl_usd) } : {}) };
  };
  return [...(book?.trades || []).map((t) => row(t, true)), ...(book?.open || []).map((t) => row(t, false))];
}

// merge imported rows into the journal: imported fields win, a hand note (note, tags) survives
export function merge(entries, incoming) {
  const by = new Map(entries.map((e) => [e.id, e]));
  let added = 0, updated = 0;
  for (const x of incoming) {
    const old = by.get(x.id);
    if (!old) { by.set(x.id, x); added++; continue; }
    const next = { ...old, ...x, note: old.note ?? x.note, tags: old.tags?.length ? old.tags : x.tags };
    if (JSON.stringify(next) !== JSON.stringify(old)) { by.set(x.id, next); updated++; }
  }
  return { entries: [...by.values()].sort((a, b) => Date.parse(a.entry_at) - Date.parse(b.entry_at)), added, updated };
}

// stats by any key: n, open, closed, win rate, mean net bp, sum $
export function stats(entries, key = 'source') {
  const g = {};
  for (const e of entries) {
    const k = typeof key === 'function' ? key(e) : e[key] ?? '(없음)';
    const x = g[k] ??= { key: k, n: 0, open: 0, closed: 0, wins: 0, sum_bp: 0, sum_usd: 0 };
    x.n++;
    if (e.status === 'closed') { x.closed++; x.sum_bp += e.pnl_bps || 0; x.sum_usd += e.pnl_usd || 0; if ((e.pnl_bps || 0) > 0) x.wins++; } else x.open++;
  }
  return Object.values(g).map((x) => ({ key: x.key, n: x.n, open: x.open, closed: x.closed, win_pct: x.closed ? r2((x.wins / x.closed) * 100) : null,
    mean_bp: x.closed ? r2(x.sum_bp / x.closed) : null, sum_usd: r2(x.sum_usd) })).sort((a, b) => b.n - a.n);
}
