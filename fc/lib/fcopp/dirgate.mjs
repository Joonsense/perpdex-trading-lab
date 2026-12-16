// dir-1 (owner 2026-11-21 "트레이딩 기회를 잡아서 진입하는것도 전혀 없는데 ... 익절을 목표로 할만한것은? 있다면 언제든 진입"):
// directional (long/short) strategies live in the swan-farm lab (~/swan-farm, lab.db, hourly :20 loop).
// This reads its FORWARD trades only (entries after the variant was locked, net of the lab's cost) read-only,
// and judges each active variant against one fixed gate. No LLM, no orders: a pass is surfaced, not traded,
// because no directional live executor exists yet (that path is built when the first variant passes).
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

export const DIR_GATE = Object.freeze({ n: 30, t: 2.0 });
export const LAB_DB = process.env.FARM_LAB_DB || path.join(os.homedir(), 'swan-farm/var/farm/lab.db');

// pure: [{vid, bps}] + active variant meta -> rows sorted by t
export function judgeDir(trades, variants, gate = DIR_GATE) {
  const by = new Map();
  for (const t of trades) { if (!by.has(t.vid)) by.set(t.vid, []); by.get(t.vid).push(Number(t.bps)); }
  const rows = [];
  for (const v of variants) {
    const b = (by.get(v.id) || []).filter(Number.isFinite);
    const n = b.length;
    const avg = n ? b.reduce((s, x) => s + x, 0) / n : null;
    const sd = n > 1 ? Math.sqrt(b.reduce((s, x) => s + (x - avg) ** 2, 0) / (n - 1)) : null;
    const t = n > 1 && sd > 0 ? avg / (sd / Math.sqrt(n)) : null;
    const tp = (() => { try { return Number(JSON.parse(v.exits || '{}').tp_atr) || 0; } catch { return 0; } })();
    rows.push({ vid: v.id, family: v.family, coin: v.coin, tf: v.tf, tp_atr: tp, n, avg_bps: avg == null ? null : +avg.toFixed(1),
      win_pct: n ? Math.round((100 * b.filter((x) => x > 0).length) / n) : null, t: t == null ? null : +t.toFixed(2),
      on: n >= gate.n && avg > 0 && t >= gate.t });
  }
  // tiny samples give huge t by chance: rank variants with at least 10 forward trades first
  const big = (r) => (r.n >= 10 ? 1 : 0);
  rows.sort((a, b) => (b.on - a.on) || (big(b) - big(a)) || ((b.t ?? -9) - (a.t ?? -9)) || (b.n - a.n));
  return rows;
}

// dir-2 (owner 2026-11-21 "묶음 게이트+실주문 연결"): one variant rarely reaches n30 because the lab splits the same
// signal across many parameter variants. A family is judged as one strategy: every forward trade of its active
// variants on the listed coins and timeframe, both sides. Variants that took the same entry (coin, entry time, side)
// are ONE event (their bps averaged), so near duplicate variants do not inflate n or t. Pass = n events >= gate.n,
// mean > 0, t >= gate.t and still positive with the best ex_top events removed (not carried by a few outliers).
export const FAMILY_GATE = Object.freeze({ n: 30, t: 2.0, ex_top: 3 });
// dir-4 (owner 2026-11-21 "과거 데이터가 반드시 있어야만 한다는 전제조건처럼 ... 수익내는것을 그것자체로 목표로"):
// the family pass over all history held back the side that is making money (shorts) because the other side (longs in a
// falling market) loses. Entries now go by SIDE, judged on a recent window: a side trades when its last window_d days
// of forward events have n >= n, mean > 0, t >= t, still positive without its best ex_top, AND its last `recent` events
// are net positive (a brake: a side that stops working stops trading, and resumes by itself when it works again).
// History is what the verdict learns from, recent results decide. Same t bar as the family gate, half the n (one side).
export const SIDE_GATE = Object.freeze({ window_d: 14, n: 15, t: 2.0, ex_top: 3, recent: 8 });
export const DIR_FAMILIES = Object.freeze([Object.freeze({ id: 'tsmom-1h', family: 'tsmom', tf: '1h', coins: Object.freeze(['BTC', 'ETH', 'XRP']) })]);   // XRP added owner 2026-11-21 "Yes, apply both"

const statsOf = (b) => {
  const n = b.length;
  const avg = n ? b.reduce((s, x) => s + x, 0) / n : null;
  const sd = n > 1 ? Math.sqrt(b.reduce((s, x) => s + (x - avg) ** 2, 0) / (n - 1)) : null;
  return { n, avg, t: n > 1 && sd > 0 ? avg / (sd / Math.sqrt(n)) : null };
};
const r1 = (x) => (x == null ? null : +x.toFixed(1));

