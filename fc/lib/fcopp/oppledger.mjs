// Opportunity ledger, read only (owner 2026-11-30 P1 "다양한 신호를 계속 수집·산출·적용"). Every paper, forward and
// screen source is normalized to one row shape so new venues and products plug in by adding one adapter:
//   {src, version, grade, n, mean_net_bps, t, win_pct, verdict, venues, points_venue, candidates, note}
// grade: proven (forward judge PASS) > paper (own forward fills) > screen (qualifier, no fills) > descriptive (market view).
// verdict from oppJudge (OJ1 thresholds are a PROPOSAL until owner approves). Pure; the runner reads the files.

// t over single trades overstates when one pair is recorded many times a day, so PASS also needs the t of the DAILY means
// (min_days days with a trade) to clear min_t.
export const OJ1 = Object.freeze({ version: 'oj-1', min_n: 30, min_mean_bps: 0, min_t: 2, min_days: 7 });
export const POINTS_VENUES = Object.freeze(['pacifica', 'ondo', 'lighter_rh', 'variational']);

const r = (x, d = 2) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10 ** d) / 10 ** d);
export function stats(xs) {
  const a = xs.filter(Number.isFinite), n = a.length;
  if (!n) return { n: 0, mean: null, t: null, win_pct: null };
  const mean = a.reduce((s, x) => s + x, 0) / n;
  const sd = n > 1 ? Math.sqrt(a.reduce((s, x) => s + (x - mean) ** 2, 0) / (n - 1)) : 0;
  return { n, mean: r(mean), t: sd > 0 ? r(mean / (sd / Math.sqrt(n))) : null, win_pct: r((100 * a.filter((x) => x > 0).length) / n, 0) };
}
// stats plus the daily clustered t: xs = [{x, at}] (at in ms). days = distinct UTC days, t_day = t of the daily means
export function statsDaily(items) {
  const s = stats(items.map((i) => i.x));
  const byDay = {};
  for (const i of items) if (Number.isFinite(i.x) && Number.isFinite(i.at)) (byDay[Math.floor(i.at / 864e5)] ||= []).push(i.x);
  const d = stats(Object.values(byDay).map((a) => a.reduce((p, x) => p + x, 0) / a.length));
  return { ...s, days: d.n, t_day: d.t };
}
export function oppJudge(s, J = OJ1) {
  if (!s || s.n < J.min_n) return 'COLLECTING';
  if (!(s.mean > J.min_mean_bps) || !((s.t ?? 0) >= J.min_t)) return 'FAIL';
  if (s.days == null) return 'PASS';                 // source without timestamps: single trade t only
  if (s.days < J.min_days) return 'COLLECTING';
  return (s.t_day ?? 0) >= J.min_t ? 'PASS' : 'FAIL';
}
const pv = (venues) => venues.some((v) => POINTS_VENUES.includes(v));
const row = (src, version, grade, s, venues, extra = {}) => {
  const verdict = grade === 'screen' || grade === 'descriptive' ? 'SCREEN' : oppJudge(s);
  return { src, version, grade: verdict === 'PASS' ? 'proven' : grade, n: s?.n ?? 0, mean_net_bps: s?.mean ?? null, t: s?.t ?? null, win_pct: s?.win_pct ?? null, days: s?.days ?? null, t_day: s?.t_day ?? null, verdict, venues: [...new Set(venues)].sort(), points_venue: pv(venues), candidates: [], note: null, ...extra };
};
const groupBy = (a, k) => a.reduce((m, x) => ((m[k(x)] ||= []).push(x), m), {});

// gr-2 forward check (owner 2026-12-01 "새 데이터로 7일 확인"): the RWA slice of gaprec-1 passed t_day (108 trades, 11 days,
// t_day 2.61) but was picked after seeing the results. This row counts only RWA trades entered after `from`, judged by the
// same oj-1 rule, so a PASS here is out of sample. Measurement only: the recorder and its rules are unchanged.
export const GR2 = Object.freeze({ version: 'gaprec-1:rwa-fwd', base: 'gaprec-1', cat: 'RWA', from: Date.parse('2026-11-30T15:45:00Z') });
const gvenues = (ts) => ts.flatMap((t) => String(t.key || '').split(/[|:>]/).filter((x) => /^[a-z_]+$/.test(x)));
const gstats = (ts) => statsDaily(ts.map((t) => ({ x: t.pnl_bps, at: t.exit_T ?? t.entry_T })));

