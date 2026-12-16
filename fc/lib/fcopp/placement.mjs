// Capital placement (owner 2026-11-18 "어떤 체인에 어떤 토큰을 넣어둘까 ... 적용하고 할수있는방식"). Local only.
// Pure: input = closed paper trades (replay + forward), the discovery state and a budget; output = how much to keep on
// which venue, on which chain and in which token, plus the moves from the current holdings and a paper capacity check.
//
// Rules, fixed here and never tuned on outcomes (a change is a new PLACE.version):
//   1. Only trades that could be real count: clean tier, and the trade sits in a bucket with evidence, either an active
//      discovery item (found or candidate) or an EV bucket whose replay passes the EV gate bar (n and P from EV_RULES).
//   2. Each trade is split into legs (price gap and funding carry: two perp legs; spot vs perp: perp leg + full spot leg on
//      the same venue; shock: one perp leg). Perp legs tie up notional x perp_margin.
//   3. Per venue, the hourly sum of capital tied up by open target trades over the replay: the need is the 95th
//      percentile of that series times a safety buffer (margin calls, fills that do not close on time).
//   4. If the needs exceed the budget, venues are filled by expected excess dollars a day per dollar of need.
//   5. The hub chain is the chain from which the most target dollars can be deposited directly; the rest of the budget
//      waits there in the hub token. Where it is lent out is the SWAN yield rule, not this file.
// Nothing here signs, bridges or orders. "Apply" is a paper apply: the plan becomes the paper venue balances and later
// forward trades are checked against them (captured or missed for lack of capital). Real moves stay with owner and the
// hardware wallet, using the checklist this file prints.
import { RULES, HOUR } from './config.mjs';
import { EV_RULES, evTable, bucketKey, tierOf, hurdleBps } from './ev.mjs';
import { bucketsOf } from './discover.mjs';
import { CANON } from '../token-canon.mjs';

export const PLACE = Object.freeze({
  version: 'place-1',
  pctl: 0.95,          // percentile of hourly tied up capital
  buffer: 1.5,         // safety multiple on top, ASSUMPTION
  min_venue_usd: 100,  // below this a venue is not worth a deposit (placement.json min_venue_usd overrides for a small pilot)
  min_trade_usd: 10,   // smallest trade size: venue minimum order sizes sit around 10 dollars, ASSUMPTION (check per market)
  ladder: [100, 250, 500, 1000, 2000, 5000, 10000], // budgets shown in the 'what more capital buys' table
  default_budget_usd: 10_000, // used until placement.json says otherwise, ASSUMPTION
  // trade size: placement.json trade_usd (owner 2026-11-19 "돈을 약간 작게 시작"). Signals and verdicts stay in bps; only the
  // dollars tied up and earned scale. Default = RULES.notional_usd, the size the paper books are kept at.
  idle_apy: EV_RULES.hurdle_apy,
});

