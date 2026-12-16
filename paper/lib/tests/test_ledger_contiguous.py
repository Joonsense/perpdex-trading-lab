"""ledger.settle uses only the bars from the entry on, without a hole (2026-11-01: a 10-22 XMR row settled from a frame
that started 10-23 08:00 got orig_out +439bp instead of +76bp)."""
import os, sys
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import numpy as np, pandas as pd  # noqa: E402
from learn import ledger as LG  # noqa: E402


def _bars(start, n, px):
    idx = pd.date_range(start, periods=n, freq="15min", tz="UTC")
    return pd.DataFrame(dict(open=px, high=px * 1.001, low=px * 0.999, close=px), index=idx)


def _row(at):
    return dict(at=at, symbol="XMR", side=1, strategies=["x"], decision="observe_extra", failed=[], px=100.0, atr=0.01,
                cost=0.0, rule=None, ref=None, rule_out=None, done=False)


def test_frame_starting_after_entry_does_not_settle():
    later = _bars("2026-10-23 08:00", 40, np.full(40, 110.0))
    led = {"a": _row("2026-10-22 21:45:00+00:00")}
    LG.settle(led, {"XMR": later}, pd.Timestamp("2026-10-27", tz="UTC"))
    assert led["a"]["orig_out"] is None and led["a"]["ref"] is None and not led["a"]["done"]


def test_settles_from_entry_and_stops_at_hole():
    full = _bars("2026-10-22 21:45", 40, np.r_[np.full(4, 101.0), np.full(36, 110.0)])
    led = {"a": _row("2026-10-22 21:45:00+00:00")}
    LG.settle(led, {"XMR": full}, pd.Timestamp("2026-10-27", tz="UTC"))
    assert led["a"]["orig_out"]["ret_bp"] == 100.0 and led["a"]["orig_out"]["bars"] == 4
    holed = full.drop(full.index[2])
    assert len(LG.contiguous(holed, holed.index[0])) == 2


def test_orig_al_exits_on_the_backtest_clock():
    px = np.r_[100.0, 102.0, 103.0, 104.0, 105.0, 106.0, np.full(30, 107.0)]
    bars = _bars("2026-10-22 22:00", len(px), px)
    led = {"a": dict(_row("2026-10-22 22:00:16+00:00"), decision="reject")}
    LG.settle(led, {"XMR": bars}, pd.Timestamp("2026-10-27", tz="UTC"))
    assert led["a"]["orig_out"]["ret_bp"] == 500.0      # 4 bars from 22:15: close of the 23:00 bar = 105
    assert led["a"]["orig_al"]["ret_bp"] == 400.0       # 4 bars from the signal close 22:00: close of the 22:45 bar = 104


def test_orig_obs_from_the_observed_entry():
    bars = _bars("2026-10-22 22:00", 10, np.r_[np.full(3, 100.0), np.full(7, 110.0)])
    led = {"a": dict(_row("2026-10-22 22:00:00+00:00"), px_obs=105.0)}
    LG.settle(led, {"XMR": bars}, pd.Timestamp("2026-10-27", tz="UTC"))
    assert led["a"]["orig_out"]["ret_bp"] == 1000.0 and round(led["a"]["orig_obs"]["ret_bp"], 2) == round((110 / 105 - 1) * 1e4, 2)


def test_market_ctx_observation_fields():
    import numpy as np, pandas as pd
    from learn import ledger as LG
    idx = pd.date_range("2026-01-01", periods=1200, freq="15min", tz="UTC"); rng = np.random.default_rng(3)
    mk = lambda drop: pd.Series(np.r_[100 * np.exp(np.cumsum(rng.normal(0, 0.002, 1196))), [0, 0, 0, 0]], index=idx)
    closes = {}
    for c, d in (("BTC", 0.03), ("ETH", 0.05), ("SOL", 0.0)):
        s = mk(d); s.iloc[-4:] = s.iloc[-5] * (1 - np.array([0.25, 0.5, 0.75, 1.0]) * d) if d else s.iloc[-5]; closes[c] = s
    bar = idx[-1]; m = LG.market_ctx(closes, "ETH", bar)
    assert m["z"] < -4 and abs(m["btc_1h"] - (-0.03)) < 1e-4 and m["breadth"] == 2 and m["trend_24h"] is not None
    assert LG.market_ctx(closes, "ETH", idx[0] - pd.Timedelta("15min"))["z"] is None        # bar not in the frame: no value, no error
    led = {}; sig = dict(signal_id="s1", symbol="ETH", side="long", strategy_id=["x"], decision="observe", _px=1.0, _atr=0.01)
    assert LG.add(led, sig, bar, mkt=m) and led["s1"]["mkt"] == m


def test_crash_day_extra_rows_keep_apart_from_the_fade_rows():
    import pandas as pd
    from learn import xcoins as XC, ledger as LG
    x = dict(coin="ADA", side=1, bar="2026-10-30 00:15:00+00:00", close=0.6, atr=0.01, z=-6.1, btc_1h=-0.031)
    a, b = XC.as_ledger_sig(x, None, None), XC.as_ledger_sig(x, None, None, XC.CRASH_ID)
    assert a["signal_id"] != b["signal_id"] and b["strategy_id"] == ["fade_crash_day@x"] and b["decision"] == "observe_extra"
    assert a["signal_id"] == XC.as_ledger_sig(x, None, None, XC.OBS_ID)["signal_id"]            # the fade's ids are unchanged
    led = {}; t = pd.Timestamp(x["bar"]) + pd.Timedelta("15min")
    assert LG.add(led, a, t) and LG.add(led, b, t, mkt=dict(z=-6.1, btc_1h=-0.031)) and len(led) == 2
    assert led[b["signal_id"]]["mkt"]["z"] == -6.1 and LG.summary(led) is not None
