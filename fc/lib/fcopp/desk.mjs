// Simulated auto trading desk (owner 2026-11-18 "자동거래도 진행되는 느낌을 원한다"). Mode is always paper.
// Pure: input = the forward paper books, the placement target rule and the paper venue balances; output = the desk state
// and the events of this tick (order, fill, close, skip). It behaves like the live desk would: it only trades buckets
// with evidence, sizes legs from the venue account, refuses an entry when the free balance on any leg is short, books
// the realized result back into the venue accounts and marks open positions every hour.
// There is no order, key, signature or network path in this file. Going live needs, in this order: the bucket passing the
// forward gate (candidate), trade only keys registered by owner, and the owner's approval. Until then live_ready lists what is
// missing and the desk keeps trading on paper.
import { RULES, HOUR } from './config.mjs';
import { legsOf, RAILS } from './placement.mjs';
import { legCheck, specOf, generousUsd, MIN_SIZE, REJECT_SIZE } from './minorder.mjs';

export const DESK = Object.freeze({ version: 'desk-1', mode: 'paper', keep_days: 14, feed_max: 300 });

// Situational leverage (owner 2026-11-20 "경우에 따라 레버리지를 써서 진입"). Paper only; exec stays 1x until owner approves.
// Leverage only frees margin, it never changes the dollar size, the pnl or the size guard (venue minimums are notional).
// Rule, deterministic: open at 1x when every leg fits; otherwise, only for hedged two perp leg books (price_gap,
// funding_carry), take the smallest whole leverage 2..max at which every leg's margin (notional / lev) fits the free
// balance, and only while the liquidation distance of one leg (1/lev - maintenance) stays >= liq_k x the daily move
// (p.vol_24h_bp when the book has it, else the assumed 10%). Directional books (shock) never use leverage.
export const LEV = Object.freeze({ version: 'lev-1', max: 3, mmf: 0.01, liq_k: 2.5, assumed_move: 0.10, hedged: ['price_gap', 'funding_carry'] });
export const liqDist = (lev, mmf = LEV.mmf) => 1 / lev - mmf;
export function pickLev(p, legs, freeFn, cfg = LEV) {
  const fits = (lev) => legs.every((l) => freeFn(l.venue) >= (l.margin ?? l.notional) / lev - 1e-9);
  if (fits(1)) return { lev: 1 };
  if (!cfg.hedged.includes(p.type) || legs.length !== 2) return { lev: null, why: 'not_hedged' };
  const move = Number.isFinite(p.vol_24h_bp) && p.vol_24h_bp > 0 ? p.vol_24h_bp / 1e4 : cfg.assumed_move;
  for (let lev = 2; lev <= cfg.max; lev++) {
    if (liqDist(lev, cfg.mmf) < cfg.liq_k * move) return { lev: null, why: 'liq_too_close', lev_tried: lev, move, assumed: !(p.vol_24h_bp > 0) };
    if (fits(lev)) return { lev, move, assumed: !(p.vol_24h_bp > 0), liq_pct: Math.round(liqDist(lev, cfg.mmf) * 1000) / 10 };
  }
  return { lev: null, why: 'over_max' };
}

const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
const entryOf = (p) => p.entry_T ?? p.entry_at ?? null;
const uid = (p) => `${p.id}@${entryOf(p)}`;

export function newDesk(now = Date.now()) {
  return { version: DESK.version, mode: DESK.mode, started_at: now, accounts: {}, positions: {}, seen: {}, realized_usd: 0, closed: 0, wins: 0, skipped: {}, equity: [] };
}

// venue accounts follow the paper placement: deposit = placement target, cash = deposit + realized on that venue
export function syncAccounts(desk, venues = {}) {
  for (const [v, usd] of Object.entries(venues)) {
    const a = desk.accounts[v] ??= { venue: v, deposit: 0, realized: 0 };
    a.deposit = usd;
  }
  for (const [v, a] of Object.entries(desk.accounts)) if (!(v in venues)) a.deposit = 0;
  return desk;
}
const used = (desk, v) => Object.values(desk.positions).reduce((s, p) => s + p.legs.filter((l) => l.venue === v).reduce((a, l) => a + l.margin, 0), 0);
const cash = (desk, v) => { const a = desk.accounts[v]; return a ? a.deposit + a.realized : 0; };
export const freeOf = (desk, v) => cash(desk, v) - used(desk, v);

