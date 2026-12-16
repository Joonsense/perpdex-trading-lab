// Trading competitions: a registry of venue contests (period, eligible symbols, ranking metric, prize) and one
// dedicated bot per contest. Any venue joins through an adapter (lib/fccomp/venues.mjs): quotes always, orders only
// where the signing sidecar supports it. Pure except the injected `call` (sidecar) in stepBot.
//
// What a bot may do (rule fixed 2026-11-19, owner "근거없이 들어가면 도박"):
//   volume contests -> hedged cycles only: open a leg on the contest venue and the opposite leg on hedge_venue, hold
//     hold_min, close both. Price exposure nets out; the cost is fees + half spreads, known before entry.
//   pnl / roi contests -> refused unless the strategy id has passed PASS_RULE (validated list passed in). Today: none.
// Modes per bot: off | paper | dry | live. live needs approved_by_owner + approved_at on that bot (lib/fcopp/exec.mjs
// liveApproved) and both venues signable; a STOP file or any budget cap stops new cycles.
import { liveApproved } from '../fcopp/exec.mjs';
import { takerOf } from '../fcopp/config.mjs';
import { generousBase } from '../fcopp/minorder.mjs';

export const MIN = 60_000;
export const METRICS = ['volume', 'pnl_usd', 'roi_pct'];
export const MODES = ['off', 'paper', 'dry', 'live'];
export const BOT_DEFAULTS = Object.freeze({
  leg_usd: 25,            // notional per leg
  max_open: 1,            // open cycles at once
  hold_min: 5,            // minutes a cycle stays open
  max_volume_usd: 2000,   // contest venue volume (open + close) after which the bot stops opening
  max_loss_usd: 5,        // realized loss after which the bot stops
  max_spread_bps: 8,      // either leg wider than this = skip this tick
  cap_bps: 5,             // IOC limit = touch +- cap
  unwind_cap_bps: 40,     // a failed leg: close the filled one with this wider cap
  fill_tol: 0.02,
});
const r2 = (x) => Math.round(x * 100) / 100;
const r6 = (x) => Math.round(x * 1e6) / 1e6;

// ── registry ────────────────────────────────────────────────
export function validateComp(c) {
  const e = [];
  if (!c || typeof c !== 'object') return ['not an object'];
  if (!/^[a-z0-9][a-z0-9_-]{1,40}$/.test(c.id || '')) e.push('id: lowercase letters, digits, _ or -');
  if (!c.venue) e.push('venue missing');
  if (!c.name) e.push('name missing');
  if (!c.source && !c.url) e.push('source or url missing (where the rules were read)');
  if (!c.checked_on || !Number.isFinite(Date.parse(c.checked_on))) e.push('checked_on date missing');
  const s = Date.parse(c.start), t = Date.parse(c.end);
  if (!Number.isFinite(s) || !Number.isFinite(t) || t <= s) e.push('start and end: ISO dates, end after start');
  if (!Array.isArray(c.symbols) || !c.symbols.length) e.push("symbols: list, ['*'] = every market");
  if (!METRICS.includes(c.metric)) e.push(`metric: one of ${METRICS.join(', ')}`);
  if (c.metric === 'volume' && c.hedge_venue && c.hedge_venue === c.venue) e.push('hedge_venue must differ from venue (same venue both sides = wash trade)');
  if (c.prize && !(c.prize.pool_usd >= 0)) e.push('prize.pool_usd must be a number');
  return e;
}

export function compStatus(c, now) {
  const s = Date.parse(c.start), t = Date.parse(c.end);
  return now < s ? 'upcoming' : now >= t ? 'ended' : 'live';
}
export const eligible = (c, sym) => c.symbols.includes('*') || c.symbols.map((x) => String(x).toUpperCase()).includes(String(sym).toUpperCase());

// ── plan / EV ───────────────────────────────────────────────
// fee per venue: the contest may override (fee holiday), else takerOf
export const feeBps = (c, venue) => (c.fees?.[venue] != null ? Number(c.fees[venue]) : takerOf(venue).bps);

// Cost of one dollar of contest volume with a hedged cycle (bps): each side of a cycle pays the taker fee and half the
// spread on both venues, and every side counts as volume on the contest venue.
export function costPerVolumeBps(c, compSpreadBps, hedgeSpreadBps) {
  return feeBps(c, c.venue) + compSpreadBps / 2 + feeBps(c, c.hedge_venue) + hedgeSpreadBps / 2;
}

