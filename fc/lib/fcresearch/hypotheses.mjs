// Hypothesis catalog and the studies that cannot run through backtest.simulate (no executable prices for the
// instrument that would carry the trade). Read only on the research store; no network.
//
// Every hypothesis states: profit mechanism, data needed, holding time, costs, execution constraints, and how
// it is tested here (a strategy id run by lab.mjs, a study id below, or nothing with the reason).

import { bars, fundingSeries, HOUR } from './panel.mjs';
import { readSeries, DAY } from './store.mjs';
import { T } from './strategies.mjs';
import { FAMILIES as BREADTH_FAMILIES } from './breadth.mjs';

const finite = Number.isFinite;
const r = (v, d = 2) => (v == null || !finite(v) ? null : +v.toFixed(d));
const q = (a, p) => { const s = a.filter(finite).sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : null; };
const mean = (a) => { const f = a.filter(finite); return f.length ? f.reduce((x, y) => x + y, 0) / f.length : null; };
const sd = (a) => { const f = a.filter(finite), m = mean(f); return f.length > 1 ? Math.sqrt(f.reduce((s, v) => s + (v - m) ** 2, 0) / (f.length - 1)) : null; };

// area keys are stable ids for filters; text is Korean first (UI default) with English
export const AREAS = {
  perp_xv: { ko: '거래소 간 무기한', en: 'Cross venue perps' },
  single: { ko: '단일 시장 가격 패턴', en: 'Single market price patterns' },
  spot_perp: { ko: '현물·무기한 베이시스', en: 'Spot / perp basis' },
  options: { ko: '옵션 변동성', en: 'Option volatility' },
  events: { ko: '시장 이벤트', en: 'Market events' },
  prediction: { ko: '예측시장', en: 'Prediction markets' },
  stable: { ko: '스테이블코인 디페그', en: 'Stablecoin depegs' },
  onchain: { ko: '온체인 금리·RWA', en: 'On chain rates and RWA' },
  microstructure: { ko: '미시구조', en: 'Microstructure' },
  cross_section: { ko: '전 종목 교차 단면', en: 'Whole universe cross section' },
};