// leg detail for the feed: side and entry price where the paper position has them
function legDetail(p, n) {
  const legs = legsOf(p, n);
  if ((p.type === 'price_gap' || p.type === 'funding_carry') && legs.length === 2) {
    return [{ ...legs[0], side: 'buy', px: p.e?.a ?? null }, { ...legs[1], side: 'sell', px: p.e?.s ?? null }];
  }
  if (p.type === 'shock') return legs.map((l) => ({ ...l, side: p.dir > 0 ? 'sell' : 'buy', px: p.e?.m ?? null }));
  if (p.type === 'spot_perp' || p.type === 'spot_perp_real') return legs.map((l) => ({ ...l, side: String(p.side ?? p.key?.split(':')[2] ?? ''), px: null }));
  return legs.map((l) => ({ ...l, side: '', px: null }));
}
const unrealBps = (p) => (p.last?.mark ?? 0) + (p.accrued_bps ?? 0) - (p.fee ?? p.cost_bps ?? 0);

// one tick. books = { open: [...], trades: [...] } merged from paper.json and paper_real.json
// n = trade size in dollars (placement trade_usd); a position keeps the size it was opened at
// specs = venue minimum order specs (minorder.mjs); a leg under the venue minimum is refused like the venue would.
// No spec (or stale specs) means the leg is unchecked and the entry goes ahead.
export function stepDesk(desk, books, why, now = Date.now(), n = desk.trade_usd ?? RULES.notional_usd, specs = null) {
  const sizeOf = (pos) => pos.legs?.[0]?.notional ?? RULES.notional_usd;
  const events = [];
  const ev = (kind, x) => events.push({ at: new Date(now).toISOString(), kind, ...x });
  const closedBy = new Map(books.trades.filter((t) => Number.isFinite(t.entry_T)).map((t) => [`${t.id}@${t.entry_T}`, t]));
  const openBy = new Map(books.open.filter((p) => entryOf(p) != null).map((p) => [uid(p), p]));
  // 1. closes: a desk position whose paper twin closed, or vanished from the paper book
  for (const [id, pos] of Object.entries(desk.positions)) {
    const t = closedBy.get(id);
    if (!t && openBy.has(id)) continue;
    // the paper book keeps dollars at RULES.notional_usd; the desk books them at its own size
    const pnl = t ? (Number.isFinite(t.pnl_bps) ? (t.pnl_bps / 1e4) * sizeOf(pos) : (t.pnl_usd ?? 0) * sizeOf(pos) / RULES.notional_usd) : 0;
    for (const l of pos.legs) desk.accounts[l.venue] && (desk.accounts[l.venue].realized += pnl / pos.legs.length);
    desk.realized_usd += pnl; desk.closed++; if (pnl > 0) desk.wins++;
    delete desk.positions[id];
    ev('close', { id, c: pos.c, type: pos.type, key: pos.key, reason: t?.reason ?? 'lost_in_paper', held_h: r2(t?.held_h ?? (now - pos.entry_T) / HOUR), pnl_bps: r2(t?.pnl_bps ?? 0), pnl_usd: r2(pnl), legs: pos.legs.map((l) => ({ venue: l.venue, side: l.side === 'buy' ? 'sell' : l.side === 'sell' ? 'buy' : 'close' })) });
  }
  // 2. entries: paper positions in target buckets the desk has not seen
  // compounding (owner 2026-11-20 "이익이 조금씩 창출되면 그 금액을 밸런싱하여 진입"): the trade size follows equity / deposits,
  // so realized profit grows the next entries and losses shrink them. No fixed cap; free balance (and lev-1) is the ceiling.
  const dep0 = Object.values(desk.accounts).reduce((a, x) => a + (x.deposit || 0), 0);
  const nEff = dep0 > 0 ? r2(n * Math.max(0, (dep0 + desk.realized_usd) / dep0)) : n;
  for (const [id, p] of openBy) {
    if (desk.seen[id] || desk.positions[id]) continue;
    const src = why({ ...p, entry_T: entryOf(p) });
    desk.seen[id] = now;
    if (!src) continue; // not a target bucket: the desk never looks at it (no event, no noise)
    // positions the paper book opened before the desk existed are not taken late (that would be a backdated fill)
    if (entryOf(p) < desk.started_at - HOUR) { desk.skipped.before_start = (desk.skipped.before_start || 0) + 1; continue; }
    const venues = legDetail(p, n).map((l) => l.venue);
    if (!venues.length) continue;
    // size guard: max(target, max(minimum x 1.5, $15)) on the step. No fixed dollar cap (minsize-4): the free balance check below is the ceiling
    const g = generousUsd(nEff, venues.map((v) => specOf(specs, v, p.c, now)));
    if (g.why) { desk.skipped[REJECT_SIZE] = (desk.skipped[REJECT_SIZE] || 0) + 1; ev('skip', { id, c: p.c, type: p.type, key: p.key, why: REJECT_SIZE, reject: g.reject, detail: g.detail, need_usd: g.need_usd, floor_usd: g.floor_usd, size_usd: g.usd, notional: nEff, venues, src }); continue; }
    const size = g.usd;
    // margin at 1x (lev-1): a perp leg ties up its notional; the spot_perp leg ties up spot + perp (2 x notional).
    // (desk-1 used RULES.perp_margin = 3x on every perp leg silently; leverage is now explicit and situational)
    const m1 = p.type === 'spot_perp' || p.type === 'spot_perp_real' ? 2 * size : size;
    let legs = legDetail(p, size).map((l) => ({ venue: l.venue, side: l.side, px: l.px, margin: m1, notional: size, lev: 1 }));
    const below = specs ? legs.map((l) => ({ venue: l.venue, ...legCheck(specs, l.venue, p.c, l.notional, now) })).filter((x) => x.state === 'below').map((x) => ({ venue: x.venue, min_usd: x.min_usd, notional: size })) : [];
    if (below.length) { desk.skipped.below_min_order = (desk.skipped.below_min_order || 0) + 1; ev('skip', { id, c: p.c, type: p.type, key: p.key, why: 'below_min_order', below, src }); continue; }
    // leverage lev-1: 1x when it fits, else the smallest lev up to LEV.max on hedged pairs with a safe liquidation distance
    const L = desk.lev_off ? (legs.every((l) => freeOf(desk, l.venue) >= l.margin) ? { lev: 1 } : { lev: null, why: 'lev_off' }) : pickLev(p, legs, (v) => freeOf(desk, v));
    if (L.lev > 1) legs = legs.map((l) => ({ ...l, margin: l.margin / L.lev, lev: L.lev }));
    const short = legs.filter((l) => freeOf(desk, l.venue) < l.margin - 1e-9).map((l) => ({ venue: l.venue, free: r2(freeOf(desk, l.venue)), need: r2(l.margin) }));
    if (L.lev == null || short.length) { desk.skipped.no_balance = (desk.skipped.no_balance || 0) + 1; ev('skip', { id, c: p.c, type: p.type, key: p.key, why: 'no_balance', short, lev_why: L.why ?? null, src }); continue; }
    desk.positions[id] = { id, c: p.c, type: p.type, key: p.key, entry_T: entryOf(p), opened_at: now, legs, src, edge_bps: p.edge_bps ?? null };
    ev('open', { id, c: p.c, type: p.type, key: p.key, src, edge_bps: r2(p.edge_bps), ...(L.lev > 1 ? { lev: L.lev, lev_rule: LEV.version, liq_pct: L.liq_pct, move_pct: r2(L.move * 100), move_assumed: L.assumed } : {}), ...(nEff !== n ? { size_base: n, size_eff: nEff, compound_rule: 'compound-1' } : {}), ...(g.bumped ? { bumped_from: nEff, size_rule: MIN_SIZE.version, min_usd: g.need_usd, floor_usd: g.floor_usd, min_unchecked: g.unchecked } : {}), legs: legs.map((l) => ({ venue: l.venue, side: l.side, px: l.px, notional: l.notional, margin: r2(l.margin), lev: l.lev })) });
  }
  // 3. marks and equity
  let unreal = 0;
  for (const [id, pos] of Object.entries(desk.positions)) {
    const p = openBy.get(id);
    pos.unreal_bps = r2(p ? unrealBps(p) : 0);
    pos.unreal_usd = r2((pos.unreal_bps / 1e4) * sizeOf(pos));
    unreal += pos.unreal_usd;
  }
  const deposits = Object.values(desk.accounts).reduce((a, x) => a + x.deposit, 0);
  desk.equity.push({ at: now, equity: r2(deposits + desk.realized_usd + unreal), realized: r2(desk.realized_usd), unreal: r2(unreal), open: Object.keys(desk.positions).length });
  // bounded state
  const cut = now - DESK.keep_days * 86_400_000;
  for (const [k, t] of Object.entries(desk.seen)) if (t < cut && !desk.positions[k]) delete desk.seen[k];
  if (desk.equity.length > DESK.keep_days * 24 * 2) desk.equity = desk.equity.slice(-DESK.keep_days * 24 * 2);
  desk.last_at = now;
  return { desk, events };
}

