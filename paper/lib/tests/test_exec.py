"""exec layer: PAPER guard, intent grid, IOC shadow fill, ledger positions, follower planning and netting."""
import importlib.util, os, re, sys
import pytest
HERE = os.path.dirname(os.path.abspath(__file__)); SW = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, os.path.join(SW, "lib"))
from exec import intent as I, adapters as A, ledger as L, venues as VN, track as T   # noqa: E402

spec = importlib.util.spec_from_file_location("shadowbin", os.path.join(SW, "bin", "shadow.py")); SH = importlib.util.module_from_spec(spec); spec.loader.exec_module(SH)
SP = dict(key="BTC", tick=0.1, step=1e-5, min_base=0.00007, min_quote=10.0, taker=0.0)


def test_paper_only_everywhere():
    files = [os.path.join(SW, "lib", "exec", f) for f in os.listdir(os.path.join(SW, "lib", "exec")) if f.endswith(".py")] + [os.path.join(SW, "bin", "shadow.py")]
    for f in files:
        s = open(f).read()
        if not f.endswith("__init__.py"): assert re.search(r"^LIVE = False\b", s, re.M), f
        for w in ("hyperliquid.xyz/exchange", "sendTx", "sendtx", "create_order", "sign_", "private_key", "privateKey", "eth_account",
                  "find-generic-password", "API_SECRET", "eth_sendRawTransaction", "/api/v5/trade", "fapi/v1/order", "/v5/order"):
            assert w not in s, f"{w} in {f}"


def test_every_venue_has_kind_and_route():
    for v, d in VN.VENUES.items():
        assert d["kind"] in ("perp_dex", "perp_cex", "cex_spot", "dex_spot", "yield", "tradfi"), v
        assert d["live"] in ("swan", "exec_bridge", "toss", "none") and d["track"] in ("public", "key", "none")


def test_intent_market_gets_protective_limit_on_grid():
    it = I.normalize(I.make("A", "s", "lighter", "BTC", 1, 0.0012345, key="BTC", ref_mid=100_000.0, max_slip_bp=10), SP)
    n = it["normalized"]
    assert n["qty"] == pytest.approx(0.00123) and n["px"] == pytest.approx(100_100.0) and n["reject"] == []
    small = I.normalize(I.make("A", "s", "lighter", "BTC", -1, 0.00008, ref_mid=100_000.0), SP)
    assert small["normalized"]["reject"] == ["below_min_quote"]
    ro = I.normalize(I.make("A", "s", "lighter", "BTC", -1, 0.00008, ref_mid=100_000.0, reduce_only=True), SP)
    assert ro["normalized"]["reject"] == []                 # closing what is left is allowed under min value


def test_ioc_fill_respects_limit():
    asks = [(100.0, 1.0), (100.5, 1.0), (102.0, 5.0)]
    q, vwap, used = A.ioc_fill(asks, 3.0, 1, 101.0)
    assert q == pytest.approx(2.0) and vwap == pytest.approx(100.25) and used == 2


def test_ledger_open_add_reduce_flip():
    f = lambda side, q, px: dict(status="filled", wallet="A", venue="lighter", symbol="BTC", side=side, qty=q, vwap=px, fee_usd=0.1, mode="shadow")
    p = L.positions([f(1, 1, 100), f(1, 1, 110)])[("A", "lighter", "BTC")]
    assert p["qty"] == 2 and p["avg"] == pytest.approx(105)
    p = L.positions([f(1, 2, 100), f(-1, 1, 110)])[("A", "lighter", "BTC")]
    assert p["qty"] == 1 and p["realized"] == pytest.approx(10) and p["avg"] == pytest.approx(100)
    p = L.positions([f(1, 1, 100), f(-1, 3, 90)])[("A", "lighter", "BTC")]
    assert p["qty"] == -2 and p["realized"] == pytest.approx(-10) and p["avg"] == pytest.approx(90)
    v = L.wallet_view(L.positions([f(1, 1, 100)]), {("lighter", "BTC"): 104})["A"]
    assert v["unreal"] == pytest.approx(4) and v["net"] == pytest.approx(3.9)


def test_targets_zoo_pair_and_netting():
    zoo = {"strategies": {"s1": {"pos": {"BTC": 1.0, "ETH": 0.0}}, "s2": {"pos": {"BTC": -1.0, "ETH": 1.0}}, "pr": {"pos": {"PAIR": -1.0}}}}
    a = SH.member_targets("s1", "zoo", "lighter", 100, 2.0, zoo, {}); b = SH.member_targets("s2", "zoo", "lighter", 100, 2.0, zoo, {})
    assert a[("lighter", "BTC")] == ("usd", 100.0) and b[("lighter", "BTC")] == ("usd", -100.0)    # 2x lev, 2 coins: nets to 0
    pr = SH.member_targets("pr", "zoo", "lighter", 100, 1.0, zoo, {})
    assert pr[("lighter", "ETH")] == ("usd", -50.0) and pr[("lighter", "BTC")] == ("usd", 50.0)       # audit F03: model is 0.5 x (ETH - BTC)


