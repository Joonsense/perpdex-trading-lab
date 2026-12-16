// Points farm, paper only (owner 2026-11-18 "OI 를 유지하거나 뭐를 하거나 하면 포인트를 누적해서 쌓는것").
// Which exchange programs pay for held OI, which hedge earns the boost, and a paper book that holds the cheapest
// boosted hedge every hour and counts what it would have accrued: funding paid or received, spread paid on entry and
// exit, OI hours, boosted OI hours and volume. Points have no published USD value, so the book reports the cost per
// boosted OI hour and never a points to USD conversion.
// Pure except fetchLighter (public GET only). No key, no signature, no order path.
import { HOUR } from './config.mjs';

// Program registry. checked_on = the day the source page was read. Update by hand when a program page changes.
export const PROGRAMS = Object.freeze({
  lighter_rh: {
    venue: 'lighter_rh', name: 'Lighter on Robinhood Chain points', status: 'active', checked_on: '2026-11-18',
    source: 'https://docs.lighter.xyz/programs/lighter-on-robinhood-chain-points.md',
    pays_for: ['volume', 'positions_held', 'fees', 'non_usdg_collateral'], drop: 'weekly, Friday',
    hedge_boost: 2.5, partial_hedge_boost: 1.75, referral: 0.10, mobile_boost: [1, 2],
    // hedge direction by week. Outside these weeks the direction is unknown and the book keeps holding without boost.
    // W15 (read 2026-11-20): crypto keeps Core short / RH long, the RWA classes flip to Core long / RH short. A week with
    // `rules` gives the direction per class; the farm holds crypto only (CRYPTO below), so it reads rules.crypto.
    weeks: [
      { id: 'W13-W14', from: '2026-11-06T00:00:00Z', to: '2026-11-20T00:00:00Z', core: 'short', rh: 'long', classes: ['crypto', 'rwa_commodity_etf', 'rwa_preipo_equity'] },
      { id: 'W15', from: '2026-11-20T00:00:00Z', to: '2026-11-27T00:00:00Z', rules: { crypto: { core: 'short', rh: 'long' }, rwa_commodity_etf: { core: 'long', rh: 'short' }, rwa_preipo_equity: { core: 'long', rh: 'short' } } },
    ],
    // program page: standard to standard activity is not rewarded (a 0 fee Standard taker filling against a Standard
    // maker earns nothing for that fill). Positions held still count.
    standard_to_standard: 'not rewarded',
    // a separate exchange with its own account: USDG collateral on Robinhood Chain, API key index 4..156 or 158..254
    account: { chain: 'Robinhood Chain', collateral: 'USDG', chain_id: 466324, api: 'https://api.rh.lighter.xyz', keychain: 'fcvenue-lighter_rh-mainnet' },
  },
  // 2026-11-20: docs.lighter.xyz/programs lists only the RH points program, and the Points API is "Lighter on Robinhood
  // Chain only". Core is the hedge leg that earns the RH boost and earns nothing by itself.
  lighter_core: { venue: 'lighter', name: 'Lighter (Core) points', status: 'none', checked_on: '2026-11-20', source: 'https://docs.lighter.xyz/programs/readme.md', note: 'no Core points program; Core is only the hedge leg of the RH boost' },
  variational_omni: { venue: 'variational', name: 'Variational Omni points', status: 'active', checked_on: '2026-11-18', source: 'https://docs.variational.io/omni/rewards/points.md', drop: 'weekly, Friday 0:00 UTC', ends: 'no later than end of Q4 2026', note: 'metrics not disclosed' },
  extended: { venue: 'extended', name: 'Extended points', status: 'ended', checked_on: '2026-11-18', source: 'https://docs.extended.exchange/extended-resources/points', ended_at: '2026-11-06T00:00:00Z', note: '70M points distributed, final snapshot 2026-11-06 00:00 UTC' },
  // 2026-11-30 (owner "포인트 농사"): 10M points per week, weekly snapshot, formula not published, wash / sybil / multi account
  // trading excluded. Farmed by vf-1 (lib/fcopp/volfarm.mjs) as a hedged leg against Ondo.
  pacifica: { venue: 'pacifica', name: 'Pacifica points', status: 'active', checked_on: '2026-11-30', source: 'https://theblockverse.co/pacifica-points/', pool: '10,000,000 per week', pays_for: ['volume', 'unpublished'], note: 'wash, sybil and multi account trading excluded' },
  ondo: { venue: 'ondo', name: 'Ondo Perps points', status: 'active', checked_on: '2026-11-30', source: 'https://ondoperps.xyz/blog/earn-ondo-points', pool: '5,000,000 per week', pays_for: ['volume', 'open_interest'], note: 'score weighted share of weekly volume and OI' },
});