// what is missing before real orders could even be asked for
export function liveReady({ discoverItems = {}, cfg = {} } = {}) {
  const cands = Object.values(discoverItems).filter((it) => it.status === 'candidate').map((it) => it.key);
  const missing = [];
  if (!cands.length) missing.push('no_candidate_bucket');
  if (!cfg.trade_keys_registered) missing.push('no_trade_keys');
  if (!cfg.live_approved) missing.push('no_owner_approval');
  missing.push('no_live_order_code'); // there is no order path in this repo by design
  return { ready: false, candidates: cands, missing };
}
export const LIVE_MISSING = {
  no_candidate_bucket: { ko: '실시간 페이퍼 30건으로 확인된 실주문 후보 묶음 없음', en: 'no bucket confirmed by 30 forward trades' },
  no_trade_keys: { ko: '출금 불가 거래 전용 키 미등록 (운영자 가 직접 키체인에)', en: 'trade only keys not registered (owner, keychain)' },
  no_owner_approval: { ko: '운영자 실거래 승인 없음', en: 'no live approval from owner' },
  no_live_order_code: { ko: '실주문 코드 없음 (승인 뒤 따로 만든다)', en: 'no live order code (built only after approval)' },
};

const sideKo = (s) => (s === 'buy' ? '매수' : s === 'sell' ? '매도' : s === 'close' ? '정리' : s || '');
const px = (x) => (x == null ? '' : ` @${x < 1 ? Number(x.toPrecision(4)) : Math.round(x * 100) / 100}`);
// Telegram lines, Korean, no emojis. One message per tick with every open and close.
export function deskText(events, desk) {
  const lines = [];
  for (const e of events) {
    if (e.kind === 'open') lines.push(`[모의] 진입 ${e.c} ${e.legs.map((l) => `${l.venue} ${sideKo(l.side)} $${l.notional}${px(l.px)}`).join(' / ')}, 신호 ${e.edge_bps ?? '·'}bp`);
    if (e.kind === 'close') lines.push(`[모의] 청산 ${e.c} ${e.reason} ${e.held_h}시간 ${e.pnl_usd >= 0 ? '+' : ''}$${e.pnl_usd} (${e.pnl_bps}bp)`);
    if (e.kind === 'open' && e.bumped_from) lines.push(`[모의] 최소 주문 넉넉하게 ${e.c}: $${e.bumped_from} → $${e.legs?.[0]?.notional} (하한 $${e.floor_usd ?? '?'} = max(최소 $${e.min_usd}${e.min_unchecked ? ' 가정 포함' : ''} x${MIN_SIZE.buffer}, $${MIN_SIZE.floor_usd}))`);
    if (e.kind === 'skip' && e.why === REJECT_SIZE) lines.push(`[모의] REJECT_SIZE ${e.c}: ${e.detail ?? `최소 $${e.need_usd}`}`);
    if (e.kind === 'skip' && e.why === 'below_min_order') lines.push(`[모의] 거래소 최소 주문 미달로 건너뜀 ${e.c}: ${e.below.map((b) => `${b.venue} 최소 $${b.min_usd} > 주문 $${b.notional}`).join(', ')}`);
    else if (e.kind === 'skip' && e.why === 'no_balance') lines.push(`[모의] 잔고 부족으로 건너뜀 ${e.c}: ${e.short.length ? e.short.map((s) => `${s.venue} 여유 $${s.free} < 필요 $${s.need}`).join(', ') : ''}${e.lev_why ? ` (레버리지 불가: ${LEV_KO[e.lev_why] ?? e.lev_why})` : ''}`);
    if (e.kind === 'open' && e.lev > 1) lines.push(`[모의] 레버리지 ${e.lev}x 진입 ${e.c}: 증거금 다리당 $${e.legs?.[0]?.margin} (명목 $${e.legs?.[0]?.notional}), 청산 거리 ${e.liq_pct}% vs 하루 변동 ${e.move_pct}%${e.move_assumed ? ' 가정' : ''}`);
  }
  if (!lines.length) return null;
  const last = desk.equity.at(-1);
  lines.push(`평가액 $${last?.equity} (실현 ${desk.realized_usd >= 0 ? '+' : ''}$${r2(desk.realized_usd)}, 보유 ${last?.open}건)`);
  return lines.join('\n');
}

// entries the desk let pass: why and how many (paper positions it saw in target buckets but did not take)
export const LEV_KO = { not_hedged: '헤지 짝이 아님', liq_too_close: '청산 거리 부족', over_max: `${LEV.max}x 로도 부족`, lev_off: '레버리지 꺼짐' };
export const SKIP_KO = { no_balance: '잔고 부족', below_min_order: '거래소 최소 주문 미달', REJECT_SIZE: '사이즈 가드 거절 (스텝 내림 뒤 최소 미달)', before_start: '데스크 시작 전 진입' };
export const missedRows = (desk) => Object.entries(desk.skipped || {}).filter(([, n]) => n > 0).map(([why, n]) => ({ why, n, ko: SKIP_KO[why] ?? why }));

export const accountRows = (desk) => Object.values(desk.accounts).map((a) => ({ venue: a.venue, chain: RAILS[a.venue]?.chain ?? null, asset: RAILS[a.venue]?.asset ?? null,
  deposit: r2(a.deposit), realized: r2(a.realized), used: r2(used(desk, a.venue)), free: r2(freeOf(desk, a.venue)) }));