// verdict for one contest. spreads = { comp, hedge } in bps (live book), validated = strategy ids that passed PASS_RULE
export function planComp(c, { spreads = null, validated = [], budget = BOT_DEFAULTS } = {}) {
  const out = { id: c.id, metric: c.metric, verdict: '불참', why: '', cost_bps: null, need_volume_usd: null, cost_usd: null, prize_usd: null, ev_usd: null };
  if (c.metric !== 'volume') {
    if (c.strategy && validated.includes(c.strategy)) return { ...out, verdict: '조건부', why: `검증 통과 전략 ${c.strategy} 로만, 예산 상한 안에서` };
    return { ...out, why: '수익·수익률 대회는 PASS_RULE 통과 전략만 참가한다. 지금 통과 전략 0.' };
  }
  if (!c.hedge_venue) return { ...out, why: '헤지 거래소가 없다 (한쪽만 = 방향 노출).' };
  if (!spreads || spreads.comp == null || spreads.hedge == null) return { ...out, verdict: '조건부', why: '호가 스프레드 미확인' };
  out.cost_bps = r2(costPerVolumeBps(c, spreads.comp, spreads.hedge));
  const cut = c.est_cutoff;
  if (!cut?.volume_usd || cut.prize_usd == null) return { ...out, verdict: '조건부', why: `컷 추정 없음. 거래량 $1만당 비용 약 $${r2(out.cost_bps)} (추정)` };
  out.need_volume_usd = cut.volume_usd;
  out.cost_usd = r2(cut.volume_usd * out.cost_bps / 1e4);
  out.prize_usd = cut.prize_usd;
  out.ev_usd = r2(cut.prize_usd - out.cost_usd);
  if (out.ev_usd <= 0) return { ...out, why: `비용 $${out.cost_usd} ≥ 상금 $${cut.prize_usd}` };
  if (out.cost_usd > budget.max_loss_usd || cut.volume_usd > budget.max_volume_usd) return { ...out, verdict: '조건부', why: `기대값 +$${out.ev_usd} 이나 예산 상한(손실 $${budget.max_loss_usd}·거래량 $${budget.max_volume_usd}) 초과, 상한 상향 필요` };
  return { ...out, verdict: '참가', why: `기대값 +$${out.ev_usd} (컷·상금은 추정, ${cut.basis || '근거 미기재'})` };
}

// ── bot ─────────────────────────────────────────────────────
export function newBot(comp, { sym, mode = 'paper', limits = {} } = {}) {
  if (!eligible(comp, sym)) throw new Error(`${sym} is not eligible in ${comp.id} (${comp.symbols.join(',')})`);
  if (!MODES.includes(mode) || mode === 'live') throw new Error('a new bot starts off, paper or dry; live is armed later with approval');
  return { comp_id: comp.id, sym: String(sym).toUpperCase(), mode, limits: { ...BOT_DEFAULTS, ...limits }, created_at: new Date().toISOString(),
    open: [], closed: [], volume_usd: 0, pnl_usd: 0, fees_usd: 0, cycles: 0, next_side: 'buy', stopped: null, last_tick: null, errors: [] };
}

// arms or changes mode; live only with the owner's own words and a date (same check as the gap desk)
export function setBotMode(bot, mode, approval = null) {
  if (!MODES.includes(mode)) throw new Error(`mode: ${MODES.join(', ')}`);
  if (mode === 'live' && !liveApproved(approval)) throw new Error('live refused: approved_by_owner and approved_at are required');
  const b = { ...bot, mode, approved_by_owner: null, approved_at: null, stopped: mode === 'off' ? bot.stopped : null };
  if (mode === 'live') { b.approved_by_owner = approval.approved_by_owner; b.approved_at = approval.approved_at; }
  return b;
}

export function effectiveMode(bot, { stopFile = false, signable = false } = {}) {
  if (stopFile) return { mode: 'off', why: 'STOP file' };
  if (bot.mode === 'live' && !liveApproved(bot)) return { mode: 'off', why: 'live without approval' };
  if ((bot.mode === 'live' || bot.mode === 'dry') && !signable) return { mode: 'paper', why: 'venue has no signing adapter, paper only' };
  return { mode: bot.mode, why: null };
}

const sideSign = (s) => (s === 'buy' ? 1 : -1);
const flip = (s) => (s === 'buy' ? 'sell' : 'buy');
const touch = (q, side) => (side === 'buy' ? q.ask : q.bid);
const spreadOf = (q) => (q?.bid > 0 && q?.ask > 0 ? (q.ask - q.bid) / ((q.ask + q.bid) / 2) * 1e4 : null);

