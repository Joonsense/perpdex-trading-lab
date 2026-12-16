// 수동 쌍 빠른 익절 페이퍼 (봇 11, quick-1, owner 2026-11-20 "수동 쌍도 호가 기준으로 봇 페이퍼 돌려봐").
// 기회 판정(chance)에서 수동 쌍 신호는 2시간 안에 비용 뒤 이익이 자주 나오지만 24시간 들고 있으면 평균이 음수였다.
// 그래서 "이익이 나면 바로 닫는" 규칙을 호가 그대로 가상 체결해 본다.
//   신호: live_bbo 매시 첫 기록에서 manualOpps (chance 수동 묶음과 같은 detectPriceGap·splitMismatch).
//   진입: 신호 1시간 뒤 기록의 호가 (롱 ask 매수, 숏 bid 매도). 그 기록에 두 호가가 없으면 버림.
//   청산: 그 뒤 매시 기록의 호가 (롱 bid 매도, 숏 ask 매수). 손익 − 왕복 테이커 수수료 >= tp 면 'tp', 보유 max_h 시간이면 'time'.
//   코인당 1포지션 (변형마다 따로). 펀딩은 빠짐 (1시간 단위라 작음). 매시 기록만 보므로 시간 안의 더 좋은 순간은 못 잡는다.
// 변형은 미리 정한 6개 (tp 2·5·10bp × 최대 보유 4·24시간). 봇 11 의 대표 장부는 결과를 보기 전에 정한 tp5_h24.
// 기록 전체를 매번 처음부터 다시 걷는다 (상태 없음, 네트워크 없음, 주문 없음). 쓰는 곳: paper_quick.json.
import { manualOpps } from './chance.mjs';
import { snapFromBbo, autoOpps } from './autobook.mjs';
import { takerOf } from './config.mjs';
import { pairStats } from './money.mjs';

const H = 3_600_000;
// quick-2 (owner 2026-11-20 "수익률을 조금 더 올릴수있도록, 리스크를 조금 더 늘려도"): 공격형 5개를 더한다. 모두 recheck.
//   wf      걸어가며 쌍 거르기: 그 시각까지 닫힌 같은 쌍 거래가 3건 이상이고 평균이 0 미만이면 새 진입 안 함 (미래 안 봄).
//   topN    동시 최대 N개, 같은 시각 신호는 체결 시 가격차가 큰 순. 자본을 N칸으로 나눠 포지션당 크기를 키운다 (집중 = 위험 증가).
//   h48     최대 보유 48시간: 가격차는 되돌아오는 성질이라 더 기다린다 (묶이는 시간 = 위험 증가).
//   sl60    손절 -60bp. 28시간 표본에서 하루 -69bp 로 크게 나빴다 (되돌아오기 전에 손실 확정). 대조군으로만 둔다.
// 공격형 대표는 결과 일부를 본 뒤 정했으므로(top/h48 격자 48개 중 하나) 지금 표본 수치는 믿지 않고 fwd_from 뒤 시간만으로 판정한다.
const BASE = [true, false].flatMap((recheck) => [2, 5, 10].flatMap((tp) => [4, 24].map((max_h) =>
  Object.freeze({ id: `tp${tp}_h${max_h}${recheck ? '' : '_blind'}`, tp, max_h, recheck }))));