// Deposit rails. checked_on = the day the cited page was read. from = chains a deposit can come from directly.
const LIGHTER_SRC = 'https://docs.lighter.xyz/developers/integration-guides/deposits-transfers-and-withdrawals.md';
const EXTENDED_SRC = 'https://docs.extended.exchange/extended-resources/account-operations/deposits-and-withdrawals';
export const RAILS = Object.freeze({
  hyperliquid: { kind: 'dex', chain: 'Hyperliquid L1', asset: 'USDC', from: ['Arbitrum'], withdraw_usd: 1, basis: 'docs',
    note: 'USDC 를 Arbitrum 에서 브리지로 입금, 출금은 Arbitrum 으로 1달러', source: 'https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/exchange-endpoint', checked_on: '2026-10-02' },
  lighter: { kind: 'dex', chain: 'Ethereum L2 (zk)', asset: 'USDC', from: ['Ethereum', 'Arbitrum', 'Base', 'Optimism', 'Polygon', 'BNB', 'Solana'], withdraw_usd: null, min_usd: 5, basis: 'docs',
    note: '선물 계정은 USDC 만 입금된다. 이더리움 직접 입금 또는 다른 체인에서 입금 주소(UDA) 경유, 최소 5달러', source: LIGHTER_SRC, checked_on: '2026-11-18' },
  extended: { kind: 'dex', chain: 'Starknet', asset: 'USDC', from: ['Ethereum', 'Arbitrum', 'Base', 'Arc', 'BNB', 'Polygon', 'Avalanche', 'Starknet'], withdraw_usd: null, basis: 'docs',
    note: 'EVM 지갑은 위 체인의 USDC 로 입금 (Rhino.fi 브리지, 400만 달러 미만 약 1분)', source: EXTENDED_SRC, checked_on: '2026-11-18' },
  variational: { kind: 'dex', chain: 'Arbitrum', asset: 'USDC', from: ['Arbitrum'], withdraw_usd: 0.1, basis: 'docs',
    note: 'Arbitrum 의 USDC 만, 입출금 각 0.1달러', source: 'https://docs.variational.io/omni/getting-started-with-omni', checked_on: '2026-11-18' },
  pacifica: { kind: 'dex', chain: 'Solana', asset: 'USDC', from: ['Solana'], withdraw_usd: 1, basis: 'docs',
    note: 'Solana 의 USDC, 출금 1달러', source: 'https://docs.pacifica.fi/trading-on-pacifica/deposits-and-withdrawals', checked_on: '2026-10-02' },
  bybit: { kind: 'cex', chain: 'Bybit 계정', asset: 'USDT', from: null, withdraw_usd: null, basis: 'book',
    note: '장부의 종목이 USDT 쌍이라 USDT. 입금망은 Bybit 입금 화면에서 고른다 (확인 필요)', source: 'https://www.bybit.com/en/help-center/article/Bybit-Withdrawal-Fees', checked_on: null },
});
const railOf = (v) => RAILS[v] ?? { kind: 'cex', chain: `${v} 계정`, asset: 'USDT', from: null, withdraw_usd: null, basis: 'unverified', note: '입금 체인·토큰 근거 없음 (확인 필요)', source: null, checked_on: null };

const r0 = (x) => Math.round(x);
const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);

// legs of one trade: [{ venue, usd }] at trade size n
export function legsOf(t, n = RULES.notional_usd) {
  const m = n * RULES.perp_margin;
  const parts = String(t.key || '').split(':');
  if (t.type === 'price_gap' || t.type === 'funding_carry') {
    const [a, b] = String(parts[1] || '').split('>');
    return a && b ? [{ venue: a, usd: m }, { venue: b, usd: m }] : [];
  }
  if (t.type === 'spot_perp' || t.type === 'spot_perp_real') return parts[1] ? [{ venue: parts[1], usd: m + n }] : [];
  if (t.type === 'shock') return parts[1] ? [{ venue: parts[1], usd: m }] : [];
  return [];
}

// which trades count (rule 1). Returns a predicate and the reasons it was built from.
export function targetRule(replay, forward, discoverItems = {}) {
  const active = new Set(Object.values(discoverItems).filter((it) => it.status === 'found' || it.status === 'candidate').map((it) => it.key));
  const ev = evTable(forward, replay);
  const evOk = new Set(ev.rows.filter((r) => r.tier === 'clean' && (r.verdict === 'go' || (r.replay.n >= EV_RULES.replay_min_n && r.replay.p_beats_hurdle >= EV_RULES.replay_min_p))).map((r) => r.key));
  const why = (t) => {
    if ((t.tier ?? tierOf(t.flags)) !== 'clean') return null;
    const d = bucketsOf(t).find((k) => active.has(k));
    if (d) return `discover:${d}`;
    return evOk.has(bucketKey(t)) ? `ev:${bucketKey(t)}` : null;
  };
  return { why, sources: { discover: [...active], ev: [...evOk] } };
}

const pctl = (xs, p) => { if (!xs.length) return 0; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };

// rule 2 and 3: per venue demand over the replay
export function demand(trades, why, n = RULES.notional_usd) {
  const T = trades.filter((t) => Number.isFinite(t.entry_T) && Number.isFinite(t.pnl_bps) && why(t));
  if (!T.length) return { hours: 0, venues: {} };
  const h0 = Math.floor(Math.min(...T.map((t) => t.entry_T)) / HOUR), h1 = Math.ceil(Math.max(...T.map((t) => t.exit_T ?? t.entry_T + HOUR)) / HOUR);
  const H = Math.max(1, h1 - h0), days = H / 24;
  const v = {};
  for (const t of T) {
    const excessUsd = (t.pnl_bps - hurdleBps(t.type, t.held_h ?? 1)) * n / 1e4;
    const legs = legsOf(t, n);
    const from = Math.floor(t.entry_T / HOUR) - h0, to = Math.max(from + 1, Math.ceil((t.exit_T ?? t.entry_T + HOUR) / HOUR) - h0);
    for (const l of legs) {
      const x = v[l.venue] ??= { venue: l.venue, series: new Float64Array(H), trades: 0, excess_usd: 0, by: {} };
      for (let h = from; h < Math.min(to, H); h++) x.series[h] += l.usd;
      x.trades++; x.excess_usd += excessUsd / legs.length; // a trade's excess is shared by its legs
      const src = why(t); x.by[src] = (x.by[src] || 0) + 1;
    }
  }
  const out = {};
  for (const [k, x] of Object.entries(v)) {
    const s = [...x.series], p = pctl(s, PLACE.pctl);
    out[k] = { venue: k, trades: x.trades, trades_day: r2(x.trades / days), p95_usd: r0(p), peak_usd: r0(Math.max(...s)), need_usd: r0(p * PLACE.buffer),
      excess_usd_day: r2(x.excess_usd / days), sources: Object.entries(x.by).sort((a, b) => b[1] - a[1]).map(([s, n]) => ({ s, n })) };
  }
  return { hours: H, days: r2(days), venues: out };
}

// rule 4 and 5
export function allocate(dem, budgetUsd, minV = PLACE.min_venue_usd) {
  const rows = Object.values(dem.venues).filter((d) => d.need_usd >= minV && d.excess_usd_day > 0)
    .map((d) => ({ ...d, score: d.excess_usd_day / d.need_usd }))
    .sort((a, b) => b.score - a.score);
  let left = budgetUsd;
  const venues = rows.map((d) => {
    const usd = Math.max(0, Math.min(d.need_usd, left));
    left -= usd;
    const rail = railOf(d.venue);
    return { venue: d.venue, target_usd: r0(usd), need_usd: d.need_usd, filled: r2(d.need_usd ? usd / d.need_usd : 0), trades_day: d.trades_day, p95_usd: d.p95_usd, peak_usd: d.peak_usd,
      excess_usd_day: d.excess_usd_day, score: r2(d.score * 1000), chain: rail.chain, asset: rail.asset, from: rail.from, kind: rail.kind, basis: rail.basis, note: rail.note, source: rail.source, checked_on: rail.checked_on, sources: d.sources.slice(0, 3) };
  }).filter((x) => x.target_usd >= minV);
  const skipped = Object.values(dem.venues).filter((d) => !venues.some((x) => x.venue === d.venue))
    .map((d) => ({ venue: d.venue, need_usd: d.need_usd, excess_usd_day: d.excess_usd_day, why: d.excess_usd_day <= 0 ? 'no_excess' : d.need_usd < minV ? 'too_small' : 'budget' }));
  // hub chain: most target dollars that can be deposited from it directly
  const reach = {};
  for (const x of venues) for (const c of x.from || []) reach[c] = (reach[c] || 0) + x.target_usd;
  const hub = Object.entries(reach).sort((a, b) => b[1] - a[1] || (a[0] === 'Arbitrum' ? -1 : 1))[0]?.[0] ?? 'Arbitrum';
  const placed = venues.reduce((a, x) => a + x.target_usd, 0);
  const idle = r0(Math.max(0, budgetUsd - placed));
  return { hub, hub_asset: 'USDC', budget_usd: budgetUsd, placed_usd: r0(placed), idle_usd: idle, idle_usd_day: r2(idle * PLACE.idle_apy / 365),
    excess_usd_day: r2(venues.reduce((a, x) => a + x.excess_usd_day * x.filled, 0)), venues, skipped };
}