// test.kind: strategy (lab.mjs run), study (below), none (data insufficient, with need)
export const HYPOTHESES = [
  { id: 'basis_xv', area: 'perp_xv', test: { kind: 'strategy', id: 'basis_xv' },
    title: { ko: '거래소 간 무기한 가격차 수렴', en: 'Cross venue perp gap convergence' },
    mechanism: { ko: '같은 무기한 계약이 두 거래소에서 벌어지면 재고를 가진 차익거래자가 좁힌다. 좁혀지는 폭에서 네 번의 테이커 체결 비용을 뺀 만큼이 수익.', en: 'Arbitrageurs with inventory on both venues close gaps; the trade earns the closing minus four taker fills.' },
    data: ['1m klines Binance, Bybit', '1h klines Hyperliquid', 'funding'], holding: '1 to 240 min', costs: '4 taker fills ≈ 15 to 20 bp round trip',
    constraints: { ko: '1분 봉 종가는 체결 가능한 호가가 아니다. 빠른 장에서 두 거래소 마지막 체결 시각이 다르면 가격차가 생겨 보인다. 실현 여부는 동기화된 호가로만 판단 가능.', en: 'Trade closes are not quotes; fast markets desynchronize the last prints. Only synchronized quotes can confirm.' } },
  { id: 'carry_xv', area: 'perp_xv', test: { kind: 'strategy', id: 'carry_xv' },
    title: { ko: '단기 펀딩 캐리 (거래소 간 헤지)', en: 'Short horizon funding carry (hedged)' },
    mechanism: { ko: '두 거래소 예상 펀딩 차이가 비용보다 크면 헤지 쌍으로 그 차이를 받는다.', en: 'Hedged pair earns the expected funding gap between venues.' },
    data: ['1h klines', 'settled funding', 'premium index'], holding: '1 to 8 h', costs: '4 taker fills', constraints: { ko: '예상 펀딩은 진입 시점 프리미엄 지수로 재구성. 극단값에서 진입하면 정산 전 평균 회귀(선택 편향).', en: 'Expected funding rebuilt from the premium index; extreme readings regress before settlement.' } },
  { id: 'settle_event', area: 'events', test: { kind: 'strategy', id: 'settle_event' },
    title: { ko: '펀딩 정산 시각 전후 가격 움직임', en: 'Price drift around funding settlements' },
    mechanism: { ko: '지급 측이 정산 직전 포지션을 줄였다가 다시 잡는 흐름.', en: 'Paying side exits before settlement and re enters after.' },
    data: ['1m klines', 'settled funding', 'premium index'], holding: '20 to 90 min', costs: '2 taker fills', constraints: { ko: '단일 거래소 방향성 포지션.', en: 'Directional single venue position.' } },
  { id: 'meanrev', area: 'single', test: { kind: 'strategy', id: 'meanrev' },
    title: { ko: '단기 과잉 움직임 되돌림', en: 'Intraday overshoot reversion' },
    mechanism: { ko: '청산·얇은 호가로 생긴 과잉 움직임을 유동성 공급자가 받아 주는 대가.', en: 'Liquidity providers are paid to absorb forced flow.' },
    data: ['1m / 1h klines'], holding: '15 min to 12 h', costs: '2 taker fills', constraints: { ko: '방향성. 급변 구간 슬리피지는 가정값보다 클 수 있음.', en: 'Directional; slippage in fast markets may exceed the assumption.' } },
  { id: 'momentum', area: 'single', test: { kind: 'strategy', id: 'momentum' },
    title: { ko: '돌파 추세 지속', en: 'Breakout continuation' },
    mechanism: { ko: '정보 확산 지연과 범위 밖 손절 물량.', en: 'Slow diffusion and clustered stops beyond ranges.' },
    data: ['15m / 1h klines', 'quote volume'], holding: '4 to 16 bars', costs: '2 taker fills', constraints: { ko: '방향성.', en: 'Directional.' } },
  { id: 'liquidity', area: 'microstructure', test: { kind: 'strategy', id: 'liquidity' },
    title: { ko: '호가 깊이 불균형·체결 흐름 쏠림', en: 'Book imbalance and taker flow' },
    mechanism: { ko: '한쪽으로 쏠린 호가·체결이 다음 몇 분 가격을 예측.', en: 'One sided depth or taker bursts predict the next minutes.' },
    data: ['Binance bookDepth 45 days', '1m taker buy volume'], holding: '6 to 75 min', costs: '2 taker fills', constraints: { ko: '호가 깊이 자료는 45일뿐.', en: 'Only 45 days of depth.' } },
  { id: 'spot_perp_basis', area: 'spot_perp', test: { kind: 'strategy', id: 'spot_perp_basis' },
    title: { ko: '현물·무기한 가격차 (캐시앤캐리)', en: 'Spot / perp basis (cash and carry)' },
    mechanism: { ko: '레버리지 롱 수요로 무기한이 현물보다 비싸지면, 현물 매수·무기한 매도로 프리미엄 소멸분과 숏이 받는 펀딩을 번다.', en: 'Long spot, short perp earns premium decay plus funding paid by leveraged longs.' },
    data: ['Binance spot 1h klines (수집 완료)', 'Binance perp 1h klines', 'funding', 'premium index'], holding: '8 h to 3 days', costs: '현물 10 bp + 무기한 5 bp, 진입·청산 각각 ≈ 31 bp 왕복 (가정 포함)',
    constraints: { ko: '현물 차입 없음 가정이라 롱 현물·숏 무기한 방향만. 자본은 명목의 2배.', en: 'No spot borrow: only long spot / short perp. Capital is 2x notional.' } },
  { id: 'stable_depeg', area: 'stable', test: { kind: 'strategy', id: 'stable_depeg' },
    title: { ko: '스테이블코인 디페그 복귀', en: 'Stablecoin depeg reversion' },
    mechanism: { ko: '1달러 상환 가능성이 가격을 액면으로 끌어당긴다. 강제 매도자가 할인을 지불.', en: 'Redemption at par anchors the price; forced sellers pay the discount.' },
    data: ['Binance spot USDC, FDUSD, TUSD, USDP, USDe 대 USDT 1h (수집 완료)'], holding: '1 to 7 days', costs: '현물 테이커 10 bp × 2 + 슬리피지 가정',
    constraints: { ko: '복귀하지 않는 디페그(UST형) 꼬리 위험은 표본으로 제한되지 않는다. 프리미엄 매도 쪽은 해당 스테이블 재고가 필요. 얇은 쌍(TUSD, USDP)은 실제 스프레드가 가정보다 넓을 수 있음.', en: 'Unbounded tail if the peg never returns; premium side needs inventory; thin pairs may have wider spreads.' } },
  { id: 'vol_risk_premium', area: 'options', test: { kind: 'study', id: 'vrp' },
    title: { ko: '옵션 변동성 위험 프리미엄 (DVOL 대 실현 변동성)', en: 'Option volatility risk premium (DVOL vs realized)' },
    mechanism: { ko: '옵션 매수자가 꼬리 위험 보험료를 내므로 내재 변동성이 이후 실현 변동성보다 평균적으로 높다. 30일 변동성 매도(분산 스왑·델타 헤지 스트래들)가 그 차이를 번다.', en: 'Option buyers pay for tail insurance; 30 day implied exceeds subsequent realized on average.' },
    data: ['Deribit DVOL BTC, ETH 1h (수집 완료)', 'Binance spot 1h (실현 변동성)'], holding: '30 days', costs: '옵션 호가 스프레드 ≈ 1.5 vol pt 가정 (호가 이력 없음)',
    constraints: { ko: 'DVOL 은 지수라 직접 거래 불가. 실제 옵션 체결가·델타 헤지 비용 이력이 없어 수익 확정 불가 (최대 "유망·미검증"). 급락 구간에서 손실이 크다.', en: 'DVOL is not tradable; no option fills or hedge costs, so never confirmed. Large losses in crashes.' } },
  { id: 'onchain_rates', area: 'onchain', test: { kind: 'study', id: 'rates' },
    title: { ko: '온체인 대출 금리 대 펀딩 캐리 순환', en: 'On chain lending rate vs funding carry rotation' },
    mechanism: { ko: '같은 달러 자본을 Aave 예치(무위험에 가까운 대출 이자)와 현물·무기한 캐리(펀딩 수취) 중 높은 쪽에 둔다. 두 금리는 같은 레버리지 수요에서 나오지만 반응 속도가 다르다.', en: 'Allocate dollars to Aave supply or cash and carry, whichever pays more; both come from leverage demand but adjust at different speeds.' },
    data: ['DefiLlama Aave v3 USDT/USDC, sUSDe, sUSDS 일별 APY (수집 완료)', 'Binance BTC, ETH settled funding'], holding: 'days to weeks', costs: '전환 1회당 ≈ 0.35 % (현물·무기한 왕복 + 가스), 캐리는 증거금 때문에 자본 효율 75 % 가정',
    constraints: { ko: 'APY 는 하루 한 번 스냅샷이라 실제 받은 이자와 다를 수 있음. 스마트 컨트랙트·디페그 위험은 수익률에 반영되지 않음.', en: 'Daily APY snapshots, not realized interest; contract and depeg risk not priced.' } },
  { id: 'macro_events', area: 'events', test: { kind: 'none' },
    title: { ko: '거시 발표 (FOMC·CPI) 전후 변동성', en: 'Macro release (FOMC, CPI) volatility' },
    mechanism: { ko: '발표 직전 유동성이 빠지고 직후 방향이 정해진다. 발표 전 변동성 매수·직후 추세 추종 가설.', en: 'Liquidity thins before releases; direction is set right after.' },
    data: ['발표 시각 달력 (연준·BLS 공개 일정)', '1m klines (보유)'], holding: '15 min to 4 h', costs: '2 taker fills',
    constraints: { ko: '발표 시각 이력을 아직 저장소에 넣지 않았다. 손으로 날짜를 적으면 오류가 검증 결과를 오염시키므로 공식 일정 원본을 수집한 뒤에만 실행.', en: 'Release timestamps are not stored yet; they must come from the official calendars, not memory.' },
    need: { ko: '연준 FOMC 일정 페이지·BLS CPI 발표 일정 원본 수집', en: 'Official Fed FOMC and BLS CPI release calendars' } },
  { id: 'prediction_markets', area: 'prediction', test: { kind: 'none' },
    title: { ko: '예측시장 가격 대 파생시장 내재 확률', en: 'Prediction market price vs derivatives implied probability' },
    mechanism: { ko: 'Polymarket 의 "BTC 가 X 이상" 계약 가격과 옵션으로 계산한 같은 사건 확률이 다르면 한쪽이 틀렸다.', en: 'If a Polymarket price differs from the option implied probability of the same event, one is mispriced.' },
    data: ['Polymarket 체결·호가 이력', 'Deribit 옵션 체인 이력 (행사가별)'], holding: 'days to expiry', costs: '예측시장 스프레드 1~3 %p, 옵션 스프레드',
    constraints: { ko: '공개 가격 이력은 중간가 위주이고 체결 가능한 호가 깊이·수수료 이력이 없다. 옵션 체인 이력도 무료로는 없다. 지금은 검증 불가.', en: 'No executable depth history on either side for free.' },
    need: { ko: 'Polymarket CLOB 호가 기록기 수주 운영, 또는 유료 옵션 체인 이력', en: 'Weeks of own CLOB recording, or a paid option chain history' } },
  { id: 'rwa_nav', area: 'onchain', test: { kind: 'none' },
    title: { ko: '토큰화 국채 (RWA) NAV 대 2차 시장 가격', en: 'Tokenized treasury NAV vs secondary price' },
    mechanism: { ko: 'BUIDL·USDY 류 토큰의 2차 시장 가격이 NAV 에서 벗어나면 상환·청약으로 되돌린다.', en: 'Secondary price away from NAV reverts through mint / redeem.' },
    data: ['NAV 공시 시각·값', '2차 시장(DEX) 시간대별 가격'], holding: 'days', costs: '상환 수수료, 최소 금액, KYC',
    constraints: { ko: '상환·청약은 허가된 투자자만 가능하고 최소 금액이 크다. 공개 시간대별 2차 가격 이력이 없다. 금리 수준 비교는 sUSDS 를 국채 유사 금리로 써서 "온체인 금리" 연구에 포함.', en: 'Permissioned mint/redeem, no hourly secondary price history; the rate level is covered by sUSDS in the rates study.' },
    need: { ko: 'DEX 풀 가격 기록기와 발행사 NAV 공시 수집', en: 'DEX pool price recorder and issuer NAV feed' } },
  { id: 'maker_mm', area: 'microstructure', test: { kind: 'none' },
    title: { ko: '메이커 호가 제시 (마켓 메이킹)', en: 'Passive market making' },
    mechanism: { ko: '스프레드를 받고 재고 위험을 진다.', en: 'Earn the spread, carry inventory risk.' }, data: ['L2 증분 호가 + 체결'], holding: 'seconds to minutes', costs: '메이커 수수료, 역선택',
    constraints: { ko: '대기열 위치와 체결 여부를 알 수 없다. 메이커 가정 수익은 확정 수익으로 표시하지 않는다.', en: 'Queue position unknown; maker assumption P&L is never shown as confirmed.' },
    need: { ko: '연속 L2 호가 기록 (유료 또는 수주 자체 기록)', en: 'Continuous L2 book (paid or weeks of own recording)' } },
  { id: 'liq_cascade', area: 'microstructure', test: { kind: 'none' },
    title: { ko: '청산 연쇄 역추세', en: 'Liquidation cascade fade' },
    mechanism: { ko: '강제 청산 물량은 가격에 둔감하다.', en: 'Forced liquidations are price insensitive.' }, data: ['청산 스트림'], holding: 'minutes', costs: '2 taker fills',
    constraints: { ko: 'Binance 가 청산 주문 아카이브 공개를 중단했다.', en: 'Binance stopped publishing liquidation archives.' }, need: { ko: '청산 스트림 실시간 기록', en: 'Live liquidation recording' } },
  { id: 'onchain_dex_carry', area: 'perp_xv', test: { kind: 'none' },
    title: { ko: 'DEX 펀딩 캐리 (Lighter·Extended)', en: 'DEX funding carry (Lighter, Extended)' },
    mechanism: { ko: '온체인 무기한 거래소의 펀딩이 중앙 거래소와 다를 때 헤지 쌍.', en: 'Hedged pair across on chain and central venues.' }, data: ['정산 펀딩 이력'], holding: 'hours to days', costs: '4 fills + 가스',
    constraints: { ko: '공개 정산 이력이 없다. 앞선 엔진은 이 거래소들의 펀딩을 추정값으로만 계산했다.', en: 'No public settled history; the old engine only estimated it.' }, need: { ko: '몇 달간 시간당 펀딩·호가 기록', en: 'Months of hourly funding and book snapshots' } },
  // whole Binance USDT-M universe, delisted included, daily (lib/fcresearch/breadth.mjs). Pre registered grids.
  ...BREADTH_FAMILIES.map((f) => ({
    id: `br_${f.id}`, area: f.area, test: { kind: 'study', id: 'breadth', family: f.id }, title: f.title, mechanism: f.mechanism,
    data: ['data.binance.vision 일봉·정산 펀딩, USDT-M 무기한 전 종목 (상장폐지 포함, 2023-03~)'],
    holding: f.kind === 'basket' ? `${[...new Set(f.grid.map((g) => g.H))].join(' / ')} days` : `${[...new Set(f.grid.map((g) => g.H))].join(' / ')} days per event`,
    costs: '테이커 5 bp + 유동성 단계별 슬리피지 2~10 bp (가정), 한쪽 체결마다, 펀딩 포함',
    constraints: f.kind === 'basket'
      ? { ko: '달러 중립 상위·하위 20 % 바스켓, 30일 중앙 거래대금 2,000만 달러 이상만. 종가 기준이라 실제 체결은 다음 날 0시 직후 가격과 다를 수 있음 (1일 지연 변형으로 확인).', en: 'Dollar neutral top / bottom 20 %, 30 day median volume >= $20M; close to close, checked with a 1 day delay variant.' }
      : { ko: '사건별 BTC 헤지(해당 시) 포함. 동시 사건은 주 단위로 묶어 t 를 계산.', en: 'BTC hedged where stated; t computed on weekly means so clustered events are not counted as independent.' },
  })),
];

