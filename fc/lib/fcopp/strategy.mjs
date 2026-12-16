// Strategy lifecycle registry life-1 (owner 2026-11-20 "전략들은 언제든지 수정될수있도록 유동적으로 ... 더 좋은 전략이 있으면
// 개선하고, 실제 진행했다가 과거 전략이 더 나은것같다면 검증후 다시 가져와서 진행하거나 ... 그 전략은 중지했다가 ...
// 시간이 지날수록 계속해서 쌓이고 인사이트가 남고 복합적으로").
//
// Unit = an exit rule variant of the real gap trade (price_gap on the venues exec can sign for). Every variant runs on the
// same pulse signals in the pulse paper book (lib/fcopp/pulse.mjs), so all of them keep collecting forward results all
// the time, whatever their state. The champion's params are what live exec uses for new positions; each position keeps
// the params and version it was opened with.
//   states: champion (live params) · challenger (paper, may take over) · paused (paper, cannot take over until revived)
//           · retired (paper, label only, same revive path)
//   versions: params can change any time (CLI `strat set`); every change bumps ver and keeps the old params in history.
//             Trades carry {variant, ver}, so each version has its own record. A version clearly worse than the one
//             before it is reverted to the older params (a new ver, history shows the revert).
// Every automatic move is decided by numbers (evidence ew-1 over the variant's pulse paper trades) and appended to
// lifecycle.jsonl with the numbers, so the reasoning stays readable later. Bars are agent proposed values (2026-11-20).
import { fp, readJ, writeJ, appendL } from './store.mjs';
import { evidence } from '../fcgrid/weight.mjs';

export const LIFE = Object.freeze({
  version: 'life-1',
  min_n: 20,               // closed paper trades before a variant can take over or be paused
  switch_dp: 0.1,          // challenger P(edge > 0) above the champion's by this much ...
  switch_dbps: 3,          // ... and its shrunk mean bps above by this much
  pause_p: 0.2,            // P at or below this with min_n trades: paused
  revive_n: 10,            // trades since the pause before a revive is judged
  revive_p: 0.6,           // P over the trades since the pause at or above this: back to challenger
  retire_days: 14,         // paused this long and still at or below pause_p: retired (label only)
  revert_n: 15,            // both versions need this many trades before a revert
  revert_dp: 0.2,          // current version's P below the previous one's by this much: revert
});

// Starting variants. tp/sl in bps of the pair P&L (long leg return minus short leg return, at the touch, before fees);
// null = not used. base is the exit rule exec ran with before life-1 (gap closed or max hold). The others come from the
// quick-3 grid (2026-11-20, 28h sample, after the fact): tp10 beat tp30+, stops 100..200 cut variance at a bp cost.
export const DEFAULT_VARIANTS = Object.freeze({
  base: { tp_bps: null, sl_bps: null, max_hold_h: 24, min_net_bps: 10, note: 'exec-1 rule: gap closed at the touch or 24h' },
  tp10_sl150: { tp_bps: 10, sl_bps: 150, max_hold_h: 24, min_net_bps: 10, note: 'balanced: quick take profit, wide stop' },
  tp5_sl100: { tp_bps: 5, sl_bps: 100, max_hold_h: 12, min_net_bps: 10, note: 'stable: quickest take profit' },
  tp20_sl200: { tp_bps: 20, sl_bps: 200, max_hold_h: 48, min_net_bps: 10, note: 'wide: lets the gap run' },
  tp10_net15: { tp_bps: 10, sl_bps: 150, max_hold_h: 24, min_net_bps: 15, note: 'pickier entry: net edge 15bp' },
  // lab variants (paper_only: never champion, so never real orders; owner 2026-11-20 "레버리지 paper trading", "온체인 주식·
  // RWA 도 paper trading 에 계속"). lev = margin leverage per leg: a leg that moves 0.9/lev against itself is liquidated
  // (exit 'liquidated', 100bp penalty), results also read as return on margin (pnl x lev). rwa = 1: RWA pairs only,
  // including the ones the real path skips (rwa_market_hours flag), with the session they opened in.
  lev3_tp10: { tp_bps: 10, sl_bps: 150, max_hold_h: 24, min_net_bps: 10, lev: 3, paper_only: 1, note: 'lab: champion exits at 3x margin' },
  lev10_tp10: { tp_bps: 10, sl_bps: 150, max_hold_h: 24, min_net_bps: 10, lev: 10, paper_only: 1, note: 'lab: champion exits at 10x margin (liquidation risk)' },
  rwa_tp10: { tp_bps: 10, sl_bps: 150, max_hold_h: 72, min_net_bps: 10, rwa: 1, paper_only: 1, note: 'lab: RWA and onchain stock gaps, any session' },
});
// owner prefers quick take profits (feedback 2026-11-20); quick-3 favoured tp10. Champion until the numbers say otherwise.
export const DEFAULT_CHAMPION = 'tp10_sl150';

