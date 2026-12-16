// 기회 판정 (chance-1, owner 2026-11-20 "계속해서 기회가 있었는지를 판단"). 매시간 자동 주문 쌍(lighter·extended·hyperliquid)에
// 비용 뒤 가격차 신호가 있었는지 쌓고, 신호마다 "그때 들어갔다면 24시간 안에 비용 뒤 이익으로 나올 수 있었나" 를 판정한다.
// 따라가기 = 신호 1시간 뒤 기록의 호가로 진입(롱 ask 매수·숏 bid 매도), 그 뒤 매시 기록의 호가로 청산(롱 bid·숏 ask)했을 때
// 손익 − 왕복 테이커 수수료. 펀딩은 빠짐(1시간 단위라 작음, 표시). 보유 중 제약 없이 신호 하나하나를 따로 본다.
// 이익 = 비용 뒤 +2bp 이상 (반올림·호가 흔들림 수준의 +1bp 는 기회로 안 침). 최고점은 사후에 본 값이라 실제로 그 시점에 나왔다는 뜻은 아님.
// 시간 판정: 있었음 (그 시간 신호 중 하나라도 +2bp 이상 청산 가능) · 없었음 (24h 다 보고도 없음) · 판정 중 · 신호 없음.
// 봇 10(paper_auto, 보유 제약·청산 규칙 있는 실제 페이퍼)과 수동 쌍(봇 2) 결과는 비교 줄로 같이 센다.
// 묶음 (owner 2026-11-20 "수동 쌍 기회도 같은 방식으로"): auto = 자동 주문 쌍끼리, manual = Paradex·Variational·Bybit 이 낀 쌍
// (봇 2 paper_live 가 거래하는 쌍). 같은 live_bbo 기록·같은 detectPriceGap·같은 따라가기·같은 +2bp 기준. 수동 쌍의 비교 장부는 봇 2.
// 수동 쌍은 Variational 주문 API 가 없어 사람이 직접 넣는 쌍이다. 봇 2 도 실시간 호가(롱 ask·숏 bid)로 체결하고 가격차 닫힘에 청산한다.
// 수동 묶음에는 봇 11 (quickbook.mjs, 1시간 뒤 호가 재확인 진입·+5bp 익절·최대 24h) 변형표를 같이 붙인다.
// 쌓는 곳: <dir>/chance/<group>_hours.jsonl (시간마다 한 줄), <group>_follow.jsonl (24h 지나 확정된 신호마다 한 줄). 네트워크 없음.
import fs from 'node:fs';
import path from 'node:path';
import { autoOpps, snapFromBbo, isAuto } from './autobook.mjs';
import { detectPriceGap } from './detect.mjs';
import { splitMismatch } from './livebook.mjs';
import { takerOf } from './config.mjs';

export const CHANCE = Object.freeze({ version: 'chance-1', strong_bps: 10, min_profit_bps: 2, follow_h: 24, rows: 72, windows: [['24h', 24], ['7d', 168], ['all', null]] });
const H = 3_600_000;
const r1 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10) / 10);
const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
const pairOf = (k) => String(k).split(':')[1] || '';
const mean = (xs) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);

export const manualOpps = (snap) => splitMismatch(detectPriceGap(snap).opps.filter((o) => o.type === 'price_gap' && String(o.key).includes('>') && !isAuto(o))).kept;
export const GROUPS = Object.freeze({
  auto: { ko: '자동 쌍', opps: autoOpps, book: 'paper_auto.json', bot: '봇 10', venues: 'lighter·extended·hyperliquid 끼리' },
  manual: { ko: '수동 쌍', opps: manualOpps, book: 'paper_live.json', bot: '봇 2', venues: 'paradex·variational·bybit 이 낀 쌍' },
});
const G = (g) => GROUPS[g] || GROUPS.auto;