// ---------------- study: option volatility risk premium ----------------
// Daily samples at 00:00 UTC. IV = DVOL close of the hour that ended at t. RV = realized vol of the next
// 30 days from Binance spot 1h log returns (annualized). Short 30 d variance proxy P&L in vol points:
// (IV^2 - RV^2) / (2 IV). Cost assumption: 1.5 vol points per 30 day position (no option quote history).
export const VRP_COST_VOLPTS = 1.5;
export function vrpStudy(cur = 'BTC', { split = T.h1_split, cost = VRP_COST_VOLPTS } = {}) {
  const dv = readSeries('deribit', cur, 'dvol', '1h');
  const px = bars('binance_spot', cur, '1h', T.h1_from, T.end) || bars('binance', cur, '1h', T.h1_from, T.end);
  if (!dv || !px) return { id: 'vrp', cur, status: 'no_data' };
  const ivAt = new Map();
  for (let k = 0; k < dv.n; k++) ivAt.set(dv.col.ts[k] + HOUR, dv.col.c[k]); // value usable at bar close
  const ret = new Float64Array(px.n).fill(NaN);
  for (let i = 1; i < px.n; i++) if (px.c[i] > 0 && px.c[i - 1] > 0) ret[i] = Math.log(px.c[i] / px.c[i - 1]);
  const H = 30 * 24;
  const rows = [];
  for (let t = Math.ceil(T.h1_from / DAY) * DAY + DAY; t + H * HOUR <= T.end; t += DAY) {
    const iv = ivAt.get(t);
    if (!finite(iv)) continue;
    const i0 = Math.round((t - px.t0) / HOUR); // first hour after t
    let s = 0, n = 0;
    for (let k = i0; k < i0 + H && k < px.n; k++) if (finite(ret[k])) { s += ret[k] ** 2; n++; }
    if (n < H * 0.95) continue;
    const rv = Math.sqrt((s / n) * 24 * 365) * 100;
    const pnl = (iv * iv - rv * rv) / (2 * iv);
    rows.push({ t, iv: r(iv, 2), rv: r(rv, 2), vrp: r(iv - rv, 2), pnl_volpts: r(pnl, 2), net_volpts: r(pnl - cost, 2) });
  }
  const part = (a) => {
    const net = a.map((x) => x.net_volpts), nonOverlap = a.filter((_, k) => k % 30 === 0).map((x) => x.net_volpts);
    return {
      n_days: a.length, independent_30d: nonOverlap.length,
      iv_mean: r(mean(a.map((x) => x.iv))), rv_mean: r(mean(a.map((x) => x.rv))), vrp_mean: r(mean(a.map((x) => x.vrp))),
      net_mean_volpts: r(mean(net)), net_median_volpts: r(q(net, 0.5)), share_positive: a.length ? r(net.filter((v) => v > 0).length / a.length, 3) : null,
      p05_volpts: r(q(net, 0.05)), worst_volpts: r(Math.min(...net)), worst_at: a.length ? a[net.indexOf(Math.min(...net))].t : null,
      t_nonoverlap: nonOverlap.length > 2 ? r(mean(nonOverlap) / (sd(nonOverlap) / Math.sqrt(nonOverlap.length)), 2) : null,
    };
  };
  const is = rows.filter((x) => x.t < split), oos = rows.filter((x) => x.t >= split);
  return {
    id: 'vrp', cur, status: 'done', split, cost_volpts: cost,
    method: 'IV = Deribit DVOL at t; RV = realized vol of Binance spot 1h returns over the next 30 days; short variance proxy P&L (IV^2 - RV^2)/(2 IV) minus a 1.5 vol point cost assumption',
    is: part(is), oos: part(oos),
    series: rows.filter((_, k) => k % 3 === 0).map((x) => [x.t, x.iv, x.rv, x.net_volpts]),
  };
}