export const FARM = Object.freeze({
  version: 'farm-1',
  budget_usd: 2_000,        // ASSUMPTION when points.json has no budget_usd; split evenly as margin across the two legs
  leverage: 3,              // ASSUMPTION when points.json has no leverage
  horizon_h: 72,            // a rotation must pay back within this many hours
  rotate_x: 2,              // rotate only when the horizon gain beats the switch cost this many times
  max_gap_h: 2,             // an accrual gap longer than this is not counted (the scan was down)
  min_rh_volume: 1e6, min_core_volume: 5e6, max_spread_bps: 10, max_pairs: 24, keep_days: 14,
  fee_bps: 0,               // ASSUMPTION when points.json has no fee_bps: taker fee per leg per fill (Lighter standard account 0, Premium measured 2.8 in config ACCOUNT_TAKER)
});

// fc-plan stage 3 item 2: hold a pair only while its hedge receives funding (the boosted RH side is fixed by the program, so the
// condition picks the coin, not the side). NOT applied until owner writes points.json fund_side; then a held pair that starts paying is closed.
export const FUND_SIDE_PROPOSED = Object.freeze({ min_carry_7d_bph: 0, min_carry_now_bph: 0 });

const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
const r4 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 1e4) / 1e4);

// Crypto perps listed on both Lighter chains (checked 2026-11-20; orderBookDetails has no asset class field). From W15
// the RWA classes take the opposite hedge, so a symbol not on this list is flagged class_unknown instead of guessed.
export const CRYPTO = Object.freeze(['BTC', 'ETH', 'SOL', 'HYPE', 'XRP', 'SUI', 'LINK', 'AAVE', 'ENA', 'UNI', 'NEAR', 'TRX', 'ZEC', 'XMR', 'WLD', 'ZRO', 'LIT', 'PUMP', 'XPL']);

// hedge rule in force at time now for an asset class, or null when no published week covers it
export function boostAt(now = Date.now(), prog = PROGRAMS.lighter_rh, cls = 'crypto') {
  const w = prog.weeks.find((x) => now >= Date.parse(x.from) && now < Date.parse(x.to));
  if (!w) return null;
  const r = w.rules ? w.rules[cls] : (!w.classes || w.classes.includes(cls) ? w : null);
  return r ? { week: w.id, rh: r.rh, core: r.core, mult: prog.hedge_boost, until: w.to, cls } : null;
}

