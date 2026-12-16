"""Live layer (PAPER ONLY): WebSocket message parsing, staleness, returns and order flow, live price in signals, tick plan
tracking. Fixed messages and clocks only: no network."""
import json, os, re, sys
import pandas as pd, pytest
HERE = os.path.dirname(os.path.abspath(__file__)); SW = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, os.path.join(SW, "lib"))
from live import feed as F           # noqa: E402
from learn import plan as PL         # noqa: E402

T0 = 1_800_000_000.0
CFG = json.load(open(os.path.join(SW, "config", "scoring.json")))
OKX = {k: dict(original=dict(oos=dict(n=40, win=0.6, avg_win_bp=50.0, avg_loss_bp=40.0))) for k in ("a", "b", "c", "cand")}   # own exit: loss <= win


def hl_mids(**m): return json.dumps(dict(channel="allMids", data=dict(mids={k: str(v) for k, v in m.items()})))
def hl_trades(coin, *ts): return json.dumps(dict(channel="trades", data=[dict(coin=coin, side=s, px=str(px), sz=str(sz), time=int(t * 1000)) for s, px, sz, t in ts]))


def test_parse_and_snapshot():
    b = F.Book(["BTC", "ETH"])
    b.on_hl(hl_mids(BTC=100.0, ETH=10.0, **{"@1": 5.0}), T0)
    b.on_hl(hl_trades("BTC", ("B", 100.0, 3.0, T0 - 10), ("A", 100.0, 1.0, T0 - 5), ("B", 100.0, 1.0, T0 - 200)), T0)
    b.on_lighter(json.dumps({"channel": "market_stats:all", "market_stats": {"1": dict(symbol="BTC", mid_price="100.05", best_bid_price="100.04",
                 best_ask_price="100.06", mark_price="100.05", index_price="100.0", open_interest="5000000")}}), T0)
    b.on_spot(json.dumps(dict(stream="btcusdt@bookTicker", data=dict(s="BTCUSDT", b="99.9", a="100.1"))), T0)
    x = b.snapshot(T0)["BTC"]
    assert x["hl_mid"] == 100.0 and x["lighter_mid"] == 100.05 and x["spot_mid"] == 100.0 and set(x["stale"]) == {"binance", "bybit", "okx"}
    assert x["lighter_hl_bp"] == pytest.approx(5.0) and x["spot_premium_bp"] == pytest.approx(0.0) and x["lighter_spread_bp"] == pytest.approx(2.0, abs=0.01)
    assert x["ofi_1m"] == pytest.approx((300 - 100) / 400) and x["trades_1m"] == 2 and x["trades_5m"] == 3 and x["flow_usd_5m"] == pytest.approx(300.0)
    assert x["price"] == 100.0 and x["price_source"] == "hyperliquid"                  # HL is the base price (owner 2026-10-21)
    assert "@1" not in b.hl and b.snapshot(T0)["ETH"]["lighter_mid"] is None and set(b.snapshot(T0)["ETH"]["stale"]) == {"lighter", "spot", "binance", "bybit", "okx"}


def test_stale_values_are_null_never_carried():
    b = F.Book(["BTC"]); b.on_hl(hl_mids(BTC=100.0), T0)
    b.on_lighter(json.dumps({"channel": "market_stats:all", "market_stats": {"1": dict(symbol="BTC", mid_price="100.1")}}), T0 - 30)
    x = b.snapshot(T0)
    assert x["BTC"]["lighter_mid"] is None and "lighter" in x["BTC"]["stale"] and x["BTC"]["price"] == 100.0 and x["BTC"]["price_source"] == "hyperliquid"
    later = b.snapshot(T0 + 20)["BTC"]
    assert later["price"] is None and later["hl_mid"] is None and later["price_source"] is None
    h = b.health(T0 + 20); assert not h["hyperliquid"]["ok"] and h["spot"]["last"] is None and not h["spot"]["ok"]