// quick-3 (owner 2026-11-20 "더 공격적인 것, 익절 상한·손절 하한 범위를 넓게, 안정·공격을 복합으로"): 단계(tier)를 붙이고 넓은 범위와 복합(mix)을 더한다.
//   28시간 격자 128개(tp 10·20·30·50 × 손절 없음·100·150·200 × 1~4칸 × 48·72h) 결과:
//   익절 30 이상은 대부분 tp10 보다 나빴고 tp50 은 손실(대조). 손절 100~200 은 sl60 보다 낫지만 하루 bp 를 깎는다.
//   대신 손절 넓게는 앞 절반·뒤 절반 차이가 작다(tp10 top2: 손절 없음 +324/−157, sl200 +72/−10). 그래서 '넓게' 단계로 같이 돌린다.
//   새 변형도 fwd_from(15:00Z) 전에 정했으므로 같은 전진 기준으로 판정한다.
export const API_VENUES = Object.freeze(['extended', 'lighter', 'hyperliquid']);
const T = (tier, v) => ({ ...v, tier, recheck: true, wf: true });
const AGGR = [
  T('balanced', { id: 'tp10_h24_wf', tp: 10, max_h: 24 }),
  T('aggr', { id: 'tp10_h24_wf_top4', tp: 10, max_h: 24, max_pos: 4 }),
  T('aggr', { id: 'tp10_h48_wf_top4', tp: 10, max_h: 48, max_pos: 4 }),
  T('xaggr', { id: 'tp10_h48_wf_top2', tp: 10, max_h: 48, max_pos: 2 }),
  T('xaggr', { id: 'tp10_h48_wf_top1', tp: 10, max_h: 48, max_pos: 1 }),
  T('wide', { id: 'tp30_h48_wf_top2', tp: 30, max_h: 48, max_pos: 2 }),
  T('wide', { id: 'tp10_h48_wf_top2_sl200', tp: 10, max_h: 48, max_pos: 2, sl: 200 }),
  T('wide', { id: 'tp20_h48_wf_top1_sl100', tp: 20, max_h: 48, max_pos: 1, sl: 100 }),
  T('wide', { id: 'tp30_h48_wf_top4_sl100', tp: 30, max_h: 48, max_pos: 4, sl: 100 }),
  // points (owner 2026-11-20 "수익 1순위, 포인트 획득이 마이너스가 아닌 선에서는 들어가도 좋아"): 한 다리가 포인트 프로그램이 도는
  //   거래소(PROGRAMS status active, 지금 Variational Omni)인 쌍만. 28시간 표본에서 닫힌 거래 이익은 거의 전부 Variational 쌍이었고
  //   (tp5_h24 Variational 쌍 +928bp, 그 밖 −270bp), 이 거르기는 그 결과를 본 뒤 정했으므로 fwd_from 뒤 시간으로만 판정한다.
  //   Variational 은 주문 API 가 없어 실제로는 수동 체결이다.
  T('points', { id: 'tp5_h24_pts', tp: 5, max_h: 24, need: 'variational' }),
  T('points', { id: 'tp10_h48_wf_top4_pts', tp: 10, max_h: 48, max_pos: 4, need: 'variational' }),
  T('points', { id: 'tp10_h48_wf_top2_pts', tp: 10, max_h: 48, max_pos: 2, need: 'variational' }),
  // api (owner 2026-11-20 "api 가 없는 variational 은 현실적으로 진행하기 어렵다 ... 현재 있는것부터 진행"): 두 다리 모두 주문기가
  //   붙은 거래소(exec 사이드카·메인넷 venuecheck 통과: extended·lighter·hyperliquid)인 쌍만. 지금 바로 자동으로 넣을 수 있는 몫.
  T('api', { id: 'tp5_h24_api', tp: 5, max_h: 24, only: API_VENUES }),
  T('api', { id: 'tp10_h48_wf_top4_api', tp: 10, max_h: 48, max_pos: 4, only: API_VENUES }),
  T('api', { id: 'tp10_h48_wf_top2_api', tp: 10, max_h: 48, max_pos: 2, only: API_VENUES }),
  T('control', { id: 'tp10_h24_wf_top4_sl60', tp: 10, max_h: 24, max_pos: 4, sl: 60, control: true }),
  T('control', { id: 'tp50_h48_wf_top4', tp: 50, max_h: 48, max_pos: 4, control: true }),
].map((v) => Object.freeze({ ...v, aggr: true }));
export const TIERS = Object.freeze(['stable', 'balanced', 'aggr', 'xaggr', 'wide', 'points', 'api', 'control']);
// 복합: 자본을 단계별 변형에 비율(%)로 나눈다. 하루 bp = Σ 비율 × 변형 하루 bp, 최악 = 합친 경로의 최대 낙폭(mixRun).
//   같은 신호를 여러 변형이 같이 잡으므로 분산 효과는 작다(겹침). 하루 bp 를 섞는 것이지 위험을 지우는 것이 아니다.
const MIXES = [
  { id: 'mix_stable', name: '안정형', w: { tp5_h24: 60, tp10_h24_wf: 30, tp10_h48_wf_top4: 10 } },
  { id: 'mix_balanced', name: '균형형', w: { tp5_h24: 30, tp10_h24_wf: 30, tp10_h48_wf_top4: 25, tp10_h48_wf_top2: 15 } },
  { id: 'mix_aggr', name: '공격형', w: { tp10_h24_wf: 20, tp10_h48_wf_top4: 30, tp10_h48_wf_top2: 30, tp10_h48_wf_top2_sl200: 20 } },
  { id: 'mix_xaggr', name: '초공격형', w: { tp10_h48_wf_top2: 40, tp10_h48_wf_top1: 30, tp30_h48_wf_top2: 30 } },
  { id: 'mix_points', name: '포인트형', w: { tp5_h24_pts: 40, tp10_h48_wf_top4_pts: 40, tp10_h48_wf_top2_pts: 20 } },
  { id: 'mix_api', name: '자동 가능형', w: { tp5_h24_api: 40, tp10_h48_wf_top4_api: 40, tp10_h48_wf_top2_api: 20 } },
].map((m) => Object.freeze({ ...m, w: Object.freeze(m.w) }));
export const QUICK = Object.freeze({
  version: 'quick-5', main: 'tp5_h24', aggr_main: 'tp10_h48_wf_top4', mix_main: 'mix_balanced', fwd_from: '2026-11-20T15:00:00Z',
  tier_of: Object.freeze({ tp5_h24: 'stable' }),
  variants: Object.freeze([...BASE, ...AGGR]),
  mixes: Object.freeze(MIXES),
});

