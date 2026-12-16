"""Fade entry execution study (lib/lab/exec_study.py): fill rules, returns per variant, the pre-registered reading. Synthetic bars."""
import os, sys
import numpy as np, pandas as pd
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, os.path.join(HERE, "..", "..", "lib"))
from lab import exec_study as ES  # noqa: E402

T0 = pd.Timestamp("2026-01-01", tz="UTC")


def _S(c0=100.0, lows=(99.9, 99.8, 99.7), highs=(100.1, 100.2, 100.3), closes=(100.0, 100.0, 100.0), exit_close=101.0, atr=0.01):
    """One 15m decision bar closing at c0 (at T0), the next three 5m bars, the exit 15m bar closing at exit_close."""
    i15 = pd.date_range(T0 - pd.Timedelta("15min"), periods=8, freq="15min")                   # decision bar opens at T0 - 15min
    c15 = pd.Series([c0] * 8, index=i15); c15.iloc[5] = exit_close                              # the last held bar (exit - 15min) closes at exit_close
    atr_s = pd.Series([atr] * 8, index=i15)
    i5 = pd.date_range(T0, periods=3, freq="5min")
    return dict(c15=c15, atr=atr_s, o5=pd.Series(closes, index=i5), h5=pd.Series(highs, index=i5), l5=pd.Series(lows, index=i5), c5=pd.Series(closes, index=i5))


def _t(side=1, universe="base"):
    return pd.DataFrame([dict(coin="SOL", entry=T0, exit=T0 + pd.Timedelta("75min"), side=side, pnl=0.01, universe=universe)])


def test_fill_rules_long():
    t = _t(); S = _S()                                                                           # bar 1 low 99.9 < 100: maker fills at once
    en = ES.entries(t, S, 0.0002)
    assert en.maker0_px[0] == 100.0 and en.maker0_fill[0] == 1 and en.maker0_cost[0] == 0.0 and en.taker0_cost[0] == 0.0002
    assert en.maker_imp_fill[0] == 3 and np.isclose(en.maker_imp_px[0], 100 * (1 - 0.25 * 0.01))   # 99.75: only bar 3 (low 99.7) reaches it
    S2 = _S(lows=(100.05, 100.1, 100.2), closes=(100.3, 100.4, 100.5))                            # price runs away: no maker fill
    en2 = ES.entries(t, S2, 0.0002)
    assert np.isnan(en2.maker0_px[0]) and en2.maker0_fill[0] is None and en2.maker0_taker_px[0] == 100.5 and en2.maker0_taker_cost[0] == 0.0002 and en2.taker5_px[0] == 100.3
    r = ES.returns(t, en2, S2, 0.0002)
    assert np.isnan(r.maker0[0]) and np.isclose(r.taker0[0], 101 / 100 - 1 - 0.0004) and np.isclose(r.taker5[0], 101 / 100.3 - 1 - 0.0004)


def test_fill_rules_short_use_highs():
    t = _t(side=-1); S = _S(highs=(99.95, 100.0, 100.4), lows=(99.0, 99.0, 99.0), exit_close=99.0)
    en = ES.entries(t, S, 0.0)
    assert en.maker0_fill[0] == 2                                                                  # bar 2 high touches 100
    r = ES.returns(t, en, S, 0.0); assert np.isclose(r.maker0[0], -(99 / 100 - 1))


def test_reading_rule_is_two_sided():
    """A variant must beat the baseline's total and mean in both halves and fill enough; the baseline itself is never a proposal."""
    n = 40; split = T0 + pd.Timedelta("20h")
    t = pd.DataFrame(dict(coin="SOL", entry=[T0 + pd.Timedelta(hours=i) for i in range(n)], exit=[T0 + pd.Timedelta(hours=i, minutes=75) for i in range(n)],
                          side=1, pnl=0.01, universe=["base"] * 20 + ["x"] * 20))
    base = np.full(n, 0.005); better = np.full(n, 0.006); unf = better.copy(); unf[::2] = np.nan   # maker_imp fills only half
    R = pd.DataFrame(dict(taker0=base, taker5=np.full(n, 0.004), maker0=better, maker0_taker=better, maker_imp=unf))
    en = pd.DataFrame({f"{v}_fill": [1] * n for v in ES.VARIANTS})
    s = ES.study(t, R, en, split)
    assert s["variants"]["maker0"]["verdict"] == "worth_proposing" and s["variants"]["taker5"]["verdict"] == "not_better"
    assert s["variants"]["maker_imp"]["verdict"] == "not_better" and "합" in s["variants"]["maker_imp"]["why"]    # half the trades: total under the baseline
    assert s["status"] == "worth_proposing" and s["best"] in ("maker0", "maker0_taker") and s["adverse"]["maker_imp"]["unfilled_baseline"]["n"] == 20