def test_returns_need_history():
    b = F.Book(["BTC"])
    for i in range(0, 400):
        b.on_hl(hl_mids(BTC=100.0 + i * 0.01), T0 + i); b.sample(T0 + i)
    x = b.snapshot(T0 + 399)["BTC"]
    assert x["ret_1m"] == pytest.approx(103.99 / 103.39 - 1, rel=1e-6) and x["ret_5m"] == pytest.approx(103.99 / 100.99 - 1, rel=1e-6)
    assert x["ret_15m"] is None                                                  # less than 15 minutes of samples: not guessed


def test_trades_older_than_window_dropped():
    b = F.Book(["BTC"]); b.on_hl(hl_trades("BTC", ("B", 1.0, 1.0, T0 - 2000), ("A", 1.0, 2.0, T0 - 1)), T0)
    b.sample(T0); assert len(b.flow["BTC"]) == 1 and b.snapshot(T0)["BTC"]["ofi_5m"] == -1.0


# ---------------- live price in signals ----------------
def _sig(live):
    coin = dict(regime="range", status="ok", data_quality="ok", features=dict(close=100.0, atr_pct=0.01), live=live)
    sc = [dict(strategy_id="a", status="candidate", confidence=0.8, strategy_version="v", tf="15m", expected_edge_bps=30.0, estimated_cost_bps=2.0)]
    T = pd.Timestamp(T0, unit="s", tz="UTC")
    return PL.signals(T, {"a": dict(pos={"BTC": 1.0})}, sc, {"BTC": coin}, {("a", "BTC"): (str(T), 1)}, dict(capital_usd=1000, leverage=1.0),
                      {"BTC": dict(min_quote=10)}, CFG, dict(regime="range", status="ok"), OKX)[0]


def test_signal_uses_live_price_and_flags_flow():
    g = _sig(dict(price=110.0, price_source="lighter", ofi_5m=-0.6, trades_5m=50, lighter_hl_bp=12.0))
    assert g["decision"] == "plan" and g["entry_zone"]["min"] == pytest.approx(110 * (1 - 0.25 * 0.01)) and g["price_source"] == "lighter"
    assert any("주문흐름 반대" in f for f in g["risk_flags"]) and any("Lighter−HL" in f for f in g["risk_flags"]) and g["live"]["price"] == 110.0


def test_stale_live_price_only_monitors():
    g = _sig(dict(price=None, stale=["hyperliquid", "lighter", "spot"]))
    assert g["decision"] == "monitor" and not g["gates"]["market_data"] and g["plan_result"] == "no_plan"
    assert any("실시간 가격 끊김" in r for r in g["reject_reasons"]) and PL.plan_for(g, 1000, CFG, pd.Timestamp(T0, unit="s", tz="UTC")) is None


# ---------------- tick plan tracking ----------------
T = pd.Timestamp("2026-10-21 02:00", tz="UTC")


def _plan():
    sig = dict(signal_id="s1", symbol="BTC", venue="lighter", side="long", entry_zone=dict(min=99.75, max=100.25), invalidation_price=98.0,
               max_notional_usd=5000, signal_expires_at=str(T + pd.Timedelta("1h")), _px=100.0, _atr=0.01)
    return PL.make_plan(sig, 1000, CFG, T)


def at(s): return T + pd.Timedelta(seconds=s)


def test_tick_fill_take_profit_and_gap_stop():
    p = _plan(); PL.step_tick(p, at(1), 100.6); assert p["state"] == "pending"
    PL.step_tick(p, at(2), 100.2)
    assert p["state"] == "open" and p["entry"] == 100.2 and p["time_stop"]["at"] == str(at(2) + pd.Timedelta(minutes=240))
    for i, px in enumerate((100.1, 99.9, 100.0, 99.95)): PL.step_tick(p, at(3 + i), px)
    assert [l["to"] for l in p["log"]] == ["pending", "open"]                         # ticks mark, they do not flip open/losing
    assert p["mark"] == 99.95 and p["unrealized_r"] < 0
    PL.step_tick(p, at(10), 102.3)                                                    # through TP1 (102.0)
    assert p["state"] == "breakeven" and p["stop"] == 100.2
    PL.step_tick(p, at(11), 99.0)                                                     # gap below the break-even stop: out at 99.0
    assert p["state"] == "fully_exited" and p["log"][-1]["price"] == 99.0
    assert p["realized_r"] == pytest.approx(0.33 * (102.0 - 100.2) / 2.2 + 0.67 * (99.0 - 100.2) / 2.2, abs=1e-3)   # R = fill 100.2 - stop 98