const PARAM_KEYS = ['tp_bps', 'sl_bps', 'max_hold_h', 'min_net_bps', 'lev', 'rwa', 'paper_only'];
const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
const iso = (t) => new Date(t).toISOString();

export function newRegistry(now = Date.now()) {
  const variants = {};
  for (const [id, p] of Object.entries(DEFAULT_VARIANTS)) {
    const params = Object.fromEntries(PARAM_KEYS.map((k) => [k, p[k] ?? null]));
    variants[id] = { id, note: p.note, ver: 1, params, state: id === DEFAULT_CHAMPION ? 'champion' : 'challenger', since: now, history: [{ ver: 1, params, at: iso(now), why: 'life-1 start' }] };
  }
  return { version: LIFE.version, champion: DEFAULT_CHAMPION, variants, updated_at: iso(now) };
}

export const REG_FILE = () => fp('strategies.json');
export const LOG_FILE = () => fp('lifecycle.jsonl');
export function loadRegistry(file = REG_FILE()) { return withDefaults(readJ(file) || newRegistry()); }
// a registry saved before a default variant existed gets it (as a challenger, version 1); nothing else changes
export function withDefaults(reg, now = Date.now()) {
  const fresh = newRegistry(now);
  for (const [id, v] of Object.entries(fresh.variants)) if (!reg.variants[id]) reg.variants[id] = { ...v, state: 'challenger' };
  return reg;
}
export function saveRegistry(reg, file = REG_FILE()) { reg.updated_at = iso(Date.now()); writeJ(file, reg); }

// params live exec uses for a new position: the champion's, with its id and version
export function championParams(reg) {
  const v = reg?.variants?.[reg.champion];
  return v ? { variant: v.id, ver: v.ver, ...v.params } : { variant: 'base', ver: 0, ...Object.fromEntries(PARAM_KEYS.map((k) => [k, DEFAULT_VARIANTS.base[k]])) };
}

