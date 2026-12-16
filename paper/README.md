# swan-paper (PAPER ONLY)
No orders, no keys, no wallet. Public read-only APIs only.
- money/compound   : event-count compounding engine (funding arb + liq sleeve + lending), hourly  -> com.swan.paper.compound
- money/backtest   : liquidation-cascade-fade 15m paper signal/trader                              -> com.swan.paper.signals
- money/build/perp-router/evidence_agent : SWAN Evidence Agent, hourly                              -> com.swan.paper.evidence
- bin/micro_scalp.py + lib/micro_scalp : $100 PAPER scalping (liq_fade+oi_squeeze, Lighter vs HL, owner vs fixed 2% sizing), 15m -> com.swan.paper.micro_scalp. install/uninstall: bin/install_micro_scalp.sh / bin/uninstall_micro_scalp.sh. state/micro_scalp/, flags state/micro_scalp_PAUSED|READY
- bin/hedge_volume.py + lib/hedge_volume : PAPER hedge volume book (Extended points venue maker-first + Lighter hedge, funding-gap side, rotate every hold_hours, daily cost cap), hourly -> com.swan.paper.hedge_volume. config/hedge_volume.json. state/hedge_volume/
- bin/quant.py + lib/quant : PAPER quant portfolio (liq_fade+oi_squeeze 15m, ORB 5m, shrinkage allocator vs equal-weight control, risk 3%, 5x cap, 25% DD stop), 5m loop -> com.swan.paper.quant. install/uninstall bin/install_quant.sh / bin/uninstall_quant.sh. state/quant/
- bin/zoo.py + lib/zoo : PAPER strategy collection (19: the 14 backtested + vol breakout, MA cross, Supertrend, MACD, ETH/BTC pairs), 12-month backtest -> tiers A/B/C (state/zoo/backtest.json), 5m live loop -> com.swan.paper.zoo
- config/wallets.json + lib/zoo/wallets.py : PAPER wallets A 안정형 / B 성장형 / C 공격형 / X 실험 (zoo tiers x leverage + engine books)
- bin/paper_dashboard.py : one page for all of it, http://127.0.0.1:8062 -> com.swan.paper.dashboard. install any loop: bin/install_paper_job.sh <name> <tests|-> <script> [args]
- bin/guard.py + config/killswitch.json : paper kill-switch (pauses all loops). Resume: rm state/PAUSED
- bin/status.sh : summary.   Logs: logs/*.log
Stop all: for l in compound signals evidence; do launchctl bootout gui/$(id -u)/com.swan.paper.$l; done

## Parked 2026-10-21 (운영자 승인): 결론이 났거나 판정 경로와 겹치는 루프
tournament·compound_all·compound (펀딩 차익: 비용 > 펀딩, 렌딩만 남음), micro100·hedge_volume ($100 규모 비용 우위·포인트 가치 미정),
micro_scalp·quant·evidence (청산 페이드 중복 장부, 판정은 learn 판단 장부 하나로).
plist 는 backups/launchd_parked/ 에 보관, state 는 그대로. 되살리기: cp backups/launchd_parked/<label>.plist ~/Library/LaunchAgents/ && launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/<label>.plist
가동 중: live (실시간 판단·장부) · learn (fit·holdx·sealed) · onchain · zoo · shadow · signals · dashboard · lab (매일 05:10, 동결 중 실행 없음).
판정: lib/learn/verdict.py (config/scoring.json verdict, 사전 등록). 동결은 30건 + 판정 통과 시에만 해제.