// pure: trades [{vid, family, coin, tf, ts_in, side, bps}] (closed forward trades of active variants) -> family verdict
export function judgeSide(events, side, now, g = SIDE_GATE) {
  const ev = events.filter((e) => e.side === side && e.ts_in >= now / 1000 - g.window_d * 86400).sort((a, b) => a.ts_in - b.ts_in);
  const b = ev.map((e) => e.bps);
  const all = statsOf(b);
  const ex = statsOf([...b].sort((x, y) => y - x).slice(g.ex_top));
  const rec = statsOf(b.slice(-g.recent));
  const why = [];
  if (all.n < g.n) why.push(`n ${all.n}/${g.n}`);
  if (!(all.avg > 0)) why.push(`mean ${r1(all.avg) ?? '·'}bp <= 0`);
  if (!(all.t >= g.t)) why.push(`t ${all.t == null ? '·' : all.t.toFixed(2)} < ${g.t}`);
  if (!(ex.avg > 0)) why.push(`ex top${g.ex_top} ${r1(ex.avg) ?? '·'}bp <= 0`);
  if (!(rec.avg > 0)) why.push(`last ${rec.n} ${r1(rec.avg) ?? '·'}bp <= 0`);
  return { side, n: all.n, avg_bps: r1(all.avg), t: all.t == null ? null : +all.t.toFixed(2), win_pct: all.n ? Math.round((100 * b.filter((x) => x > 0).length) / all.n) : null,
    ex_top_avg_bps: r1(ex.avg), recent_avg_bps: r1(rec.avg), on: why.length === 0, why: why.join(', ') || null };
}

// a side may open when its own verdict is on; a verdict without sides (older callers) falls back to the family flag
export const sideOn = (fam, side) => (fam?.sides ? !!fam.sides[side]?.on : !!fam?.on);

export function judgeFamily(trades, fam, gate = FAMILY_GATE, now = Date.now(), sideGate = SIDE_GATE) {
  const ev = new Map();
  for (const t of trades) {
    if (t.family !== fam.family || t.tf !== fam.tf || !fam.coins.includes(t.coin)) continue;
    const b = Number(t.bps);
    if (!Number.isFinite(b)) continue;
    const k = `${t.coin}|${t.ts_in}|${t.side}`;
    const e = ev.get(k) || { coin: t.coin, ts_in: Number(t.ts_in), side: Number(t.side), s: 0, k: 0 };
    e.s += b; e.k++; ev.set(k, e);
  }
  const events = [...ev.values()].map((e) => ({ coin: e.coin, ts_in: e.ts_in, side: e.side, bps: e.s / e.k, variants: e.k }));
  const b = events.map((e) => e.bps);
  const all = statsOf(b);
  const ex = statsOf([...b].sort((x, y) => y - x).slice(gate.ex_top));
  const side = (sd) => { const s = statsOf(events.filter((e) => e.side === sd).map((e) => e.bps)); return { n: s.n, avg_bps: r1(s.avg) }; };
  const sides = { 1: judgeSide(events, 1, now, sideGate), [-1]: judgeSide(events, -1, now, sideGate) };
  const why = [];
  if (all.n < gate.n) why.push(`n ${all.n}/${gate.n}`);
  if (!(all.avg > 0)) why.push(`mean ${r1(all.avg) ?? '·'}bp <= 0`);
  if (!(all.t >= gate.t)) why.push(`t ${all.t == null ? '·' : all.t.toFixed(2)} < ${gate.t}`);
  if (!(ex.avg > 0)) why.push(`ex top${gate.ex_top} ${r1(ex.avg) ?? '·'}bp <= 0`);
  return { id: fam.id, family: fam.family, tf: fam.tf, coins: [...fam.coins], n: all.n, trades: trades.filter((t) => t.family === fam.family && t.tf === fam.tf && fam.coins.includes(t.coin)).length,
    avg_bps: r1(all.avg), t: all.t == null ? null : +all.t.toFixed(2), ex_top_avg_bps: r1(ex.avg), long: side(1), short: side(-1),
    first_ts: events.length ? Math.min(...events.map((e) => e.ts_in)) : null, family_on: why.length === 0, family_why: why.join(', ') || null,
    sides, on: sides[1].on || sides[-1].on, why: sides[1].on || sides[-1].on ? null : `롱 ${sides[1].why} · 숏 ${sides[-1].why}` };
}