// Can idle money farm points for real right now? (owner 2026-11-20 "노는 자금 포인트 농사 허용, 하루 비용 상한없이 하지만,
// 그때그때 합리적으로"). Only an active program with a published hedge rule this hour and a keyed, funded account earns;
// anything else pays spread and funding for nothing, so the answer is blocked with reasons. keys = key NAMES present
// (never values), funded = { venue: equity usd }. No daily cost cap: each rotation still has to pay back rotate_x times
// within horizon_h (stepFarm), and the farm unwinds first when a validated trade needs the margin.
// fc-plan stage 3 items 9-10 (owner 2026-11-22 승인): real points spend caps. Over the day cap = no new rotation that KST day
// (holds stay); over the total cap = engine off until owner re-arms by hand. Cost unknown (ledger unreadable) = not ready.
export const FARM_LIVE_CAPS = Object.freeze({ leg_usd: 1000, day_cost_usd: 1, total_cost_usd: 10 });
export function farmLiveReady({ now = Date.now(), keys = [], funded = {}, prog = PROGRAMS.lighter_rh, minUsd = 20, cost = null, caps = FARM_LIVE_CAPS } = {}) {
  const why = [];
  if (!cost || !Number.isFinite(cost.day_usd) || !Number.isFinite(cost.total_usd)) why.push('points cost 미확인 (journal ledger unreadable)');
  else {
    if (cost.total_usd >= caps.total_cost_usd) why.push(`total cost cap: $${r2(cost.total_usd)} >= $${caps.total_cost_usd} (engine off, re-arm by hand)`);
    if (cost.day_usd >= caps.day_cost_usd) why.push(`day cost cap: $${r2(cost.day_usd)} >= $${caps.day_cost_usd} (no new rotation today)`);
  }
  if (prog.status !== 'active') why.push(`program ${prog.status}`);
  if (!boostAt(now, prog)) why.push('no hedge rule published for this week');
  if (!keys.some((k) => /^LIGHTER_RH_/.test(k))) why.push(`no RH account keys (${prog.account.keychain})`);
  if (!((funded.lighter_rh ?? 0) >= minUsd)) why.push(`RH account unfunded (${prog.account.collateral} on ${prog.account.chain}, $${r2(funded.lighter_rh ?? 0)} < $${minUsd})`);
  if (!((funded.lighter ?? 0) >= minUsd)) why.push(`Core hedge leg unfunded ($${r2(funded.lighter ?? 0)} < $${minUsd})`);
  const idle = Object.values(PROGRAMS).filter((p) => p.status !== 'active').map((p) => `${p.venue}:${p.status}`);
  return { ok: why.length === 0, why, idle_programs: idle };
}

// signed hourly funding as a fraction: positive = longs pay. Lighter history rows: rate in percent per hour + direction.
export const signedRate = (row) => (Number(row.rate) / 100) * (row.direction === 'short' ? -1 : 1);

// markets: [{ sym, rh:{funding_h, funding_7d_h, spread_bps, volume, mmf}, core:{...} }]
// carry for the boosted hedge (RH side and Core side from the week rule): the long leg pays its rate, the short leg receives.
// crypto = known crypto symbols; when given, any other symbol is flagged class_unknown (its hedge direction may differ)
export function rankPairs(markets, boost, notional, { crypto = null, fundSide = null, feeBps = FARM.fee_bps } = {}) {
  const rhSign = boost?.rh === 'short' ? -1 : 1; // long RH by default (W13/W14)
  const rows = [];
  for (const m of markets) {
    if (!m.rh || !m.core) continue;
    const flags = [];
    if (crypto && !crypto.includes(m.sym)) flags.push('class_unknown');
    if ((m.rh.volume ?? 0) < FARM.min_rh_volume) flags.push('thin_rh');
    if ((m.core.volume ?? 0) < FARM.min_core_volume) flags.push('thin_core');
    if (!(m.rh.spread_bps <= FARM.max_spread_bps) || !(m.core.spread_bps <= FARM.max_spread_bps)) flags.push('wide_spread');
    const carry7 = rhSign * ((m.core.funding_7d_h ?? 0) - (m.rh.funding_7d_h ?? 0)); // fraction per hour, + = the hedge earns
    const carryNow = rhSign * ((m.core.funding_h ?? 0) - (m.rh.funding_h ?? 0));
    if (fundSide && (carry7 * 1e4 < fundSide.min_carry_7d_bph || carryNow * 1e4 < fundSide.min_carry_now_bph)) flags.push('pays_funding');
    const spreadBps = (m.rh.spread_bps ?? 0) + (m.core.spread_bps ?? 0); // half spread in, half spread out, on both legs
    const feeRtBps = 4 * (Number(feeBps) || 0);                          // two legs, each entered and exited
    const rtBps = spreadBps + feeRtBps;
    const day = carry7 * 24 * notional;
    const mmf = Math.max(m.rh.mmf ?? 0, m.core.mmf ?? 0);
    rows.push({ sym: m.sym, ok: !flags.length, flags, carry_7d_bph: r4(carry7 * 1e4), carry_now_bph: r4(carryNow * 1e4), rt_cost_bps: r2(rtBps),
      rt_cost_usd: r2((rtBps / 1e4) * notional), spread_rt_usd: r4((spreadBps / 1e4) * notional), fee_rt_usd: r4((feeRtBps / 1e4) * notional), carry_day_usd: r2(day), horizon_usd: r2(carry7 * FARM.horizon_h * notional - (rtBps / 1e4) * notional), mmf });
  }
  return rows.sort((a, b) => (b.ok - a.ok) || (b.horizon_usd - a.horizon_usd));
}

