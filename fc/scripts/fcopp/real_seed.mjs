#!/usr/bin/env node
// Reconstruct the replay spot_perp trades on Bybit as if executed for real: perp and spot legs at Bybit 1h kline
// opens (entry and exit hours), funding from Bybit settled history over the window, borrow interest for the short
// spot leg. Only trades that were executable are kept: Bybit lists the spot pair, the perp is not a scaled contract,
// and for long perp trades the coin is borrowable on Bybit margin. Public endpoints only, no keys, no orders.
// Limitation, recorded in the output: Bybit publishes no borrow rate history, so the rate is the one published when
// this runs, and borrowability is today's list. Writes FCOPP_DIR/replay/real_seed.json for the EV gate.
//   node scripts/fcopp/real_seed.mjs
import { fp, readJ, writeJ } from '../../lib/fcopp/store.mjs';
import { HOUR, RULES } from '../../lib/fcopp/config.mjs';
import { fetchBybit, bybitSettled, REAL_TYPE } from '../../lib/fcopp/spreal.mjs';

const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rp = readJ(fp('replay', 'paper.json'));
if (!rp?.trades?.length) { console.error('no replay book: run scripts/fcopp/run.mjs replay first'); process.exit(1); }
const src = rp.trades.filter((t) => t.type === 'spot_perp' && t.key.split(':')[1] === 'bybit');
const mkt = await fetchBybit();
const from = Math.min(...src.map((t) => t.entry_T)) - HOUR, to = Math.max(...src.map((t) => t.exit_T)) + HOUR;

async function opens(cat, sym) {
  const m = new Map();
  let end = to;
  for (let i = 0; i < 6; i++) {
    const j = await fetch(`https://api.bybit.com/v5/market/kline?category=${cat}&symbol=${sym}&interval=60&start=${from}&end=${end}&limit=1000`, { signal: AbortSignal.timeout(15_000) }).then((r) => r.json()).catch(() => null);
    const l = j?.result?.list || [];
    for (const x of l) m.set(+x[0], +x[1]);
    if (l.length < 1000) break;
    end = Math.min(...l.map((x) => +x[0])) - 1;
    await sleep(80);
  }
  return m;
}
async function funding(sym) {
  const out = [];
  let end = to;
  for (let i = 0; i < 10; i++) {
    const l = await bybitSettled(sym, from, end).catch(() => []);
    out.push(...l);
    if (l.length < 200) break;
    end = Math.min(...l.map((x) => x[0])) - 1;
  }
  return out;
}

const why = {}, no = (k) => { why[k] = (why[k] || 0) + 1; };
const cache = {};
const trades = [];
for (const t of src) {
  const sym = `${t.c}USDT`, side = t.key.endsWith('long_perp') ? 1 : -1;
  if (!mkt.spot[sym]) { no('no_bybit_spot'); continue; }
  if (side > 0 && !mkt.borrow[t.c]?.ok) { no('not_borrowable'); continue; }
  cache[sym] ||= { P: await opens('linear', sym), S: await opens('spot', sym), F: await funding(sym) };
  const { P, S, F } = cache[sym];
  const pe = P.get(t.entry_T), px = P.get(t.exit_T), se = S.get(t.entry_T), sx = S.get(t.exit_T);
  if (!(pe && px && se && sx)) { no('no_kline'); continue; }
  if (Math.abs(se / pe - 1) > 0.2) { no('price_scale_mismatch'); continue; } // a scaled or different asset under the same ticker
  const perp = side * (px / pe - 1) * 1e4, spot = -side * (sx / se - 1) * 1e4;
  const fund = -side * F.filter(([ts]) => ts > t.entry_T && ts <= t.exit_T).reduce((a, [, r]) => a + r, 0) * 1e4;
  const borrow = side > 0 ? mkt.borrow[t.c].hourly * t.held_h * 1e4 : 0;
  const pnl = perp + spot + fund - t.cost_bps - borrow;
  trades.push({ id: `${REAL_TYPE}:seed:${t.id}:${t.entry_T}`, key: `${t.c}:bybit:${side > 0 ? 'long_perp' : 'short_perp'}`, type: REAL_TYPE, c: t.c, sym,
    side: side > 0 ? 'long_perp' : 'short_perp', entry_T: t.entry_T, exit_T: t.exit_T, held_h: t.held_h, perp_bps: r2(perp), spot_bps: r2(spot), funding_bps: r2(fund),
    borrow_bps: r2(borrow), cost_bps: t.cost_bps, pnl_bps: r2(pnl), pnl_usd: r2((pnl / 1e4) * RULES.notional_usd), reason: t.reason,
    edge_bps: t.edge_bps, tier: 'clean', flags: [], funding_settled: true, from_replay: t.id });
}
const basis = { ko: 'Bybit 1시간 봉 시가로 체결, 정산 펀딩 실제값, 차입 이자율·차입 가능 여부는 재구성한 시점의 값 (과거 이력 비공개)', en: 'fills at Bybit 1h kline opens, settled funding, borrow rate and borrowability as published at build time (no public history)' };
writeJ(fp('replay', 'real_seed.json'), { at: new Date().toISOString(), basis, range: rp.range, source_trades: src.length, kept: trades.length, dropped: why, trades });
const sideSum = (s) => { const x = trades.filter((t) => t.side === s); return `${s} n ${x.length} avg ${x.length ? r2(x.reduce((a, t) => a + t.pnl_bps, 0) / x.length) : '·'}bp`; };
console.log(`bybit spot_perp replay trades ${src.length}, executable ${trades.length}, dropped ${JSON.stringify(why)}; ${sideSum('long_perp')}; ${sideSum('short_perp')}`);