const tokenOn = (asset, chain) => CANON.find((c) => c.family === asset && (c.chain === chain || c.chain === `${chain} One`))?.address ?? null;

// moves from the current holdings to the plan. holdings: [{ where: venue | 'wallet', chain, asset, usd }]
export function moves(plan, holdings = [], minV = PLACE.min_venue_usd) {
  const at = (v) => holdings.filter((h) => h.where === v).reduce((a, h) => a + (h.usd || 0), 0);
  const out = [];
  for (const x of plan.venues) {
    const d = x.target_usd - at(x.venue);
    if (Math.abs(d) < minV) continue;
    const direct = (x.from || []).includes(plan.hub);
    out.push({ venue: x.venue, dir: d > 0 ? 'deposit' : 'withdraw', usd: r0(Math.abs(d)), from: d > 0 ? `${plan.hub} 지갑 ${plan.hub_asset}` : `${x.venue}`, to: d > 0 ? `${x.venue} (${x.chain}, ${x.asset})` : `${plan.hub} 지갑`,
      route: direct ? 'direct' : x.kind === 'cex' ? 'cex_deposit_page' : 'bridge_first',
      check_on_device: { chain: d > 0 ? plan.hub : x.chain, token: d > 0 ? plan.hub_asset : x.asset, token_address: d > 0 ? tokenOn(plan.hub_asset, plan.hub) : null, max_usd: r0(Math.abs(d)),
        spender: '거래소 공식 앱이 보여 주는 입금 컨트랙트와 대조' },
      withdraw_usd: RAILS[x.venue]?.withdraw_usd ?? null, note: x.note });
  }
  // venues held but no longer in the plan come back to the hub
  for (const v of new Set(holdings.filter((h) => h.where !== 'wallet').map((h) => h.where))) {
    if (plan.venues.some((x) => x.venue === v) || at(v) < minV) continue;
    out.push({ venue: v, dir: 'withdraw', usd: r0(at(v)), from: v, to: `${plan.hub} 지갑`, route: 'withdraw', check_on_device: { chain: railOf(v).chain, token: railOf(v).asset, token_address: null, max_usd: r0(at(v)) }, withdraw_usd: RAILS[v]?.withdraw_usd ?? null, note: '계획에서 빠짐' });
  }
  return out;
}

// paper capacity check: forward target trades entered after the paper apply, in time order, against the paper balances
export function capacity(applied, forward, why) {
  if (!applied?.venues) return { applied: false };
  const n = applied.trade_usd ?? RULES.notional_usd;
  const T = forward.filter((t) => Number.isFinite(t.entry_T) && t.entry_T >= applied.at && why(t)).sort((a, b) => a.entry_T - b.entry_T);
  const open = [];
  let captured = 0, missed = 0, missedUsd = 0, capturedUsd = 0;
  const byVenue = {};
  for (const t of T) {
    for (let i = open.length - 1; i >= 0; i--) if (open[i].exit <= t.entry_T) open.splice(i, 1);
    const legs = legsOf(t, n);
    const used = (v) => open.reduce((a, o) => a + o.legs.filter((l) => l.venue === v).reduce((s, l) => s + l.usd, 0), 0);
    const short = legs.filter((l) => used(l.venue) + l.usd > (applied.venues[l.venue] || 0)).map((l) => l.venue);
    const ex = (t.pnl_bps - hurdleBps(t.type, t.held_h ?? 1)) * n / 1e4;
    if (short.length) { missed++; missedUsd += ex; for (const v of short) byVenue[v] = (byVenue[v] || 0) + 1; }
    else { captured++; capturedUsd += ex; open.push({ exit: t.exit_T ?? t.entry_T + HOUR, legs }); }
  }
  return { applied: true, applied_at: new Date(applied.at).toISOString(), trades: T.length, captured, missed, captured_excess_usd: r2(capturedUsd), missed_excess_usd: r2(missedUsd),
    short_by_venue: Object.entries(byVenue).sort((a, b) => b[1] - a[1]).map(([venue, n]) => ({ venue, n })) };
}

