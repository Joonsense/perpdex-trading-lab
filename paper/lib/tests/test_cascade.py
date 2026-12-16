"""Liquidation-cascade slice: state + features on liq_fade signals, event carried into positions and trades, post-entry
sampler, no look-ahead, PAPER guard on the touched files."""
import json, os, re, sys
import numpy as np, pandas as pd, pytest
HERE = os.path.dirname(os.path.abspath(__file__)); SW = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, os.path.join(SW, "lib"))
from micro_scalp import core as C, signals as G, data as D   # noqa: E402


def _frame(n=4000, seed=2):
    r = np.random.default_rng(seed); idx = pd.date_range("2026-08-01", periods=n, freq="15min", tz="UTC")
    c = 100 * np.exp(np.cumsum(r.normal(0, 0.002, n))); c[-6:] = c[-7] * np.array([0.99, 0.975, 0.96, 0.95, 0.94, 0.935])   # a dump at the end
    oi = 1e9 * np.exp(np.cumsum(r.normal(0, 0.001, n))); oi[-6:] = oi[-7] * np.array([0.99, 0.98, 0.97, 0.96, 0.95, 0.94])
    df = pd.DataFrame(dict(open=c, high=c * 1.002, low=c * 0.998, close=c, volume=r.uniform(50, 100, n), oi=oi, fz=0.0), index=idx)
    return df


def test_cascade_columns_and_no_lookahead():
    df = _frame(); full = G.compute(df); cut = G.compute(df.iloc[:3500])
    assert {"cascade", "c_recovery", "c_doi_last", "c_vol_ratio", "c_last_share"} <= set(full.columns)
    pd.testing.assert_series_equal(full.cascade.iloc[:3500], cut.cascade)
    assert set(full.cascade.unique()) <= {"continuation", "exhaustion", "absorption", "unknown"}


def test_liq_event_fields():
    row = pd.Series(dict(liq=1, cascade="continuation", z1h=-4.2, doi1h=-0.03, oi=2e9, c_recovery=0.1, c_doi_last=-0.01, c_vol_ratio=2.0, c_last_share=0.4))
    e = G.liq_event(row, "BTC", "2026-10-21 00:00")
    assert e["event_id"] == "BTC|2026-10-21 00:00" and e["cascade_state"] == "continuation" and e["forced_flow_usd"] == pytest.approx(6e7)
    assert G.liq_event(pd.Series(dict(liq=0)), "BTC", "t") is None


def test_event_flows_into_position_and_trade():
    spec = {v: {"BTC": dict(min_quote=10.0, min_base=0.00007, step=1e-5, key="BTC")} for v in ("lighter", "hyperliquid")}
    e = C.Engine(spec, {"lighter": 0.0, "hyperliquid": 0.00045}, lambda v, c, s, n: 1.0)
    T0 = pd.Timestamp("2026-10-01", tz="UTC"); ev = dict(event_id="BTC|x", cascade_state="exhaustion")
    pend = e.on_bar(T0, {"BTC": dict(open=1e5, high=1e5, low=1e5, close=1e5)}, {"BTC": [("liq_fade", 1)]}, None, {"BTC": 0.005}, events={"BTC": ev})
    assert pend[0]["event"] == ev
    e.execute(pend, {"BTC": 1e5}, T0 + pd.Timedelta("15min"))
    b = e.books["lighter_kai"]; p = b["positions"][0]
    assert p["event"]["cascade_state"] == "exhaustion"
    e._close(b, p, T0 + pd.Timedelta("30min"), 1e5, "test", 1.0)
    t = e.trades[-1]
    assert t["cascade_state"] == "exhaustion" and t["event"]["event_id"] == "BTC|x" and "attrib" in t     # old fields kept


def test_sampler_writes_marks(monkeypatch, tmp_path):
    px = iter([100.0, 100.1, 100.2, 99.9, 100.5, 101.0])
    monkeypatch.setattr(D, "_post", lambda body: {"BTC": str(next(px))})
    monkeypatch.setattr(D.time, "sleep", lambda s: None)
    import threading
    started = []
    monkeypatch.setattr(threading, "Thread", lambda target, daemon: type("T", (), {"start": lambda self: (started.append(1), target())})())
    path = tmp_path / "post.jsonl"
    D.sample_after(dict(event_id="BTC|x", cascade_state="unknown"), "BTC", 1, str(path))
    row = json.loads(path.read_text())
    assert started and row["bp"]["0"] == 0.0 and row["bp"]["300"] == pytest.approx(100.0) and row["state"] == "unknown"


def test_no_order_code_in_touched_files():
    for f in ("lib/micro_scalp/signals.py", "lib/micro_scalp/data.py", "lib/learn/features.py", "bin/quant.py", "bin/micro_scalp.py"):
        s = open(os.path.join(SW, f)).read()
        for w in ("hyperliquid.xyz/exchange", "sendTx", "create_order", "sign_", "private_key", "eth_account", "API_SECRET"): assert w not in s, (w, f)
