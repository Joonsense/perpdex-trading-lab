// fx-1: funding extreme fade on Pacifica, paper only (owner 2026-11-30 P2 "swan 신호를 페이퍼 칸으로").
// Trigger: |Pacifica funding| >= min_bph per hour and the cross venue median (swan summary coins[].f, Pacifica
// excluded) has the same sign with at least agree_x of that size. Position: take the side that receives funding (short
// when longs pay), hold hold_h hours on Pacifica marks, accrue Pacifica funding every step.
// Net bps = side x price move + funding received - cost_bps. All thresholds are PROPOSALS (owner approval before any live use).
// Pure: the runner passes marks, rates and medians.

export const FX1 = Object.freeze({
  version: 'fx-1',
  min_bph: 1,        // PROPOSAL: |funding| >= 1bp per hour on Pacifica
  agree_x: 0.5,      // PROPOSAL: cross venue median same sign and >= 0.5x the Pacifica size
  hold_h: 8,
  cost_bps: 10,      // ASSUMPTION: Pacifica taker 4bp x 2 + 1bp spread each side
  max_open: 6,
  max_gap_h: 2,      // a step gap longer than this accrues no funding (the runner was down)
  keep_closed: 2000,
});

const H = 3600_000;
const r = (x, d = 2) => Math.round(x * 10 ** d) / 10 ** d;
export const median = (a) => { const s = a.filter(Number.isFinite).sort((x, y) => x - y); if (!s.length) return null; const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

export const newFxBook = (now) => ({ version: FX1.version, started: now, open: {}, closed: [], last: null });

// candidates: [{coin, side, f_bph, med_bph}] where side -1 = short
export function fxSignals({ pf = {}, med = {} }, P = FX1) {
  const out = [];
  for (const [coin, f] of Object.entries(pf)) {
    const fb = f * 1e4, m = med[coin];
    if (!Number.isFinite(fb) || Math.abs(fb) < P.min_bph || !Number.isFinite(m)) continue;
    const mb = m * 1e4;
    if (Math.sign(mb) !== Math.sign(fb) || Math.abs(mb) < P.agree_x * Math.abs(fb)) continue;
    out.push({ coin, side: fb > 0 ? -1 : 1, f_bph: r(fb, 3), med_bph: r(mb, 3) });
  }
  return out.sort((a, b) => Math.abs(b.f_bph) - Math.abs(a.f_bph));
}

// one step: accrue, close what is due, open new signals. Returns {book, opened, closed}
export function stepFx(book, { marks = {}, pf = {}, med = {} }, now, P = FX1) {
  if (!book || book.version !== P.version) book = newFxBook(now);
  const opened = [], closed = [];
  for (const [coin, o] of Object.entries(book.open)) {
    const dt = (now - o.t_last) / H, f = pf[coin];
    if (dt > 0 && dt <= P.max_gap_h && Number.isFinite(f)) o.fund_bps = r(o.fund_bps + -o.side * f * 1e4 * dt, 4);
    o.t_last = now;
    const px = Number(marks[coin]);
    if (now - o.t_open >= P.hold_h * H && px > 0) {
      const move = o.side * (px / o.px - 1) * 1e4;
      const row = { v: P.version, coin, side: o.side, t_open: o.t_open, t_close: now, held_h: r((now - o.t_open) / H, 2), px_in: o.px, px_out: px, move_bps: r(move), fund_bps: r(o.fund_bps), cost_bps: P.cost_bps, net_bps: r(move + o.fund_bps - P.cost_bps), f_bph: o.f_bph, med_bph: o.med_bph };
      book.closed.push(row); closed.push(row); delete book.open[coin];
    }
  }
  for (const s of fxSignals({ pf, med }, P)) {
    if (Object.keys(book.open).length >= P.max_open) break;
    const px = Number(marks[s.coin]);
    if (book.open[s.coin] || !(px > 0)) continue;
    book.open[s.coin] = { ...s, px, t_open: now, t_last: now, fund_bps: 0 };
    opened.push(s);
  }
  if (book.closed.length > P.keep_closed) book.closed = book.closed.slice(-P.keep_closed);
  book.last = now;
  return { book, opened, closed };
}