// trades: [{ variant, ver, pnl_bps, exit_T }] closed pulse paper trades
const evOf = (ts, now) => evidence(ts.map((t) => ({ bps: t.pnl_bps, T: t.exit_T })), { now });
export function variantStats(reg, trades, now = Date.now()) {
  const out = {};
  for (const v of Object.values(reg.variants)) {
    const all = trades.filter((t) => t.variant === v.id);
    const cur = all.filter((t) => t.ver === v.ver);
    const prevVer = v.history.length > 1 ? v.history[v.history.length - 2].ver : null;
    const prev = prevVer == null ? [] : all.filter((t) => t.ver === prevVer);
    const since = v.paused_at ? all.filter((t) => t.exit_T >= v.paused_at) : null;
    out[v.id] = { all: evOf(all, now), cur: evOf(cur, now), prev: prevVer == null ? null : { ver: prevVer, ...evOf(prev, now) }, since: since ? evOf(since, now) : null,
      sum_bps: r2(all.reduce((a, t) => a + t.pnl_bps, 0)), n: all.length,
      by_cat: Object.fromEntries(['Crypto', 'RWA'].map((g) => { const x = all.filter((t) => (t.cat || 'Crypto') === g); return [g, { n: x.length, mean_bps: x.length ? r2(x.reduce((a, t) => a + t.pnl_bps, 0) / x.length) : null }]; })),
      by_session: Object.fromEntries(['us_hours', 'off_hours', 'weekend'].map((g) => { const x = all.filter((t) => t.cat === 'RWA' && t.session === g); return [g, { n: x.length, mean_bps: x.length ? r2(x.reduce((a, t) => a + t.pnl_bps, 0) / x.length) : null }]; })),
      liquidated: all.filter((t) => t.reason === 'liquidated').length,
      roe_mean_bps: all.some((t) => t.lev) ? r2(all.reduce((a, t) => a + (t.roe_bps ?? t.pnl_bps), 0) / all.length) : null,
      by_regime: Object.fromEntries(['calm', 'normal', 'wild'].map((g) => { const x = all.filter((t) => t.regime === g); return [g, { n: x.length, mean_bps: x.length ? r2(x.reduce((a, t) => a + t.pnl_bps, 0) / x.length) : null }]; })) };
  }
  return out;
}

// One evaluation pass: pause, revive, retire, revert, champion switch. Returns the events (also appended to the log).
export function evaluate(reg, trades, { now = Date.now(), rule = LIFE, log = true } = {}) {
  const st = variantStats(reg, trades, now);
  const events = [];
  const ev = (kind, id, why, extra = {}) => events.push({ at: iso(now), kind, variant: id, why, ...extra });
  const P = (e) => (e?.p == null ? null : e.p);

  for (const v of Object.values(reg.variants)) {
    const s = st[v.id];
    // revert: the current version is clearly worse than the one before it, both with enough trades
    if (s.prev && s.cur.n >= rule.revert_n && s.prev.n >= rule.revert_n && P(s.prev) != null && P(s.cur) != null && P(s.cur) <= P(s.prev) - rule.revert_dp) {
      const old = v.history.find((h) => h.ver === s.prev.ver);
      if (old) {
        v.ver += 1; v.params = { ...old.params };
        v.history.push({ ver: v.ver, params: v.params, at: iso(now), why: `revert to v${old.ver}: P ${P(s.cur)} vs ${P(s.prev)} (n ${s.cur.n}/${s.prev.n})` });
        ev('revert', v.id, `v${v.ver - 1} P ${P(s.cur)} < v${old.ver} P ${P(s.prev)} - ${rule.revert_dp}`, { to_params: v.params });
      }
    }
    if ((v.state === 'challenger' || v.state === 'champion') && s.all.n >= rule.min_n && P(s.all) != null && P(s.all) <= rule.pause_p) {
      v.state = 'paused'; v.paused_at = now; v.since = now;
      ev('pause', v.id, `P ${P(s.all)} ≤ ${rule.pause_p}, n ${s.all.n}, mean ${s.all.mean_bps}bp`);
    } else if ((v.state === 'paused' || v.state === 'retired') && s.since && s.since.n >= rule.revive_n && P(s.since) >= rule.revive_p) {
      const was = v.state;
      v.state = 'challenger'; v.revived_at = now; v.since = now; delete v.paused_at;
      ev('revive', v.id, `${was} → challenger: since pause n ${s.since.n}, P ${P(s.since)} ≥ ${rule.revive_p}`);
    } else if (v.state === 'paused' && now - v.since >= rule.retire_days * 86_400_000 && (P(s.since) ?? 0) <= rule.pause_p) {
      v.state = 'retired'; v.since = now;
      ev('retire', v.id, `paused ${rule.retire_days}d, P since pause ${P(s.since) ?? '-'}`);
    }
  }

  // champion: a paused champion hands over; a challenger clearly better (P and shrunk mean, enough trades) takes over
  const champ = reg.variants[reg.champion];
  const ok = (v) => v && !v.params?.paper_only && (v.state === 'challenger' || v.state === 'champion');
  const cs = champ ? st[champ.id].all : null;
  const champOk = ok(champ);
  // a champion with too few trades keeps its seat; a paused one hands it over to the best qualified variant
  const settled = champOk && cs.n >= rule.min_n && P(cs) != null;
  const cands = Object.values(reg.variants).filter((v) => v.id !== reg.champion && ok(v) && st[v.id].all.n >= rule.min_n && P(st[v.id].all) != null)
    .filter((v) => !champOk || (settled && P(st[v.id].all) >= P(cs) + rule.switch_dp && st[v.id].all.shrunk_bps >= (cs.shrunk_bps ?? 0) + rule.switch_dbps))
    .sort((a, b) => P(st[b.id].all) - P(st[a.id].all) || st[b.id].all.shrunk_bps - st[a.id].all.shrunk_bps);
  if (cands.length) {
    const take = cands[0];
    if (champ && champ.state === 'champion') champ.state = 'challenger';
    take.state = 'champion'; take.since = now;
    ev('champion', take.id, `${reg.champion} → ${take.id}: P ${P(st[take.id].all)} vs ${cs ? P(cs) : '-'}, shrunk ${st[take.id].all.shrunk_bps} vs ${cs?.shrunk_bps ?? '-'}bp`, { from: reg.champion });
    reg.champion = take.id;
  } else if (!champOk) {
    // nothing qualifies: base (the old rule) carries live params until something earns the seat
    const fb = reg.variants.base && ok(reg.variants.base) || reg.variants.base?.state === 'challenger' ? 'base' : null;
    if (fb && reg.champion !== fb) { reg.variants[fb].state = 'champion'; ev('champion', fb, `${reg.champion} ${champ?.state ?? 'missing'}, fallback to base`, { from: reg.champion }); reg.champion = fb; }
  }
  if (log) for (const e of events) appendL(LOG_FILE(), e);
  return { events, stats: st };
}