export function farmCfg(cfg = {}) {
  const budget = Number(cfg.budget_usd) > 0 ? Number(cfg.budget_usd) : FARM.budget_usd;
  const lev = Number(cfg.leverage) > 0 ? Math.min(10, Number(cfg.leverage)) : FARM.leverage;
  const fs0 = cfg.fund_side && typeof cfg.fund_side === 'object' ? cfg.fund_side : null;
  const fundSide = fs0 ? { min_carry_7d_bph: Number(fs0.min_carry_7d_bph) || 0, min_carry_now_bph: Number(fs0.min_carry_now_bph) || 0 } : null;
  const fee = Number(cfg.fee_bps) >= 0 && cfg.fee_bps !== null && cfg.fee_bps !== '' ? Number(cfg.fee_bps) : FARM.fee_bps;
  return { budget_usd: budget, leverage: lev, notional: (budget / 2) * lev, assumed: !(Number(cfg.budget_usd) > 0) || !(Number(cfg.leverage) > 0),
    fund_side: fundSide, fee_bps: fee, fee_assumed: !(Number(cfg.fee_bps) >= 0 && cfg.fee_bps !== null && cfg.fee_bps !== ''), separate: cfg.separate === true };
}

// liquidation distance of one leg with isolated margin = 1/leverage minus maintenance
export const liqDistPct = (lev, mmf = 0) => r2((1 / lev - mmf) * 100);

export function newFarm(now = Date.now()) {
  return { version: FARM.version, mode: 'paper', started_at: now, last_at: null, pos: null,
    totals: { hours: 0, oi_usd_h: 0, boosted_oi_usd_h: 0, funding_usd: 0, spread_usd: 0, fee_usd: 0, volume_usd: 0, rotations: 0, gaps: 0 }, hourly: [] };
}