// one hour of live_bbo -> what the pairs of one group showed
export function hourSummary(rec, g = 'auto') {
  const opps = G(g).opps(snapFromBbo(rec)).sort((a, b) => b.net_bps - a.net_bps);
  const pairs = {};
  for (const o of opps) pairs[pairOf(o.key)] = (pairs[pairOf(o.key)] || 0) + 1;
  return { T: rec.T, v: CHANCE.version, n: opps.length, strong: opps.filter((o) => o.net_bps >= CHANCE.strong_bps).length, pairs,
    sig: opps.slice(0, 30).map((o) => ({ key: o.key, net_bps: r1(o.net_bps), gap_bps: r1(o.gap_bps), cost_bps: r1(o.cost_bps) })) };
}

export function firstPerHour(recs) {
  const m = new Map();
  for (const r of recs || []) if (Number.isFinite(r?.T) && !m.has(r.T)) m.set(r.T, r);
  return m;
}
export function newHours(recs, have = new Set(), g = 'auto') {
  const first = firstPerHour(recs);
  return [...first.keys()].filter((T) => !have.has(T)).sort((a, b) => a - b).map((T) => hourSummary(first.get(T), g));
}

const book = (rec) => { const m = new Map(); for (const [v, c, bid, ask] of rec?.rows || []) if (bid > 0 && ask > 0) m.set(`${v}|${c}`, { bid, ask }); return m; };
// follow one signal: enter at T+1h, exit at each later hour up to T+1h+follow_h
export function followSignal(first, T, key, { follow_h = CHANCE.follow_h, books = new Map() } = {}) {
  const [c, p] = String(key).split(':'); const [a, b] = (p || '').split('>');
  const bk = (t) => { if (!books.has(t)) books.set(t, first.has(t) ? book(first.get(t)) : null); return books.get(t); };
  const e = bk(T + H), la = e?.get(`${a}|${c}`), sb = e?.get(`${b}|${c}`);
  if (!la || !sb) return { key, T, state: first.has(T + H) ? 'no_quote' : 'wait' };
  const fee = 2 * (takerOf(a).bps + takerOf(b).bps);
  const path_ = [];
  let last = T + H;
  for (let t = T + 2 * H; t <= T + H + follow_h * H; t += H) {
    const x = bk(t); if (!x) continue; last = t;
    const lx = x.get(`${a}|${c}`), sx = x.get(`${b}|${c}`); if (!lx || !sx) continue;
    path_.push({ h: (t - T - H) / H, bps: ((lx.bid / la.ask - 1) - (sx.ask / sb.bid - 1)) * 1e4 - fee });
  }
  const final = last >= T + H + follow_h * H || [...first.keys()].some((t) => t > T + H + follow_h * H);
  const best = path_.length ? path_.reduce((m, x) => (x.bps > m.bps ? x : m)) : null;
  return { key, T, state: final ? 'final' : 'open', fee_bps: r1(fee), n: path_.length, best_bps: r1(best?.bps), best_h: best?.h ?? null,
    first_profit_h: path_.find((x) => x.bps >= CHANCE.min_profit_bps)?.h ?? null, end_bps: r1(path_.at(-1)?.bps), ok: best ? best.bps >= CHANCE.min_profit_bps : null };
}

