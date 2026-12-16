// Scalp paper engine (pure): every pre registered cell (rules.mjs) trades on paper on every coin, forward only, on the live
// bbo stream. Entry at the touch of the signal bar, exits checked on every quote: tp, stop, then time. Net bp after
// 2 x HL taker fee and 2 x SLIP_BPS (rules.mjs).
import { cells as gridCells, features, signal, exitBps, lowVolOk, FEE_BPS, SLIP_BPS } from './rules.mjs';
import { hourSide, hourExit } from './hourfix.mjs';

const r2 = (x) => Math.round(x * 100) / 100;
export const COST_BPS = 2 * FEE_BPS + 2 * SLIP_BPS;

export function makePaper({ cells = gridCells(), cost = COST_BPS, slip = SLIP_BPS } = {}) {
  const open = new Map();   // `${cell}|${coin}` -> position
  const coolUntil = new Map();  // same key -> bar time (s) before which the cell may not re-enter that coin
  let byId, Ls;
  // the active cells can change (evolver, lib/fcscalp/evolve.mjs): open positions of a dropped cell still run to their exit
  function setCells(list) {
    cells = list;
    byId = new Map(cells.map((c) => [c.id, c]));
    Ls = [...new Set(cells.map((c) => c.L))].sort((a, b) => a - b);
  }
  setCells(cells);

  // one closed 10 s bar for all coins: new entries. quote(coin) -> {bid, ask}; blocked(coin) -> reason or null
  // vg = vg-1 verdict (volgate.mjs): V cells open only in its low vol band; every entry carries the ratio (vr) for the split
  // fund(coin) = HL funding bp/h (hc-1 H cells, hourfix.mjs); undefined = no H entry for that coin
  function onBar({ t, series, quote, btcSide = 0, btc1h = 0, blocked = () => null, vg = null, fund = null }) {
    const opened = [];
    for (const coin of series.coins()) {
      const f = features(series.get(coin), Ls);
      if (!f) continue;
      const q = quote(coin);
      if (!q || !(q.bid > 0) || !(q.ask > 0)) continue;
      const why = blocked(coin);
      for (const c of cells) {
        const k = `${c.id}|${coin}`;
        if (open.has(k) || (coolUntil.get(k) || 0) > t) continue;
        const fu = c.H ? fund?.(coin) : undefined;
        const side = c.H ? hourSide(c, t, fu) : signal(c, f, btcSide, btc1h);
        if (!side || why) continue;
        if (c.V && !lowVolOk(vg)) continue;
        const ex = c.H ? hourExit(c, t, f.vol) : exitBps(c, f.vol, f.rng);
        if (!ex) continue;
        const { tp_bps, sl_bps, hold_s, trail } = ex;
        const px = side === 1 ? q.ask * (1 + slip / 1e4) : q.bid * (1 - slip / 1e4);
        const mid = (q.bid + q.ask) / 2;
        const pos = { cell: c.id, coin, side, ts_in: t, px, mid_in: mid, tp: tp_bps == null ? null : mid * (1 + side * tp_bps / 1e4), sl: mid * (1 - side * sl_bps / 1e4),
          exit_at: t + hold_s, tp_bps: tp_bps == null ? null : r2(tp_bps), sl_bps: r2(sl_bps), z: r2(f.by[c.L].z), imb: f.by[c.L].imb == null ? null : r2(f.by[c.L].imb), vol: r2(f.vol), spr: f.spr, ...(btc1h ? { b1h: btc1h } : {}), ...(vg?.ratio != null ? { vr: vg.ratio } : {}), ...(c.V ? { rng: r2(f.rng) } : {}), ...(c.H ? { fu } : {}), ...(trail ? { trail_act: trail.act_bps, trail_give: trail.give_bps, peak_bps: 0 } : {}) };
        open.set(k, pos);
        opened.push(pos);
      }
    }
    return opened;
  }

  // one quote: exits of that coin's positions. nowS for the time exit. -> closed trades
  function onQuote(coin, bid, ask, nowS) {
    const out = [];
    for (const [k, p] of open) {
      if (p.coin !== coin) continue;
      const mid = (bid + ask) / 2;
      let why = null;
      // T trail: favourable move from mid at entry, peak kept on the position (survives restore)
      const fav = p.side * (mid - p.mid_in) / p.mid_in * 1e4;
      if (p.trail_act > 0) p.peak_bps = r2(Math.max(p.peak_bps || 0, fav));
      // fc-plan 2 item 4: best and worst move while held (mid vs mid at entry), kept on the position
      p.mfe_bps = r2(Math.max(p.mfe_bps ?? 0, fav)); p.mae_bps = r2(Math.min(p.mae_bps ?? 0, fav));
      if (p.trail_act > 0 && p.peak_bps >= p.trail_act && fav <= p.peak_bps - p.trail_give) why = 'trail';
      else if (p.tp != null && (p.side === 1 ? mid >= p.tp : mid <= p.tp)) why = 'tp';
      else if (p.side === 1 ? mid <= p.sl : mid >= p.sl) why = 'sl';
      else if (nowS >= p.exit_at) why = 'time';
      if (!why) continue;
      const exit = p.side === 1 ? bid * (1 - slip / 1e4) : ask * (1 + slip / 1e4);
      const gross = p.side * (exit - p.px) / p.px * 1e4 + 2 * slip;   // slippage is booked once, in cost
      const tr = { ...p, ts_out: nowS, exit_px: exit, why, gross_bps: r2(gross), bps: r2(gross - cost), hold_s: nowS - p.ts_in };
      open.delete(k);
      const c = byId.get(p.cell);
      coolUntil.set(k, nowS + (c ? c.L * 10 : 60));
      out.push(tr);
    }
    return out;
  }

  // time exits for coins that stopped quoting (checked once per bar with the last known quote)
  function sweep(nowS, quote) {
    const out = [];
    const coins = new Set([...open.values()].filter((p) => nowS >= p.exit_at).map((p) => p.coin));
    for (const coin of coins) { const q = quote(coin); if (q) out.push(...onQuote(coin, q.bid, q.ask, nowS)); }
    return out;
  }

  // C4: the round trip charged on closes from now on (measured or approved conservative value)
  const setCost = (bps) => { if (Number.isFinite(bps) && bps > 0) cost = bps; };
  return { onBar, onQuote, sweep, setCells, setCost, cost: () => cost, cells: () => cells, open: () => [...open.values()], restore(list) { for (const p of list || []) open.set(`${p.cell}|${p.coin}`, p); } };
}
