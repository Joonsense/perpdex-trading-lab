// Keep a balance on a venue, or send money only when a trade needs it (owner 2026-11-19 "각 거래소에 돈을 두어야하나 ...
// 온체인에서 거래소 지갑으로 보내도 괜찮으니까"). Pure, paper only: nothing here signs, bridges or orders.
//
// Per venue, from the hub wallet (Arbitrum USDC by default):
//   keep cost a day  = balance needed x hurdle APY / 365                  (money parked on a venue earns nothing)
//   send cost a day  = trades a day x (deposit + withdraw + swap) dollars  (one round trip per trade)
//                    + trades a day x expected excess a trade, if the transfer is slower than the fill window
//                      (the paper books fill one hour after detection, so a slower transfer misses the trade)
//   verdict          = 상주 when keep < send, else 필요할 때 보냄. Venues with no trades are 관찰 (floor only).
// Fees and minutes come from TRANSFER below. basis 'docs' = read on the cited page; 'assumed' = no page, flagged in
// every output so nobody reads it as a fact. Numbers are fixed here and never tuned on outcomes (change = new version).
import { RAILS } from './placement.mjs';
import { EV_RULES } from './ev.mjs';

export const XFER = Object.freeze({
  version: 'xfer-2',  // 2026-11-19: HL·Lighter·Extended rows re-read on the venue docs (DOCS below)
  hub: 'Arbitrum', hub_asset: 'USDC',
  fill_window_min: 60,   // paper books: detection at T, fill at T + 1h
  hub_gas_usd: 0.05,     // one Arbitrum transfer, ASSUMPTION
  swap_bps: 2,           // USDC <> USDT on a CEX or DEX, ASSUMPTION
  observe_floor_usd: 20, // observe mode: smallest balance per venue that still clears venue minimum orders (~10 to 18 USD)
  apy: EV_RULES.hurdle_apy,
});

