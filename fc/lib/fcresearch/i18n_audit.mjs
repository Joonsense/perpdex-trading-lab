// Korean renderings of the audit sentences written by audits.mjs (English in the store).
// Pattern based so the stored numbers carry over; an unmatched sentence falls back to English.
const RULES = [
  [/^OOS (\d+) trades come from (\d+) market events .*?; the independent sample is (\d+), not (\d+)\.$/, (m) => `OOS 거래 ${m[1]}건은 시장 사건 ${m[2]}개에서 나왔다 (10분 안 신호 병합). 독립 표본은 ${m[4]}이 아니라 ${m[3]}이다.`],
  [/^The largest event \(([^,]+), (\d+) symbols\) carries ([\d.-]+) % of OOS net\.$/, (m) => `가장 큰 사건(${m[1]}, ${m[2]}종목)이 OOS 순익의 ${m[3]}%를 차지한다.`],
  [/^(\d+) of (\d+) OOS signals fired in a bar moving at least 5x its 30 bar median;.*$/, (m) => `OOS 신호 ${m[2]}개 중 ${m[1]}개가 30봉 중앙값의 5배 이상 움직인 봉에서 나왔다. 1분 체결가는 두 거래소 마지막 체결이 몇 초씩 어긋나므로 빠른 장만으로 "가격차"가 생긴다.`],
  [/^Median gap still on the tape at the entry open: ([\d.-]+) % of the signal gap; one minute later .*? only ([\d.-]+) % is left\..*$/, (m) => `진입 시가에는 신호 가격차의 ${m[1]}%가 남아 있지만 1분 뒤(진입 봉 종가)에는 ${m[2]}%만 남는다. 기본 체결은 다음 분 첫 체결이라 느린 거래소의 묵은 가격을 그대로 쓴다.`],
  [/^([\d.-]+) % of OOS gross P&L is earned inside the first bar after entry.*$/, (m) => `OOS 총손익의 ${m[1]}%가 진입 직후 첫 1분 봉 안에서 생긴다.`],
  [/^Filling one bar later turns ([\d.-]+) bp into ([\d.-]+) bp per trade\.$/, (m) => `1봉 늦게 체결하면 거래당 ${m[1]} bp 가 ${m[2]} bp 로 바뀐다.`],
  [/^Not a realizable profit\..*$/, () => '실현 가능한 수익이 아니다. 빠른 움직임 직후 바로 다음 체결에서만 이익이 보이고, 1봉만 늦어도 사라지며, 몇 개 사건에 기대고 있다. 체결가는 실제로 낼 수 있는 호가가 아니다.'],
  [/^Unresolved: more events or quote data needed\.$/, () => '미결: 사건 수나 호가 자료가 더 필요하다.'],
  [/^Synchronized best bid\/ask on both venues .*$/, () => '사건 전후 두 거래소의 1초 미만 동기화 최우선 호가 (Tardis 호가 또는 자체 기록기).'],
  [/^Booked funding on settlements the venues publish: engine ([\d.-]+) USD vs settled ([\d.-]+) USD \(x([\d.-]+)\)\.$/, (m) => `거래소가 공개한 정산분 기준: 엔진 장부 ${m[1]} USD, 실제 정산 ${m[2]} USD (x${m[3]} 과대).`],
  [/^Second cause: (\d+) settlements booked at hours the venue did not settle .*?, ([\d.-]+) USD .*? x([\d.-]+)\.$/, (m) => `두 번째 원인: 거래소가 정산하지 않은 시각에 ${m[1]}건을 정산으로 기록했다 (주기 불일치, ${m[2]} USD, 공개 금액 0). 이를 넣으면 과대는 x${m[3]}.`],
  [/^The engine priced each settlement .*?median \|reading\| ([\d.-]+) bp vs median \|settled\| ([\d.-]+) bp, slope settled\/reading ([\d.-]+)\..*$/, (m) => `엔진은 각 정산을 1시간 전 관측치로 계산했다. 진입은 관측치가 극단일 때 일어나므로 관측 중앙값 ${m[1]} bp 대비 실제 정산 중앙값 ${m[2]} bp, 기울기 ${m[3]}. 극단값은 정산 전에 되돌아온다 (잡음 섞인 추정치로 고른 선택 효과).`],
  [/^(\S+) alone explains ([\d.-]+) % of the excess;.*$/, (m) => `${m[1]} 하나가 과대분의 ${m[2]}%를 설명한다 (변동 큰 소형 종목의 시간 단위 Bybit 정산).`],
  [/^Fix: settled history replaces .*$/, () => '수정: 공개된 정산 이력이 있는 구간은 관측치를 모두 대체, 정산 시각은 거래소 자체 주기로, 아무도 공개하지 않는 금액(Lighter, Extended)은 추정으로 표시하고 확인분 합계에서 뺀다. 진입 시 기대 펀딩은 측정한 기울기로 줄인다.'],
];

export function ko(s) {
  if (typeof s !== 'string') return s;
  for (const [re, fn] of RULES) { const m = s.match(re); if (m) return fn(m); }
  return s;
}
export const bi = (s) => ({ ko: ko(s), en: s });
