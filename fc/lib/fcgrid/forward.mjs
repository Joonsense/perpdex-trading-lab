// fcgrid forward paper: one hourly step. PAPER ONLY. Reads public data, never places orders.
//
// Prices: HL from its public l2Book (via lib/hl-info.mjs, shared same IP budget); Lighter, Extended and Bybit from
// the fcopp live book snapshot (~/.perpdex-lab/fcopp/live_bbo, written each scan at about :20).
// Funding: HL and Bybit settled history; Lighter and Extended accrue the snapshot's hourly rate (estimate, labelled).
// Venue state from the snapshot age: live (<= 15 min) / delayed (<= 70 min) / halted. Only live venues open.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hlInfo } from '../hl-info.mjs';
import { venueCost, takerFill } from './fill.mjs';
import { newBot, open, close, accrueFunding, markExcursion, unrealized, decompose } from './ledger.mjs';
import { STRATEGIES, fundingSignal } from './strategies.mjs';
import { loadHlFunding } from './backtest.mjs';

export const FCGRID_DIR = process.env.FCGRID_DIR || path.join(os.homedir(), '.perpdex-lab', 'fcgrid');
const FCOPP_DIR = process.env.FCOPP_DIR || path.join(os.homedir(), '.perpdex-lab', 'fcopp');
const H = 3_600_000;
export const FORWARD = Object.freeze({ strategy: 'funding_extreme_hl', venues: ['hyperliquid', 'lighter', 'extended', 'bybit'], coins: ['BTC', 'ETH'], live_max_s: 15 * 60, delayed_max_s: 70 * 60 });

const fp = (f) => path.join(FCGRID_DIR, f);
const readJ = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const writeJ = (f, o) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f + '.tmp', JSON.stringify(o)); fs.renameSync(f + '.tmp', f); };
const log = (o) => fs.appendFileSync(fp('forward.jsonl'), JSON.stringify(o) + '\n');

export function readState() { return readJ(fp('forward.json'), null); }

export function venueState(ageS, { live_max_s, delayed_max_s } = FORWARD) {
  if (ageS == null) return 'halted';
  return ageS <= live_max_s ? 'live' : ageS <= delayed_max_s ? 'delayed' : 'halted';
}

// Latest live book snapshot line (today's file, else yesterday's).
export function latestBbo(now = Date.now(), dir = FCOPP_DIR) {
  for (const d of [0, 1]) {
    const f = path.join(dir, 'live_bbo', `${new Date(now - d * 86_400_000).toISOString().slice(0, 10)}.jsonl`);
    if (!fs.existsSync(f)) continue;
    const lines = fs.readFileSync(f, 'utf8').trim().split('\n');
    for (let i = lines.length - 1; i >= 0; i--) { try { return JSON.parse(lines[i]); } catch { /* partial line */ } }
  }
  return null;
}

async function hlTouch(coin) {
  const b = await hlInfo({ type: 'l2Book', coin }, { cls: 'collector' });
  const bid = b?.levels?.[0]?.[0], ask = b?.levels?.[1]?.[0];
  if (!bid || !ask) return null;
  return { bid: +bid.px, ask: +ask.px, top_usd: Math.min(+bid.px * +bid.sz, +ask.px * +ask.sz), at: Date.now() };
}

// HL settled funding, cached: seeded from the research store, extended from the last cached hour.
async function hlFunding(coin, now) {
  const f = fp(`hl_funding_${coin}.json`);
  let ev = readJ(f, null);
  if (!ev) ev = loadHlFunding(coin).filter((e) => e[0] >= now - 40 * 86_400_000);
  const last = ev.at(-1)?.[0] ?? now - 31 * 86_400_000;
  if (now - last > H) {
    const rows = await hlInfo({ type: 'fundingHistory', coin, startTime: last + 1 }, { cls: 'collector' });
    for (const r of rows || []) { const ts = Math.floor(r.time / H) * H; if (ts > (ev.at(-1)?.[0] ?? 0)) ev.push([ts, +r.fundingRate]); }
  }
  ev = ev.filter((e) => e[0] >= now - 40 * 86_400_000);
  writeJ(f, ev);
  return ev;
}

async function bybitFunding(coin) {
  const r = await fetch(`https://api.bybit.com/v5/market/funding/history?category=linear&symbol=${coin}USDT&limit=20`);
  if (!r.ok) throw new Error(`bybit funding ${r.status}`);
  const j = await r.json();
  return (j?.result?.list || []).map((x) => [+x.fundingRateTimestamp, +x.fundingRate]).sort((a, b) => a[0] - b[0]);
}