// What this tick should do, no side effects: which cycles close and whether one opens.
export function planTick({ bot, comp, quotes, now }) {
  const L = bot.limits, st = compStatus(comp, now);
  const qc = quotes?.[comp.venue]?.[bot.sym], qh = quotes?.[comp.hedge_venue]?.[bot.sym];
  const close = bot.open.filter((c) => st === 'ended' || now - c.opened_at >= L.hold_min * MIN || bot.stopped);
  let open = null, skip = null;
  if (st !== 'live') skip = `contest ${st}`;
  else if (bot.stopped) skip = `stopped: ${bot.stopped}`;
  else if (comp.metric !== 'volume') skip = 'pnl or roi contest: no validated strategy';
  else if (!comp.hedge_venue) skip = 'no hedge venue';
  else if (bot.open.length - close.length >= L.max_open) skip = 'max_open';
  else if (bot.volume_usd >= L.max_volume_usd) skip = 'max_volume reached';
  else if (-bot.pnl_usd >= L.max_loss_usd) skip = 'max_loss reached';
  else if (!qc || !qh) skip = 'quote missing';
  else {
    const sc = spreadOf(qc), sh = spreadOf(qh);
    if (sc == null || sh == null) skip = 'quote missing';
    else if (sc > L.max_spread_bps || sh > L.max_spread_bps) skip = `spread ${r2(sc)}/${r2(sh)}bp > ${L.max_spread_bps}`;
    else open = { side: bot.next_side, px: (qc.bid + qc.ask) / 2 };
  }
  return { status: st, close, open, skip };
}

// fills: paper = touch, dry = touch (signed not sent), live = what the venue reports
function fillOf(r, order, mode, px) {
  if (mode !== 'live') return { filled: Number(order.size), px, status: mode === 'dry' ? (r?.status ?? 'none') : 'paper' };
  return { filled: Math.abs(Number(r?.filled ?? 0)), px: Number(r?.avg_px) || px, status: r?.status ?? 'none', error: r?.error ?? null };
}
async function sendLegs(call, legs, mode) {
  if (mode === 'paper') return legs.map(() => null);
  const by = {};
  for (const l of legs) (by[l.venue] ||= []).push(l.order);
  const res = Object.fromEntries(await Promise.all(Object.entries(by).map(async ([v, orders]) => [v, await call({ cmd: 'order', venue: v, orders }, { live: mode === 'live' })])));
  return legs.map((l) => (res[l.venue]?.ok ? (res[l.venue].result || []).find((x) => x.client_id === l.order.client_id) : { status: 'error', error: res[l.venue]?.error || 'no response' }));
}

// size per leg: paper = leg_usd / px; dry/live = venue steps, size guard minsize-2 (lib/fcopp/minorder.mjs)
export function sizeFor(px, L, specs = null) {
  if (!specs) return { size: r6(L.leg_usd / px), why: null };
  const g = generousBase(px, L.leg_usd, specs);
  return { size: g.size, why: g.why, ...(g.bumped ? { bumped_from_usd: L.leg_usd } : {}) };
}