const r1 = (x) => (Number.isFinite(x) ? Math.round(x * 10) / 10 : null);
const bookOf = (rec) => { const m = new Map(); for (const [v, c, bid, ask] of rec?.rows || []) if (bid > 0 && ask > 0) m.set(`${v}|${c}`, { bid, ask }); return m; };
const legs = (key) => { const [c, p] = String(key).split(':'); const [a, b] = (p || '').split('>'); return { c, a, b }; };

// one variant over the hours in order; signals[T] = opps seen at hour T (filled at T+1h)
export function runVariant(first, signals, v) {
  const hours = [...first.keys()].sort((x, y) => x - y);
  const books = new Map(hours.map((T) => [T, bookOf(first.get(T))]));
  const open = new Map(); // coin -> position
  const trades = [];
  const byPair = new Map(); // pair -> [n, sum] of closed trades so far (walk forward)
  let skipped = 0, filtered = 0;
  for (const T of hours) {
    const bk = books.get(T);
    for (const [c, p] of open) {
      const la = bk.get(`${p.a}|${c}`), sb = bk.get(`${p.b}|${c}`);
      const held = (T - p.entry_T) / H;
      if (!la || !sb) continue;
      p.mark_bps = ((la.bid / p.e.a - 1) - (sb.ask / p.e.s - 1)) * 1e4 - p.fee;
      p.mark_T = T;
      const why = p.mark_bps >= v.tp ? 'tp' : v.sl && p.mark_bps <= -v.sl ? 'sl' : held >= v.max_h ? 'time' : null;
      if (!why) continue;
      const ps = byPair.get(`${p.a}>${p.b}`) || [0, 0]; byPair.set(`${p.a}>${p.b}`, [ps[0] + 1, ps[1] + p.mark_bps]);
      trades.push({ type: 'price_gap', key: p.key, c, entry_T: p.entry_T, exit_T: T, hold_h: held, pnl_bps: r1(p.mark_bps), cost_bps: r1(p.fee), reason: why, signal_net_bps: p.signal_net_bps });
      open.delete(c);
    }
    const cand = [];
    for (const o of signals.get(T - H) || []) {
      const { c, a, b } = legs(o.key);
      if (open.has(c)) continue;
      if (v.need && a !== v.need && b !== v.need) continue;
      if (v.only && !(v.only.includes(a) && v.only.includes(b))) continue;
      const la = bk.get(`${a}|${c}`), sb = bk.get(`${b}|${c}`);
      if (!la || !sb) continue;
      const fee = 2 * (takerOf(a).bps + takerOf(b).bps);
      const edge = (sb.bid / la.ask - 1) * 1e4 - fee;
      // recheck at the fill: the short side's bid must still sit above the long side's ask by more than the fees
      if (v.recheck && !(edge > (v.min_edge || 0))) { skipped++; continue; }
      const ps = byPair.get(`${a}>${b}`);
      if (v.wf && ps && ps[0] >= 3 && ps[1] / ps[0] < 0) { filtered++; continue; }
      cand.push({ o, c, a, b, la, sb, fee, edge });
    }
    if (v.max_pos) cand.sort((x, y) => y.edge - x.edge);
    for (const { o, c, a, b, la, sb, fee } of cand) {
      if (open.has(c)) continue;
      if (v.max_pos && open.size >= v.max_pos) { skipped++; continue; }
      open.set(c, { key: o.key, c, a, b, entry_T: T, e: { a: la.ask, s: sb.bid }, fee, signal_net_bps: r1(o.net_bps), mark_bps: null });
    }
  }
  return { trades, skipped, filtered, open: [...open.values()].map((p) => ({ key: p.key, c: p.c, entry_T: p.entry_T, held_h: hours.length ? (hours.at(-1) - p.entry_T) / H : 0, mark_bps: r1(p.mark_bps) })) };
}

