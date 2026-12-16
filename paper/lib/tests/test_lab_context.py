"""Lab context families (2026-10-22): no look-ahead, the dataset context hook, the research log. Synthetic data only."""
import os, sys
import numpy as np, pandas as pd
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, os.path.join(HERE, "..", ".."))
sys.path.insert(0, os.path.join(HERE, "..", "..", "lib"))
from lab import families as FA, report as RP  # noqa: E402

COINS = ["BTC", "ETH", "SOL", "XRP", "DOGE", "SUI"]


def _df(seed, n, tf="15min"):
    r = np.random.default_rng(seed); idx = pd.date_range("2026-01-01", periods=n, freq=tf, tz="UTC")
    c = 100 * np.exp(np.cumsum(r.normal(0, 0.004, n)))
    return pd.DataFrame(dict(open=c, high=c * 1.002, low=c * 0.998, close=c, oi=1e6 * np.exp(np.cumsum(r.normal(0, 0.01, n)))), index=idx)


def _ctx(tf, n, freq):
    return pd.DataFrame({c: _df(i, n, freq).close for i, c in enumerate(COINS)})


def test_no_look_ahead_for_context_families():
    for key, freq, n in (("btc_lead_lag", "15min", 4000), ("basket_relative_revert", "1h", 2500), ("oi_build_breakout", "1h", 2500)):
        fn, tf, grid = FA.FAMILIES[key][:3]
        FA.CONTEXT[tf] = _ctx(tf, n, freq)
        try:
            df = _df(1, n, freq); p_all = fn(df, "ETH", **grid[0])
            cut = n - 300; p_cut = fn(df.iloc[:cut], "ETH", **grid[0])
            assert np.array_equal(p_all[:cut], p_cut), key                       # later bars never change earlier positions
        finally:
            FA.CONTEXT.pop(tf, None)


def test_btc_never_trades_itself_and_context_is_used():
    FA.CONTEXT["15m"] = _ctx("15m", 3000, "15min")
    try:
        assert not FA.btc_lead_lag(_df(0, 3000), "BTC").any()
        assert FA._base_close("15m") is FA.CONTEXT["15m"]
    finally:
        FA.CONTEXT.pop("15m", None)


def test_research_log_builds_from_state_only(tmp_path):
    os.makedirs(tmp_path / "state" / "lab"); os.makedirs(tmp_path / "config")
    import json
    json.dump(dict(families={"x": dict(hypothesis="h", last=dict(status="hold", is_=dict(n=40, win=0.6, mean_bp=12.3, pf=1.5)), reflection=dict(diagnosis="d", next="recheck"), runs=[{}])}),
              open(tmp_path / "state" / "lab" / "state.json", "w"))
    json.dump(dict(ideas=[dict(title="t", kind="k", added="2026-10-22", idea="i")]), open(tmp_path / "config" / "research_ideas.json", "w"))
    md = RP.build(str(tmp_path))
    assert "`x`" in md and "40건 · 승률 60% · 거래당 +12.3bp" in md and "보류" in md and "**t**" in md


def test_idio_and_market_fades_split_the_base_fade():
    """fade_idio and fade_market enter on disjoint bars whose union is the base fade trigger; no look-ahead in the market z."""
    n = 4000; FA.CONTEXT["15m"] = _ctx("15m", n, "15min")
    try:
        df = _df(2, n)
        df.iloc[3000:3004, df.columns.get_loc("close")] *= 0.9; df.iloc[3000:3004, df.columns.get_loc("oi")] *= 0.9   # a cascade
        le, se = FA._fade_core(df, 3.0, 0.02); base = le | se
        mz = FA._market_z(df, "SOL"); ok = np.isfinite(mz)
        idio = (le & (mz > -2.0)) | (se & (mz < 2.0)); mkt = (le & (mz <= -2.0)) | (se & (mz >= 2.0))
        assert base[ok].any() and not (idio & mkt).any() and np.array_equal((idio | mkt)[ok], base[ok])
        cut = n - 300
        assert np.array_equal(FA.fade_idio(df, "SOL", k=3.0)[:cut], FA.fade_idio(df.iloc[:cut], "SOL", k=3.0))
    finally:
        FA.CONTEXT.pop("15m", None)


def _bars(closes, lows=None, highs=None, opens=None):
    idx = pd.date_range("2026-01-01", periods=len(closes), freq="15min", tz="UTC"); c = np.asarray(closes, float)
    d = pd.DataFrame(dict(open=c if opens is None else opens, high=c * 1.001 if highs is None else highs, low=c * 0.999 if lows is None else lows, close=c), index=idx)
    d["ret"] = d.close.pct_change().fillna(0.0); return d


