"""micro_scalp cycle (2026-11-02): coins whose close OI is in enter at once; a coin whose rule is half met and whose OI Binance has
not published yet enters after it comes in; exits and marks run once. Paths go to a temp SWAN_HOME (never production state)."""
import importlib.util, json, os, shutil, sys
import numpy as np, pandas as pd

HERE = os.path.dirname(os.path.abspath(__file__)); SW = os.path.abspath(os.path.join(HERE, "..", ".."))


def load(tmp, monkeypatch):
    (tmp / "config").mkdir(); shutil.copy(f"{SW}/config/killswitch.json", tmp / "config" / "killswitch.json")
    monkeypatch.setenv("SWAN_HOME", str(tmp))
    spec = importlib.util.spec_from_file_location("ms_phase", os.path.join(SW, "bin", "micro_scalp.py"))
    m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
    assert m.ST.startswith(str(tmp))
    return m


def test_fast_coin_enters_before_the_late_coins_oi_and_late_coin_still_enters(tmp_path, monkeypatch):
    m = load(tmp_path, monkeypatch); D, G = m.D, m.G
    close = pd.Timestamp.now("UTC").floor("s") - pd.Timedelta(seconds=30)
    if (close.minute % 15) == 0: close -= pd.Timedelta(minutes=1)          # keep the funding-hour branch out
    idx = pd.date_range(end=close - m.BAR, periods=3000, freq="15min")
    rng = np.random.default_rng(0)
    def candles(sign):
        c = 100 * np.exp(np.cumsum(rng.normal(0, 0.002, len(idx))))
        c[-4:] = c[-5] * (1 + sign * np.array([0.01, 0.02, 0.03, 0.045]))   # a 1h move far past 4 sd
        return pd.DataFrame(dict(open=c, high=c * 1.001, low=c * 0.999, close=c, volume=1.0), index=idx)
    K = {"SOL": candles(-1), "BTC": candles(+1)}                          # SOL dumps (fade long), BTC pumps (fade short)
    oi_idx = pd.date_range(end=close, periods=40, freq="15min")
    oi_full = pd.Series(np.r_[np.full(35, 1e9), [0.99e9, 0.98e9, 0.97e9, 0.965e9, 0.95e9]], index=oi_idx)   # 1h -4%
    calls, order = {"BTC": 0, "SOL": 0}, []
    def oi_recent(c, n=40):
        calls[c] += 1; order.append(f"oi {c} {calls[c]}")
        return oi_full if c == "SOL" or calls[c] >= 3 else oi_full.iloc[:-1]   # BTC's close snapshot lands on the 3rd read
    sp = f"{SW}/state/micro_scalp/state.json"
    if not os.path.exists(sp):
        import pytest; pytest.skip("needs a state file from a running micro_scalp loop")
    specs = json.load(open(sp))["specs"]
    monkeypatch.setattr(D, "COINS", ["SOL", "BTC"])
    monkeypatch.setattr(m.KC, "get", lambda c, tf, days, now_ms=None: K[c])
    monkeypatch.setattr(D, "binance_oi_recent", oi_recent)
    monkeypatch.setattr(D, "market_specs", lambda *a: specs)
    monkeypatch.setattr(D, "slip_table", lambda sp: {})
    monkeypatch.setattr(D, "basis", lambda v, c, sp: 0.0)
    monkeypatch.setattr(D, "sample_after", lambda *a, **k: None)
    def book(venue, key, side, notional):
        coin = key if venue == "hyperliquid" else next(c for c, s in specs["lighter"].items() if s["key"] == key)
        if notional == 10.0: order.append(f"ref {coin}")
        return 0.5, float(K[coin].close.iloc[-1])
    monkeypatch.setattr(D, "book_slip_bps", book)
    monkeypatch.setattr(m.time, "sleep", lambda s: None)
    monkeypatch.setattr(m.Live, "fz", lambda self, c: pd.Series(0.0, index=pd.date_range(end=close, periods=24 * 62, freq="h")))
    live = m.Live(); live.last_bar = idx[-2]; live.xc = []
    live.cycle()
    assert live.last_bar == idx[-1]
    held = {(p["coin"], p["side"]) for b in live.eng.books.values() for p in b["positions"]}
    assert ("SOL", 1) in held and ("BTC", -1) in held, held
    assert order.index("ref SOL") < order.index("oi BTC 2") < order.index("ref BTC"), order   # SOL did not wait for BTC
    w = pd.read_csv(tmp_path / "state" / "micro_scalp" / "watch.csv")
    assert set(w.coin) == {"SOL", "BTC"} and (w.liq != 0).all()            # watch rows on the close OI for both