// capital view (owner 2026-11-20 "하루 이익이 너무 적구려"): every position ties up one leg of capital while it is open,
// stuck losers included. avg_conc = position hours / book hours. day_bps = what the variant made per day on the capital
// one side needs, if that side is split evenly over avg_conc positions: (closed pnl + open marks) / avg_conc / hours * 24.
// So daily $ = side capital x day_bps / 1e4 (x leverage), whatever the trade count. Fees are in, funding is not.
export function capitalRate({ trades = [], open = [], hours = 0, slots = null }) {
  const pos_h = trades.reduce((s, t) => s + (t.hold_h || 0), 0) + open.reduce((s, p) => s + (p.held_h || 0), 0);
  const sum = trades.reduce((s, t) => s + (t.pnl_bps || 0), 0) + open.reduce((s, p) => s + (Number.isFinite(p.mark_bps) ? p.mark_bps : 0), 0);
  if (!(hours > 0) || !(pos_h > 0)) return { avg_conc: null, day_bps: null, trades_day: null };
  const avg_conc = pos_h / hours;
  // capped variants keep max_pos fixed slots: idle slots still hold capital, so divide by the slots
  const div = slots > 0 ? slots : avg_conc;
  return { avg_conc: r1(avg_conc), slots: slots > 0 ? slots : null, day_bps: r1((sum / div / hours) * 24), trades_day: r1((trades.length / hours) * 24) };
}

// worst point of the summed (closed + open marks) bp path per slot, for the risk column. Rough: built from exits only.
// Open marks count at the end: a book with no closed loss but stuck open losers is not risk free.
export function worstDraw(trades, slots, open = []) {
  let eq = 0, peak = 0, dd = 0;
  for (const t of [...trades].sort((a, b) => a.exit_T - b.exit_T)) { eq += t.pnl_bps / slots; peak = Math.max(peak, eq); dd = Math.min(dd, eq - peak); }
  const m = open.reduce((s, p) => s + (Number.isFinite(p.mark_bps) ? p.mark_bps : 0), 0) / slots;
  return r1(Math.min(dd, eq + m - peak));
}

export function variantStats(v, { trades, open, skipped = 0, filtered = 0, hours = 0, fwdFrom = null }) {
  const slotsN = v.max_pos || null;
  const n = trades.length, xs = trades.map((t) => t.pnl_bps);
  const mean = n ? xs.reduce((s, x) => s + x, 0) / n : null;
  const marks = open.map((p) => p.mark_bps).filter(Number.isFinite);
  return {
    id: v.id, tp: v.tp, max_h: v.max_h, need: v.need ?? null, only: v.only ?? null, recheck: v.recheck, aggr: !!v.aggr, control: !!v.control, max_pos: v.max_pos ?? null, sl: v.sl ?? null, min_edge: v.min_edge ?? null, wf: !!v.wf, skipped, filtered, n,
    sl_pct: n ? r1((trades.filter((t) => t.reason === 'sl').length / n) * 100) : null, mean_bps: r1(mean), win_pct: n ? r1((xs.filter((x) => x > 0).length / n) * 100) : null,
    tp_pct: n ? r1((trades.filter((t) => t.reason === 'tp').length / n) * 100) : null,
    hold_h: n ? r1(trades.reduce((s, t) => s + t.hold_h, 0) / n) : null,
    sum_bps: r1(xs.reduce((s, x) => s + x, 0)), open: open.length, open_mark_bps: marks.length ? r1(marks.reduce((s, x) => s + x, 0) / marks.length) : null,
    // the variant's result if every open position were closed now at its last mark (no hiding of stuck losers)
    with_open_mean_bps: n + marks.length ? r1((xs.reduce((s, x) => s + x, 0) + marks.reduce((s, x) => s + x, 0)) / (n + marks.length)) : null,
    pairs: pairStats(trades),
    ...capitalRate({ trades, open, hours, slots: slotsN }),
    worst_bps: trades.length + open.length ? worstDraw(trades, slotsN || Math.max(1, capitalRate({ trades, open, hours }).avg_conc || 1), open) : null,
    // forward part only: trades entered at or after fwd_from (rules fixed before these hours)
    fwd: fwdFrom != null ? (() => { const ft = trades.filter((t) => t.entry_T >= fwdFrom); const fo = open.filter((p) => p.entry_T >= fwdFrom);
      return { n: ft.length, open: fo.length, sum_bps: r1(ft.reduce((s, t) => s + t.pnl_bps, 0) + fo.reduce((s, p) => s + (Number.isFinite(p.mark_bps) ? p.mark_bps : 0), 0)) }; })() : null,
  };
}