def test_hedge_legs_equal_on_coarser_lot():
    eng = {"hedge_volume": {"books": {"x3": dict(equity=100.0, pos=dict(coin="ETH", dir=-1, qty=0.0623, mid_in=2400.0))}}}
    specs = {"extended": {"ETH": dict(step=0.001)}, "lighter": {"ETH": dict(step=0.0001)}}
    t = SH.member_targets("hedge_volume:x3", "engine", "lighter", 200.0, 1.0, {}, eng, specs)
    assert t[("extended", "ETH")] == ("qty", pytest.approx(-0.124)) and t[("lighter", "ETH")] == ("qty", pytest.approx(0.124))


def test_plan_band_close_and_reduce_only():
    specs = {"lighter": {"BTC": SP}}; mids = {("lighter", "BTC"): 100_000.0}; acc = dict(rebalance_min_frac=0.2)
    its, _ = SH.plan("A", acc, {("lighter", "BTC"): {"usd": 200.0}}, {}, specs, mids)
    assert len(its) == 1 and its[0]["side"] == 1 and its[0]["normalized"]["qty"] == pytest.approx(0.002)
    held = {("A", "lighter", "BTC"): dict(qty=0.002, avg=100_000.0)}
    its, _ = SH.plan("A", acc, {("lighter", "BTC"): {"usd": 210.0}}, held, specs, mids)
    assert its == []                                         # 5% drift is inside the 20% band: no fee spent
    its, _ = SH.plan("A", acc, {}, held, specs, mids)
    assert len(its) == 1 and its[0]["side"] == -1 and its[0]["reduce_only"] and its[0]["normalized"]["qty"] == pytest.approx(0.002)


def test_smart_wallet_filter(monkeypatch):
    rows = [dict(ethAddress="0xa", accountValue="1000000", windowPerformances=[["week", {"pnl": "10", "roi": "0.01", "vlm": "1"}], ["month", {"pnl": "100000", "roi": "0.1", "vlm": "5000000"}], ["allTime", {"pnl": "1", "roi": "0", "vlm": "0"}]]),
            dict(ethAddress="0xmm", accountValue="1000000", windowPerformances=[["week", {"pnl": "10", "roi": "0.01", "vlm": "1"}], ["month", {"pnl": "900000", "roi": "0.9", "vlm": "900000000"}], ["allTime", {"pnl": "1", "roi": "0", "vlm": "0"}]]),
            dict(ethAddress="0xloss", accountValue="1000000", windowPerformances=[["week", {"pnl": "-10", "roi": "0", "vlm": "1"}], ["month", {"pnl": "100000", "roi": "0.1", "vlm": "1"}], ["allTime", {"pnl": "1", "roi": "0", "vlm": "0"}]])]
    class R:
        def json(self): return {"leaderboardRows": rows}
    monkeypatch.setattr(T.S, "get", lambda *a, **k: R())
    assert [w["address"] for w in T.smart_wallets()] == ["0xa"]   # market maker (turnover 900x) and losing week dropped


def test_cap_targets_net_per_coin_and_gross():
    mids = {("lighter", "BTC"): 100.0, ("extended", "BTC"): 100.0, ("lighter", "ETH"): 10.0}
    t, why = SH.cap_targets({("lighter", "BTC"): {"usd": 1500.0}}, mids, 1000.0, 1.0, 3.0)
    assert t[("lighter", "BTC")]["usd"] == pytest.approx(1000.0) and why
    hedge = {("extended", "BTC"): {"qty": -10.0}, ("lighter", "BTC"): {"qty": 10.0, "usd": 1500.0}}     # equal legs + directional
    t, _ = SH.cap_targets(hedge, mids, 1000.0, 1.0, 10.0)
    assert t[("extended", "BTC")]["qty"] == -10.0 and t[("lighter", "BTC")]["qty"] == 10.0 and t[("lighter", "BTC")]["usd"] == pytest.approx(1000.0)
    t, why = SH.cap_targets({("lighter", "BTC"): {"usd": 900.0}, ("lighter", "ETH"): {"usd": -900.0}}, mids, 500.0, 2.0, 3.0)
    assert sum(abs(v["usd"]) for v in t.values()) == pytest.approx(1500.0) and any("총노출" in w for w in why)


def test_stale_sources_blocks(monkeypatch, tmp_path):
    monkeypatch.setattr(SH, "SW", str(tmp_path))
    assert any(x.startswith("zoo") for x in SH.stale_sources())          # missing files count as stale
