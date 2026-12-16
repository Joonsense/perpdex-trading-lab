"""zoo: PAPER strategy collection. Every strategy is fn(df, coin, **params) -> target position per bar (decided at the bar
close, held over the next bar), run as an equal-weight 6-coin basket at 1x, the same accounting as money/backtest/lib.run.
PAPER ONLY: no order, signing or key code."""
