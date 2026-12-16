// fcgrid observation line: F, HL premium minus Binance premium (pre-validation 2026-11-19, runs/prevalid-2026-11-19-ef).
// PAPER ONLY, OBSERVE ONLY. Never places orders, never feeds a live gate. It exists to test the frozen rule on data
// that did not exist when the rule was chosen. No threshold search: the parameters below are frozen (owner 2026-11-19).
//
// Rule (same as the research script):
//   x_T = HL settled premium for hour T (hour average)  -  Binance USDⓈ-M premium index close of the bar that closed at T
//   z_T = (x_T - mean) / sd over the last 168 hourly x up to and including T (needs >= 120 values)
//   |z_T| >= 2  ->  open in the direction of sign(z) (follow: HL rich -> long), hold 4 h, one position per coin.
// Fills: taker at the live touch from the fcopp snapshot. Lighter where it quotes the coin (fee 0), else Extended
// (taker 2.5 bp). Gross = mid to mid, net = fcgrid takerFill both legs (touch + latency + impact + fee).

import fs from 'node:fs';
import path from 'node:path';
import { takerFill, venueCost } from './fill.mjs';
import { hlInfo as hlInfoDefault } from '../hl-info.mjs';

const H = 3_600_000;
export const OBS_PREM = Object.freeze({
  id: 'prem_spread_hl_binance', version: 'ps-1', status: 'observe',
  title: 'F 관찰: HL 프리미엄 − 바이낸스 프리미엄 (따라감)',
  z: 2, hold_h: 4, window_h: 168, min_window: 120, max_signal_age_h: 2, notional: 1000,
  coins: ['BTC', 'ETH', 'SOL', 'XRP', 'BNB', 'DOGE', 'AVAX', 'LINK'],
  fill_venues: ['lighter', 'extended'],
  research: { gross_bp: 9.75, gross_bp_lag1h: 7.65, net_lighter_bp: 6.29, note: '2023-06~2026-11 재생, 9코인 합산 Z2 H4. 1시간 지연 시 비용 전 7.65bp' },
  frozen_at: '2026-11-19',
});

// Pure. hl, bn: Map(hourTs -> premium as a fraction). Returns the signal at the newest hour both sides have, or null.
export function premSignal(hl, bn, p = OBS_PREM) {
  const hours = [...hl.keys()].filter((t) => bn.has(t)).sort((a, b) => a - b);
  if (!hours.length) return null;
  const T = hours.at(-1);
  const win = [];
  for (let t = T - (p.window_h - 1) * H; t <= T; t += H) if (hl.has(t) && bn.has(t)) win.push((hl.get(t) - bn.get(t)) * 1e4);
  if (win.length < p.min_window) return { ts: T, n: win.length, z: null };
  const x = win.at(-1);
  const m = win.reduce((s, v) => s + v, 0) / win.length;
  const sd = Math.sqrt(win.reduce((s, v) => s + (v - m) ** 2, 0) / (win.length - 1));
  return { ts: T, x, z: sd > 0 ? (x - m) / sd : null, n: win.length };
}

export async function hlPremium(coin, now, hlInfo) {
  const rows = await hlInfo({ type: 'fundingHistory', coin, startTime: now - 200 * H }, { cls: 'collector' });
  const m = new Map();
  for (const r of rows || []) if (r.premium != null) m.set(Math.floor(r.time / H) * H, +r.premium);
  return m;
}

export async function binancePremium(coin, now, fetchFn = fetch) {
  const r = await fetchFn(`https://fapi.binance.com/fapi/v1/premiumIndexKlines?symbol=${coin}USDT&interval=1h&limit=200`);
  if (!r.ok) throw new Error(`binance premium ${coin} ${r.status}`);
  const m = new Map();
  for (const k of await r.json()) if (k[6] < now) m.set(k[0] + H, +k[4]);   // closed bars only, keyed by close hour
  return m;
}

function pickTouch(touch, coin, venues) {
  for (const v of venues) { const t = touch[`${v}|${coin}`]; if (t && t.bid > 0 && t.ask >= t.bid) return { venue: v, ...t }; }
  return null;
}

