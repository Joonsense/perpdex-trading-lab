// gs-1 gamma scalping paper (owner 2026-12-07 "감마 스캘핑 매우 마음에 들던데"). Paper only: no keys, no orders.
// Each daily cycle buys a Bybit ATM straddle (call + put, nearest daily expiry, 08:00 UTC) at the real ask, minimum size
// (ETH 0.1, BTC 0.01), and hedges its delta (Bybit ticker delta) with the linear perp at the real bid/ask + 5.5bp taker.
// Hedge rules run side by side on the same straddle: b10 / b20 (rehedge when |net delta| per straddle unit > band),
// h1 (rehedge every 60 min), none (no hedge). Settlement = intrinsic at the mean of the index samples taken in the last
// 30 min before expiry (Bybit delivers on a 30 min index TWAP; our samples are 5 min apart, so this is an estimate).
// Option fee = min(0.03% of index, 7% of option price) per leg. Run every 5 min by launchd com.perpdexlab.fcgs1.
// Report: node scripts/fcopp/gs1.mjs --report
import { fp, readJ, writeJ, appendL } from '../../lib/fcopp/store.mjs';
import fs from 'node:fs';

const COINS = { ETH: 0.1, BTC: 0.01 };
const VARIANTS = { b10: { band: 0.10 }, b20: { band: 0.20 }, h1: { every: 60 * 60e3 }, none: {} };
const PERP_FEE = 5.5e-4;
const STATE = fp('gs1/state.json'), LEDGER = fp('gs1/ledger.jsonl'), MARKS = fp('gs1/marks.jsonl');

const getJ = async (u) => {
  const r = await fetch(u, { signal: AbortSignal.timeout(12000) });
  if (!r.ok) throw new Error(`${r.status} ${u.slice(0, 70)}`);
  const j = await r.json();
  if (j.retCode !== 0) throw new Error(`bybit ${j.retCode} ${j.retMsg}`);
  return j.result;
};
const num = (x) => { const v = Number(x); return Number.isFinite(v) ? v : null; };
const optFee = (idx, px) => Math.min(3e-4 * idx, 0.07 * px);

async function market(coin) {
  const [ins, tk, perp] = await Promise.all([
    getJ(`https://api.bybit.com/v5/market/instruments-info?category=option&baseCoin=${coin}&limit=1000`),
    getJ(`https://api.bybit.com/v5/market/tickers?category=option&baseCoin=${coin}`),
    getJ(`https://api.bybit.com/v5/market/tickers?category=linear&symbol=${coin}USDT`),
  ]);
  const p = perp.list[0];
  return {
    ins: ins.list.filter((i) => i.status === 'Trading'),
    T: new Map(tk.list.map((t) => [t.symbol, t])),
    perp: { bid: num(p.bid1Price), ask: num(p.ask1Price), mark: num(p.markPrice), index: num(p.indexPrice) },
  };
}

function pickStraddle(m, now) {
  const S = m.perp.index;
  const exps = [...new Set(m.ins.map((i) => +i.deliveryTime))].filter((e) => e - now > 6 * 3600e3).sort((a, b) => a - b);
  for (const e of exps) {
    const xs = m.ins.filter((i) => +i.deliveryTime === e);
    const strikes = [...new Set(xs.map((i) => +i.symbol.split('-')[2]))].sort((a, b) => Math.abs(a - S) - Math.abs(b - S));
    for (const K of strikes.slice(0, 2)) {
      const c = xs.find((i) => +i.symbol.split('-')[2] === K && i.optionsType === 'Call');
      const pu = xs.find((i) => +i.symbol.split('-')[2] === K && i.optionsType === 'Put');
      const tc = m.T.get(c?.symbol), tp = m.T.get(pu?.symbol);
      if (num(tc?.ask1Price) > 0 && num(tp?.ask1Price) > 0) return { exp: e, K, call: c.symbol, put: pu.symbol, tc, tp };
    }
    return null;   // nearest valid expiry has no two sided ATM ask: skip this cycle rather than reach further out
  }
  return null;
}

function hedge(v, target, px, now) {
  const d = target - v.h;
  if (Math.abs(d) < 1e-9) return;
  const fill = d > 0 ? px.ask : px.bid;
  v.cash -= d * fill;
  v.fees += Math.abs(d) * fill * PERP_FEE;
  v.h = target; v.n += 1; v.last = now;
}

