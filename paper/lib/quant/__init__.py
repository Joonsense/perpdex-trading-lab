"""quant: PAPER portfolio layer over micro_scalp's engine. Three systematic strategies (liq_fade, oi_squeeze on 15m; ORB on
5m, the money/backtest/strategies.orb function unchanged) in one book, risk per strategy set by a shrinkage allocator.
PAPER ONLY: the engine is lib/micro_scalp/core.py (LIVE = False); no order, signing or key code."""