// one tick: accrue the held position for the elapsed time, then hold, enter or rotate.
export function stepFarm(farm, ranked, boost, cfg, now = Date.now()) {
  const events = [];
  const ev = (kind, x) => events.push({ at: new Date(now).toISOString(), kind, ...x });
  const c = farmCfg(cfg);
  const T = farm.totals;
  const bySym = new Map(ranked.map((r) => [r.sym, r]));
  // 1. accrue
  if (farm.pos && farm.last_at) {
    const dtH = (now - farm.last_at) / HOUR;
    if (dtH > FARM.max_gap_h) { T.gaps++; ev('gap', { hours: r2(dtH) }); }
    else if (dtH > 0) {
      const cur = bySym.get(farm.pos.sym);
      const carryH = cur ? cur.carry_now_bph / 1e4 : 0;
      const mult = boost && farm.pos.rh === boost.rh ? boost.mult : 1;
      const fund = carryH * dtH * farm.pos.notional;
      T.hours += dtH; T.oi_usd_h += 2 * farm.pos.notional * dtH; T.boosted_oi_usd_h += 2 * farm.pos.notional * dtH * mult; T.funding_usd += fund;
      farm.pos.funding_usd = (farm.pos.funding_usd ?? 0) + fund; farm.pos.hours = (farm.pos.hours ?? 0) + dtH;
      farm.hourly.push({ at: now, sym: farm.pos.sym, h: r2(dtH), mult, funding_usd: r4(fund), carry_bph: cur?.carry_now_bph ?? null });
    }
  }
  // 2. decide
  const best = ranked.find((r) => r.ok);
  const rhSide = boost?.rh ?? 'long', coreSide = boost?.core ?? 'short';
  const open = (r, why) => {
    farm.pos = { sym: r.sym, rh: rhSide, core: coreSide, notional: c.notional, entry_at: now, entry_cost_usd: r2(r.rt_cost_usd / 2), hours: 0, funding_usd: 0 };
    T.spread_usd += (r.spread_rt_usd ?? r.rt_cost_usd) / 2; T.fee_usd = (T.fee_usd ?? 0) + (r.fee_rt_usd ?? 0) / 2; T.volume_usd += 2 * c.notional;
    ev(why, { sym: r.sym, rh: rhSide, core: coreSide, notional: r2(c.notional), carry_7d_bph: r.carry_7d_bph, cost_usd: r2(r.rt_cost_usd / 2), liq_pct: liqDistPct(c.leverage, r.mmf) });
  };
  const close = (exitCost, why, cur = null) => {
    const p = farm.pos;
    const fee = cur?.fee_rt_usd != null ? cur.fee_rt_usd / 2 : 0;
    T.spread_usd += exitCost - fee; T.fee_usd = (T.fee_usd ?? 0) + fee; T.volume_usd += 2 * p.notional;
    ev('exit', { sym: p.sym, why, hours: r2(p.hours), funding_usd: r2(p.funding_usd), cost_usd: r2(exitCost) });
    farm.pos = null;
  };
  if (!farm.pos) { if (best) open(best, 'enter'); }
  else {
    const cur = bySym.get(farm.pos.sym);
    const exitCost = cur ? cur.rt_cost_usd / 2 : 0;
    if (boost && farm.pos.rh !== boost.rh) { close(exitCost, 'boost_flipped', cur); if (best) open(best, 'enter'); T.rotations++; }
    // fc-plan stage 3: with fund_side on, a held pair whose hedge now pays funding is closed (points never keep a paying position)
    else if (cur?.flags?.includes('pays_funding')) { close(exitCost, 'pays_funding', cur); if (best) { open(best, 'enter'); T.rotations++; } }
    else if (best && best.sym !== farm.pos.sym) {
      const curCarry = cur ? cur.carry_7d_bph / 1e4 : 0;
      const gain = (best.carry_7d_bph / 1e4 - curCarry) * FARM.horizon_h * farm.pos.notional;
      const switchCost = exitCost + best.rt_cost_usd / 2;
      if (gain > FARM.rotate_x * switchCost) { close(exitCost, 'rotate', cur); open(best, 'rotate'); T.rotations++; events.at(-1).gain_usd = r2(gain); }
    }
    if (farm.pos && farm.pos.notional !== c.notional) ev('resize_pending', { from: farm.pos.notional, to: r2(c.notional) });
  }
  // bounded state
  const cut = now - FARM.keep_days * 86_400_000;
  farm.hourly = farm.hourly.filter((h) => h.at >= cut);
  farm.last_at = now;
  return { farm, events };
}

// cost per 1,000 boosted OI dollar hours (funding paid net + spread). Negative = the hedge earned money while farming.
// Costs only. A points USD value is never computed here, so a loss is never shown as offset by points (fc-plan stage 3 item 2).
// observed = points owner read off the venue ([{ program, week, points }]), for cost per point; none = 미확인 (null).
export function farmSummary(farm, observed = []) {
  const T = farm.totals;
  const fee = T.fee_usd ?? 0;
  const net = T.funding_usd - T.spread_usd - fee;
  const pts = (observed || []).reduce((a, o) => a + (Number(o?.points) > 0 ? Number(o.points) : 0), 0);
  return { hours: r2(T.hours), oi_usd_h: r2(T.oi_usd_h), boosted_oi_usd_h: r2(T.boosted_oi_usd_h), funding_usd: r2(T.funding_usd), spread_usd: r2(T.spread_usd),
    fee_usd: r2(fee), net_usd: r2(net), volume_usd: r2(T.volume_usd), rotations: T.rotations, gaps: T.gaps,
    notional_x_hours: r2(T.oi_usd_h),                                                        // both legs, notional × hours held
    net_cost_per_k_volume: T.volume_usd > 0 ? r4((-net / T.volume_usd) * 1000) : null,     // $ cost per $1k traded, + = costs money
    cost_per_k_boosted_h: T.boosted_oi_usd_h > 0 ? r4((-net / T.boosted_oi_usd_h) * 1000) : null,
    points_observed: pts > 0 ? pts : null,
    cost_per_point: pts > 0 ? r4(-net / pts) : null };                                       // null = 미확인 (no points read off the venue yet)
}