// in = hub -> venue, out = venue -> hub. usd excludes hub gas (added once per leg below).
export const TRANSFER = Object.freeze({
  hyperliquid: { in_usd: 0, in_min: 1, out_usd: 1, out_min: 5, basis: 'docs', note: 'Arbitrum 브리지: 입금 1분 안·최소 5 USDC·수수료 명시 없음(가스만), 출금 $1·3~5분' },
  lighter: { in_usd: 0, in_min: 5, out_usd: 0, out_min: 15, basis: 'partial', note: '입금 Arbitrum 가능(최소 $3~5, 몇 분), 출금은 Ethereum 으로만(Arbitrum 직접 안 됨), 수수료·출금 시간 문서에 없음 = 가정' },
  extended: { in_usd: 0.5, in_min: 1, out_usd: 0.5, out_min: 5, basis: 'partial', note: 'Rhino.fi 경유 Arbitrum USDC 입금 약 1분·출금 약 5분은 문서, 수수료는 문서에 없음 = 가정' },
  variational: { in_usd: 0.1, in_min: 1, out_usd: 0.1, out_min: 1, basis: 'docs', note: 'Arbitrum USDC 입출금 각 0.1달러 (분은 가정)' },
  pacifica: { in_usd: 0.5, in_min: 10, out_usd: 1, out_min: 20, basis: 'partial', note: 'Solana USDC 만 (다른 체인·토큰은 반영 안 됨, 문서), 최소 10 USDC 는 문서, Arbitrum 에서 Solana 브리지 비용은 가정, 출금 1달러는 문서' },
  bybit: { in_usd: 0, in_min: 10, out_usd: 0.5, out_min: 10, basis: 'assumed', note: 'CEX 입금 확인 대기, USDT 로 바꿈' },
  binance: { in_usd: 0, in_min: 10, out_usd: 0.5, out_min: 10, basis: 'assumed', note: 'CEX: Arbitrum USDT 입금 → 현물 지갑 → USDⓈ-M 선물 지갑 이체 (수수료·최소는 가정)' },
  paradex: { in_usd: 0.5, in_min: 10, out_usd: 1, out_min: 10, basis: 'assumed', note: 'Arbitrum USDC 를 Paradex 브리지·Hyperlane·Layerswap 으로 입금 (문서), 최소·수수료는 문서에 없음 = 가정' },
});
// What the venue docs say, word for word where it matters (read 2026-11-19). unknown = the page does not say it.
export const DOCS = Object.freeze({
  hyperliquid: {
    chain: 'Arbitrum USDC (브리지 컨트랙트). 이메일 계정은 Arbitrum·Ethereum·Base·Polygon 입금 주소도',
    in_fee: '명시 없음 ("The gas is only for depositing", Arbitrum 가스만)', in_min_usd: 5, in_time: '1분 미만 ("credited ... in less than 1 minute")',
    out_fee: '$1 ("There is a $1 fee for withdrawing at the time of this writing")', out_min_usd: 'unknown', out_time: '3~4분 (bridge2) · 약 5분 (exchange endpoint)', out_chain: 'Arbitrum',
    src: ['https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/bridge2', 'https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/exchange-endpoint'],
  },
  lighter: {
    chain: '입금: 범용 입금 주소(Arbitrum 포함 12개 체인, USDC·ETH) 또는 레거시 CCTP(Arbitrum·Base·Avalanche·Arc·HyperEVM, USDC)',
    in_fee: 'unknown (입금 견적에 수수료 내역이 있으나 고정값 없음, "Quotes are estimates only")', in_min_usd: 'EVM 체인 신규 $5·기존 $3, CCTP 5 USDC', in_time: '"typically within a few minutes" (분 단위 숫자 없음)',
    out_fee: 'unknown (보안 출금 가스·빠른 출금 수수료 숫자 없음)', out_min_usd: '보안 1 USDC · 빠른 4 USDC', out_time: '보안: Ethereum 에서 정산 (시간 unknown) · 빠른: 유동성 풀 (시간 unknown)',
    out_chain: 'Ethereum 만 (보안 = 본인 L1 주소, 빠른 = 아무 Ethereum 주소). Arbitrum 허브로 돌아오려면 브리지 한 번 더',
    src: ['https://docs.lighter.xyz/developers/integration-guides/deposits-transfers-and-withdrawals.md'],
  },
  extended: {
    chain: 'EVM 지갑: Ethereum·Arbitrum·Base·Arc·BNB·Polygon·Avalanche (Rhino.fi 브리지), Starknet 지갑은 Starknet 만',
    in_fee: 'unknown (문서에 수수료 언급 없음)', in_min_usd: 'unknown (최대 한도만 있음)', in_time: 'USDC Arbitrum: $4M 미만 약 1분, 초과 약 22분',
    out_fee: 'unknown (문서에 수수료 언급 없음)', out_min_usd: 'unknown', out_time: '약 5분 (Rhino.fi 유동성에 따라 달라짐)', out_chain: '입금 체인 목록과 같음 (Arbitrum 포함)',
    src: ['https://docs.extended.exchange/extended-resources/account-operations/deposits-and-withdrawals'],
  },
  pacifica: {
    chain: 'Solana USDC 만 ("Deposits sent via any other network or token ... will not be credited")',
    in_fee: 'Solana 가스만', in_min_usd: 10, in_time: '보통 몇 분 (Solana 혼잡 때 지연)',
    out_fee: '$1', out_min_usd: 'unknown', out_time: 'unknown', out_chain: 'Solana',
    src: ['https://pacifica.gitbook.io/docs/support/deposit-withdrawal', 'https://pacifica.gitbook.io/docs/trading-on-pacifica/deposits-and-withdrawals'],
  },
  paradex: {
    chain: 'USDC: Paradex 브리지(Ethereum)·Hyperlane(Solana·Ethereum·Arbitrum·Base)·Layerswap',
    in_fee: 'unknown', in_min_usd: 'unknown', in_time: 'unknown',
    out_fee: 'unknown', out_min_usd: 'unknown', out_time: 'unknown', out_chain: 'unknown (Hyperlane 경로는 입금 전용이라는 공지 있음)',
    src: ['https://docs.paradex.trade/getting-started/bridges', 'https://www.hyperlane.xyz/post/paradex-expansion-interchain-deposits-are-live'],
  },
});

const UNKNOWN = { in_usd: 1, in_min: 30, out_usd: 1, out_min: 30, basis: 'assumed', note: '근거 없음 (확인 필요)' };

const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);

export function railCost(venue) {
  const t = TRANSFER[venue] ?? UNKNOWN, rail = RAILS[venue];
  const swap = (rail?.asset ?? 'USDT') !== XFER.hub_asset;
  const direct = !rail?.from || rail.from.includes(XFER.hub);
  return { venue, ...t, doc: DOCS[venue] ?? null, swap, direct, chain: rail?.chain ?? `${venue} 계정`, asset: rail?.asset ?? 'USDT',
    round_trip_fixed_usd: r2(t.in_usd + t.out_usd + 2 * XFER.hub_gas_usd), minutes: t.in_min };
}

