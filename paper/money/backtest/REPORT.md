# 크립토 데이트레이딩 전략 14종 백테스트 리포트 (정직 버전)

작성: 2026-10-12 (KST) · 작업 폴더: `/workspace/money/backtest/`
**결론 먼저:** 유명한 데이트레이딩 전략 14개를 비용(수수료·슬리피지·펀딩비)을 넣고 OOS(튜닝에 안 쓴 마지막 30% 기간)로 검증했어요. **비용을 내고도 OOS에서 버틴 건 사실상 1개(청산 캐스케이드 페이드)뿐이고, 그것도 거래 수가 적고 통계적으로 확정은 아니에요.** 차트 지표 기반 전략(VWAP·볼린저·RSI·ORB·모멘텀·시간대)은 전부 비용에 먹혔어요. 이 결과는 수익 보장이 아니고, 실전 투입 전에 최소 4–8주 페이퍼트레이딩이 필요해요.

---

## 1. 테스트 조건

| 항목 | 내용 |
|---|---|
| 종목 | BTC, ETH, SOL, XRP, DOGE, SUI (6개, 바스켓 각 1/6 자본·1배) |
| 기간 | 2025-10-01 ~ 2026-09-30 (12개월) |
| 분할 | 앞 70% **IS(튜닝)** 2025-10-01 ~ 2026-06-14 / 뒤 30% **OOS(헤드라인)** 2026-06-14 ~ 2026-09-30 (UTC) |
| 추가 검증 | 롤링 워크포워드: 직전 6개월로 파라미터 재선택 → 다음 1개월 적용 (2026-04 ~ 09월, 매월 재튜닝) |
| 봉 | 5m / 15m / 1h / 4h (전략별) |
| 수수료 | Hyperliquid 기본 티어 테이커 **0.045%** (현물 헷지 레그 0.07%) — [HL Fees 문서](https://hyperliquid.gitbook.io/hyperliquid-docs/trading/fees) |
| 슬리피지 | 편도 BTC/ETH 2bp, SOL/XRP/DOGE 3bp, SUI 5bp (+ 2배 스트레스 테스트) |
| 펀딩비 | Hyperliquid 실제 시간당 펀딩 히스토리(`fundingHistory`)를 보유 포지션에 매시간 차감/가산 |
| 체결 | 봉 마감 시 신호 → 다음 봉 시가 근처 체결(종가 기준), 손절도 종가 기준 (장중 터치 체결 미반영) |
| 파라미터 선택 | 전략당 3–8개 작은 그리드, 6종목 공통 파라미터, **IS 바스켓 Sharpe 최대값 하나만 선택** → OOS 보고 |

### 데이터 출처 (무료·공개·API키 없음)
- **Hyperliquid info API** — `fundingHistory`(12개월 전부), `candleSnapshot`. 단, HL 캔들은 인터벌당 최근 ~5,000개만 줘서 5m는 17일, 15m는 52일, 1h는 7개월치밖에 없어요.
- 그래서 **가격·거래량·OI는 Binance USDT-M 선물 공개 덤프**([data.binance.vision](https://data.binance.vision/)) 5분봉 12개월치와 Binance OI 메트릭을 썼어요.
- **대리 데이터 검증:** 겹치는 7개월(1h) 동안 Binance와 HL 수익률 상관계수 0.998–0.999, 봉당 평균 차이 1.1–3.6bp. 가격 경로는 사실상 같아요. 다만 OI는 Binance 기준이라 HL OI와는 달라요.

---

## 2. 전략 목록과 출처

| # | 전략 | 규칙 요약 | 출처 |
|---|---|---|---|
| 1 | ORB (오프닝 레인지 돌파) | UTC 00시 또는 뉴욕 09:30 세션 첫 15/30/60분 고저 돌파 진입, 반대편 이탈 시 손절, 세션 종료 청산 | [Zarattini & Aziz 2023, SSRN 4416622](https://papers.ssrn.com/sol3/papers.cfm?abstract_id=4416622), [Zarattini·Barbon·Aziz 2024, SSRN 4729284](https://papers.ssrn.com/sol3/papers.cfm?abstract_id=4729284) |
| 2 | VWAP 추세 ("Holy Grail") | 일간 VWAP 위 롱/아래 숏, 밴드 히스테리시스, 일말 청산 | [Zarattini & Aziz, SSRN 4631351](https://papers.ssrn.com/sol3/papers.cfm?abstract_id=4631351) |
| 3 | VWAP 평균회귀 | VWAP 괴리 z-score > k 역추세, VWAP 복귀 시 청산 | [Telonics 재검증(반대 해석)](https://telonicstrading.com/research-vwap.html) |
| 4 | 볼린저+RSI 회귀 | BB(20,2/2.5) 밖 & RSI(14)<30/>70 역추세, 중심선 청산 | [StockCharts – Bollinger Bands](https://chartschool.stockcharts.com/table-of-contents/technical-indicators-and-overlays/technical-overlays/bollinger-bands) |
| 5 | Connors RSI(2) | 200봉 SMA 추세 필터 + RSI(2)<5/10 매수, SMA5 회복 청산 | [StockCharts – RSI(2)](https://chartschool.stockcharts.com/table-of-contents/trading-strategies-and-models/trading-strategies/rsi-2), [Quant4Free 반박](https://quant4free.com/analysis/rsi2-mean-reversion/) |
| 6 | Donchian/터틀 돌파 | N봉 고가 돌파 진입, N/2봉 저가 이탈 청산 (1h/4h) | [Investopedia – Donchian Channels](https://www.investopedia.com/terms/d/donchianchannels.asp), [StockCharts – Price Channels](https://chartschool.stockcharts.com/table-of-contents/technical-indicators-and-overlays/technical-overlays/price-channels) |
| 7 | 시계열 모멘텀 (1h/4h) | 과거 L봉 수익률 부호대로 보유 | [Liu & Tsyvinski, NBER w24877](https://www.nber.org/papers/w24877) |
| 8 | 세션 돌파 (아시아 레인지) | UTC 00–06/08시 고저 → 유럽/미국 시간 돌파, 21시 청산 | [Kraken 시간대 변동성 연구](https://ideas.repec.org/a/gam/jjrfmx/v19y2026i9p707-d2035752.html) |
| 9 | 인트라데이 모멘텀 | 첫 30/60분 수익률 부호로 마지막 30분 매매 | [Shen·Urquhart·Wang 2022, Financial Review](https://research.birmingham.ac.uk/en/publications/bitcoin-intraday-time-series-momentum/), [Wen et al. SSRN 4080253](https://papers.ssrn.com/sol3/papers.cfm?abstract_id=4080253) |
| 10 | 펀딩비 역발상/추세 | 24h 평균 펀딩 z-score 극단 시 역(또는 순)방향, H시간 보유 (방향도 IS에서 선택) | [BackQuant](https://www.backquant.com/learn/funding-rates), [반례: Ruby's Quant Journal](https://askrubyai.github.io/blog/posts/2026-02-14-funding-rate-contrarian/index.html) |
| 11 | OI+펀딩 스퀴즈 | 펀딩 극단(쏠림) + 4h OI 증가 + 가격이 쏠림 반대로 움직이면 스퀴즈 방향 진입 | [Sentinel Research](https://sentinelresearch.app/blog/funding-open-interest-scanner), [Bitbase](https://www.bitbase.com/blog/derivatives-positioning-signals) |
| 12 | 청산 캐스케이드 페이드 | 1h 수익률 z < −k (또는 > k) **그리고** 1h OI −1~2% 이상 감소(강제청산 대리지표) → 반대방향 진입, 1–4h 보유 | [Amberdata 2025-10 폭락 분석](https://blog.amberdata.io/how-3.21b-vanished-in-60-seconds-october-2025-crypto-crash-explained-through-7-charts), [Lim, SSRN 6579278](https://papers.ssrn.com/sol3/papers.cfm?abstract_id=6579278) |
| 13 | 펀딩 캐리 (델타중립) | 72h 평균 펀딩 연환산 > 임계값이면 퍼프 숏 + 현물 롱, 펀딩 수취 | [BIS WP 1087 "Crypto carry"](https://www.bis.org/publ/work1087.htm), [Alpha Research 재검증](https://bryanvine.github.io/alpha-research/paper2.html) |
| 14 | 시간대 계절성 | 매일 UTC 21–23시만 롱 | [QuantPedia](https://quantpedia.com/are-there-seasonal-intraday-or-overnight-anomalies-in-bitcoin/) |

---

## 3. 헤드라인: OOS 결과 (2026-06-14 ~ 09-30, 비용 전부 반영)

같은 기간 **6종목 동일비중 단순 보유(B&H): OOS +42.3%, Sharpe 2.47, MDD −12.5%**. 반대로 IS 구간은 −61.5%였어요. OOS가 강한 상승장이었다는 걸 감안하고 봐야 해요.

| # | 전략 | 선택 파라미터(IS) | OOS 순수익 | OOS CAGR | OOS 승률 | OOS PF | OOS MDD | OOS Sharpe | OOS 거래수 | IS 순수익 / Sharpe | 슬리피지 2배 OOS | 그리드 중 OOS+ 비율 | 워크포워드(4–9월) |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | ORB (opening range breakout) | or_min=30, anchor=ny | -3.5% | -11.1% | 43% | 0.93 | -9.1% | -0.51 | 449 | +24.9% / 1.20 | -7.7% | 0% | -5.8% (Sh -0.56) |
| 2 | VWAP trend (Holy Grail) | band=0.005, tf=15m | -39.2% | -81.0% | 27% | 0.74 | -41.2% | -3.58 | 1929 | -82.1% / -4.18 | -50.4% | 0% | -66.9% (Sh -5.22) |
| 3 | VWAP mean reversion | k=2.0 | -18.1% | -48.7% | 54% | 0.68 | -24.0% | -2.58 | 503 | -33.3% / -1.50 | -22.2% | 0% | -17.1% (Sh -1.46) |
| 4 | Bollinger+RSI reversion | nstd=2.0, tf=1h | -13.0% | -37.1% | 66% | 0.74 | -23.0% | -1.36 | 251 | -27.5% / -1.26 | -15.1% | 0% | -3.6% (Sh -0.18) |
| 5 | Connors RSI(2) | th=5, tf=1h | -5.0% | -15.7% | 54% | 0.74 | -5.4% | -2.30 | 347 | -26.9% / -3.09 | -8.2% | 0% | -12.5% (Sh -2.79) |
| 6 | Donchian/Turtle breakout | n=55, tf=1h | -4.9% | -15.4% | 30% | 0.95 | -19.9% | -0.21 | 200 | +16.7% / 0.67 | -6.7% | 25% | -9.9% (Sh -0.36) |
| 7 | Time-series momentum | L=72, tf=4h | -33.7% | -74.7% | 24% | 0.51 | -36.6% | -3.17 | 298 | +27.8% / 0.90 | -35.6% | 0% | -30.1% (Sh -1.43) |
| 8 | Session breakout (Asia range) | range_end=8, buf=0.0 | +10.6% | +40.0% | 43% | 1.18 | -13.4% | 1.21 | 611 | -29.6% / -1.11 | +4.1% | 100% | -12.6% (Sh -0.83) |
| 9 | Intraday momentum (first→last 30m) | w=30, anchor=ny | -14.7% | -41.1% | 22% | 0.19 | -14.9% | -11.52 | 467 | -29.1% / -7.70 | -18.6% | 0% | -25.1% (Sh -13.10) |
| 10 | Funding-rate contrarian/momentum | k=2.0, H=8, mode=momentum | -0.7% | -2.3% | 41% | 0.96 | -4.3% | -0.23 | 46 | +4.6% / 0.49 | -1.1% | 25% | -10.5% (Sh -1.81) |
| 11 | OI+funding squeeze | k=1.0, oi_th=0.03, H=8 | +1.9% | +6.6% | 43% | 1.92 | -1.3% | 1.10 | 21 | +1.5% / 0.33 | +1.7% | 50% | +2.1% (Sh 1.00) |
| 12 | Liquidation-cascade fade | k=4.0, oi_drop=0.02, H=4 | +3.3% | +11.4% | 68% | 2.23 | -1.1% | 2.57 | 75 | +2.2% / 0.29 | +2.5% | 100% | +5.6% (Sh 2.46) |
| 13 | Funding carry (delta-neutral) | th_apr=0.2 | +0.2% | +0.8% | 67% | 44.25 | -0.1% | 3.61 | 6 | -0.1% / -1.33 | +0.2% | 100% | -0.0% (Sh -0.21) |
| 14 | Hour-of-day seasonality | start=21 | -21.7% | -55.8% | 30% | 0.47 | -24.2% | -5.15 | 660 | -18.9% / -1.61 | -26.7% | 0% | -22.3% (Sh -2.87) |

- **PF** = 이익 거래 합 / 손실 거래 합 (거래 단위, 비용 포함). **Sharpe**는 일간 수익률 연환산(√365).
- 거래 수는 6종목 합계예요. 수익률은 바스켓(각 종목 1/6 자본) 기준이에요.
- CAGR은 3.5개월 OOS를 연환산한 값이라 과장돼 보일 수 있어요. 순수익을 먼저 보세요.

### 종목별 OOS 순수익 (선택 파라미터)
| 전략 | BTC | ETH | SOL | XRP | DOGE | SUI |
|---|---|---|---|---|---|---|
| ORB (opening range breakout) | -9.9% | +2.2% | -0.3% | +6.4% | +3.8% | -21.9% |
| VWAP trend (Holy Grail) | -9.6% | -38.9% | -36.5% | -20.2% | -59.3% | -60.2% |
| VWAP mean reversion | -21.6% | -23.9% | -8.4% | -25.5% | -20.5% | -12.0% |
| Bollinger+RSI reversion | +0.5% | -5.1% | -15.5% | -25.8% | -13.6% | -20.6% |
| Connors RSI(2) | -2.8% | -2.3% | +1.5% | -4.6% | -16.6% | -5.3% |
| Donchian/Turtle breakout | -10.1% | -15.6% | -1.5% | +3.1% | -16.3% | +1.9% |
| Time-series momentum | -26.1% | -41.1% | -22.8% | -46.1% | -40.4% | -33.2% |
| Session breakout (Asia range) | +4.5% | +14.4% | +3.1% | +21.4% | +20.0% | -3.5% |
| Intraday momentum (first→last 30m) | -14.5% | -16.0% | -16.9% | -16.1% | -12.5% | -12.1% |
| Funding-rate contrarian/momentum | +1.9% | -14.8% | -4.4% | +4.3% | +5.3% | +1.8% |
| OI+funding squeeze | +2.2% | +10.3% | +2.5% | -1.5% | +0.9% | -2.8% |
| Liquidation-cascade fade | +1.0% | +3.6% | +6.4% | -1.9% | +3.9% | +6.7% |
| Funding carry (delta-neutral) | +0.0% | +0.0% | +0.0% | +0.4% | +0.2% | +0.8% |
| Hour-of-day seasonality | -15.2% | -17.3% | -15.5% | -23.9% | -24.1% | -33.0% |

### IS(튜닝 구간) 상세와 OOS 시장 노출 비율
| 전략 | IS 순수익 | IS CAGR | IS 승률 | IS PF | IS MDD | IS Sharpe | IS 거래수 | OOS 시장노출 |
|---|---|---|---|---|---|---|---|---|
| ORB (opening range breakout) | +24.9% | +37.4% | 46% | 1.19 | -14.7% | 1.20 | 1078 | 12.6% |
| VWAP trend (Holy Grail) | -82.1% | -91.5% | 25% | 0.73 | -83.4% | -4.18 | 5513 | 60.2% |
| VWAP mean reversion | -33.3% | -44.0% | 57% | 0.79 | -41.6% | -1.50 | 1149 | 21.2% |
| Bollinger+RSI reversion | -27.5% | -36.8% | 56% | 0.76 | -33.0% | -1.26 | 574 | 23.9% |
| Connors RSI(2) | -26.9% | -36.1% | 55% | 0.60 | -28.3% | -3.09 | 778 | 7.6% |
| Donchian/Turtle breakout | +16.7% | +24.7% | 35% | 1.20 | -36.8% | 0.67 | 384 | 68.5% |
| Time-series momentum | +27.8% | +42.0% | 30% | 1.36 | -36.5% | 0.90 | 427 | 99.9% |
| Session breakout (Asia range) | -29.6% | -39.5% | 41% | 0.87 | -37.4% | -1.11 | 1402 | 34.1% |
| Intraday momentum (first→last 30m) | -29.1% | -38.8% | 31% | 0.35 | -30.4% | -7.70 | 1096 | 1.5% |
| Funding-rate contrarian/momentum | +4.6% | +6.6% | 42% | 1.21 | -7.6% | 0.49 | 116 | 8.2% |
| OI+funding squeeze | +1.5% | +2.1% | 51% | 1.08 | -3.4% | 0.33 | 144 | 1.1% |
| Liquidation-cascade fade | +2.2% | +3.2% | 55% | 1.17 | -14.1% | 0.29 | 232 | 0.5% |
| Funding carry (delta-neutral) | -0.1% | -0.1% | 0% | 0.00 | -0.1% | -1.33 | 2 | 11.8% |
| Hour-of-day seasonality | -18.9% | -25.8% | 44% | 0.78 | -19.8% | -1.61 | 1530 | 8.4% |

---

## 4. 살아남은 전략 (쇼트리스트)

**생존 기준 (전부 충족):** OOS 순수익 > 0, IS 순수익 > 0, OOS PF > 1.1, OOS 거래 ≥ 30, 슬리피지 2배에서도 OOS > 0, 워크포워드 > 0.

| 전략 | 판정 | 핵심 숫자 | 이유 |
|---|---|---|---|
| **12. 청산 캐스케이드 페이드** (15m, k=4, OI −2%, 1h 보유) | ✅ **조건부 생존 → 페이퍼트레이딩 후보** | OOS +3.3%, PF 2.23, 승률 68%, MDD −1.1%, Sharpe 2.57, 75건, 거래당 평균 +26bp (t=2.39), 슬리피지 2배 +2.5%, 그리드 8개 전부 OOS 플러스, 워크포워드 +5.6% | 기준은 다 통과했어요. 하지만 IS에서는 거래당 +11bp에 t=0.77로 약했고, IS 이익의 86%가 상위 3건에서 나왔어요. 2025-10-10 대폭락 때는 떨어지는 칼날을 잡아서 바스켓 −18%까지 빠졌어요(IS MDD). 시장에 들어가 있는 시간이 0.5%뿐이라 바스켓 수익률 자체는 작아요. |
| 11. OI+펀딩 스퀴즈 | ⚠️ 관찰 목록 | OOS +1.9%, PF 1.92, 21건 | OOS 거래가 21건뿐이고 IS t=0.32라 통계적 의미가 없어요. 신호기에서 [watch] 태그로만 기록해요. |
| 8. 세션 돌파 (아시아 레인지) | ❌ 탈락 (레짐 의존) | OOS +10.6%, Sharpe 1.21 | IS −29.6%, 워크포워드 −12.6%. OOS 상승장 덕분에 플러스가 난 것으로 봐요. |
| 13. 펀딩 캐리 | ❌ 의미 없음 | OOS +0.2%, 6건 | 2026년에는 펀딩이 낮아서 거의 진입을 안 했어요. 베이시스·청산 리스크도 모델에 없어요. |
| 나머지 10개 | ❌ 탈락 | — | 비용(왕복 약 13–24bp)이 엣지보다 커요. ORB, 돈치안, TSMOM은 IS에서는 좋았는데 OOS에서 무너진 전형적인 과최적화예요. |

**쇼트리스트 숫자를 돈으로 바꿔 보면 (추정·가정 포함):** 신호가 나올 때마다 계좌 전체를 1배로 넣는다고 치면, OOS 75건 × 평균 +26bp ≈ 단순합 +19%(3.5개월)예요. 다만 동시 신호가 나면 실질 레버리지가 올라가고, 대폭락 날 한 번에 −10~30%가 날 수 있는 구조예요. **월 $30k 같은 목표를 이걸로 맞추는 건 현실적이지 않아요.**

### 에쿼티 커브 PNG
- 쇼트리스트: `results/png/equity_liq_fade.png`
- 관찰/탈락 참고: `results/png/equity_oi_squeeze.png`, `results/png/equity_session_breakout.png`
- 전략 14개 전체 비교(로그 스케일): `results/png/all_strategies.png`

![liq_fade](results/png/equity_liq_fade.png)
![all](results/png/all_strategies.png)

---

## 5. 페이퍼트레이딩 플랜 (실주문 없음)

**스크립트:** `signals.py`. API 키, 계정, 주문 기능이 모두 없어요. HL 공개 API만 읽어요.
- 15분마다 HL 15m 캔들, 펀딩 히스토리, 현재 OI를 읽어요. HL은 OI 히스토리를 안 줘서, 실행할 때마다 `state/oi_snapshots.csv`에 스냅샷을 쌓아요. 그래서 **처음 1시간(스퀴즈 신호는 4시간)은 신호가 안 나와요.**
- 청산 페이드 조건(1h z < −4 & OI 1h ≤ −2%, 또는 반대)이 맞으면 가상 진입하고 4봉(1h) 뒤 가상 청산해요. 수수료 4.5bp와 슬리피지를 차감해서 `state/paper_trades.csv`에 기록해요.
- `--oi-source binance` 옵션을 주면 백테스트와 같은 Binance 공개 OI를 써요. 박스에서는 지역 제한으로 막혀 있지만, 운영자님 맥에서는 될 수도 있어요.

**실행 방법 (맥)**
```bash
cd ~/money/backtest && python3 -m venv .venv && .venv/bin/pip install pandas numpy requests
.venv/bin/python signals.py            # 1회 실행
crontab -e   # 아래 한 줄 추가 (15분마다)
*/15 * * * * cd ~/money/backtest && .venv/bin/python signals.py >> state/cron.log 2>&1
```

**판정 규칙 (미리 정해두는 것, 사후에 바꾸지 않기)**
1. 최소 **8주 또는 가상 거래 30건**까지 실전 금지.
2. 계속할 조건: 가상 거래당 평균 ≥ +10bp(비용 후), PF ≥ 1.3, 최대 가상 낙폭 ≤ 계좌의 5%.
3. 통과해도 처음엔 **소액(전체 자금의 5% 이하, 1배)**, 손절은 진입가 대비 −3%로 하드 스탑(백테스트에는 없던 규칙이라 별도 기록).
4. 대형 이벤트 날(FOMC, 대규모 청산이 연달아 터지는 날)에는 수동으로 끄는 걸 고려해요. 2025-10-10 같은 날은 이 전략이 크게 잃는 날이에요.

---

## 6. 한계와 주의 (꼭 읽어주세요)

- **수익 보장 아님.** OOS는 3.5개월, 한 번의 상승장 구간이에요. 표본이 작아요.
- **다중검정:** 14개 전략 × 약 70개 파라미터 조합을 시험했어요. 그중 하나가 우연히 t≈2.4를 낼 확률은 무시할 수 없어요. 쇼트리스트도 "가설"이에요.
- **데이터 대리:** 가격·OI는 Binance 선물 데이터예요(HL과 수익률 상관 0.998+). 실제 HL 체결가, 호가 깊이, 청산 시점은 다를 수 있어요. 청산 데이터 자체는 무료 히스토리가 없어서 "급변 + OI 급감"을 대리 지표로 썼어요.
- **체결 가정:** 종가 체결, 손절도 종가 기준이에요. 실제 급변 구간에선 슬리피지가 2–5bp보다 훨씬 클 수 있어요. 특히 청산 페이드는 정확히 그런 순간에 진입하는 전략이라 이 리스크가 가장 커요.
- **펀딩 캐리:** 가격 PnL을 0으로 가정했고, 베이시스 변동, 현물 차입, 거래소 리스크가 빠져 있어요.
- **생존편향:** 종목 6개는 현재 기준 대형 종목이에요.
- **세금·출금 비용, 거래소 리스크(HL 장애·디페그)는 미반영.**
- 여기 결과로 레버리지 매매를 시작하는 건 권하지 않아요.

---

## 7. 파일

| 파일 | 내용 |
|---|---|
| `fetch_binance.sh` / `fetch_hl.py` | 무료 공개 데이터 다운로드 (Binance 덤프 / HL info API) |
| `prep.py` | 정제 → `data/clean/*.pkl` |
| `lib.py` | 백테스트 엔진 (비용·펀딩·지표·성과지표) |
| `strategies.py` | 전략 14종 + 파라미터 그리드 |
| `run_backtest.py` | IS 튜닝 → OOS 평가 → `results/summary.csv` |
| `analysis.py` | 워크포워드, 노출, HL-Binance 데이터 검증 |
| `plots.py` | 에쿼티 PNG, 거래 통계 `results/trade_stats.json` |
| `signals.py` | 페이퍼트레이딩 신호기 (실주문 없음) |

재현: `.venv/bin/python prep.py && .venv/bin/python run_backtest.py && .venv/bin/python analysis.py && .venv/bin/python plots.py`
