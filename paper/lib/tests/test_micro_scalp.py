"""micro_scalp: sizing tiers, fee 0 vs taker, minimum order block, kill-switches, no look-ahead, PAPER-only guard."""
import os, re, sys, math
import numpy as np, pandas as pd, pytest
HERE = os.path.dirname(os.path.abspath(__file__)); SW = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, os.path.join(SW, "lib"))
from micro_scalp import core as C, signals as G   # noqa: E402

SPEC = {v: {"BTC": dict(min_quote=10.0, min_base=0.00007, step=1e-5, key="BTC"), "ETH": dict(min_quote=10.0, min_base=0.002, step=1e-4, key="ETH")}
        for v in ("lighter", "hyperliquid")}
FEES = {"lighter": 0.0, "hyperliquid": 0.00045}
T0 = pd.Timestamp("2026-10-01 00:00", tz="UTC"); BAR = pd.Timedelta("15min")


def eng(slip=1.0, books=None):
    return C.Engine(SPEC, FEES, lambda v, c, s, n: slip, books=books)


def bar(px, lo=None, hi=None, op=None):
    return dict(open=op or px, high=hi or px * 1.0005, low=lo or px * 0.9995, close=px)


def enter(e, ts, coin="BTC", side=1, px=100_000.0, atr=0.005, strat="liq_fade"):
    e.execute([dict(coin=coin, strategy=strat, side=side, signal_bar=str(ts - BAR), atr_frac=atr)], {coin: px}, ts)


# ---------------- paper only ----------------
def test_live_is_hardcoded_false():
    assert C.LIVE is False
    src = open(os.path.join(SW, "lib", "micro_scalp", "core.py")).read()
    assert re.search(r"^LIVE = False\b", src, re.M)


def test_no_order_or_key_code():
    files = [os.path.join(SW, "lib", "micro_scalp", f) for f in os.listdir(os.path.join(SW, "lib", "micro_scalp")) if f.endswith(".py")]
    files.append(os.path.join(SW, "bin", "micro_scalp.py"))
    banned = ["hyperliquid.xyz/exchange", "sendTx", "sendtx", "create_order", "sign_", "private_key", "privateKey", "eth_account",
              "find-generic-password", "keychain", "API_SECRET", "os.environ.get(\"HL_", "/api/v1/sendTx"]
    for f in files:
        s = open(f).read()
        for w in banned:
            assert w not in s, f"{w} in {f}"


# ---------------- sizing ----------------
def test_kai_risk_tiers():
    assert C.kai_risk_pct(100) == pytest.approx(0.02)
    assert C.kai_risk_pct(150) == pytest.approx(0.0175)
    assert C.kai_risk_pct(200) == pytest.approx(0.015)
    assert C.kai_risk_pct(250) == pytest.approx(0.0125)
    assert C.kai_risk_pct(300) == pytest.approx(0.01) and C.kai_risk_pct(1000) == pytest.approx(0.01)   # floor 1%
    assert C.kai_risk_pct(80) == pytest.approx(0.02)


def test_kai_dollar_risk_ratchets_up_on_new_highs_and_pct_steps_down():
    b = C.new_book("k", "lighter", "owner"); last = C.risk_usd(b)[0]; pcts = []
    for cash in (110, 150, 180, 200, 250, 300, 320, 400):
        b["cash"] = cash; C.on_new_cash_peak(b); r, pct = C.risk_usd(b)
        assert r >= last - 1e-12, "dollar risk must never fall on a new high"
        last = r; pcts.append(pct)
    assert pcts == sorted(pcts, reverse=True) and pcts[0] < 0.02 and pcts[-1] >= 0.01 - 1e-12
    b["cash"] = 200; C.on_new_cash_peak(b)   # drawdown from the $400 peak: dollars scale down, % stays at the peak tier
    r, pct = C.risk_usd(b); assert r == pytest.approx(last * 200 / 400) and pct == pytest.approx(last / 400)


def test_fixed_book_stays_2pct():
    b = C.new_book("f", "lighter", "fixed2")
    for cash in (100, 160, 250, 90):
        b["cash"] = cash; C.on_new_cash_peak(b); assert C.risk_usd(b) == (pytest.approx(cash * 0.02), 0.02)