// ---------------- study: on chain lending rate vs funding carry rotation ----------------
// Daily. carry APR = (sum of settled Binance funding in the day) * 365 * 100, average of BTC and ETH,
// times capital efficiency 0.75 (perp margin). Aave = DefiLlama daily APY. Rotation decides on day d-1
// using the trailing 7 day carry average and earns day d. Each switch costs SWITCH_COST of capital.
export const RATES_ASSUMPTIONS = { capital_eff: 0.75, switch_cost_pct: 0.35, lookback_days: 7, hurdle_pct: 2 };
export function ratesStudy({ split = T.h1_split, A = RATES_ASSUMPTIONS } = {}) {
  const apy = (sym) => {
    const s = readSeries('defillama', sym, 'apy', '1d');
    if (!s) return null;
    const m = new Map();
    for (let k = 0; k < s.n; k++) m.set(Math.floor(s.col.ts[k] / DAY) * DAY, s.col.apy[k]);
    return m;
  };
  const aave = apy('AAVE_USDT'), aaveC = apy('AAVE_USDC'), susde = apy('SUSDE'), susds = apy('SUSDS');
  if (!aave) return { id: 'rates', status: 'no_data' };
  const fd = (sym) => {
    const f = fundingSeries('binance', sym);
    const m = new Map();
    if (!f) return m;
    for (let k = 0; k < f.n; k++) { const d = Math.floor(f.ts[k] / DAY) * DAY; m.set(d, (m.get(d) || 0) + f.rate[k]); }
    return m;
  };
  const fb = fd('BTC'), fe = fd('ETH');
  const days = [...aave.keys()].filter((d) => fb.has(d) && fe.has(d)).sort((a, b) => a - b);
  const rows = days.map((d) => ({ d, carry: ((fb.get(d) + fe.get(d)) / 2) * 365 * 100 * A.capital_eff, aave: aave.get(d), aave_usdc: aaveC?.get(d) ?? null, susde: susde?.get(d) ?? null, susds: susds?.get(d) ?? null }));
  // rotation (decided on the previous day's information only)
  let inCarry = false, switches = 0;
  for (let k = 0; k < rows.length; k++) {
    const x = rows[k];
    if (k >= A.lookback_days + 1) {
      const trail = mean(rows.slice(k - 1 - A.lookback_days, k - 1).map((y) => y.carry));
      const want = trail > rows[k - 1].aave + A.hurdle_pct;
      if (want !== inCarry) { inCarry = want; switches++; x.switch = true; }
    }
    x.in_carry = inCarry;
    x.rot = (inCarry ? x.carry : x.aave) / 365 - (x.switch ? A.switch_cost_pct : 0); // % of capital that day
  }
  const part = (a) => {
    const yr = (f) => (a.length ? r((a.reduce((s, x) => s + f(x), 0) / a.length) * 365, 2) : null);
    const sw = a.filter((x) => x.switch).length;
    return {
      n_days: a.length, switches: sw, share_in_carry: a.length ? r(a.filter((x) => x.in_carry).length / a.length, 3) : null,
      apr_static_aave: yr((x) => x.aave / 365), apr_static_carry: yr((x) => x.carry / 365), apr_rotation: yr((x) => x.rot),
      excess_vs_aave_pct: a.length ? r(yr((x) => x.rot) - yr((x) => x.aave / 365), 2) : null,
      share_carry_beats_aave: a.length ? r(a.filter((x) => x.carry > x.aave).length / a.length, 3) : null,
      mean_susde: r(mean(a.map((x) => x.susde))), mean_susds: r(mean(a.map((x) => x.susds))), mean_aave_usdc: r(mean(a.map((x) => x.aave_usdc))),
      worst_carry_day_apr: r(Math.min(...a.map((x) => x.carry))),
    };
  };
  const is = rows.filter((x) => x.d < split), oos = rows.filter((x) => x.d >= split);
  return {
    id: 'rates', status: 'done', split, assumptions: A,
    method: 'carry APR = daily settled Binance funding (BTC, ETH average) x 365 x capital efficiency; Aave v3 USDT supply APY from DefiLlama; rotation on trailing 7 day carry vs yesterday\'s Aave plus a hurdle, decided one day ahead',
    is: part(is), oos: part(oos),
    series: rows.map((x) => [x.d, r(x.carry, 2), r(x.aave, 2), x.susde == null ? null : r(x.susde, 2), x.susds == null ? null : r(x.susds, 2), x.in_carry ? 1 : 0]),
  };
}

export function runStudies() {
  return { at: new Date().toISOString(), vrp: { BTC: vrpStudy('BTC'), ETH: vrpStudy('ETH') }, rates: ratesStudy() };
}