export const VERDICT_KO = { yes: '있었음', no: '없었음', wait: '판정 중', none: '신호 없음' };
function verdictOf(h, fs_) {
  if (!h || !h.n) return 'none';
  if (fs_.some((f) => f.ok)) return 'yes';
  if (fs_.length && fs_.every((f) => f.state === 'final' || f.state === 'no_quote')) return 'no';
  return 'wait';
}
function stats(trades) {
  const xs = trades.map((t) => t.pnl_bps).filter(Number.isFinite);
  return { n: xs.length, mean_bps: r1(mean(xs)), win_pct: xs.length ? r1((xs.filter((x) => x > 0).length / xs.length) * 100) : null, paper_usd: r2(trades.reduce((s, t) => s + (t.pnl_usd || 0), 0)) };
}
function fstats(fs_) {
  const d = fs_.filter((f) => f.ok != null);
  return { n: d.length, ok: d.filter((f) => f.ok).length, ok_pct: d.length ? r1((d.filter((f) => f.ok).length / d.length) * 100) : null,
    best_med_bps: r1(med(d.map((f) => f.best_bps))), end_mean_bps: r1(mean(d.filter((f) => f.state === 'final').map((f) => f.end_bps))),
    first_profit_med_h: med(d.filter((f) => f.ok).map((f) => f.first_profit_h)) };
}
// window split by venue pair: follow numbers next to the paper book of that pair
function byPair(sig, trades) {
  const m = new Map();
  for (const f of sig) { const p = pairOf(f.key); (m.get(p) || m.set(p, { f: [], t: [] }).get(p)).f.push(f); }
  for (const t of trades) { const p = pairOf(t.key); if (m.has(p)) m.get(p).t.push(t); }
  return [...m].map(([pair, x]) => ({ pair, ...fstats(x.f), book: stats(x.t) })).filter((x) => x.n).sort((a, b) => b.n - a.n);
}
const med = (xs) => { const s = xs.filter(Number.isFinite).sort((a, b) => a - b); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null; };

// hours: hour summaries; follows: Map key `${T}|${key}` -> follow result; auto/live: paper books
export function chanceView({ hours = [], follows = new Map(), auto = {}, live = {}, now = Date.now(), group = 'auto' } = {}) {
  const own = group === 'manual' ? (live.trades || []).filter((t) => t.type === 'price_gap') : (auto.trades || []);
  const closedBy = new Map();
  for (const t of own) (closedBy.get(t.signal_T) || closedBy.set(t.signal_T, []).get(t.signal_T)).push(t);
  const hs = [...hours].sort((a, b) => b.T - a.T);
  const rows = hs.map((h) => {
    const fs_ = (h.sig || []).map((s) => ({ ...s, ...(follows.get(`${h.T}|${s.key}`) || { state: 'wait' }) }));
    const v = verdictOf(h, fs_);
    const best = fs_.filter((f) => f.best_bps != null).sort((a, b) => b.best_bps - a.best_bps)[0] || null;
    return { T: h.T, n: h.n, strong: h.strong, pairs: h.pairs, verdict: v, ko: VERDICT_KO[v], best, sig: fs_, book: stats(closedBy.get(h.T) || []) };
  });
  const manual = (live.trades || []).filter((t) => t.type === 'price_gap');
  const windows = CHANCE.windows.map(([k, h]) => {
    const from = h == null ? -Infinity : now - h * H;
    const rs = rows.filter((r) => r.T >= from), inW = (t) => t.signal_T >= from;
    const cnt = (v) => rs.filter((r) => r.verdict === v).length;
    const sig = rs.flatMap((r) => r.sig);
    return { k, hours: rs.length, signal_hours: rs.filter((r) => r.n > 0).length, strong_hours: rs.filter((r) => r.strong > 0).length,
      yes: cnt('yes'), no: cnt('no'), wait: cnt('wait'), follow: fstats(sig), follow_strong: fstats(sig.filter((f) => f.net_bps >= CHANCE.strong_bps)),
      by_pair: byPair(sig, own.filter(inW)), book: stats(own.filter(inW)), bot10: stats((auto.trades || []).filter(inW)), manual: stats(manual.filter(inW)) };
  });
  const w = windows[0];
  const gk = G(group).ko;
  const line = !w.hours ? '지난 24시간 호가 기록 없음'
    : !w.signal_hours ? `지난 24시간 ${gk} 신호 없음 (${w.hours}시간 기록)`
    : `지난 24시간 ${gk} 기회 있었음 ${w.yes}시간 · 없었음 ${w.no} · 판정 중 ${w.wait} · 신호 ${w.signal_hours}/${w.hours}시간`;
  return { version: CHANCE.version, group, group_ko: gk, bot: G(group).bot, venues: G(group).venues, at: new Date(now).toISOString(), strong_bps: CHANCE.strong_bps, min_profit_bps: CHANCE.min_profit_bps, follow_h: CHANCE.follow_h, line, windows,
    rows: rows.slice(0, CHANCE.rows), first_T: hs.at(-1)?.T ?? null, last_T: hs[0]?.T ?? null };
}