def test_crash_note_carries_the_expected_value(tmp_path, monkeypatch):
    m = load(tmp_path, monkeypatch)
    ev = json.load(open(f"{SW}/config/crash_ev.json"))
    pos = dict(coin="ETH", notional=50.0, entry_px=2271.1)
    t = m.crash_note("open", pos, ev, {"ETH": (-6.4, -0.031)})
    a = ev["all"]
    assert "ETH 롱 $50.00" in t and "z -6.4" in t and "BTC 1시간 -3.10%" in t
    assert f"{a['mean_bp']:+.1f}bp = ${50 * a['mean_bp'] / 1e4:+.2f}" in t and "최악" in t
    c = m.crash_note("close", dict(coin="ETH", net_bp=123.4, pnl=0.62, exit_reason="timeout_4bars", cash_after=100.6), ev)
    assert "+123.4bp $+0.62" in c and "timeout_4bars" in c
    assert "없음" in m.crash_note("open", pos, None)                          # no study file: says so, never raises


def test_crash_book_trades_an_extended_coin_from_the_xcoins_cache_and_times_it_out(tmp_path, monkeypatch):
    m = load(tmp_path, monkeypatch)
    close = pd.Timestamp.now("UTC").floor("15min")
    idx = pd.date_range(end=close - m.BAR, periods=3000, freq="15min"); rng = np.random.default_rng(7)
    walk = lambda: 100 * np.exp(np.cumsum(rng.normal(0, 0.002, len(idx))))
    b = walk(); b[-4:] = b[-5] * np.array([0.99, 0.98, 0.975, 0.965])           # BTC -3.5 % over the hour
    btc = pd.Series(b, index=idx)
    a = walk(); a[-4:] = a[-5] * np.array([0.98, 0.96, 0.94, 0.92])             # ADA -8 %: deep
    ada = pd.DataFrame(dict(open=a, high=a * 1.001, low=a * 0.999, close=a, volume=1.0), index=idx)
    (tmp_path / "state" / "xcoins").mkdir(parents=True)
    pd.to_pickle(dict(k={"ADA": ada}), tmp_path / "state" / "xcoins" / "live_cache.pkl")
    xf = m.x_frames(idx[-1], btc, ["ADA"], now_fn=lambda: close + pd.Timedelta(seconds=30), sleep=lambda s: None)
    assert list(xf) == ["ADA"] and xf["ADA"].loc[idx[-1], "crash"] == 1 and xf["ADA"].loc[idx[-1], "z1h"] < -5.4
    late = m.x_frames(idx[-1] + m.BAR, btc, ["ADA"], now_fn=lambda: close + m.BAR + pd.Timedelta(seconds=200), sleep=lambda s: None)
    assert m.x_frames(idx[-1] + m.BAR, btc, ["ADA"], now_fn=lambda: close, sleep=lambda s: None) == {}   # clock before the close: still ends
    assert late == {}                                                             # cache never reached the bar: skip, no hang
    specs = {"lighter": {"ADA": dict(min_quote=10.0, min_base=0.01, step=0.01, key=99)}, "hyperliquid": {"ADA": dict(min_quote=10.0, min_base=0.0, step=1.0, key="ADA")}}
    e = m.C.Engine(specs, m.D.FEES, lambda *a_: 1.0, max_same_side=1)
    _, sx, ax = m.bar_inputs(xf, idx[-1])
    p = e.on_bar(idx[-1], {}, {c: [x for x in v if x[0] == "crash_fade"] for c, v in sx.items()}, None, ax)
    e.execute(p, {"ADA": float(ada.close.iloc[-1])}, close)
    assert [x["coin"] for x in e.books["lighter_crash"]["positions"]] == ["ADA"]
    for i in range(1, 5): e.on_bar(idx[-1] + i * m.BAR, {"ADA": dict(open=1.0, high=1.0, low=0.5, close=1.0)}, {})
    assert not e.books["lighter_crash"]["positions"] and e.trades[-1]["exit_reason"] == "timeout_4bars"