// gaprec/trades.jsonl: funding gap carry forward records, one row per rule version
export function fromGaprec(trades = [], F = GR2) {
  const rows = Object.entries(groupBy(trades, (t) => t.v || 'gaprec')).map(([v, ts]) => row('gaprec', v, 'paper', gstats(ts), gvenues(ts)));
  const fwd = trades.filter((t) => t.v === F.base && t.cat === F.cat && Number(t.entry_T) >= F.from);
  rows.push(row('gaprec', F.version, 'paper', gstats(fwd), fwd.length ? gvenues(fwd) : ['extended', 'lighter'], { note: `RWA only, entries since ${new Date(F.from).toISOString().slice(0, 16)}Z (out of sample)` }));
  return rows;
}
// gr-3 gaprec RWA pair book (gaplive_book.json): the same entries taken at the real touch with taker fees, split by
// mode. Net in bp of one leg's notional. Shows how much of the recorder's edge survives actual execution.
export function fromGr(book) {
  if (!book) return [];
  const closed = (book.closed || []).filter((c) => Number.isFinite(c?.net) && c.usd > 0);
  return ['dry', 'live'].filter((m) => m === book.mode || closed.some((c) => c.mode === m)).map((m) => {
    const cs = closed.filter((c) => c.mode === m), s = statsDaily(cs.map((c) => ({ x: c.net / c.usd * 1e4, at: c.out ?? c.at })));
    const tot = book.tot?.[m] || {};
    return row('gaplive', `gr-3 ${m}`, 'paper', s, ['extended', 'lighter'], { note: `closed ${cs.length}, net $${r(tot.net ?? 0, 4)}, open ${Object.values(book.open || {}).filter((o) => o.mode === m).length}` });
  });
}
// arb/trades.jsonl: fcarb-2 cross venue arb paper, split by mode
export function fromFcarb(trades = []) {
  return Object.entries(groupBy(trades, (t) => `${t.v}:${t.mode}`)).map(([v, ts]) => row('fcarb', v, 'paper', statsDaily(ts.map((t) => ({ x: t.pnl_bp, at: t.t_close }))), ts.flatMap((t) => [t.L, t.S])));
}
// arb/carry_qualify.json: carries that passed the 24h coverage and net screen (no fills yet)
export function fromCarryQualify(q) {
  if (!q) return [];
  const list = q.qualified || [];
  return [row('carry_qualify', 'cq', 'screen', { n: list.length, mean: stats(list.map((x) => x.net_bp)).mean }, list.flatMap((x) => [x.L, x.S]), {
    candidates: list.slice(0, 5).map((x) => ({ coin: x.coin, L: x.L, S: x.S, net_bp: x.net_bp, cost_bp: x.cost_bp })),
    note: `counts ${JSON.stringify(q.counts || {})}`,
  })];
}
// volfarm paper / live books: a points farm, so the number is net $ per volume traded (bps of volume, t not defined)
export function vfNet(tot = {}) {
  if (Number.isFinite(tot.net) && (tot.cycles || 0) > 0) return tot.net;
  const n = (x) => (Number.isFinite(x) ? x : 0);
  return n(tot.funding) + n(tot.basis) - n(tot.fee ?? tot.fees) - n(tot.spread);
}
export function fromVf(book, name) {
  if (!book) return [];
  const tot = book.tot || {}, vol = typeof tot.vol === 'object' ? Object.values(tot.vol).reduce((s, x) => s + (Number(x) || 0), 0) : Number(tot.vol) || 0;
  const net = vfNet(tot);
  return [row('volfarm', `${name}:${book.version || '?'}`, 'paper', { n: tot.cycles || 0, mean: vol > 0 ? r((net / vol) * 1e4) : null, t: null }, ['pacifica', 'ondo'], {
    verdict_kind: 'cost_per_volume', note: `cycles ${tot.cycles ?? 0}, net $${r(net, 4)}, vol $${vol}, open ${book.open ? (book.open.coin || 'yes') : 'none'}`,
  })];
}
// scalp/entryscan.json: es-1 conditions, forward n of the watched ones
export function fromEntryscan(es) {
  if (!es) return [];
  return (es.watch || []).map((w) => row('entryscan', `${es.version}:${w.cond}`, 'paper', { n: w.fwd?.n || 0, mean: w.fwd?.mean ?? null, t: null }, [], { note: `backtest test n ${es.passed?.find((p) => p.cond === w.cond)?.test?.n ?? '?'} mean ${es.passed?.find((p) => p.cond === w.cond)?.test?.mean ?? '?'}bp` }));
}
// fx-1 paper book
export function fromFx(book) {
  if (!book) return [];
  return [row('fx', book.version, 'paper', statsDaily((book.closed || []).map((c) => ({ x: c.net_bps, at: c.t_close }))), ['pacifica'], {
    candidates: Object.values(book.open || {}).map((o) => ({ coin: o.coin, side: o.side, f_bph: o.f_bph })),
    note: `open ${Object.keys(book.open || {}).length}`,
  })];
}
// swan /api/venues/summary gaps: market view only (fcarb already trades these pairs, so no fills counted here)
export function fromSummaryGaps(summary) {
  const gaps = (summary?.gaps || []).filter((g) => g.executable && Number.isFinite(g.net7_maker_bps));
  const top = [...gaps].sort((a, b) => b.net7_maker_bps - a.net7_maker_bps);
  const onPts = top.filter((g) => pv([g.long_venue, g.short_venue]));
  return [row('swan_gaps', 'summary', 'descriptive', { n: gaps.length, mean: stats(gaps.map((g) => g.net7_maker_bps)).mean }, gaps.flatMap((g) => [g.long_venue, g.short_venue]), {
    candidates: [...onPts.slice(0, 3), ...top.slice(0, 3)].filter((g, i, a) => a.indexOf(g) === i).map((g) => ({ coin: g.canonical, L: g.long_venue, S: g.short_venue, net7_maker_bps: r(g.net7_maker_bps), breakeven_maker_h: r(g.breakeven_maker_h) })),
    note: `executable ${gaps.length} of ${summary?.gaps_total ?? '?'}, ${onPts.length} touch a points venue`,
  })];
}

const GRADE = { proven: 0, paper: 1, screen: 2, descriptive: 3 };
export function buildLedger(parts) {
  return parts.flat().sort((a, b) => GRADE[a.grade] - GRADE[b.grade] || (b.mean_net_bps ?? -1e9) - (a.mean_net_bps ?? -1e9));
}
