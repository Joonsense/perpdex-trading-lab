"""quant cycle (2026-11-02): at close +25 s the 15m rules enter for coins whose close OI is in; a coin whose rule is half met and
whose OI is late enters after it is published; state is saved once. Temp SWAN_HOME, never production state."""
import importlib.util, json, os, shutil
import numpy as np, pandas as pd

HERE = os.path.dirname(os.path.abspath(__file__)); SW = os.path.abspath(os.path.join(HERE, "..", ".."))


def test_quant_fast_coin_first_late_coin_after_its_oi(tmp_path, monkeypatch):
    (tmp_path / "config").mkdir(); shutil.copy(f"{SW}/config/killswitch.json", tmp_path / "config" / "killswitch.json")
    monkeypatch.setenv("SWAN_HOME", str(tmp_path))
    spec = importlib.util.spec_from_file_location("q_phase", os.path.join(SW, "bin", "quant.py"))
    q = importlib.util.module_from_spec(spec); spec.loader.exec_module(q); D = q.D
    assert q.ST.startswith(str(tmp_path))
    now = pd.Timestamp.now("UTC").floor("s")
    close15 = now.floor("15min")
    real_wait = q.G.wait_oi                                    # the wait's clock: 30 s after the close, whatever the wall clock says
    monkeypatch.setattr(q.G, "wait_oi", lambda *a, **k: real_wait(*a[:6], lambda: close15 + pd.Timedelta(seconds=30), *a[7:], **k))
    # bars aligned so that the last 5m bar closes the last 15m bar at close15
    i15 = pd.date_range(end=close15 - q.B15, periods=3000, freq="15min"); i5 = pd.date_range(end=close15 - q.B5, periods=500, freq="5min")
    rng = np.random.default_rng(1)
    def k15(sign):
        c = 100 * np.exp(np.cumsum(rng.normal(0, 0.002, len(i15)))); c[-4:] = c[-5] * (1 + sign * np.array([0.01, 0.02, 0.03, 0.045]))
        return pd.DataFrame(dict(open=c, high=c * 1.001, low=c * 0.999, close=c, volume=1.0), index=i15)
    K = {"SOL": k15(-1), "BTC": k15(+1)}
    oi_full = pd.Series(np.r_[np.full(35, 1e9), [0.99e9, 0.98e9, 0.97e9, 0.965e9, 0.95e9]], index=pd.date_range(end=close15, periods=40, freq="15min"))
    calls, order = {"BTC": 0, "SOL": 0}, []
    def oi_recent(c, n=40):
        calls[c] += 1; order.append(f"oi {c} {calls[c]}")
        return oi_full if c == "SOL" or calls[c] >= 3 else oi_full.iloc[:-1]
    def post(body):
        c = body["req"]["coin"]; x = float(K[c].close.iloc[-1])
        return [dict(t=int(t.timestamp() * 1000), o=x, h=x, l=x, c=x) for t in i5]
    sp = f"{SW}/state/quant/state.json"
    if not os.path.exists(sp):
        import pytest; pytest.skip("needs a state file from a running quant loop")
    specs = json.load(open(sp))["specs"]
    monkeypatch.setattr(D, "COINS", ["SOL", "BTC"])
    k5 = lambda c: pd.DataFrame(dict(open=K[c].close.iloc[-1], high=K[c].close.iloc[-1], low=K[c].close.iloc[-1], close=K[c].close.iloc[-1], volume=0.0), index=i5)
    monkeypatch.setattr(q.KC, "get", lambda c, tf, days, now_ms=None: K[c] if tf == "15m" else k5(c))
    monkeypatch.setattr(D, "binance_oi_recent", oi_recent)
    monkeypatch.setattr(D, "hl_funding", lambda c, s: pd.Series(1e-5, index=pd.date_range(end=close15, periods=24 * 62, freq="h")))
    monkeypatch.setattr(D, "market_specs", lambda: specs)
    monkeypatch.setattr(D, "slip_table", lambda sp: {})
    monkeypatch.setattr(D, "basis", lambda v, c, sp: 0.0)
    monkeypatch.setattr(D, "sample_after", lambda *a, **k: None)
    monkeypatch.setattr(q.O, "targets", lambda df, c: pd.Series(0, index=df.index))
    def book(venue, key, side, notional):
        coin = key if venue == "hyperliquid" else next(c for c, s in specs["lighter"].items() if s["key"] == key)
        if notional == 10.0: order.append(f"ref {coin}")
        return 0.5, float(K[coin].close.iloc[-1])
    monkeypatch.setattr(D, "book_slip_bps", book)
    monkeypatch.setattr(q.time, "sleep", lambda s: None)
    saves = []; real = q.Live.persist
    monkeypatch.setattr(q.Live, "persist", lambda self: (saves.append(1), real(self)))
    live = q.Live(); live.last5 = i5[-2]; live.orb_prev = {"SOL": 0, "BTC": 0}; live.f15_at = close15 - 2 * q.B15
    live.cycle()
    held = {(p["coin"], p["side"]) for b in live.eng.books.values() for p in b["positions"]}
    assert ("SOL", 1) in held and ("BTC", -1) in held, (held, order)
    assert order.index("ref SOL") < order.index("oi BTC 2") < order.index("ref BTC"), order
    assert len(saves) == 1
    eq = pd.read_csv(tmp_path / "state" / "quant" / "equity.csv"); assert not eq.duplicated(["bar5", "book"]).any()