export async function forwardStep({ now = Date.now() } = {}) {
  const st = STRATEGIES[FORWARD.strategy];
  let S = readState();
  if (!S) S = { v: 1, engine_started_at: now, bots: {}, processed: {}, steps: 0 };
  S.steps++; S.last_step_at = now;
  const snap = latestBbo(now);
  const touch = {}, state = {}, f1h = {};
  for (const v of ['lighter', 'extended', 'bybit']) {
    const at = snap?.venues?.[v]?.at;
    const ageS = at ? Math.round((now - at) / 1000) : null;
    state[v] = { state: venueState(ageS), age_s: ageS };
  }
  for (const r of snap?.rows || []) {
    const [v, sym, bid, ask, , fr] = r;
    if (!FORWARD.coins.includes(sym) || !state[v]) continue;
    touch[`${v}|${sym}`] = { bid, ask, at: snap.venues[v].at };
    f1h[`${v}|${sym}`] = fr;
  }
  const hlEv = {}, byEv = {};
  for (const coin of FORWARD.coins) {
    try { const t = await hlTouch(coin); if (t) touch[`hyperliquid|${coin}`] = t; } catch (e) { log({ at: now, kind: 'error', what: `hl l2Book ${coin}`, err: String(e.message || e) }); }
    try { hlEv[coin] = await hlFunding(coin, now); } catch (e) { log({ at: now, kind: 'error', what: `hl funding ${coin}`, err: String(e.message || e) }); hlEv[coin] = readJ(fp(`hl_funding_${coin}.json`), []); }
    try { byEv[coin] = await bybitFunding(coin); } catch (e) { log({ at: now, kind: 'error', what: `bybit funding ${coin}`, err: String(e.message || e) }); byEv[coin] = []; }
  }
  state.hyperliquid = { state: touch['hyperliquid|BTC'] ? 'live' : 'halted', age_s: touch['hyperliquid|BTC'] ? 0 : null };
  S.stale = state;
  for (const [v, s] of Object.entries(state)) if (s.state !== 'live') log({ at: now, kind: 'stale', venue: v, ...s });

  // newest unprocessed HL signal per coin
  const sigs = {};
  for (const coin of FORWARD.coins) {
    const ev = hlEv[coin] || [];
    const done = S.processed[coin] ?? (ev.at(-1)?.[0] ?? 0);   // first step: start from now, no back fill
    for (let i = 0; i < ev.length; i++) if (ev[i][0] > done) { const s = fundingSignal(ev, i, st.params); if (s) sigs[coin] = s; }
    S.processed[coin] = ev.at(-1)?.[0] ?? done;
  }

  const events = [];
  for (const venue of FORWARD.venues) for (const coin of FORWARD.coins) {
    const id = `${FORWARD.strategy}|${venue}|${coin}`;
    const t = touch[`${venue}|${coin}`];
    const vs = state[venue]?.state ?? 'halted';
    let bot = S.bots[id];
    if (!bot) {
      if (!t || vs !== 'live') continue;                       // ledger starts at the first live price
      bot = S.bots[id] = newBot({ id, strategy: FORWARD.strategy, venue, coin, startedAt: now, mode: 'live' });
      bot.hold = { from_ts: now, start_mid: (t.bid + t.ask) / 2 };
    }
    const cost = venueCost(venue);
    const mid = t ? (t.bid + t.ask) / 2 : null;
    const topUsd = t?.top_usd ?? cost.top_usd[coin];
    if (bot.pos) {
      // funding while holding
      const p = bot.pos;
      const upto = Math.min(now, p.exit_due);
      if (venue === 'hyperliquid' || venue === 'bybit') {
        const src = venue === 'hyperliquid' ? hlEv[coin] : byEv[coin];
        for (const [ts, rate] of src || []) if (ts > (p.fund_applied_ts ?? p.ts) && ts <= upto) { accrueFunding(bot, { rate, markPx: mid ?? p.mid, basis: 'settled' }); p.fund_applied_ts = ts; }
      } else {
        const r = f1h[`${venue}|${coin}`];
        const hours = Math.floor((upto - (p.fund_applied_ts ?? p.ts)) / H);
        if (hours > 0 && Number.isFinite(r)) { for (let k = 0; k < hours; k++) accrueFunding(bot, { rate: r, markPx: mid ?? p.mid, basis: 'observed_estimate' }); p.fund_applied_ts = (p.fund_applied_ts ?? p.ts) + hours * H; }
      }
      if (mid) markExcursion(bot, { h: mid, l: mid });
      if (now >= p.exit_due) {
        if (t && vs !== 'halted') {
          const fill = takerFill({ side: -p.dir, bid: t.bid, ask: t.ask, notional: p.notional, topUsd, latencyBp: cost.latency_bp, feeBp: cost.taker_bp });
          const tr = close(bot, { ts: now, fill, reason: 'TIME' });
          tr.exit_delay_s = Math.round((now - p.exit_due) / 1000);
          events.push({ kind: 'exit', id, ...tr });
        } else events.push({ kind: 'exit_pending', id, venue_state: vs });
      }
    }
    const s = sigs[coin];
    if (s && !bot.pos) {
      if (vs !== 'live' || !t) events.push({ kind: 'entry_blocked', id, reason: `venue ${vs}`, signal_ts: s.ts });
      else {
        const fill = takerFill({ side: s.dir, bid: t.bid, ask: t.ask, notional: bot.cash * bot.leverage, topUsd, latencyBp: cost.latency_bp, feeBp: cost.taker_bp });
        open(bot, { dir: s.dir, ts: now, fill, signal: { ts: s.ts, rate: s.rate, hi: s.hi, lo: s.lo } });
        bot.pos.exit_due = now + st.params.hold_h * H;
        bot.pos.entry_delay_s = Math.round((now - s.ts) / 1000);
        events.push({ kind: 'entry', id, dir: s.dir, px: fill.px, slip_bp: fill.slip_bp, fee_usd: fill.fee_usd, signal: s, entry_delay_s: bot.pos.entry_delay_s });
      }
    }
    if (mid) { bot.equity.push([now, bot.cash + unrealized(bot, mid)]); bot.last_mid = mid; bot.hold.ret = mid / bot.hold.start_mid - 1; bot.hold.usd = bot.capital * bot.hold.ret; }
    if (bot.equity.length > 2000) bot.equity = bot.equity.slice(-2000);
  }
  for (const e of events) log({ at: now, ...e });
  writeJ(fp('forward.json'), S);
  return { at: now, steps: S.steps, events: events.length, stale: Object.fromEntries(Object.entries(state).map(([k, v]) => [k, v.state])), signals: Object.keys(sigs) };
}

