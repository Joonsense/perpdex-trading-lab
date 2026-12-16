// 자동 주문 쌍 가격차 페이퍼 (auto-1). 실시간 가격차 장부(paper_live)는 Paradex·Variational 이 낀 쌍만 담아서,
// 봇 1 이 실제로 주문할 수 있는 쌍(hyperliquid·lighter·extended 끼리)의 페이퍼 기록이 0건이었다.
// 여기서는 scan 이 매시 남기는 live_bbo/*.jsonl 호가 기록을 그대로 다시 읽어, 같은 규칙(detectPriceGap, 1시간 지연 체결,
// stepPaper 의 청산 규칙)으로 자동 주문 쌍만 가상 체결한다. 새 API 호출 없음, 주문 없음, paper_auto.json 에만 쓴다.
// 한 시간에 기록이 여러 줄이면(scan 재실행) 첫 줄만 쓴다: paper_live 도 그 시간 첫 스냅샷으로 한 번만 걷는다.
// bbo 기록에는 미결제약정(oi)이 없어 모든 신호에 low_oi 표시가 붙는다 (체결은 막지 않음, 등급만 C).
import { detectPriceGap } from './detect.mjs';
import { stepPaper, newBook } from './paper.mjs';
import { splitMismatch } from './livebook.mjs';
import { AUTO_VENUES } from './money.mjs';

export const AUTO = Object.freeze({ version: 'auto-1', venues: AUTO_VENUES, src: 'live_bbo/*.jsonl' });

export const newAutoBook = () => ({ ...newBook('auto'), version: AUTO.version });

export function snapFromBbo(rec) {
  const quotes = (rec?.rows || []).map(([venue, c, bid, ask, mark, f1h, age_s]) => ({
    venue, c, sym: c, bid, ask, mark, f1h, age_s: age_s ?? null, ts: rec.at, oi: null, src: 'live_bbo', spread_src: 'live_bbo',
  }));
  return { T: rec.T, quotes, prev: new Map(), gaps: [], yields: [], stables: {}, dvol: {}, rv: {}, live: { venues: rec.venues || {}, dropped: rec.dropped || [] } };
}

const pair = (o) => String(o.key).split(':')[1]?.split('>') || [];
export const isAuto = (o) => o.type === 'price_gap' && pair(o).length === 2 && pair(o).every((v) => AUTO.venues.includes(v));

export function autoOpps(snap) {
  return splitMismatch(detectPriceGap(snap).opps.filter(isAuto)).kept;
}

// walk every hour after book.last_T, in order, first record per hour
export function stepAuto(book, recs) {
  const first = new Map();
  for (const r of recs || []) if (Number.isFinite(r?.T) && !first.has(r.T)) first.set(r.T, r);
  const hours = [...first.keys()].filter((T) => book.last_T == null || T > book.last_T).sort((a, b) => a - b);
  const ev = { hours: 0, opened: 0, closed: 0, queued: 0, signals: 0 };
  for (const T of hours) {
    const snap = snapFromBbo(first.get(T));
    const opps = autoOpps(snap);
    const e = stepPaper(book, T, snap, opps);
    ev.hours++; ev.opened += e.opened; ev.closed += e.closed; ev.queued += e.queued; ev.signals += opps.length;
    book.last_signals = opps.slice(0, 10).map((o) => ({ key: o.key, net_bps: Math.round(o.net_bps * 10) / 10, gap_bps: Math.round(o.gap_bps * 10) / 10 }));
  }
  book.at = new Date().toISOString();
  return ev;
}