function fillAt(venue, coin, side, t, notional) {
  const c = venueCost(venue);
  return takerFill({ side, bid: t.bid, ask: t.ask, notional, topUsd: c.top_usd?.[coin] ?? 20000, latencyBp: c.latency_bp, feeBp: c.taker_bp });
}

// One hourly step. touch: { 'venue|coin': {bid, ask} } from the live snapshot, live venues only.
// getHl(coin) / getBn(coin) -> Map. Pure apart from those two calls; returns the new state and the events.
export async function obsStep(S, { now, touch, getHl, getBn, p = OBS_PREM }) {
  S = S || { v: 1, id: p.id, version: p.version, started_at: now, coins: {}, trades: [], steps: 0 };
  S.steps++; S.last_step_at = now;
  const events = [];
  for (const coin of p.coins) {
    const c = (S.coins[coin] ||= { last_ts: null, pos: null });
    // exit first
    if (c.pos && now >= c.pos.exit_due) {
      const t = touch[`${c.pos.venue}|${coin}`];
      if (t && t.bid > 0) {
        const f = fillAt(c.pos.venue, coin, -c.pos.dir, t, p.notional);
        const gross = c.pos.dir * (f.mid / c.pos.entry_mid - 1) * 1e4;
        const net = c.pos.dir * (f.px / c.pos.entry_px - 1) * 1e4 - c.pos.entry_fee_bp - f.fee_bp;
        const tr = { coin, venue: c.pos.venue, dir: c.pos.dir, z: c.pos.z, sig_ts: c.pos.sig_ts, entry_at: c.pos.at, exit_at: now,
          entry_mid: c.pos.entry_mid, exit_mid: f.mid, gross_bp: +gross.toFixed(3), net_bp: +net.toFixed(3), cost_bp: +(gross - net).toFixed(3) };
        S.trades.push(tr); events.push({ kind: 'exit', ...tr }); c.pos = null;
      } else events.push({ kind: 'exit_pending', coin, venue: c.pos.venue });
    }
    let sig;
    try { const [hl, bn] = await Promise.all([getHl(coin), getBn(coin)]); sig = premSignal(hl, bn, p); }
    catch (e) { events.push({ kind: 'error', coin, err: String(e.message || e) }); continue; }
    if (!sig || sig.ts <= (c.last_ts ?? 0)) continue;              // each settled hour is judged once
    c.last_ts = sig.ts; c.last_z = sig.z == null ? null : +sig.z.toFixed(3); c.last_x = sig.x == null ? null : +sig.x.toFixed(3);
    if (sig.z == null || Math.abs(sig.z) < p.z) continue;
    if (now - sig.ts > p.max_signal_age_h * H) { events.push({ kind: 'skip_stale', coin, sig_ts: sig.ts }); continue; }
    if (c.pos) { events.push({ kind: 'skip_holding', coin, z: sig.z }); continue; }
    const t = pickTouch(touch, coin, p.fill_venues);
    if (!t) { events.push({ kind: 'entry_blocked', coin, reason: 'no live touch', z: sig.z }); continue; }
    const dir = Math.sign(sig.z);
    const f = fillAt(t.venue, coin, dir, t, p.notional);
    c.pos = { dir, venue: t.venue, at: now, sig_ts: sig.ts, z: +sig.z.toFixed(3), entry_px: f.px, entry_mid: f.mid, entry_fee_bp: f.fee_bp, exit_due: now + p.hold_h * H };
    events.push({ kind: 'entry', coin, ...c.pos });
  }
  return { S, events };
}

function tstat(xs) {
  if (xs.length < 3) return null;
  const m = xs.reduce((s, v) => s + v, 0) / xs.length;
  const sd = Math.sqrt(xs.reduce((s, v) => s + (v - m) ** 2, 0) / (xs.length - 1));
  return sd > 0 ? m / (sd / Math.sqrt(xs.length)) : null;
}