// Manual edit (CLI): new params for a variant, a new variant, or a state change. Each one logged with its reason.
export function setParams(reg, id, patch, why, now = Date.now()) {
  const v = reg.variants[id];
  if (!v) throw new Error(`no variant ${id}`);
  const params = { ...v.params };
  for (const [k, x] of Object.entries(patch)) { if (!PARAM_KEYS.includes(k)) throw new Error(`unknown param ${k} (${PARAM_KEYS.join(',')})`); params[k] = x == null || x === 'null' ? null : Number(x); }
  v.ver += 1; v.params = params;
  v.history.push({ ver: v.ver, params, at: iso(now), why: why || 'manual' });
  appendL(LOG_FILE(), { at: iso(now), kind: 'set', variant: id, ver: v.ver, params, why: why || 'manual' });
  return v;
}
export function addVariant(reg, id, params, why, now = Date.now()) {
  if (reg.variants[id]) throw new Error(`variant ${id} exists`);
  const p = { ...Object.fromEntries(PARAM_KEYS.map((k) => [k, DEFAULT_VARIANTS.base[k]])), ...params };
  reg.variants[id] = { id, note: why || '', ver: 1, params: p, state: 'challenger', since: now, history: [{ ver: 1, params: p, at: iso(now), why: why || 'added' }] };
  appendL(LOG_FILE(), { at: iso(now), kind: 'add', variant: id, params: p, why: why || 'added' });
  return reg.variants[id];
}
export function setState(reg, id, state, why, now = Date.now()) {
  const v = reg.variants[id];
  if (!v) throw new Error(`no variant ${id}`);
  if (!['champion', 'challenger', 'paused', 'retired'].includes(state)) throw new Error(`bad state ${state}`);
  if (state === 'champion') { const c = reg.variants[reg.champion]; if (c && c !== v) c.state = 'challenger'; reg.champion = id; }
  if (state === 'paused') v.paused_at = now; else delete v.paused_at;
  v.state = state; v.since = now;
  appendL(LOG_FILE(), { at: iso(now), kind: `manual_${state}`, variant: id, why: why || 'manual' });
  return v;
}