// 복합 하나: 각 변형의 칸당 경로(닫힌 거래 bp / 칸 수, 칸 없으면 평균 동시 수)를 비율로 더한다.
// v 는 variantStats 결과 + trades·open_pos. 비율 합이 100 이 아니어도 그대로 % 로 쓴다(검사는 시험이 한다).
export function mixRun(m, variants, fwdFrom = null) {
  const by = new Map(variants.map((v) => [v.id, v]));
  const parts = Object.entries(m.w).map(([id, pct]) => ({ v: by.get(id), w: pct / 100 })).filter((p) => p.v);
  const div = (v) => v.slots || v.avg_conc || 1;
  const ev = parts.flatMap(({ v, w }) => (v.trades || []).map((t) => ({ T: t.exit_T, x: (w * t.pnl_bps) / div(v) }))).sort((a, b) => a.T - b.T);
  let eq = 0, peak = 0, dd = 0;
  for (const e of ev) { eq += e.x; peak = Math.max(peak, eq); dd = Math.min(dd, eq - peak); }
  const mark = parts.reduce((s, { v, w }) => s + (w * (v.open_pos || []).reduce((a, p) => a + (Number.isFinite(p.mark_bps) ? p.mark_bps : 0), 0)) / div(v), 0);
  const day = parts.every(({ v }) => Number.isFinite(v.day_bps)) ? parts.reduce((s, { v, w }) => s + w * v.day_bps, 0) : null;
  const fwd = fwdFrom != null ? r1(parts.reduce((s, { v, w }) => s + (w * (v.fwd?.sum_bps || 0)) / div(v), 0)) : null;
  return { id: m.id, name: m.name, w: m.w, missing: Object.keys(m.w).filter((id) => !by.has(id)), day_bps: r1(day), worst_bps: ev.length || mark ? r1(Math.min(dd, eq + mark - peak)) : null, fwd_bps: fwd };
}

export function runQuick(recs, { now = Date.now() } = {}) {
  const first = new Map();
  for (const r of recs || []) if (Number.isFinite(r?.T) && !first.has(r.T)) first.set(r.T, r);
  const signals = new Map([...first].map(([T, r]) => [T, manualOpps(snapFromBbo(r))]));
  // api 단계는 자동 쌍(주문기 있는 거래소끼리) 신호로 걷는다. 수동 쌍 신호에는 그 쌍이 처음부터 빠져 있다.
  const autoSignals = new Map([...first].map(([T, r]) => [T, autoOpps(snapFromBbo(r))]));
  const hours = [...first.keys()].sort((a, b) => a - b);
  const fwdFrom = Date.parse(QUICK.fwd_from);
  const fwd_hours = hours.filter((T) => T >= fwdFrom).length;
  const variants = QUICK.variants.map((v) => { const res = runVariant(first, v.only ? autoSignals : signals, v); return { ...variantStats(v, { ...res, hours: hours.length, fwdFrom }), tier: v.tier ?? QUICK.tier_of[v.id] ?? null, trades: res.trades, open_pos: res.open }; });
  const mixes = QUICK.mixes.map((m) => mixRun(m, variants, fwdFrom));
  const main = variants.find((x) => x.id === QUICK.main);
  return {
    version: QUICK.version, main: QUICK.main, aggr_main: QUICK.aggr_main, mix_main: QUICK.mix_main, at: new Date(now).toISOString(),
    fwd_from: QUICK.fwd_from, fwd_hours,
    from: hours.length ? new Date(hours[0]).toISOString() : null, to: hours.length ? new Date(hours.at(-1)).toISOString() : null, hours: hours.length,
    signals: [...signals.values()].reduce((s, x) => s + x.length, 0),
    variants: variants.map(({ trades, open_pos, ...rest }) => rest), mixes,
    trades: main?.trades || [], open: main?.open_pos || [],
  };
}