const won = (x) => `${x >= 0 ? '+' : ''}$${r2(x)}`;
// Telegram only for entry, rotation, exit and gaps. Korean, no emojis.
export function farmText(events, farm) {
  const lines = [];
  for (const e of events) {
    if (e.kind === 'enter' || e.kind === 'rotate') lines.push(`[모의 포인트] ${e.kind === 'enter' ? '진입' : '교체'} ${e.sym} RH ${e.rh === 'long' ? '롱' : '숏'} / Core ${e.core === 'long' ? '롱' : '숏'} 각 $${e.notional}, 7일 캐리 ${e.carry_7d_bph}bp/h, 청산 거리 ${e.liq_pct}%${e.gain_usd != null ? `, 72시간 이득 $${e.gain_usd}` : ''}`);
    if (e.kind === 'exit') lines.push(`[모의 포인트] 정리 ${e.sym} (${e.why}) ${e.hours}시간 펀딩 ${won(e.funding_usd)}`);
    if (e.kind === 'gap') lines.push(`[모의 포인트] 적립 공백 ${e.hours}시간 (스캔 멈춤, 이 구간은 세지 않음)`);
  }
  if (!lines.length) return null;
  const s = farmSummary(farm);
  lines.push(`누적 ${s.hours}시간, 부스트 OI ${Math.round(s.boosted_oi_usd_h)} $h, 순비용 ${won(-s.net_usd)}`);
  return lines.join('\n');
}

// desk activity per venue against the program registry (volume and OI the paper desk would have produced there)
export function deskOnPrograms(deskEvents = [], desk = null) {
  const v = {};
  const add = (venue, k, x) => { const r = v[venue] ??= { venue, volume_usd: 0, open_oi_usd: 0, opens: 0, closes: 0 }; r[k] += x; };
  for (const e of deskEvents) {
    if (e.kind !== 'open' && e.kind !== 'close') continue;
    for (const l of e.legs || []) { add(l.venue, 'volume_usd', l.notional ?? 0); add(l.venue, e.kind === 'open' ? 'opens' : 'closes', 1); }
  }
  for (const p of Object.values(desk?.positions || {})) for (const l of p.legs) add(l.venue, 'open_oi_usd', l.notional ?? 0);
  return Object.values(v).map((r) => {
    const prog = Object.values(PROGRAMS).find((p) => p.venue === r.venue);
    return { ...r, program: prog?.name ?? null, status: prog?.status ?? 'none' };
  });
}

// Executable Core vs RH gap from top of book (sell the rich bid, buy the cheap ask). Fees are 0 on both, so a positive
// value is money at entry before the exit. The 8 day candle check (last trade closes) looked far too good to trust;
// this hourly record is the test that decides it.
export function bookGaps(markets, at = Date.now()) {
  const out = [];
  for (const m of markets) {
    const r = m.rh, c = m.core;
    if (!(r?.bid && r?.ask && c?.bid && c?.ask)) continue;
    const mid = (r.bid + r.ask + c.bid + c.ask) / 4;
    const rhRich = ((r.bid - c.ask) / mid) * 1e4, coreRich = ((c.bid - r.ask) / mid) * 1e4;
    out.push({ at, sym: m.sym, gap_bps: r2(Math.max(rhRich, coreRich)), rich: rhRich >= coreRich ? 'rh' : 'core', mid_gap_bps: r2((((r.bid + r.ask) - (c.bid + c.ask)) / 2 / mid) * 1e4) });
  }
  return out.sort((a, b) => b.gap_bps - a.gap_bps);
}

