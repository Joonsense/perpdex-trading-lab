import os, sys
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..")); sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "money", "compound_all"))
from swanperp import venues as V, rank as R, ext as X
from swanperp.fees import TAKER
import run as CA
H = 8760
def rec(v, s, apr, oi=5e6, vol=5e6, iv=1): return dict(symbol=s, venue=v, hourly=apr / 100 / H, interval_h=iv, mark=1.0, oi_usd=oi, vol_usd=vol, book_key=s)
def test_all_venues_have_fees_and_category():
    assert len(V.MARKETS_ALL) == 16 and set(V.MARKETS_ALL) <= set(TAKER) and not (set(V.MARKETS_ALL) & {"grvt", "aster"})  # GRVT·Aster on hold (owner 2026-10-20)
    assert V.category("binance", "okx") == "CEX-CEX" and V.category("hyperliquid", "bybit") == "DEX-CEX" and V.category("aster", "grvt") == "DEX-DEX"
def test_unknown_oi_uses_volume_filter():
    ps = R.gross_pairs([rec("binance", "X", 0, oi=-1, vol=6e6), rec("okx", "X", 50)], {})
    assert ps and ps[0]["short"]["venue"] == "okx"
    assert not R.gross_pairs([rec("binance", "X", 0, oi=-1, vol=1e6), rec("okx", "X", 50)], {})
def test_finalize_tags_category():
    p = R.gross_pairs([rec("hyperliquid", "X", 0), rec("bybit", "X", 50, iv=8)], {})[0]
    r = R.finalize(p, 0.01, 0.01); assert r["category"] == "DEX-CEX" and "different settlement intervals" in r["flags"]
def test_ext_parser_binlike(monkeypatch):
    def fake(url, **kw):
        if url.endswith("premiumIndex"): return [{"symbol": "ABCUSDT", "lastFundingRate": "0.0004", "markPrice": "2"}]
        if url.endswith("fundingInfo"): return [{"symbol": "ABCUSDT", "fundingIntervalHours": 4}]
        return [{"symbol": "ABCUSDT", "quoteVolume": "1e7"}]
    monkeypatch.setattr(X, "_get", fake)
    r = X.binance()[0]; assert r["symbol"] == "ABC" and r["interval_h"] == 4 and abs(r["hourly"] - 0.0001) < 1e-12 and r["oi_usd"] == -1
def test_alt_cap_and_book_step():
    assert CA.notional(10_000, "BTC") == 10_000 and CA.notional(10_000, "XPL") == 1_500
    b = dict(C=10_000.0, F=0.0, pos=None, n_settle=0, n_enter=0, n_exit=0, n_rot=0); ev = []
    row = dict(symbol="BTC", long_venue="okx", short_venue="bybit", gross_apr=50.0, cost_rt_pct=0.2, category="CEX-CEX", long_interval_h=8, short_interval_h=8, net_apr=40, p_ok=True, p_min_net=20.0, p_net7=25.0, p_net30=20.0)
    CA.step(b, "CEX-CEX", [row], {}, 0, 0, ev); assert b["pos"] and ev[0][2] == "enter"
    rates = {("okx", "BTC"): 0.0, ("bybit", "BTC"): -0.001}  # spread flipped hard -> exit
    CA.step(b, "CEX-CEX", [], rates, 3600, 1, ev); assert b["pos"] is None and ev[-1][2].startswith("exit")

from swanperp import history as HI
def test_avg_apr_coverage_and_value():
    now = 1_000 * 86400_000; pts = [(now - h * 3600_000, 1e-5) for h in range(0, 24 * 30)]
    a, c = HI.avg_apr(pts, 7, now_ms=now); assert abs(a - 8.76) < 0.1 and c == 7
    a, c = HI.avg_apr(pts[: 24 * 3], 7, now_ms=now); assert a is None  # <7d history -> excluded
def test_persist_rule_rejects_spike(tmp_path):
    now = int(__import__("time").time() * 1000)
    class FH:
        def get(self, rec):
            r = 0.0 if rec["venue"] == "okx" else (-1e-5 if rec["symbol"] == "SPK" else 2e-5)
            return [(now - h * 3600_000, r) for h in range(24 * 30)], "api"
    for sym, ok in (("SPK", False), ("GOOD", True)):
        p = R.gross_pairs([rec("okx", sym, 0), rec("bybit", sym, 400)], {})[0]
        x = CA.persist(p, FH(), 0.2); assert x["ok"] is ok, x
