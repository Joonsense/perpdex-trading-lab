"""Sealed holdout (zoo.holdout.SEALED, 2026-11-01 ->) and the observation freeze (lib/learn/freeze.py). Fixed fixtures only."""
import os, re, sys
import numpy as np, pandas as pd
HERE = os.path.dirname(os.path.abspath(__file__)); SW = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, os.path.join(SW, "lib")); sys.path.insert(0, os.path.join(SW, "money", "backtest"))
from zoo import holdout as HO   # noqa: E402
from learn import freeze as FZ  # noqa: E402

BAR = pd.Timedelta("15min")


def _fake(monkeypatch):
    """Data that runs well past SEALED: the frames must still stop at it."""
    t0, t1 = HO.SEALED - pd.Timedelta(days=60), HO.SEALED + pd.Timedelta(days=20)
    idx = pd.date_range(t0, t1, freq=BAR, tz="UTC")
    def post(q):
        r = q["req"]; e = pd.Timestamp(r["endTime"], unit="ms", tz="UTC")
        return [dict(t=int(t.timestamp() * 1000), o=100 + i % 7, h=101 + i % 7, l=99 + i % 7, c=100 + i % 5, v=1 + i % 3)
                for i, t in enumerate(idx) if t <= e]   # API returns bars opened by endTime; not flat, so _sane keeps them
    hours = pd.date_range(t0, t1, freq="1h", tz="UTC")
    monkeypatch.setattr(HO.D, "_post", post)
    monkeypatch.setattr(HO.D, "hl_funding", lambda c, s: pd.Series(1e-5, index=hours))
    monkeypatch.setattr(HO.D, "binance_oi", lambda c, s, e: pd.Series(1.0, index=hours))
    monkeypatch.setattr(HO.L, "oi_hist", lambda c, tf, n: pd.Series(1.0, index=hours))
    monkeypatch.setattr(HO.time, "sleep", lambda s: None)


def test_frames_stop_before_sealed(monkeypatch, tmp_path):
    _fake(monkeypatch); monkeypatch.setattr(HO, "FROZEN", str(tmp_path))
    for now in (HO.SEALED - pd.Timedelta(days=3), HO.SEALED + pd.Timedelta(days=10)):
        f = HO.frames(["15m"], ["BTC"], now=now)["15m"]["BTC"]
        assert f.index[-1] + BAR <= min(now, HO.SEALED)
    assert os.path.exists(tmp_path / "15m_BTC.pkl")                         # October frozen once it is over
    f2 = HO.frames(["15m"], ["BTC"], now=HO.SEALED + pd.Timedelta(days=15))["15m"]["BTC"]
    assert f2.index[-1] + BAR <= HO.SEALED


def test_sealed_frames_reach_past_sealed(monkeypatch, tmp_path):
    _fake(monkeypatch); monkeypatch.setattr(HO, "SEALED_STORE", str(tmp_path))
    assert HO.sealed_frames(["15m"], ["BTC"], now=HO.SEALED - BAR) == {"15m": {}}
    f = HO.sealed_frames(["15m"], ["BTC"], now=HO.SEALED + pd.Timedelta(days=5))["15m"]["BTC"]
    assert f.index[-1] > HO.SEALED
    assert os.path.exists(tmp_path / "15m_BTC.pkl")


def test_no_selector_reads_the_sealed_sample():
    sel = ["lib/learn/account.py", "lib/learn/exits.py", "lib/learn/entry.py", "lib/learn/tilt.py", "lib/learn/holdx.py",
           "lib/learn/decay.py", "lib/learn/plan.py", "lib/learn/scoring.py", "bin/lab.py"] + \
          [f"lib/lab/{x}" for x in os.listdir(os.path.join(SW, "lib", "lab")) if x.endswith(".py")]
    for p in sel:
        s = open(os.path.join(SW, p)).read()
        assert "sealed_frames" not in s and "sealed.json" not in s and "SEALED" not in s, p
    s = open(os.path.join(SW, "bin", "learn.py")).read()
    body = re.search(r"\ndef sealed\(\):.*?\n(?=def )", s, re.S).group(0)
    assert s.count("sealed_frames") == body.count("sealed_frames") >= 1    # only the report fetches it


def test_freeze_counts_forward_signals(tmp_path):
    from learn import verdict as V
    vd = dict(strategy="f", since="2026-10-21", criteria=dict(n_min=2, mean_bp_min=10.0, win_min=0.55, pf_min=1.2, max_consec_losses=6, sealed_min_n=10))
    cfg = dict(freeze=dict(on=True, strategy="f", until_n=2, since="2026-10-21"), verdict=dict(vd, sha256=V.digest(vd)))
    ro = dict(ret_bp=40.0, win=True)
    row = lambda at, k="f", done=True: dict(at=at, strategies=[k], done=done, rule_out=ro)
    led = dict(rows={"a": row("2026-10-22"), "b": row("2026-10-20"), "c": row("2026-10-23", done=False), "d": row("2026-10-23", "g")})
    s = FZ.state(str(tmp_path), cfg, led); assert s["frozen"] and s["n"] == 1
    led["rows"]["e"] = row("2026-10-24"); s = FZ.state(str(tmp_path), cfg, led)
    assert not s["frozen"] and s["verdict"] == "pass"
    assert not FZ.state(str(tmp_path), dict(freeze=dict(cfg["freeze"], on=False)), dict(rows={}))["frozen"]