// Summary for report.md and fctui. Day t on the per UTC day sum of net bp (same unit as the pre-validation).
export function obsSummary(S, p = OBS_PREM) {
  const tr = S?.trades || [];
  const mean = (k) => (tr.length ? tr.reduce((s, x) => s + x[k], 0) / tr.length : null);
  const byDay = {};
  for (const x of tr) { const d = new Date(x.exit_at).toISOString().slice(0, 10); byDay[d] = (byDay[d] || 0) + x.net_bp; }
  const open = Object.entries(S?.coins || {}).filter(([, c]) => c.pos).map(([coin, c]) => ({ coin, dir: c.pos.dir, venue: c.pos.venue, z: c.pos.z, exit_due: c.pos.exit_due }));
  return { id: p.id, title: p.title, status: p.status, started_at: S?.started_at ?? null, last_step_at: S?.last_step_at ?? null,
    trades: tr.length, gross_bp: mean('gross_bp'), net_bp: mean('net_bp'), days: Object.keys(byDay).length, day_t: tstat(Object.values(byDay)),
    open, research: p.research, rule: `|z|>=${p.z} 따라감, ${p.hold_h}시간 보유, 코인 ${p.coins.length}개, 고정 ${p.frozen_at}` };
}

export function obsMarkdown(sum) {
  const f = (v, d = 1) => (v == null ? '·' : v.toFixed(d));
  const L = [`## ${sum.title} (관찰 전용, fcgrid 판정 밖)`, '',
    `규칙 ${sum.rule}. 재생 기준 비용 전 ${sum.research.gross_bp}bp (1시간 지연 ${sum.research.gross_bp_lag1h}bp). 시작 ${sum.started_at ? new Date(sum.started_at).toISOString().slice(0, 16).replace('T', ' ') : '·'} UTC.`, '',
    '| 건수 | 비용 전 bp | 순 bp | 일수 | 일 t | 열린 포지션 |', '| ---: | ---: | ---: | ---: | ---: | --- |',
    `| ${sum.trades} | ${f(sum.gross_bp)} | ${f(sum.net_bp)} | ${sum.days} | ${f(sum.day_t, 2)} | ${sum.open.map((o) => `${o.coin} ${o.dir > 0 ? '롱' : '숏'} ${o.venue}`).join(', ') || '없음'} |`];
  return L.join('\n') + '\n';
}

export function readObs(dir) { try { return JSON.parse(fs.readFileSync(path.join(dir, 'obs_prem.json'), 'utf8')); } catch { return null; } }

// Live touch map from the fcopp snapshot: only venues whose snapshot is live (<= 15 min), only the observed coins.
export function touchFromSnap(snap, now, p = OBS_PREM, liveMaxS = 15 * 60) {
  const touch = {};
  for (const r of snap?.rows || []) {
    const [v, sym, bid, ask] = r;
    if (!p.fill_venues.includes(v) || !p.coins.includes(sym)) continue;
    const at = snap.venues?.[v]?.at;
    if (!at || (now - at) / 1000 > liveMaxS) continue;
    touch[`${v}|${sym}`] = { bid: +bid, ask: +ask };
  }
  return touch;
}

// File wrapper used by scripts/fcgrid/run.mjs forward. Never throws past the caller's try/catch into the main ledger.
export async function obsRun({ dir, now = Date.now(), snap, hlInfo = hlInfoDefault, fetchFn = fetch }) {
  const S0 = readObs(dir);
  const { S, events } = await obsStep(S0, {
    now, touch: touchFromSnap(snap, now),
    getHl: (coin) => hlPremium(coin, now, hlInfo), getBn: (coin) => binancePremium(coin, now, fetchFn),
  });
  S.summary = obsSummary(S);                                       // fctui reads this without importing fcgrid
  S.recent = S.trades.slice(-8);
  fs.writeFileSync(path.join(dir, 'obs_prem.json'), JSON.stringify(S));
  if (events.length) fs.appendFileSync(path.join(dir, 'obs_prem.jsonl'), events.map((e) => JSON.stringify({ at: now, ...e })).join('\n') + '\n');
  return { S, events };
}