// pure: the variant the live path mirrors on one coin = the family's active variant with the most closed forward trades
// on that coin (ties: higher t). Its open forward trade, if any, is the signal.
export function familySignals(rows, open, fam) {
  const out = {};
  for (const coin of fam.coins) {
    const champ = rows.filter((r) => r.family === fam.family && r.tf === fam.tf && r.coin === coin)
      .sort((a, b) => (b.n - a.n) || ((b.t ?? -9) - (a.t ?? -9)))[0];
    if (!champ) { out[coin] = { vid: null, side: 0 }; continue; }
    const o = open.filter((t) => t.vid === champ.vid).sort((a, b) => b.ts_in - a.ts_in)[0];
    out[coin] = { vid: champ.vid, n: champ.n, side: o ? Number(o.side) : 0, ts_in: o ? Number(o.ts_in) : null, entry: o ? Number(o.entry) : null };
  }
  return out;
}

export const DIR_READ_WAIT_MS = 60_000;
export async function loadDir({ dbPath = LAB_DB, gate = DIR_GATE } = {}) {
  if (!fs.existsSync(dbPath)) return { at: new Date().toISOString(), gate, rows: [], passing: 0, error: `lab.db 없음 (${dbPath})` };
  const { DatabaseSync } = await import('node:sqlite');
  // the farm lab loop writes lab.db all the time in rollback journal mode, so a read waits for the writer instead of
  // failing at once (scan log "dir gate failed: database is locked" every hour, 2026-11-22~23)
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: DIR_READ_WAIT_MS });
  try {
    const variants = db.prepare("select id, family, coin, tf, exits from variants where status = 'active'").all();
    const trades = db.prepare("select vid, bps from trades where stage = 'fwd' and open = 0").all();
    const rows = judgeDir(trades, variants, gate);
    const ft = db.prepare("select t.vid, v.family, v.coin, v.tf, t.ts_in, t.side, t.bps from trades t join variants v on v.id = t.vid where t.stage = 'fwd' and t.open = 0 and v.status = 'active'").all();
    const open = db.prepare("select t.vid, t.ts_in, t.side, t.entry from trades t join variants v on v.id = t.vid where t.stage = 'fwd' and t.open = 1 and v.status = 'active'").all();
    const families = DIR_FAMILIES.map((f) => ({ ...judgeFamily(ft, f), signals: familySignals(rows, open, f) }));
    return { at: new Date().toISOString(), gate, family_gate: FAMILY_GATE, side_gate: SIDE_GATE, active: variants.length, fwd_trades: trades.length, rows, passing: rows.filter((r) => r.on).length, families };
  } finally { db.close(); }
}

export const dirName = (r) => `${r.family} ${r.coin} ${r.tf}${r.tp_atr ? ` 익절 ${r.tp_atr}ATR` : ''}`;
const sideTxt = (s, name, g) => (s ? `${name} ${s.on ? '진입 가능' : '쉼'} ${s.n}건 평균 ${s.avg_bps ?? '·'}bp t ${s.t ?? '·'} 승률 ${s.win_pct ?? '·'}% 최근${g.recent} ${s.recent_avg_bps ?? '·'}bp` : `${name} ·`);
export const famLine = (f, g = FAMILY_GATE, sg = SIDE_GATE) => (f.sides
  ? `묶음 ${f.id} 최근 ${sg.window_d}일 방향별: ${sideTxt(f.sides[-1], '숏', sg)} | ${sideTxt(f.sides[1], '롱', sg)} (전체 ${f.n}건 평균 ${f.avg_bps ?? '·'}bp t ${f.t ?? '·'})`
  : `묶음 ${f.id} ${f.on ? '통과' : '대기'} ${f.n}/${g.n}건 평균 ${f.avg_bps ?? '·'}bp t ${f.t ?? '·'}/${g.t} 상위${g.ex_top}제외 ${f.ex_top_avg_bps ?? '·'}bp (롱 ${f.long.n}건 ${f.long.avg_bps ?? '·'} · 숏 ${f.short.n}건 ${f.short.avg_bps ?? '·'})`);
export function dirLine(d, gate = DIR_GATE) {
  if (!d?.rows?.length) return d?.error ? `방향 전략: ${d.error}` : null;
  const fam = (d.families || []).map((f) => famLine(f, d.family_gate || FAMILY_GATE));
  if (fam.length) return [dirLine({ ...d, families: [] }, gate), ...fam].join('\n');
  const top = d.rows[0];
  if (top.on) return `방향 전략 통과 ${d.passing}개: ${dirName(top)} ${top.n}건 평균 ${top.avg_bps}bp t ${top.t}`;
  return `방향 전략 통과 없음 · 최고 ${dirName(top)} ${top.n}/${gate.n}건 평균 ${top.avg_bps ?? '·'}bp t ${top.t ?? '·'}/${gate.t}`;
}