// One tick: close due cycles, maybe open one. Mutates and returns bot plus an event list. `specs` = {venue: market}
// for dry/live sizing; `call` = sidecar.
export async function stepBot({ bot, comp, quotes, now, mode, call = null, specs = null }) {
  const L = bot.limits, ev = { at: now, mode, opened: null, closed: [], skip: null, errors: [] };
  bot.last_tick = now;
  if (mode === 'off') { ev.skip = 'off'; return { bot, ev }; }
  const p = planTick({ bot, comp, quotes, now });
  const tag = (s) => `${s}${now.toString(36)}`.slice(0, 30);
  const capOf = (w) => (w ? L.unwind_cap_bps : L.cap_bps) / 1e4;

  for (const c of p.close) {
    const legs = [];
    for (const [k, leg] of [['c', c.comp], ['h', c.hedge]]) {
      if (!(leg.size > 0)) continue;
      const q = quotes?.[leg.venue]?.[bot.sym];
      if (!q) { ev.errors.push(`${c.id}: no ${leg.venue} quote to close; retry next tick`); continue; }
      const side = flip(leg.side), px = touch(q, side), cap = capOf(mode === 'live');
      legs.push({ k, leg, venue: leg.venue, px, order: { sym: leg.vsym || bot.sym, side, size: String(leg.size), limit_px: String(side === 'buy' ? px * (1 + cap) : px * (1 - cap)), reduce_only: true, client_id: tag(`x${c.id}${k}`) } });
    }
    if (!legs.length) continue;
    const res = await sendLegs(call, legs, mode);
    legs.forEach((l, i) => {
      const f = fillOf(res[i], l.order, mode, l.px), n = Math.min(f.filled, l.leg.size);
      const pnl = sideSign(l.leg.side) * (f.px - l.leg.px) * n, fee = feeBps(comp, l.venue) / 1e4 * f.px * n;
      c.pnl_usd = r2((c.pnl_usd || 0) + pnl - fee); c.fees_usd = r2((c.fees_usd || 0) + fee);
      bot.pnl_usd = r2(bot.pnl_usd + pnl - fee); bot.fees_usd = r2(bot.fees_usd + fee);
      if (l.k === 'c') bot.volume_usd = r2(bot.volume_usd + f.px * n);
      l.leg.size = r6(l.leg.size - n);
      if (f.error) ev.errors.push(`${c.id}${l.k}: ${f.error}`);
    });
    if (c.comp.size <= c.comp.size0 * L.fill_tol && c.hedge.size <= c.hedge.size0 * L.fill_tol) {
      bot.open = bot.open.filter((x) => x !== c);
      bot.closed.push({ ...c, closed_at: now });
      if (bot.closed.length > 500) bot.closed = bot.closed.slice(-500);
      ev.closed.push({ id: c.id, pnl_usd: c.pnl_usd, fees_usd: c.fees_usd });
    } else if (mode === 'live') { bot.stopped = 'close not fully filled; check by hand'; ev.errors.push(`${c.id}: ${bot.stopped}`); }
  }

  if (!p.open) { ev.skip = p.skip; return { bot, ev }; }
  const sz = sizeFor(p.open.px, L, mode === 'paper' ? null : [specs?.[comp.venue], specs?.[comp.hedge_venue]].every(Boolean) ? [specs[comp.venue], specs[comp.hedge_venue]] : null);
  if (mode !== 'paper' && !(specs?.[comp.venue] && specs?.[comp.hedge_venue])) { ev.skip = 'market spec missing'; return { bot, ev }; }
  if (mode !== 'paper' && [comp.venue, comp.hedge_venue].some((v) => (quotes[v][bot.sym].mult ?? 1) !== 1)) { ev.skip = 'multiplied market (1000x units): paper only'; return { bot, ev }; }
  if (sz.why) { ev.skip = sz.why; return { bot, ev }; }
  const id = `${bot.cycles + 1}`;
  const sides = [['c', comp.venue, p.open.side], ['h', comp.hedge_venue, flip(p.open.side)]];
  const legs = sides.map(([k, venue, side]) => {
    const px = touch(quotes[venue][bot.sym], side), cap = L.cap_bps / 1e4;
    return { k, venue, side, px, vsym: quotes[venue][bot.sym].venue_symbol || bot.sym, order: { sym: quotes[venue][bot.sym].venue_symbol || bot.sym, side, size: String(sz.size), limit_px: String(side === 'buy' ? px * (1 + cap) : px * (1 - cap)), reduce_only: false, client_id: tag(`o${id}${k}`) } };
  });
  const res = await sendLegs(call, legs, mode);
  const f = legs.map((l, i) => fillOf(res[i], l.order, mode, l.px));
  const cyc = { id, opened_at: now, mode, pnl_usd: 0, fees_usd: 0 };
  legs.forEach((l, i) => {
    const n = f[i].filled, fee = feeBps(comp, l.venue) / 1e4 * f[i].px * n;
    cyc[l.k === 'c' ? 'comp' : 'hedge'] = { venue: l.venue, vsym: l.vsym, side: l.side, px: f[i].px, size: r6(n), size0: Number(sz.size), status: f[i].status };
    cyc.pnl_usd = r2(cyc.pnl_usd - fee); cyc.fees_usd = r2(cyc.fees_usd + fee);
    bot.pnl_usd = r2(bot.pnl_usd - fee); bot.fees_usd = r2(bot.fees_usd + fee);
    if (l.k === 'c') bot.volume_usd = r2(bot.volume_usd + f[i].px * n);
    if (f[i].error) ev.errors.push(`open ${id}${l.k}: ${f[i].error}`);
  });
  bot.cycles++; bot.next_side = flip(bot.next_side);
  // a leg that did not fill leaves the other naked: close it at once next tick (hold 0) and stop the bot
  const naked = cyc.comp.size < sz.size * (1 - L.fill_tol) || cyc.hedge.size < sz.size * (1 - L.fill_tol);
  if (cyc.comp.size > 0 || cyc.hedge.size > 0) bot.open.push(naked ? { ...cyc, opened_at: now - L.hold_min * MIN, naked: true } : cyc);
  if (naked) { bot.stopped = 'one leg did not fill; filled leg closes next tick'; ev.errors.push(`open ${id}: ${bot.stopped}`); }
  ev.opened = { id, side: p.open.side, size: sz.size, px: r2(p.open.px), naked };
  return { bot, ev };
}

export function botSummary(bot) {
  const n = bot.closed.length;
  return { comp_id: bot.comp_id, sym: bot.sym, mode: bot.mode, cycles: bot.cycles, open: bot.open.length, closed: n, volume_usd: bot.volume_usd,
    pnl_usd: bot.pnl_usd, fees_usd: bot.fees_usd, cost_per_10k_usd: bot.volume_usd > 0 ? r2(-bot.pnl_usd / bot.volume_usd * 1e4) : null, stopped: bot.stopped };
}