def test_tick_time_stop_by_clock_not_by_ticks():
    p = _plan(); PL.step_tick(p, at(0), 100.0)
    for s in range(1, 600): PL.step_tick(p, at(s), 100.1)
    assert p["state"] == "open" and p["bars"] == 0
    PL.step_tick(p, at(4 * 3600 + 1), 100.1); assert p["state"] == "time_exit"


def test_tick_emergency():
    p = _plan(); PL.step_tick(p, at(0), 100.0); PL.step_tick(p, at(5), 100.0, "실시간 가격 120초 넘게 끊김")
    assert p["state"] == "emergency_exit"


# ---------------- safety and ownership ----------------
def test_live_is_read_only_and_not_read_by_trading_code():
    for f in ("lib/live/feed.py", "bin/live.py", "lib/learn/xvenue.py", "lib/learn/ledger.py", "lib/learn/entry.py", "lib/learn/bridge.py", "lib/learn/notify.py", "lib/learn/holdx.py"):
        s = open(os.path.join(SW, f)).read(); assert re.search(r"^LIVE = False\b", s, re.M), f
        for w in ("hyperliquid.xyz/exchange", "sendTx", "create_order", "private_key", "API_SECRET", "sign_", "/api/v1/sendTx", "order_book_orders"):
            assert w not in s, (w, f)
    for f in ("bin/shadow.py", "lib/micro_scalp/core.py", "lib/hedge_volume/core.py", "bin/zoo.py", "lib/zoo/live.py", "bin/micro_scalp.py", "bin/quant.py", "bin/hedge_volume.py"):
        s = open(os.path.join(SW, f)).read()
        for w in ("state/live", "live.feed", "from live", "plans.json", "judge.json", "ledger.json", "entry_filters.json", "xvenue", "perp_requests", "state/bridge"): assert w not in s, (w, f)


def test_one_writer_for_judge():
    s = open(os.path.join(SW, "bin/learn.py")).read()
    assert '("judge", lambda: judge(st), True)' not in s and "owns judge.json / plans.json" in s


# ---------------- other venues next to the HL base price ----------------
def _all_venues(b, hl=100.0, lt=100.02, bn=(99.99, 100.01), by=(100.0, 100.02), ok=(99.98, 100.0)):
    b.ctval["BTC"] = 0.01
    b.on_hl(hl_mids(BTC=hl), T0)
    b.on_hl(json.dumps(dict(channel="activeAssetCtx", data=dict(coin="BTC", ctx=dict(funding="0.0000125", openInterest="10", markPx="100", dayNtlVlm="5000")))), T0)
    b.on_lighter(json.dumps({"channel": "market_stats:all", "market_stats": {"1": dict(symbol="BTC", mid_price=str(lt))}}), T0)
    b.on_binance(json.dumps(dict(stream="btcusdt@depth5@500ms", data=dict(e="depthUpdate", s="BTCUSDT", b=[[str(bn[0]), "1"]], a=[[str(bn[1]), "1"]]))), T0)
    b.on_binance(json.dumps(dict(stream="btcusdt@aggTrade", data=dict(e="aggTrade", s="BTCUSDT", p="100", q="30", m=False, T=int((T0 - 5) * 1000)))), T0)
    b.on_binance(json.dumps(dict(stream="btcusdt@markPrice@1s", data=dict(e="markPriceUpdate", s="BTCUSDT", p="100", r="0.00008"))), T0)
    b.on_bybit(json.dumps(dict(topic="tickers.BTCUSDT", type="snapshot", data=dict(symbol="BTCUSDT", bid1Price=str(by[0]), ask1Price="999", fundingRate="0.00008",
                                                                                     openInterestValue="2000", fundingIntervalHour="8"))), T0 - 1)
    b.on_bybit(json.dumps(dict(topic="tickers.BTCUSDT", type="delta", data=dict(symbol="BTCUSDT", ask1Price=str(by[1])))), T0)
    b.on_bybit(json.dumps(dict(topic="publicTrade.BTCUSDT", data=[dict(T=int((T0 - 3) * 1000), s="BTCUSDT", S="Sell", v="10", p="100")])), T0)
    b.on_okx(json.dumps(dict(arg=dict(channel="tickers", instId="BTC-USDT-SWAP"), data=[dict(bidPx=str(ok[0]), askPx=str(ok[1]))])), T0)
    b.on_okx(json.dumps(dict(arg=dict(channel="trades", instId="BTC-USDT-SWAP"), data=[dict(px="100", sz="1000", side="buy", ts=str(int((T0 - 2) * 1000)))])), T0)
    b.on_okx(json.dumps(dict(arg=dict(channel="funding-rate", instId="BTC-USDT-SWAP"), data=[dict(fundingRate="0.00004", fundingTime="0", nextFundingTime=str(8 * 3.6e6))])), T0)
    b.on_okx("pong", T0)
    b.on_hl(hl_trades("BTC", ("B", 100.0, 20.0, T0 - 4)), T0)