def test_rule_exit_when_history_fails():
    b = dict(C=10_000.0, F=0.0, pos=None, n_settle=0, n_enter=0, n_exit=0, n_rot=0); ev = []
    row = dict(symbol="ERA", long_venue="gate", short_venue="bitget", gross_apr=400.0, cost_rt_pct=1.0, category="CEX-CEX", long_interval_h=4, short_interval_h=1, net_apr=350, p_ok=True, p_min_net=5.0, p_net7=5.0, p_net30=6.0)
    CA.step(b, "CEX-CEX", [row], {}, 0, 0, ev)
    bad = dict(row, p_ok=False, p_why="7d net -3.6% / 30d net -57%")
    CA.step(b, "CEX-CEX", [bad], {("gate", "ERA"): 0.0, ("bitget", "ERA"): 1e-4}, 3600, 1, ev)
    assert b["pos"] is None and ev[-1][2] == "exit_rule" and "30d" in ev[-1][4]
def test_points_bonus_only_live_venues():
    from swanperp import points as PT
    st = {}; PT.add(st, "hyperliquid", vol=100); PT.add(st, "pacifica", vol=100, oih=50); PT.add(st, "pacifica", oih=50)
    assert "hyperliquid" not in st and st["pacifica"] == dict(volume_usd=100.0, oi_usd_h=100.0)
def test_held_pair_survives_an_hour_of_flipped_spread():
    # 2026-11-01: 19 of 26 compound_all exits were 'not measurable' because gross_pairs re-oriented or dropped the held pair
    recs = [rec("okx", "X", 30), rec("bybit", "X", 0)]          # spread flipped: okx (long leg) now pays more than bybit
    assert not any(p["long"]["venue"] == "okx" for p in R.gross_pairs(recs, {}))
    hp = R.held_pairs(recs, {"X|okx|bybit"}, set())
    assert len(hp) == 1 and hp[0]["long"]["venue"] == "okx" and hp[0]["short"]["venue"] == "bybit" and hp[0]["gross_apr"] < 0
    assert R.held_pairs(recs, {"X|okx|bybit"}, {"X|okx|bybit"}) == [] and R.held_pairs(recs, {"X|okx|gate"}, set()) == []
def test_unmeasured_hold_then_exit_and_hold_ok_ignores_current_spread():
    b = dict(C=10_000.0, F=0.0, pos=None, n_settle=0, n_enter=0, n_exit=0, n_rot=0); ev = []
    row = dict(symbol="BTC", long_venue="okx", short_venue="bybit", gross_apr=50.0, cost_rt_pct=0.2, category="CEX-CEX", long_interval_h=8, short_interval_h=8, net_apr=40, p_ok=True, p_hold_ok=True, p_min_net=20.0, p_net7=25.0, p_net30=20.0)
    CA.step(b, "CEX-CEX", [row], {}, 0, 0, ev)
    rates = {("okx", "BTC"): 0.0, ("bybit", "BTC"): 1e-5}
    for h in range(1, CA.P["unmeasured_h"] + 1):
        CA.step(b, "CEX-CEX", [], rates, 3600 * h, 1, ev); assert b["pos"] and b["pos"]["unmeasured"] == h
    CA.step(b, "CEX-CEX", [dict(row, p_ok=False)], rates, 3600 * 9, 1, ev)    # measured again; current spread off the entry bar
    assert b["pos"] and b["pos"]["unmeasured"] == 0 and b["n_exit"] == 0
    for h in range(10, 10 + CA.P["unmeasured_h"] + 1): CA.step(b, "CEX-CEX", [], rates, 3600 * h, 1, ev)
    assert b["pos"] is None and ev[-1][2] == "exit_rule" and "not measurable 7h" in ev[-1][4]
def test_compound_all_venue_outage_holds_then_exits():
    b = dict(C=10_000.0, F=0.0, pos=None, n_settle=0, n_enter=0, n_exit=0, n_rot=0); ev = []
    row = dict(symbol="BTC", long_venue="okx", short_venue="bybit", gross_apr=50.0, cost_rt_pct=0.2, category="CEX-CEX", long_interval_h=8, short_interval_h=8, net_apr=40, p_ok=True, p_hold_ok=True, p_min_net=20.0, p_net7=25.0, p_net30=20.0)
    CA.step(b, "CEX-CEX", [row], {}, 0, 0, ev)
    for h in range(1, CA.P["missing_h"] + 1): CA.step(b, "CEX-CEX", [row], {("okx", "BTC"): 0.0}, 3600 * h, 1, ev); assert b["pos"] and b["n_settle"] == 0
    CA.step(b, "CEX-CEX", [], {}, 3600 * 4, 1, ev); assert b["pos"] is None and ev[-1][2] == "exit_missing" and ev[-1][4] == "4h"