// ---- file side ----
const CDIR = (dir) => path.join(dir, 'chance');
const readL = (f) => { const out = []; try { for (const l of fs.readFileSync(f, 'utf8').split('\n')) if (l.trim()) try { out.push(JSON.parse(l)); } catch {} } catch {} return out; };
export const readHours = (dir, g = 'auto') => readL(path.join(CDIR(dir), `${g}_hours.jsonl`));
export function readBbo(dir, { days = null } = {}) {
  const d = path.join(dir, 'live_bbo'); let fsx = [];
  try { fsx = fs.readdirSync(d).filter((x) => x.endsWith('.jsonl')).sort(); } catch {}
  if (days) fsx = fsx.slice(-days);
  return fsx.flatMap((f) => readL(path.join(d, f)));
}
// append new hour lines and every follow that became final; returns counts
export function appendChance(dir, recs, g = 'auto') {
  fs.mkdirSync(CDIR(dir), { recursive: true });
  const hours = readHours(dir, g);
  const add = newHours(recs, new Set(hours.map((h) => h.T)), g);
  if (add.length) fs.appendFileSync(path.join(CDIR(dir), `${g}_hours.jsonl`), add.map((h) => JSON.stringify(h)).join('\n') + '\n');
  const done = new Set(readL(path.join(CDIR(dir), `${g}_follow.jsonl`)).map((f) => `${f.T}|${f.key}`));
  const first = firstPerHour(recs), books = new Map(), fin = [];
  for (const h of [...hours, ...add]) for (const s of h.sig || []) {
    if (done.has(`${h.T}|${s.key}`)) continue;
    const f = followSignal(first, h.T, s.key, { books });
    if (f.state === 'final' || f.state === 'no_quote') fin.push(f);
  }
  if (fin.length) fs.appendFileSync(path.join(CDIR(dir), `${g}_follow.jsonl`), fin.map((f) => JSON.stringify(f)).join('\n') + '\n');
  return { hours: add.length, follows: fin.length };
}
// final follows from file + still open ones computed from the last 3 days of live_bbo
export function loadChance(dir, now = Date.now(), g = 'auto') {
  const j = (f) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return {}; } };
  const hours = readHours(dir, g);
  const follows = new Map(readL(path.join(CDIR(dir), `${g}_follow.jsonl`)).map((f) => [`${f.T}|${f.key}`, f]));
  const first = firstPerHour(readBbo(dir, { days: 3 })), books = new Map();
  for (const h of hours) for (const s of h.sig || []) if (!follows.has(`${h.T}|${s.key}`) && h.T > now - 3 * 24 * H) follows.set(`${h.T}|${s.key}`, followSignal(first, h.T, s.key, { books }));
  const v = chanceView({ hours, follows, auto: j('paper_auto.json'), live: j('paper_live.json'), now, group: GROUPS[g] ? g : 'auto' });
  if (v.group === 'manual') { const q = j('paper_quick.json'); v.quick = q.variants ? { version: q.version, main: q.main, aggr_main: q.aggr_main ?? null, mix_main: q.mix_main ?? null, mixes: q.mixes ?? [], fwd_from: q.fwd_from ?? null, fwd_hours: q.fwd_hours ?? 0, at: q.at, from: q.from, to: q.to, hours: q.hours, signals: q.signals, variants: q.variants } : null; }
  return v;
}