// ---- public data (GET only) ----
export const LIGHTER = Object.freeze({ core: 'https://mainnet.zklighter.elliot.ai', rh: 'https://api.rh.lighter.xyz' });
async function getJ(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.json();
}
async function side(host, m, now) {
  const s = Math.floor(now / 1000);
  const [f, ob] = await Promise.all([
    getJ(`${host}/api/v1/fundings?market_id=${m.market_id}&resolution=1h&start_timestamp=${s - 7 * 86400}&end_timestamp=${s}&count_back=200`),
    getJ(`${host}/api/v1/orderBookOrders?market_id=${m.market_id}&limit=1`),
  ]);
  const rows = (f.fundings || []).slice(-168);
  const rates = rows.map(signedRate).filter(Number.isFinite);
  const bid = Number(ob.bids?.[0]?.price), ask = Number(ob.asks?.[0]?.price);
  const mid = (bid + ask) / 2;
  return { market_id: m.market_id, funding_h: rates.at(-1) ?? null, funding_7d_h: rates.length ? rates.reduce((a, b) => a + b, 0) / rates.length : null, n: rates.length,
    bid: bid > 0 ? bid : null, ask: ask > 0 ? ask : null, spread_bps: bid > 0 && ask > 0 ? ((ask - bid) / mid) * 1e4 : null, volume: Number(m.daily_quote_token_volume) || 0, mmf: (Number(m.maintenance_margin_fraction) || 0) / 1e4, mark: Number(m.mark_price) || null };
}
// symbols listed as active perps on both chains, the most liquid first; returns markets for rankPairs
export async function fetchLighter(now = Date.now(), max = FARM.max_pairs) {
  const [core, rh] = await Promise.all([getJ(`${LIGHTER.core}/api/v1/orderBookDetails`), getJ(`${LIGHTER.rh}/api/v1/orderBookDetails`)]);
  const live = (d) => new Map((d.order_book_details || []).filter((m) => m.market_type === 'perp' && m.status === 'active' && !m.is_frozen).map((m) => [m.symbol, m]));
  const C = live(core), R = live(rh);
  const both = [...R.keys()].filter((s) => C.has(s))
    .sort((a, b) => Math.min(Number(R.get(b).daily_quote_token_volume), Number(C.get(b).daily_quote_token_volume)) - Math.min(Number(R.get(a).daily_quote_token_volume), Number(C.get(a).daily_quote_token_volume)))
    .slice(0, max);
  const out = [], errors = [];
  for (const sym of both) {
    try { const [r, c] = await Promise.all([side(LIGHTER.rh, R.get(sym), now), side(LIGHTER.core, C.get(sym), now)]); out.push({ sym, rh: r, core: c }); }
    catch (e) { errors.push(`${sym}: ${e.message}`); }
  }
  return { at: now, listed_both: [...R.keys()].filter((s) => C.has(s)).length, markets: out, errors };
}

// Points routing (owner 2026-11-30 option A "비용이 비슷하면 Pacifica·Ondo 로"): a scalp signal that can go to several venues
// goes to a points venue when its round trip cost is within band_bps of the cheapest one; otherwise the cheapest venue
// keeps first place. Cost never gets worse than band_bps for the points. Items carry {v, cost} (bp round trip).
export const POINTS_ROUTE = Object.freeze({ band_bps: 1, venues: ['pacifica', 'ondo'] });
export function pointsCostOrder(items, R = POINTS_ROUTE) {
  const cost = (x) => (Number.isFinite(x?.cost) ? x.cost : 99);
  const byCost = [...items].sort((a, b) => cost(a) - cost(b));
  if (!byCost.length) return byCost;
  const lo = cost(byCost[0]);
  const near = (x) => R.venues.includes(x.v) && cost(x) <= lo + R.band_bps;
  return [...byCost.filter(near), ...byCost.filter((x) => !near(x))];
}