def test_position_size_from_atr_stop_and_3x_cap():
    e = eng(slip=0.0); enter(e, T0, atr=0.005)
    p = e.books["lighter_kai"]["positions"][0]
    assert p["notional"] == pytest.approx(2.0 / (2 * 0.005), rel=1e-3)          # $2 risk / 1% stop = $200
    assert p["stop_ref"] == pytest.approx(100_000 * (1 - 0.01)) and p["tp_ref"] == pytest.approx(100_000 * (1 + 0.015))
    e2 = eng(slip=0.0); enter(e2, T0, atr=0.0005)                               # $2 / 0.1% = $2000 -> capped at 3 x $100
    p2 = e2.books["lighter_kai"]["positions"][0]
    assert p2["notional"] <= 300 + 1e-6 and p2["lev_capped"]


# ---------------- fees ----------------
def test_fee_zero_vs_taker_same_trade():
    e = eng(slip=0.0); enter(e, T0, px=100_000.0)
    e.on_bar(T0, {"BTC": bar(100_500.0)}, {}, atr={})
    for i in range(1, 4): e.on_bar(T0 + i * BAR, {"BTC": bar(100_500.0)}, {}, atr={})   # timeout at 4 bars
    tl = [t for t in e.trades if t["book"] == "lighter_fixed2"][0]; th = [t for t in e.trades if t["book"] == "hyperliquid_fixed2"][0]
    assert tl["fees"] == 0.0 and th["fees"] > 0
    assert th["fees"] == pytest.approx(0.00045 * (th["notional"] + th["qty"] * th["exit_px"]), rel=1e-6)
    assert tl["pnl"] - th["pnl"] == pytest.approx(th["fees"], rel=1e-6)
    assert tl["net_bp"] - th["net_bp"] == pytest.approx(9.0, abs=0.1)          # 2 x 4.5bp round trip


# ---------------- minimum order ----------------
def test_min_order_blocks_and_is_recorded():
    books = {n: C.new_book(n, v, s) for n, v, s in C.BOOKS}
    for b in books.values(): b["cash"] = b["equity"] = 3.0; b["peak_cash"] = b["mtm_peak"] = 3.0; b["base_risk"] = 0.06
    e = eng(slip=0.0, books=books); enter(e, T0, atr=0.01)                      # $0.06 / 2% = $3 notional < $10 minimum
    assert all(not b["positions"] for b in e.books.values())
    assert all(b["unfilled"] == {"min_notional": 1} for b in e.books.values() if b["name"] not in ("lighter_crash", "lighter_crash_b2", "lighter_crash4h"))   # crash_fade only
    s = [x for x in e.skips if x["book"] == "lighter_kai"][0]
    assert s["reason"] == "min_notional" and s["min_quote"] == 10.0 and s["notional"] < 10


def test_min_base_amount_rounds_down_to_step():
    spec = {v: {"ETH": dict(min_quote=1.0, min_base=0.002, step=1e-4, key="ETH")} for v in ("lighter", "hyperliquid")}
    books = {n: C.new_book(n, v, s) for n, v, s in C.BOOKS}
    for b in books.values(): b["base_risk"] = 0.03
    e = C.Engine(spec, FEES, lambda *a: 0.0, books=books)
    e.execute([dict(coin="ETH", strategy="liq_fade", side=1, signal_bar="x", atr_frac=0.005)], {"ETH": 2400.0}, T0)   # $3 = 0.00125 ETH < 0.002
    assert all(b["unfilled"].get("min_notional") == 1 for n, b in e.books.items() if n.endswith("_kai"))   # $3 owner risk-sized
    assert all(b["positions"] for n, b in e.books.items() if n.endswith("_fixed2"))                    # $200 fixed 2% fills


# ---------------- stops and kill-switches ----------------
def test_atr_stop_always_set_and_hit_intrabar():
    e = eng(slip=0.0); enter(e, T0, px=100_000.0, atr=0.005)
    assert all(p["stop_ref"] < 100_000 for b in e.books.values() for p in b["positions"])
    e.on_bar(T0, {"BTC": bar(99_500.0, lo=98_900.0)}, {}, atr={})                # low below the 1% stop
    t = [t for t in e.trades if t["book"] == "lighter_fixed2"][0]
    assert t["exit_reason"] == "stop" and t["ref_exit"] == pytest.approx(99_000.0)
    assert t["R"] == pytest.approx(-1.0, abs=0.01)


def test_gap_through_stop_fills_at_open():
    e = eng(slip=0.0); enter(e, T0, px=100_000.0, atr=0.005)
    e.on_bar(T0, {"BTC": bar(98_000.0, lo=97_900.0, op=98_100.0)}, {}, atr={})
    assert e.trades[0]["ref_exit"] == pytest.approx(98_100.0)