def test_sealed_store_grows_past_the_fetch_window(monkeypatch, tmp_path):
    """HL keeps ~52 days of 15m bars: each fetch only reaches back WIN, but the stored sealed sample must keep its start."""
    monkeypatch.setattr(HO, "SEALED_STORE", str(tmp_path)); WIN = pd.Timedelta(days=10)
    def fetch(tfs, coins, end, now):
        idx = pd.date_range((now - WIN).ceil(BAR), now - BAR, freq=BAR, tz="UTC")
        return {tf: {c: pd.DataFrame(dict(close=1.0, seen=str(now)), index=idx) for c in coins} for tf in tfs}
    monkeypatch.setattr(HO, "_fetch", fetch)
    first = HO.sealed_frames(["15m"], ["BTC"], now=HO.SEALED + pd.Timedelta(days=2))["15m"]["BTC"]
    for d in (8, 15, 30):
        f = HO.sealed_frames(["15m"], ["BTC"], now=HO.SEALED + pd.Timedelta(days=d))["15m"]["BTC"]
    assert f.index[0] == first.index[0] < HO.SEALED                              # warmup and the sealed start survive
    assert f.index.is_unique and f.index.is_monotonic_increasing
    assert f.index[-1] + BAR == HO.SEALED + pd.Timedelta(days=30)
    gaps = f.index.to_series().diff().dropna(); assert (gaps == BAR).sum() == len(gaps) - 1   # one gap: days 15 -> 20 never fetched
    last = f[f.index >= HO.SEALED + pd.Timedelta(days=29)]; assert (last.seen == str(HO.SEALED + pd.Timedelta(days=30))).all()   # last day refreshed
    old = f[f.index < HO.SEALED]; assert (old.seen == str(HO.SEALED + pd.Timedelta(days=2))).all()                               # old bars kept as first seen


def test_sealed_store_drops_future_and_synthetic_rows(monkeypatch, tmp_path):
    """A poisoned store (bars past now, flat o=h=l=c bars with repeating volume) is cleaned on read and not written back."""
    monkeypatch.setattr(HO, "SEALED_STORE", str(tmp_path)); now = HO.SEALED + pd.Timedelta(days=2)
    idx = pd.date_range(HO.SEALED - pd.Timedelta(days=1), now - BAR, freq=BAR, tz="UTC"); n = len(idx)
    i = np.arange(n)
    real = pd.DataFrame(dict(open=100.0 + i % 7, high=102.0 + i % 7, low=99.0 + i % 7, close=101.0 + i % 5, volume=5.0 + i % 3), index=idx)
    fake_idx = pd.date_range(HO.SEALED - pd.Timedelta(days=3), HO.SEALED - pd.Timedelta(days=2), freq=BAR, tz="UTC", inclusive="left")
    synth = pd.DataFrame(dict(open=1.0, high=1.0, low=1.0, close=1.0, volume=1.0), index=fake_idx)
    future = real.iloc[-4:].set_axis(pd.date_range(now + pd.Timedelta(days=1), periods=4, freq=BAR, tz="UTC"))
    flat1 = pd.DataFrame(dict(open=7.0, high=7.0, low=7.0, close=7.0, volume=3.0), index=[HO.SEALED - pd.Timedelta(days=4)])
    pd.concat([flat1, synth, real, future]).sort_index().to_pickle(tmp_path / "15m_BTC.pkl")
    monkeypatch.setattr(HO, "_fetch", lambda tfs, coins, end, n_: {tf: {c: real.iloc[-8:] for c in coins} for tf in tfs})
    f = HO.sealed_frames(["15m"], ["BTC"], now=now)["15m"]["BTC"]
    assert f.index[-1] + BAR <= now                                               # future bars gone
    assert not f.index.isin(fake_idx).any()                                       # constant synthetic bars gone
    assert f.index.isin(idx).sum() == n and flat1.index[0] in f.index             # real bars and a lone flat bar kept
    stored = pd.read_pickle(tmp_path / "15m_BTC.pkl"); assert stored.index.equals(f.index)   # not written back


def test_sane_frame():
    now = HO.SEALED; idx = pd.date_range(now - 4 * BAR, periods=6, freq=BAR, tz="UTC")
    f = pd.DataFrame(dict(open=[1.0, 2, 5, 5, 3, 3], high=[2.0, 3, 5, 5, 4, 4], low=[0.5, 1, 5, 5, 2, 2], close=[1.5, 2.5, 5, 5, 3.5, 3.5],
                          volume=[1.0, 2, 9, 9, 1, 1]), index=idx)
    g = HO._sane(f, "15m", now)
    assert list(g.index) == list(idx[:2])                                         # flat repeats and bars closing after now dropped
    assert HO._sane(f.iloc[:0], "15m", now).empty