def test_stop_overlay_fills_at_the_stop_or_the_worse_open():
    n = 40; c = np.full(n, 100.0); lows = c * 0.999
    d = _bars(c, lows=lows); atr = FA._atr_frac(d)[20]
    pos = np.zeros(n); pos[20:30] = 1                                          # long from the close of bar 20
    stop = 100.0 * (1 - 2.0 * atr)
    lows2 = lows.copy(); lows2[24] = stop * 0.99                               # bar 24 trades through the stop
    p, ret, fill = FA.stop_overlay(_bars(c, lows=lows2), pos, 2.0)
    assert p[23] == 1 and (p[24:30] == 0).all() and np.isclose(fill[24], stop) and np.isclose(ret[24], stop / 100.0 - 1)
    opens = c.copy(); opens[24] = stop * 0.98                                  # gap through: the worse open
    p, ret, fill = FA.stop_overlay(_bars(c, lows=lows2, opens=opens), pos, 2.0)
    assert np.isclose(fill[24], stop * 0.98)
    p, ret, fill = FA.stop_overlay(_bars(c), pos, 2.0)                         # never touched: unchanged
    assert np.array_equal(p, pos) and np.isnan(fill).all()
    pos2 = pos.copy(); pos2[24:30] = -1                                        # an opposite signal on the stop bar still enters
    p, _, fill = FA.stop_overlay(_bars(c, lows=lows2), pos2, 2.0)
    assert p[23] == 1 and p[24] == -1


def test_stop_variant_through_the_engine_and_no_look_ahead():
    from lab import engine as EN
    n = 3000; FA.CONTEXT["15m"] = _ctx("15m", n, "15min")
    try:
        df = _df(3, n); df["ret"] = df.close.pct_change().fillna(0.0); df["fund"] = 0.0
        fn = FA.FAMILIES["fade_market_sl"][0]
        p_all, _, _ = FA.positions(fn, df, "SOL", dict(k=2.0, oi_drop=0.0, m=0.0, H=8, sl=1.0))
        p_cut, _, _ = FA.positions(fn, df.iloc[:n - 300], "SOL", dict(k=2.0, oi_drop=0.0, m=0.0, H=8, sl=1.0))
        assert np.array_equal(p_all[:n - 300], p_cut)
        import sys as _s; _s.path.insert(0, os.path.join(HERE, "..", "..", "money", "backtest"))
        t0 = EN.trades(fn, "15m", dict(k=2.0, oi_drop=0.0, m=0.0, H=8), {"SOL": df}, lambda c: ("SOL", 1.0, 0.0))
        t1 = EN.trades(fn, "15m", dict(k=2.0, oi_drop=0.0, m=0.0, H=8, sl=0.5), {"SOL": df}, lambda c: ("SOL", 1.0, 0.0))
        assert len(t0) and len(t1) and t1.bars.mean() <= t0.bars.mean()          # a tight stop only shortens trades
    finally:
        FA.CONTEXT.pop("15m", None)


def test_exit_overlay_take_profit_fills_at_the_target_and_stop_wins_a_tie():
    n = 40; c = np.full(n, 100.0); d = _bars(c); atr = FA._atr_frac(d)[20]
    pos = np.zeros(n); pos[20:30] = 1
    take = 100.0 * (1 + 1.0 * atr); stop = 100.0 * (1 - 2.0 * atr)
    highs = c * 1.001; highs[23] = take * 1.01                                  # bar 23 trades through the target
    p, ret, fill = FA.exit_overlay(_bars(c, highs=highs), pos, 2.0, 1.0)
    assert (p[23:30] == 0).all() and np.isclose(fill[23], take) and np.isclose(ret[23], take / 100.0 - 1)   # filled at the target, never better
    lows = c * 0.999; lows[23] = stop * 0.99
    p, ret, fill = FA.exit_overlay(_bars(c, highs=highs, lows=lows), pos, 2.0, 1.0)
    assert np.isclose(fill[23], stop)                                              # both touched: the stop
    p2, _, f2 = FA.positions(FA.FAMILIES["fade_quick"][0], _bars(c).assign(oi=1e6), "SOL", dict(k=4.0, oi_drop=0.02, H=4, tp=0.5, sl=1.5))
    assert len(p2) == n and len(f2) == n                                           # params tp / sl are consumed by the overlay, not the family
    for k in ("fade_quick", "btc_lead_lag_5m_quick", "cascade_bounce_5m"):
        fn, tf, grid, grid2 = FA.FAMILIES[k][:4]
        assert all("tp" in g for g in grid + grid2) and len(grid) <= 12 and len(grid2) <= 18