// one screen: variant, state, version, params, record
// book (optional): the pulse book, so each variant also shows its open positions marked at their last read and the
// mean over closed plus open (the gate counts both since 2026-11-21).
export function registryText(reg, stats, book = null) {
  const L = [`전략 등록부 ${reg.version} · 실거래 기준 ${reg.champion} · 실험(실거래 안 함): ${Object.values(reg.variants).filter((v) => v.params?.paper_only).map((v) => v.id).join(', ') || '-'}`];
  for (const v of Object.values(reg.variants)) {
    const s = stats?.[v.id]?.all;
    const p = v.params;
    L.push(`${v.id === reg.champion ? '◆' : ' '} ${v.id.padEnd(11)} ${v.state.padEnd(10)} v${v.ver} tp ${p.tp_bps ?? '-'} sl ${p.sl_bps ?? '-'} hold ${p.max_hold_h}h net≥${p.min_net_bps}` +
      (s ? ` | n ${s.n} 평균 ${s.mean_bps ?? '-'}bp P ${s.p ?? '-'} ${s.stage}` : ''));
    const S = stats?.[v.id];
    const om = Object.values(book?.open?.[v.id] || {}).filter((x) => x.ver === v.ver && Number.isFinite(x.last_pnl)).map((x) => x.last_pnl);
    if (om.length) {
      const cur = (book?.trades || []).filter((t) => t.variant === v.id && t.ver === v.ver).map((t) => t.pnl_bps);
      const avg = (a) => (a.length ? r2(a.reduce((x, y) => x + y, 0) / a.length) : null);
      L.push(`    열림 ${om.length}건 평가 평균 ${avg(om)}bp · 이번 버전 닫힘 ${cur.length}건 ${avg(cur) ?? '-'}bp · 닫힘+열림 ${avg([...cur, ...om])}bp`);
    }
    if (p.lev && S?.n) L.push(`    레버리지 ${p.lev}x 증거금 대비 평균 ${S.roe_mean_bps ?? '-'}bp · 청산 ${S.liquidated}건`);
    if (p.rwa && S?.n) L.push(`    RWA 시간대별 ${Object.entries(S.by_session).map(([k, x]) => `${{ us_hours: '미국장', off_hours: '장외', weekend: '주말' }[k]} ${x.n}건 ${x.mean_bps ?? '-'}bp`).join(' · ')}`);
    const g = stats?.[v.id]?.by_regime;
    if (g && Object.values(g).some((x) => x.n)) L.push(`    시장별 평균 ${Object.entries(g).map(([k, x]) => `${{ calm: '잔잔', normal: '보통', wild: '급변' }[k]} ${x.n}건 ${x.mean_bps ?? '-'}bp`).join(' · ')}`);
  }
  const best = {};
  for (const g of ['calm', 'normal', 'wild']) {
    const c = Object.values(reg.variants).filter((v) => v.state !== 'retired').map((v) => ({ id: v.id, ...(stats?.[v.id]?.by_regime?.[g] || {}) })).filter((x) => x.n >= 10).sort((a, b) => b.mean_bps - a.mean_bps)[0];
    if (c) best[g] = `${c.id} ${c.mean_bps}bp (${c.n}건)`;
  }
  if (Object.keys(best).length) L.push(`시장별 1위 (10건 이상) ${Object.entries(best).map(([k, x]) => `${{ calm: '잔잔', normal: '보통', wild: '급변' }[k]} ${x}`).join(' · ')}`);
  return L.join('\n');
}