def test_other_venues_parsed_next_to_hl():
    b = F.Book(["BTC"]); _all_venues(b); b.sample(T0)
    x = b.snapshot(T0)["BTC"]; v = x["venues"]
    assert x["price"] == 100.0 and x["price_source"] == "hyperliquid" and x["venues_fresh"] == 5
    assert v["binance"]["dev_bp"] == pytest.approx(0.0) and v["bybit"]["dev_bp"] == pytest.approx(1.0) and v["okx"]["dev_bp"] == pytest.approx(-1.0)
    assert v["binance"]["funding_h"] == pytest.approx(1e-5) and v["bybit"]["funding_h"] == pytest.approx(1e-5) and v["okx"]["funding_h"] == pytest.approx(5e-6)
    assert v["hyperliquid"]["oi_usd"] == pytest.approx(1000) and v["bybit"]["oi_usd"] == 2000
    assert v["binance"]["vol_5m_usd"] == 3000 and v["bybit"]["vol_5m_usd"] == 1000 and v["okx"]["vol_5m_usd"] == 1000 and v["hyperliquid"]["vol_5m_usd"] == 2000
    assert x["ofi_5m_all"] == pytest.approx((3000 - 1000 + 1000 + 2000) / 7000, abs=1e-4) and x["hl_vol_share"] == pytest.approx(2000 / 7000, abs=1e-4)
    assert x["consensus_mid"] == pytest.approx(100.0) and x["hl_vs_consensus_bp"] == pytest.approx(0.0, abs=0.01)   # median of 99.99..100.02
    assert x["funding_gap_h"] == pytest.approx(1.25e-5 - 1e-5) and x["flow_venues"] == 4
    assert b.snapshot(T0 + 20)["BTC"]["consensus_mid"] is None                       # everything stale: nothing carried


def test_stale_venue_sample_exposes_no_live_values():
    """Audit F11: a stale venue sample nulls mid/spread AND funding/OI; the age and a stale flag say why."""
    b = F.Book(["BTC"])
    b.px["binance"]["BTC"] = {"mid": 100, "bid": 99, "ask": 101, "ts": 1, "funding_h": 0.01, "oi_usd": 200}
    v = b.venues("BTC", 100); r = v["rows"]["binance"]
    assert r["mid"] is None and r["spread_bp"] is None and r["dev_bp"] is None
    assert r["funding_h"] is None and r["oi_usd"] is None
    assert r["stale"] is True and r["age_s"] == 99.0
    assert v["others_funding_h_median"] is None and v["funding_gap_h"] is None
    r2 = b.venues("BTC", 5)["rows"]["binance"]                                       # fresh: values pass through
    assert r2["funding_h"] == 0.01 and r2["oi_usd"] == 200 and r2["stale"] is False