async function step(state, coin, now) {
  const m = await market(coin);
  const qty = COINS[coin];
  let pos = state.pos[coin];
  if (pos) {
    if (now >= pos.exp - 30 * 60e3 && now <= pos.exp + 5 * 60e3) (pos.idx ||= []).push(m.perp.index);
    if (now >= pos.exp) {
      const S = pos.idx?.length ? pos.idx.reduce((a, b) => a + b, 0) / pos.idx.length : m.perp.index;
      const intrinsic = Math.abs(S - pos.K) * qty;
      const res = {};
      for (const [k, v] of Object.entries(pos.v)) {
        const close = -v.h;   // flatten hedge at the settlement estimate, taker fee on it
        const cash = v.cash - close * S, fees = v.fees + Math.abs(close) * S * PERP_FEE;
        const pnl = intrinsic - pos.cost + cash - fees;
        res[k] = { pnl: +pnl.toFixed(4), pct: +(pnl / pos.cost * 100).toFixed(2), hedges: v.n, hedge_pnl: +(cash - fees).toFixed(4) };
      }
      appendL(LEDGER, { t: now, coin, exp: pos.exp, K: pos.K, qty, opened: pos.t, S_open: pos.S, S_settle: +S.toFixed(2), settle_samples: pos.idx?.length || 0,
        cost: pos.cost, iv_open: pos.iv, move_bp: +((S / pos.S - 1) * 1e4).toFixed(1), intrinsic: +intrinsic.toFixed(4), res });
      delete state.pos[coin];
      pos = null;
    }
  }
  if (!pos) {
    const s = pickStraddle(m, now);
    if (!s) return { coin, skip: 'no two sided ATM ask' };
    const ca = num(s.tc.ask1Price), pa = num(s.tp.ask1Price), idx = m.perp.index;
    const cost = (ca + pa + optFee(idx, ca) + optFee(idx, pa)) * qty;
    pos = state.pos[coin] = { t: now, exp: s.exp, K: s.K, call: s.call, put: s.put, S: idx, cost: +cost.toFixed(4),
      iv: +(((num(s.tc.ask1Iv) || 0) + (num(s.tp.ask1Iv) || 0)) / 2).toFixed(4), v: {} };
    for (const k of Object.keys(VARIANTS)) pos.v[k] = { h: 0, cash: 0, fees: 0, n: 0, last: 0 };
  }
  const tc = m.T.get(pos.call), tp = m.T.get(pos.put);
  if (!tc || !tp) return { coin, skip: 'position symbols missing from tickers' };
  const dU = num(tc.delta) + num(tp.delta);           // straddle delta per 1 coin of straddle
  const mark = (num(tc.markPrice) + num(tp.markPrice)) * qty;
  const out = { coin, exp: new Date(pos.exp).toISOString().slice(5, 13), K: pos.K, S: m.perp.index, delta: +dU.toFixed(3), cost: pos.cost, mark: +mark.toFixed(4), v: {} };
  if (now < pos.exp) {
    for (const [k, cfg] of Object.entries(VARIANTS)) {
      const v = pos.v[k], target = -dU * qty;
      if (cfg.band != null && Math.abs(dU + v.h / qty) > cfg.band) hedge(v, target, m.perp, now);
      else if (cfg.every && now - v.last >= cfg.every) hedge(v, target, m.perp, now);
    }
  }
  for (const [k, v] of Object.entries(pos.v)) {
    const upnl = mark - pos.cost + v.cash + v.h * m.perp.mark - v.fees;
    out.v[k] = { upnl: +upnl.toFixed(4), h: +v.h.toFixed(4), n: v.n };
  }
  return out;
}

function report() {
  const rows = fs.existsSync(LEDGER) ? fs.readFileSync(LEDGER, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  const st = readJ(STATE, { pos: {} });
  console.log(`gs-1 settled cycles: ${rows.length}`);
  for (const coin of Object.keys(COINS)) {
    const rs = rows.filter((r) => r.coin === coin);
    if (rs.length) {
      const line = Object.keys(VARIANTS).map((k) => {
        const xs = rs.map((r) => r.res[k]?.pct).filter((x) => x != null);
        const mu = xs.reduce((a, b) => a + b, 0) / xs.length;
        const usd = rs.reduce((a, r) => a + (r.res[k]?.pnl || 0), 0);
        return `${k} ${mu.toFixed(1)}% $${usd.toFixed(2)}`;
      }).join(' | ');
      console.log(` ${coin} n=${rs.length}  ${line}`);
    }
    const p = st.pos[coin];
    if (p) console.log(` ${coin} open K=${p.K} exp=${new Date(p.exp).toISOString().slice(5, 16)} cost=$${p.cost} iv=${p.iv} last=${JSON.stringify(st.last?.[coin]?.v || {})}`);
  }
}

if (process.argv.includes('--report')) { report(); process.exit(0); }

const now = Date.now();
const state = readJ(STATE, { pos: {} });
state.pos ||= {};
state.last ||= {};
let bad = 0;
for (const coin of Object.keys(COINS)) {
  try {
    const o = await step(state, coin, now);
    state.last[coin] = o;
    appendL(MARKS, { t: now, ...o });
  } catch (e) {
    bad += 1;
    console.error(new Date(now).toISOString(), coin, 'error', String(e.message || e).slice(0, 160));
  }
}
state.t = now;
writeJ(STATE, state);
console.log(new Date(now).toISOString(), 'gs1', JSON.stringify(state.last));
process.exit(bad === Object.keys(COINS).length ? 1 : 0);