// row: { venue, trades_day, need_usd, excess_usd_day } (placement demand rows). tradeUsd sizes the swap cost.
export function verdictOf(row, tradeUsd) {
  const c = railCost(row.venue);
  const td = row.trades_day || 0;
  if (!td) return { ...c, trades_day: 0, keep_usd_day: 0, send_usd_day: 0, verdict: '관찰', why: '거래 없음, 관찰 잔고만' };
  const perTrade = c.round_trip_fixed_usd + (c.swap ? 2 * tradeUsd * XFER.swap_bps / 1e4 : 0);
  const slow = c.minutes > XFER.fill_window_min;
  const exPerTrade = (row.excess_usd_day || 0) / td;
  const keep = (row.need_usd || 0) * XFER.apy / 365;
  const send = td * perTrade + (slow ? td * Math.max(0, exPerTrade) : 0);
  const verdict = keep < send ? '상주' : '필요할 때 보냄';
  return { ...c, trades_day: td, need_usd: row.need_usd, per_trade_usd: r2(perTrade), slow, keep_usd_day: r2(keep), send_usd_day: r2(send), verdict,
    why: verdict === '상주' ? `보내고 빼는 비용 하루 $${r2(send)} > 묶인 돈 기회비용 $${r2(keep)}` : `묶인 돈 기회비용 하루 $${r2(keep)} > 보내는 비용 $${r2(send)}${slow ? '' : ` (${c.minutes}분, 1시간 체결 창 안)`}` };
}

// all known venues: rows from the plan demand, venues without demand get 관찰
export function transferPlan(demandRows = [], tradeUsd, venues = Object.keys(RAILS)) {
  const by = Object.fromEntries(demandRows.map((d) => [d.venue, d]));
  const names = [...new Set([...venues, ...demandRows.map((d) => d.venue)])];
  const rows = names.map((v) => verdictOf(by[v] ?? { venue: v, trades_day: 0 }, tradeUsd));
  const ord = { 상주: 0, '필요할 때 보냄': 1, 관찰: 2 };
  rows.sort((a, b) => ord[a.verdict] - ord[b.verdict] || b.trades_day - a.trades_day);
  return { version: XFER.version, hub: XFER.hub, hub_asset: XFER.hub_asset, fill_window_min: XFER.fill_window_min, apy: XFER.apy,
    assumed: rows.filter((r) => r.basis !== 'docs').map((r) => r.venue), rows };
}

// observe mode (owner "다양하게 다 두고 파악분별"): every known venue gets at least the floor, taken from idle money first.
// Returns new paper venue balances and how much the floor took from the plan's idle cash.
export function observeAll(plan, floorUsd = XFER.observe_floor_usd, venues = Object.keys(RAILS)) {
  const out = Object.fromEntries((plan.venues || []).map((x) => [x.venue, x.target_usd]));
  let extra = 0;
  for (const v of venues) if ((out[v] || 0) < floorUsd) { extra += floorUsd - (out[v] || 0); out[v] = floorUsd; }
  const idle = (plan.idle_usd || 0) - extra;
  return { venues: out, floor_usd: floorUsd, extra_usd: r2(extra), idle_usd: r2(idle), over_budget: idle < 0 };
}

export function transferText(tp) {
  const L = [`[자금 위치 판정 ${tp.version}] 허브 ${tp.hub} ${tp.hub_asset}, 체결 창 ${tp.fill_window_min}분, 기회비용 연 ${(tp.apy * 100).toFixed(1)}%`];
  for (const r of tp.rows) L.push(`${r.verdict.padEnd(8)} ${r.venue.padEnd(12)} ${r.chain} ${r.asset}${r.swap ? ' (스왑)' : ''} | 하루 ${r.trades_day}건 | 상주 $${r.keep_usd_day}/일 vs 보냄 $${r.send_usd_day}/일 | ${r.minutes}분 ${r.basis === 'docs' ? '' : '[가정]'}`);
  if (tp.assumed.length) L.push(`가정 값: ${tp.assumed.join(', ')} (문서로 확인 전)`);
  return L.join('\n');
}