def test_three_losses_stop_strategy_for_the_day():
    e = eng(slip=0.0)
    for i in range(3):
        ts = T0 + i * 2 * BAR; enter(e, ts, atr=0.001)
        e.on_bar(ts, {"BTC": bar(99_700.0, lo=99_000.0)}, {}, atr={})
    b = e.books["lighter_fixed2"]; assert b["strat_halt"]["liq_fade"] == "2026-10-01"
    enter(e, T0 + 8 * BAR, atr=0.001); assert b["unfilled"].get("halted_3_losses") == 1
    enter(e, T0 + 8 * BAR, atr=0.01, strat="oi_squeeze"); assert any(p["strategy"] == "oi_squeeze" for p in b["positions"])
    e.on_bar(pd.Timestamp("2026-10-02 00:00", tz="UTC"), {"BTC": bar(100_000.0)}, {}, atr={})   # next UTC day: resumes
    enter(e, pd.Timestamp("2026-10-02 00:15", tz="UTC"), atr=0.001)
    assert any(p["strategy"] == "liq_fade" for p in b["positions"])


def test_daily_loss_and_drawdown_kill_switch():
    lim = dict(daily_loss_limit_pct=2.0, max_drawdown_pct=5.0)
    e = eng(slip=0.0); b = e.books["lighter_fixed2"]
    e.on_bar(T0, {"BTC": bar(100_000.0)}, {}, atr={})
    b["cash"] = b["equity"] = 97.9; e.kill_check(lim)
    assert b["halt_day"] == "2026-10-01" and not b["halt_mdd"]
    enter(e, T0 + BAR); assert b["unfilled"].get("halted_daily_loss") == 1
    b["cash"] = 94.9; e.on_bar(T0 + 2 * BAR, {"BTC": bar(100_000.0)}, {}, atr={}); e.kill_check(lim)
    assert b["halt_mdd"] and "drawdown" in b["halt_mdd"]
    e.on_bar(pd.Timestamp("2026-10-02 00:00", tz="UTC"), {"BTC": bar(100_000.0)}, {}, atr={})
    assert b["halt_day"] is None and b["halt_mdd"]                                # day stop lifts, drawdown stop does not
    enter(e, pd.Timestamp("2026-10-02 00:15", tz="UTC")); assert b["unfilled"].get("halted_drawdown") == 1


def test_global_paused_flag_blocks_entries():
    e = eng(); e.execute([dict(coin="BTC", strategy="liq_fade", side=1, signal_bar="x", atr_frac=0.005)], {"BTC": 1e5}, T0, paused_global=True)
    assert all(b["unfilled"] == {"paused_global": 1} and not b["positions"] for b in e.books.values() if b["name"] not in ("lighter_crash", "lighter_crash_b2", "lighter_crash4h"))


# ---------------- gate ----------------
def test_gate_rule():
    b = C.new_book("g", "lighter", "owner")
    b.update(n=30, sum_bp=30 * 10.5, gross_win=13.0, gross_loss=10.0, max_dd_pct=4.9); assert C.gate(b)["passed"]
    b.update(n=29); assert not C.gate(b)["passed"]
    b.update(n=30, sum_bp=300.0); assert not C.gate(b)["passed"]                # exactly +10bp is not > 10bp
    b.update(sum_bp=400.0, gross_win=12.9); assert not C.gate(b)["passed"]
    b.update(gross_win=13.0, max_dd_pct=5.1); assert not C.gate(b)["passed"]


