// fcgrid strategies. Each one carries the disclosure the report pins to the top: where it came from, how the
// thresholds were chosen, and which inputs it shares with other strategies (shared inputs = not diversification).

export const STRATEGIES = {
  funding_extreme_hl: {
    id: 'funding_extreme_hl', version: 'fe-hl-1',
    title: { ko: '펀딩 극단 역추세 (HL 펀딩 기준)', en: 'Funding extreme fade (HL funding)' },
    source: { ko: 'owner 2026-11-19 지시. 일반적인 펀딩 과열 역행 아이디어, 외부 전략 코드 없음.', en: 'owner 2026-11-19 brief. Common crowded funding fade idea, no external code.' },
    threshold_choice: { ko: '상위·하위 1%, 30일, 8시간은 지시값 그대로. 손익으로 고르지 않았다 (최적화 0회). 같은 계열의 Binance 일봉 변형(하루 펀딩 ±0.15%, BTC 헤지)은 2026-11-18 breadth 연구에서 기각됐다 (OOS t −1.47).',
      en: 'Top / bottom 1 %, 30 days and 8 hours are the brief values, not fitted to P&L (0 optimisation passes). A related Binance daily variant was rejected on 2026-11-18 (OOS t -1.47).' },
    inputs: ['hl_funding_1h'],
    params: Object.freeze({ window_h: 720, min_window: 600, hi_q: 0.99, lo_q: 0.01, hold_h: 8, entry_lag_h: 0, sl_bp: null, tp_bp: null }),
  },
};

// Strategies that share an input are flagged: running both is not two independent bets.
export function independence(ids) {
  const out = [];
  for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
    const a = STRATEGIES[ids[i]], b = STRATEGIES[ids[j]];
    const shared = a.inputs.filter((x) => b.inputs.includes(x));
    if (shared.length) out.push({ a: a.id, b: b.id, shared, note: 'same inputs, not diversification' });
  }
  return out;
}

// Value at quantile q of a sorted array (lower index, no interpolation).
function q(sorted, p) { return sorted[Math.floor(p * (sorted.length - 1))]; }

// Funding extreme signal at event i. events = [[ts, rate], ...] sorted by ts. Uses only events strictly before i
// for the distribution and the event at i itself (settled at its ts, so known at ts). Strict > / < so a funding
// rate pinned at the baseline cannot fire on ties.
export function fundingSignal(events, i, p = STRATEGIES.funding_extreme_hl.params) {
  const [ts, rate] = events[i];
  const from = ts - p.window_h * 3_600_000;
  const win = [];
  for (let j = i - 1; j >= 0 && events[j][0] >= from; j--) win.push(events[j][1]);
  if (win.length < p.min_window) return null;
  win.sort((a, b) => a - b);
  const hi = q(win, p.hi_q), lo = q(win, p.lo_q);
  if (rate > hi) return { ts, dir: -1, rate, hi, lo, n: win.length };
  if (rate < lo) return { ts, dir: +1, rate, hi, lo, n: win.length };
  return null;
}