def test_variant_book_alerts_only_its_extra_crash_days_with_its_own_expectation(tmp_path, monkeypatch):
    # owner 2026-11-02 "최대한 이익을 보고 승률 좋기": lighter_crash_b2 (BTC -2.0 %) beside lighter_crash (BTC -2.8 %)
    m = load(tmp_path, monkeypatch); shutil.copy(f"{SW}/config/crash_ev.json", tmp_path / "config" / "crash_ev.json")
    v = json.load(open(f"{SW}/config/crash_ev.json"))["variants"]["btc2"]["all"]
    p = lambda b, c: dict(book=b, coin=c, notional=20.0, entry_px=10.0, signal_bar="2026-11-02 10:00:00+00:00")
    t = m.crash_alerts("open", [p("lighter_crash", "ETH"), p("lighter_crash_b2", "ETH"), p("lighter_crash_b2", "SOL")])
    assert len(t) == 2 and "ETH" in t[0] and "변형" not in t[0]                 # both books on ETH: one line, the registered book's
    assert "SOL" in t[1] and "BTC 2% 변형" in t[1] and f"{v['mean_bp']:+.1f}bp" in t[1]


def test_crash_b2_fires_on_a_milder_btc_hour_and_only_its_book_takes_it():
    import sys; sys.path.insert(0, os.path.join(SW, "lib"))
    from micro_scalp import core as C, signals as G
    idx = pd.date_range("2026-10-01", periods=8, freq="15min", tz="UTC")
    btc = pd.DataFrame(dict(close=[100, 100, 100, 100, 97.6, 97.6, 97.6, 97.6], z1h=0.0), index=idx)   # 1h -2.4 %
    sol = pd.DataFrame(dict(close=1.0, z1h=-7.0), index=idx)
    G.add_crash(dict(BTC=btc, SOL=sol))
    row = dict(sol.iloc[4], liq=0, sqz=0)
    assert G.bar_signals(row) == [("crash_fade_b2", 1)]
    assert "crash_fade_b2" in C.OWN_BOOK_ONLY and C.BOOK_PARAMS["lighter_crash_b2"]["strats"] == ("crash_fade_b2",)
    assert C.BOOK_PARAMS["lighter_crash_b2"]["notional_frac"] == C.BOOK_PARAMS["lighter_crash"]["notional_frac"] == 0.2


def test_crash4h_fires_on_a_4h_market_dump_and_holds_16_bars():
    # owner 2026-11-02 "기회를 찾아라": lab.crash_horizons 4h cell (pre-registered 1907b85) as book lighter_crash4h
    import sys; sys.path.insert(0, os.path.join(SW, "lib"))
    from micro_scalp import core as C, signals as G
    idx = pd.date_range("2026-09-01", periods=3000, freq="15min", tz="UTC"); rng = np.random.default_rng(1)
    c = 100 * np.exp(np.cumsum(rng.normal(0, 0.002, len(idx)))); c[-16:] = c[-17] * np.linspace(0.99, 0.80, 16)   # -20 % over 4h
    b = 100 * np.exp(np.cumsum(rng.normal(0, 0.002, len(idx)))); b[-16:] = b[-17] * np.linspace(0.995, 0.93, 16)  # BTC -7 % over 4h
    f = pd.DataFrame(dict(close=c, z1h=0.0), index=idx); btc = pd.DataFrame(dict(close=b, z1h=0.0), index=idx)
    G.add_crash(dict(BTC=btc, SOL=f))
    assert f["crash4h"].iloc[-1] == 1 and f["crash4h"].iloc[-200] == 0
    assert ("crash4h_fade", 1) in G.bar_signals(dict(f.iloc[-1], liq=0, sqz=0)) and "crash4h_fade" in G.NO_OI
    assert C.STRATS["crash4h_fade"]["max_bars"] == 16 and C.BOOK_PARAMS["lighter_crash4h"]["strats"] == ("crash4h_fade",)


def test_crash4h_alert_says_4_hours_and_uses_its_own_expectation(tmp_path, monkeypatch):
    m = load(tmp_path, monkeypatch); shutil.copy(f"{SW}/config/crash_ev.json", tmp_path / "config" / "crash_ev.json")
    v = json.load(open(f"{SW}/config/crash_ev.json"))["variants"]["4h"]["all"]
    t = m.crash_alerts("open", [dict(book="lighter_crash4h", coin="SOL", notional=20.0, entry_px=10.0, signal_bar="x")])
    assert len(t) == 1 and "4시간 시장 급락 롱" in t[0] and "4시간 뒤 시간 청산" in t[0] and f"{v['mean_bp']:+.1f}bp" in t[0]