// everything at once
// Expected excess is linear in trade size (signals and costs are in bp), so one replay pass at the paper size gives the
// capital needed and the excess earned per dollar of trade size. 'auto' picks the largest size whose need fits the budget,
// capped at the size the paper books were validated at (larger fills are not evidenced by the top of book).
export function sizing(dem, budgetUsd, minV = PLACE.min_venue_usd) {
  const n0 = RULES.notional_usd;
  const vs = Object.values(dem.venues).filter((d) => d.excess_usd_day > 0);
  const needPer = vs.reduce((a, d) => a + d.need_usd, 0) / n0, exPer = vs.reduce((a, d) => a + d.excess_usd_day, 0) / n0;
  const fit = (B) => (needPer > 0 ? Math.min(n0, Math.floor(B / needPer)) : 0);
  const row = (B) => {
    const t = fit(B), ok = t >= PLACE.min_trade_usd && vs.every((d) => (d.need_usd / n0) * t >= minV);
    return { budget_usd: B, trade_usd: t, ok, why: ok ? null : t < PLACE.min_trade_usd ? 'below_min_trade' : 'below_min_venue', excess_usd_day: ok ? r2(exPer * t) : 0,
      apy_pct: ok ? r2(((exPer * t * 365) / B) * 100) : 0 };
  };
  return { need_per_trade_usd: r2(needPer), excess_per_trade_usd_day: Math.round(exPer * 1e6) / 1e6, auto_trade_usd: fit(budgetUsd), ladder: [...new Set([...PLACE.ladder, budgetUsd])].sort((a, b) => a - b).map(row) };
}

export function buildPlan({ replay, forward, discoverItems, budgetUsd = PLACE.default_budget_usd, tradeUsd = RULES.notional_usd, minVenueUsd = PLACE.min_venue_usd, holdings = [], applied = null }) {
  const rule = targetRule(replay, forward, discoverItems);
  const size = sizing(demand(replay, rule.why), budgetUsd, minVenueUsd);
  if (tradeUsd === 'auto') tradeUsd = Math.max(PLACE.min_trade_usd, size.auto_trade_usd || PLACE.min_trade_usd);
  const dem = demand(replay, rule.why, tradeUsd);
  const plan = allocate(dem, budgetUsd, minVenueUsd);
  return { version: PLACE.version, rules: PLACE, trade_usd: tradeUsd, sources: rule.sources, replay_days: dem.days, demand: Object.values(dem.venues).map(({ venue, trades, trades_day, p95_usd, peak_usd, need_usd, excess_usd_day }) => ({ venue, trades, trades_day, p95_usd, peak_usd, need_usd, excess_usd_day })),
    ...plan, min_venue_usd: minVenueUsd, sizing: size, moves: moves(plan, holdings, minVenueUsd), capacity: capacity(applied, forward, rule.why) };
}

// one line that changes only when the venue set or the hub changes (Telegram on transitions only)
export const planSig = (p) => `${p.hub}|${p.venues.map((x) => `${x.venue}:${x.asset}`).sort().join(',')}`;
export function planText(p) {
  if (!p.venues.length) return `자금 배치: 실주문 근거가 있는 묶음 없음. 예산 ${p.budget_usd}달러 전부 ${p.hub} ${p.hub_asset} 대기`;
  return `자금 배치 바뀜: ${p.venues.map((x) => `${x.venue} ${x.target_usd}달러 (${x.chain} ${x.asset})`).join(', ')}, 나머지 ${p.idle_usd}달러는 ${p.hub} ${p.hub_asset} 대기. 실제 이동은 하드웨어 지갑 수동`;
}