# ---------------- no look-ahead ----------------
def _synthetic(n=900, seed=1):
    rng = np.random.default_rng(seed); idx = pd.date_range("2026-08-01", periods=n, freq="15min", tz="UTC")
    c = 100 * np.exp(np.cumsum(rng.normal(0, 0.004, n))); c[600:604] *= np.array([0.97, 0.95, 0.94, 0.94])   # a cascade
    k = pd.DataFrame(dict(open=np.r_[c[0], c[:-1]], high=c * 1.002, low=c * 0.998, close=c), index=idx)
    oi = pd.Series(1e9 * np.exp(np.cumsum(rng.normal(0, 0.01, n))), index=idx + BAR)       # snapshot at each bar close
    oi.iloc[600:604] *= 0.95
    fz = pd.Series(rng.normal(0, 1.2, n // 4), index=pd.date_range("2026-08-01 01:00", periods=n // 4, freq="1h", tz="UTC"))
    return k, oi, fz


def test_signals_on_truncated_data_equal_full_data():
    k, oi, fz = _synthetic()
    full = G.compute(G.build_frame(k, oi, fz))
    assert (full.liq != 0).any() or (full.sqz != 0).any(), "synthetic data should produce at least one signal"
    for i in (520, 601, 602, 603, 700, 899):
        t = k.index[i]
        part = G.compute(G.build_frame(k.loc[:t], oi[oi.index <= t + BAR], fz[fz.index <= t + BAR]))
        for col in ("liq", "sqz", "atr", "oi", "fz"):
            a, b = full.loc[t, col], part.iloc[-1][col]
            assert (pd.isna(a) and pd.isna(b)) or a == pytest.approx(b), (i, col)


def test_future_points_never_leak_into_a_bar():
    idx = pd.date_range("2026-10-01", periods=4, freq="15min", tz="UTC")
    s = pd.Series([1.0, 2.0, 3.0], index=[idx[0] + BAR, idx[1] + BAR + pd.Timedelta("1s"), idx[3] + BAR])
    v = G.asof_close(s, idx)
    assert v.iloc[0] == 1.0 and v.iloc[1] == 1.0 and v.iloc[2] == 2.0 and v.iloc[3] == 3.0   # 1s after the close = next bar


def test_backtest_enters_at_next_bar_open_not_signal_close():
    import importlib.util
    spec = importlib.util.spec_from_file_location("ms", os.path.join(SW, "bin", "micro_scalp.py")); ms = importlib.util.module_from_spec(spec); spec.loader.exec_module(ms)
    k, oi, fz = _synthetic()
    k["open"] = k.close.shift(1) * 1.001; k.iloc[0, 0] = k.close.iloc[0]          # next open differs from the signal close
    frames = ms.frames_from({"BTC": k}, {"BTC": oi}, {"BTC": fz})
    sig_bars = frames["BTC"].index[(frames["BTC"].liq != 0) | (frames["BTC"].sqz != 0)]
    assert len(sig_bars)
    e = C.Engine(SPEC, FEES, lambda *a: 0.0); pending = []
    for ts in frames["BTC"].index:
        if pending: e.execute(pending, {"BTC": float(frames["BTC"].loc[ts, "open"])}, ts)
        bars, sigs, atr = ms.bar_inputs(frames, ts); pending = e.on_bar(ts, bars, sigs, None, atr)
    opened = [t for t in e.trades if t["book"] == "lighter_fixed2"] + e.books["lighter_fixed2"]["positions"]
    assert opened
    for t in opened:
        sig = pd.Timestamp(t["signal_bar"]); ent = pd.Timestamp(t["entry_at"])
        assert ent == sig + BAR and t["ref_entry"] == pytest.approx(float(frames["BTC"].loc[ent, "open"]))


# ---------------- same-direction limit ----------------
def test_same_side_limit_one_per_direction():
    e = C.Engine(SPEC, FEES, lambda *a: 0.0, max_same_side=1)
    e.execute([dict(coin="ETH", strategy="oi_squeeze", side=1, signal_bar="x", atr_frac=0.01),
               dict(coin="BTC", strategy="liq_fade", side=1, signal_bar="x", atr_frac=0.01),
               dict(coin="ETH", strategy="liq_fade", side=-1, signal_bar="x", atr_frac=0.01)], {"BTC": 1e5, "ETH": 2400.0}, T0)
    b = e.books["lighter_kai"]
    assert sorted((p["coin"], p["strategy"], p["side"]) for p in b["positions"]) == [("BTC", "liq_fade", 1), ("ETH", "liq_fade", -1)]
    assert b["unfilled"] == {"same_side_limit": 1}                               # the oi_squeeze long lost to the liq_fade long
    e.on_bar(T0, {"BTC": bar(100_000.0, lo=98_000.0), "ETH": bar(2400.0)}, {}, atr={})   # BTC long stopped out
    e.execute([dict(coin="ETH", strategy="oi_squeeze", side=1, signal_bar="y", atr_frac=0.01)], {"ETH": 2400.0}, T0 + BAR)
    assert any(p["strategy"] == "oi_squeeze" and p["side"] == 1 for p in b["positions"])   # long slot free again


def test_same_side_limit_off_by_default():
    e = eng(slip=0.0)
    e.execute([dict(coin=c, strategy="liq_fade", side=1, signal_bar="x", atr_frac=0.01) for c in ("BTC", "ETH")], {"BTC": 1e5, "ETH": 2400.0}, T0)
    assert len(e.books["lighter_kai"]["positions"]) == 2


def test_live_loop_uses_same_side_limit_1():
    import importlib.util
    spec = importlib.util.spec_from_file_location("ms", os.path.join(SW, "bin", "micro_scalp.py")); ms = importlib.util.module_from_spec(spec); spec.loader.exec_module(ms)
    assert ms.LIVE_MAX_SAME_SIDE == 1
    assert "max_same_side=LIVE_MAX_SAME_SIDE" in open(os.path.join(SW, "bin", "micro_scalp.py")).read()


# ---------------- watch list ----------------
def test_watch_columns_do_not_change_signals():
    k, oi, fz = _synthetic()
    f = G.compute(G.build_frame(k, oi, fz))
    liq = np.where((f.z1h < -4) & (f.doi1h < -0.02), 1, np.where((f.z1h > 4) & (f.doi1h < -0.02), -1, 0))
    assert (liq == f.liq.values).all()


def test_watch_row_progress_and_conditions():
    row = pd.Series(dict(close=100.0, atr=0.5, z1h=-3.0, doi1h=-0.03, doi4h=0.015, fz=-1.5, ret4h=0.01, liq=0, sqz=0))
    w = G.watch_row(row)
    assert w["liq_fade"]["side"] == 1 and w["liq_fade"]["met"] == 1 and w["liq_fade"]["progress"] == pytest.approx(0.75)
    assert w["oi_squeeze"]["side"] == 1 and w["oi_squeeze"]["met"] == 2 and w["oi_squeeze"]["progress"] == pytest.approx(0.5)
    w2 = G.watch_row(pd.Series(dict(close=100.0, atr=None, z1h=None, doi1h=None, doi4h=None, fz=None, ret4h=None, liq=0, sqz=0)))
    assert w2["liq_fade"]["progress"] == 0 and w2["z1h"] is None


# ---------------- high-risk paper book ----------------
def test_aggressive_book_sizes_4pct_caps_5x_and_has_its_own_stops():
    e = eng(slip=0.0); enter(e, T0, atr=0.005)
    a, f = e.books["lighter_aggr4"]["positions"][0], e.books["lighter_fixed2"]["positions"][0]
    assert a["notional"] == pytest.approx(2 * f["notional"], rel=1e-3)          # 4% vs 2% risk
    e2 = eng(slip=0.0); enter(e2, T0, atr=0.0005)
    assert e2.books["lighter_aggr4"]["positions"][0]["notional"] <= 500 + 1e-6   # 5x cap
    b = e.books["lighter_aggr4"]; b["equity"] = 90.0
    e.kill_check(dict(daily_loss_limit_pct=2.0, max_drawdown_pct=5.0))
    assert not b["halt_mdd"] and not b["halt_day"] and e.books["lighter_fixed2"]["halt_mdd"] is None
    b["equity"] = 74.0; e.kill_check(dict(daily_loss_limit_pct=2.0, max_drawdown_pct=5.0)); assert b["halt_mdd"]


def test_new_book_is_added_to_an_existing_state():
    old = {n: C.new_book(n, v, s) for n, v, s in C.BOOKS if n != "lighter_aggr4"}
    old["lighter_kai"]["cash"] = 101.0
    e = C.Engine(SPEC, FEES, lambda *a: 0.0, books=old)
    assert e.books["lighter_kai"]["cash"] == 101.0 and e.books["lighter_aggr4"]["cash"] == 100.0


def test_crash_book_takes_only_crash_fade_fifth_of_equity_no_stop_out_at_4_bars():
    # owner 2026-11-02 "기회 찾으면 자동거래": lighter_crash trades crash_fade alone, 0.2 x equity, up to 6 at once, time exit
    e = eng(slip=0.0)
    enter(e, T0, coin="BTC", strat="crash_fade"); enter(e, T0, coin="ETH", px=2000.0, strat="crash_fade")
    held = {n: [p["coin"] for p in b["positions"]] for n, b in e.books.items() if b["positions"]}
    assert held == {"lighter_crash": ["BTC", "ETH"]}                           # other books ignore it, no skip rows either
    assert not any(s["strategy"] == "crash_fade" for s in e.skips)
    b = e.books["lighter_crash"]; p = b["positions"][0]
    assert abs(p["notional"] - 20.0) < 1.0 and p["stop_ref"] == 0.0           # $100 book: ~$20 a trade, no stop
    enter(e, T0, coin="BTC")                                                    # liq_fade is not this book's
    assert [x["coin"] for x in b["positions"]] == ["BTC", "ETH"]
    for i in range(1, 5):
        e.on_bar(T0 + i * BAR, {"BTC": bar(80_000.0, lo=70_000.0), "ETH": bar(2100.0)}, {})   # a -30 % wick: no stop fires
    assert not b["positions"] and [t["exit_reason"] for t in e.trades if t["book"] == "lighter_crash"] == ["timeout_4bars", "timeout_4bars"]