def test_hl_off_consensus_blocks_entry_other_readings_only_flag():
    from learn import xvenue as XV
    ok, why, fl = XV.apply(dict(hl_vs_consensus_bp=40.0, venues_fresh=4, ofi_5m_all=-0.5, flow_venues=4, vol_5m_all_usd=1e6, funding_gap_h=5e-5), None, 1, CFG.get("venues"))
    assert not ok and "HL 가격이 거래소 합의가와 +40.0bp" in why[0]
    assert any("전 거래소 주문흐름 반대" in f for f in fl) and any("롱 과열" in f for f in fl)
    ok, why, fl = XV.apply(dict(hl_vs_consensus_bp=40.0, venues_fresh=2), dict(hl_mark_dev_bp=30.0, n_venues=16, funding_gap_h=0.0), -1, CFG.get("venues"))
    assert ok and any("다른 거래소 확인 부족" in f for f in fl) and any("16개 거래소 중앙값과 +30.0bp" in f for f in fl)


def test_signal_monitors_when_hl_is_off_consensus():
    b = F.Book(["BTC"]); _all_venues(b, hl=100.5); b.sample(T0)
    lv = b.snapshot(T0)["BTC"]
    coin = dict(regime="range", status="ok", data_quality="ok", features=dict(close=100.0, atr_pct=0.01), live=lv)
    sc = [dict(strategy_id="a", status="candidate", confidence=0.8, strategy_version="v", tf="15m", expected_edge_bps=30.0, estimated_cost_bps=2.0)]
    T = pd.Timestamp(T0, unit="s", tz="UTC")
    g = PL.signals(T, {"a": dict(pos={"BTC": 1.0})}, sc, {"BTC": coin}, {("a", "BTC"): (str(T), 1)}, dict(capital_usd=1000, leverage=1.0),
                   {"BTC": dict(min_quote=10)}, CFG, dict(regime="range", status="ok"), OKX)[0]
    assert not g["gates"]["market_data"] and g["decision"] == "monitor" and any("합의가" in r for r in g["reject_reasons"])
    assert g["live"]["hl_vs_consensus_bp"] > 25


def test_old_book_survives_hot_reload():
    b = F.Book.__new__(F.Book); b.coins = ["BTC"]; b.hl = {}; b.lt = {}; b.sp = {}         # an object made by the code before the venues
    from collections import deque
    b.hist = {"BTC": deque()}; b.flow = {"BTC": deque()}
    b.feeds = {k: dict(msgs=0, last=None, connects=0, errors=0, last_error=None) for k in ("hyperliquid", "lighter", "spot")}
    b.on_hl(hl_mids(BTC=100.0), T0); b.sample(T0)
    x = b.snapshot(T0)["BTC"]
    assert x["price"] == 100.0 and x["venues_fresh"] == 1 and set(b.health(T0)) >= {"binance", "bybit", "okx"}


def test_hl_bbo_is_the_fresh_base_price_and_allmids_only_fills_gaps():
    b = F.Book(["BTC"])
    bbo = lambda bid, ask: json.dumps(dict(channel="bbo", data=dict(coin="BTC", time=0, bbo=[dict(px=str(bid), sz="1", n=1), dict(px=str(ask), sz="1", n=1)])))
    b.on_hl(bbo(100.0, 100.2), T0)
    b.on_hl(hl_mids(BTC=99.0), T0 + 1)                                           # 5 s-cadence mid does not overwrite a 1 s-old bbo
    x = b.snapshot(T0 + 1)["BTC"]; assert x["hl_mid"] == pytest.approx(100.1) and x["price"] == pytest.approx(100.1)
    b.on_hl(hl_mids(BTC=99.0), T0 + 5)                                           # bbo silent > 3 s: allMids fills in
    assert b.snapshot(T0 + 5)["BTC"]["hl_mid"] == 99.0
    b.on_hl(json.dumps(dict(channel="bbo", data=dict(coin="BTC", bbo=[None, dict(px="100", sz="1", n=1)]))), T0 + 6)   # one-sided book: ignored
    assert b.snapshot(T0 + 6)["BTC"]["hl_mid"] == 99.0