export function forwardSummary(S) {
  const bots = {};
  if (!S) return { bots, markdown: '## 실시간 페이퍼\n\n아직 시작 전.\n' };
  const L = ['## 실시간 페이퍼 (엔진 시작 ' + new Date(S.engine_started_at).toISOString().slice(0, 16).replace('T', ' ') + ' UTC, 시작 뒤 신호만)', '',
    `거래소 상태: ${Object.entries(S.stale || {}).map(([v, s]) => `${v} ${s.state}${s.age_s != null ? ` ${s.age_s}s` : ''}`).join(' · ')}`, '',
    '| 봇 | 장부 시작 | 건수 | 실현 순 | 미실현 | 펀딩 | 거래당 bp | 단순 보유 | 포지션 |', '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |'];
  for (const [id, b] of Object.entries(S.bots)) {
    const d = decompose(b, b.last_mid);
    const bp = b.trades.length ? b.trades.reduce((s, t) => s + t.net_bp, 0) / b.trades.length : null;
    bots[id] = { realized_bp: bp, trades: b.trades.length };
    L.push(`| ${b.venue} ${b.coin} | ${new Date(b.ledger_started_at).toISOString().slice(0, 16).replace('T', ' ')} | ${d.trades} | $${d.realized_net_usd.toFixed(0)} | $${d.unrealized_usd.toFixed(0)} | $${d.funding_usd.toFixed(2)} | ${bp == null ? '·' : bp.toFixed(1)} | ${b.hold?.ret == null ? '·' : (b.hold.ret * 100).toFixed(2) + '%'} | ${b.pos ? `${b.pos.dir > 0 ? '롱' : '숏'} ~${new Date(b.pos.exit_due).toISOString().slice(11, 16)}` : '없음'} |`);
  }
  return { bots, markdown: L.join('\n') + '\n' };
}
