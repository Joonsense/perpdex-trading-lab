"""Annualized return and parking hurdle (lib/learn/apy.py). Temp tree, fixed numbers."""
import json, os, sys
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, os.path.join(HERE, "..", ".."))
sys.path.insert(0, os.path.join(HERE, "..", "..", "lib"))
from learn import apy as AP  # noqa: E402


def test_annualize_apr_apy_and_park():
    a = AP.annualize(1000.0, 1010.0, 36.5, 7.3)                       # +1% over 36.5 days
    assert a["apr_pct"] == 10.0 and a["park_usd"] == 7.3 and a["vs_park"] == 2.7 and not a["short"]
    assert abs(a["apy_pct"] - ((1.01 ** 10 - 1) * 100)) < 0.01
    s = AP.annualize(100.0, 101.0, 2.0, 7.3)                          # 2 days: APR shown, APY left out, flagged
    assert s["apy_pct"] is None and s["short"] and s["apr_pct"] == 182.5
    assert AP.annualize(100.0, 101.0, None, 7.3)["apr_pct"] is None


def test_hurdle_picks_safe_large_steady_at_lower_of_base_and_mean30(tmp_path):
    sw = str(tmp_path); os.makedirs(f"{sw}/state/exec")
    os.makedirs(f"{sw}/lib"); os.symlink(os.path.join(HERE, "..", "yieldmeta.py"), f"{sw}/lib/yieldmeta.py")
    c = lambda **k: dict(dict(slug="kamino-lend", verdict="clears", tvl_usd=60e6, steady=1, base=7.0, mean30=8.0, label="x"), **k)
    rows = [c(label="ok"), c(label="spike", base=30.0, mean30=6.0), c(label="risky", slug="usual-usd0", base=20.0),
            c(label="small", tvl_usd=1e6, base=20.0), c(label="jumpy", steady=0.5, base=20.0), c(label="no", verdict="no_gain", base=20.0)]
    json.dump(dict(at="t", candidates=rows), open(f"{sw}/state/exec/yield.json", "w"))
    h = AP.hurdle(sw)
    assert h["label"] == "ok" and h["apy_pct"] == 7.0 and not h["estimate"]
    json.dump(dict(candidates=[]), open(f"{sw}/state/exec/yield.json", "w"))
    assert AP.hurdle(sw)["estimate"] and AP.hurdle(sw)["apy_pct"] == AP.FALLBACK_APY


def test_total_weights_by_start_dollars():
    rows = [dict(start=1000.0, now=1010.0, **AP.annualize(1000.0, 1010.0, 10.0, 5.0)),
            dict(start=100.0, now=99.0, **AP.annualize(100.0, 99.0, 20.0, 5.0)), dict(start=100.0, now=100.0, days=None)]
    t = AP.total(rows, 5.0)
    assert t["n"] == 2 and t["beat"] == 1 and t["days"] == round((1000 * 10 + 100 * 20) / 1100, 2)
    assert t["vs_park"] == round(9.0 - rows[0]["park_usd"] - rows[1]["park_usd"], 2)


def test_ts_parses_epoch_and_iso():
    assert AP.ts(5) == 5.0 and AP.ts(None) is None and AP.ts("bad") is None
    assert AP.ts("2026-10-20 03:23:05+00:00") == AP.ts("2026-10-20T03:23:05Z")


def test_accrue_forward_only_skips_gaps_and_busy(tmp_path):
    sw = str(tmp_path); t = 1_800_000_000.0
    rows = [dict(key="a", now=1000.0, busy=0.0), dict(key="b", now=1000.0, busy=1.0), dict(key="c", now=1000.0, busy=0.5)]
    AP.accrue(sw, rows, 7.3, t)                                         # first record: nothing earned yet
    assert AP.idle_load(sw)["books"]["a"]["usd"] == 0.0
    AP.accrue(sw, rows, 7.3, t + 300)
    b = AP.idle_load(sw)["books"]; one = 1000 * 0.073 * 300 / (365 * 86400)
    assert abs(b["a"]["usd"] - one) < 1e-6 and b["b"]["usd"] == 0.0 and abs(b["c"]["usd"] - one / 2) < 1e-6
    AP.accrue(sw, rows, 7.3, t + 300 + 3600)                            # a one-hour gap earns nothing
    assert abs(AP.idle_load(sw)["books"]["a"]["usd"] - one) < 1e-6


def test_public_keeps_whitelist_and_english_ids():
    sc = dict(rows=[dict(group="지갑 (전략 묶음)", name="A 안정형", start=1000.0, now=1001.0, key="zoo:A", busy=0.2, note="x"),
                    dict(group="Lighter $100 그림자 주문", name="청산 페이드", start=100.0, now=100.0)],
              start=1100.0, now=1101.0, annual=dict(apr_pct=1.0), park=dict(apy_pct=7.0, label="L"), strategies=[])
    d = AP.public(sc, dict(today=1.0), dict(board=dict(counts={"탈락": 3}, top=[dict(tier="운용", label="x")])), now=5.0)
    assert d["books"][0]["name"] == "stable" and d["books"][0]["group"] == "wallet" and "key" not in d["books"][0] and "note" not in d["books"][0]
    assert d["books"][1]["name"] == "liquidation_cascade_fade" and d["board"]["counts"] == {"rejected": 3} and d["board"]["top"][0]["tier"] == "live"
    assert d["total"]["apr_pct"] == 1.0 and d["paper"] is True and d["at"] == 5.0


def test_feed_structured_newest_first(tmp_path):
    sw = str(tmp_path); os.makedirs(f"{sw}/state/quant"); os.makedirs(f"{sw}/state/exec"); os.makedirs(f"{sw}/state/hedge_volume")
    open(f"{sw}/state/quant/trades.jsonl", "w").write(json.dumps(dict(book="q", strategy="orb", coin="SOL", side=-1, exit_at="2026-10-22 16:50:00+00:00",
                                                                      exit_reason="take_profit", pnl=3.68019, net_bp=108.7171)) + "\n{bad\n")
    open(f"{sw}/state/hedge_volume/events.jsonl", "w").write(json.dumps(dict(ev="close", book="x5", at="2026-10-23 00:00:00+00:00", coin="WTI", dir=1,
                                                                             reason="rotate", held_h=9, price_pnl=-0.8, funding=0.1, fees=0.02)) + "\n")
    json.dump(dict(programs={"a": dict(state="closed", strategy="connors_rsi_2", symbol="BTC", side=1, exit_leg="time", pnl_usd=-0.01, ret_bp=-7.35,
                                       closed_at=1792640701.0), "b": dict(state="open", strategy="x")}), open(f"{sw}/state/exec/programs.json", "w"))
    f = AP.feed(sw)
    assert [r["group"] for r in f] == ["volume", "quant", "shadow"] and f[0]["usd"] == -0.72 and f[0]["win"] is False
    assert f[1]["usd"] == 3.6802 and f[1]["bp"] == 108.72 and f[2]["strategy"] == "connors_rsi_2"


def test_open_now_has_no_size_and_a_close_by_time(tmp_path):
    sw = str(tmp_path); os.makedirs(f"{sw}/state/quant"); os.makedirs(f"{sw}/state/exec")
    pos = dict(coin="ETH", strategy="liq_fade", side=1, entry_at="2026-10-29 21:02:11+00:00", entry_px=2263.21, qty=0.06, notional=138.0, stop_ref=2226.0)
    json.dump(dict(books={"lighter_quant": dict(positions=[pos]), "lighter_quant_eq": dict(positions=[])}), open(f"{sw}/state/quant/state.json", "w"))
    json.dump(dict(programs={"a": dict(state="open", strategy="liquidation_cascade_fade", symbol="DOGE", side=1, entry=0.2, entry_at=1793350000.0,
                                       time_exit_at=1793353600.0, qty=500), "b": dict(state="resting", symbol="SUI", entry_at=1.0)}),
              open(f"{sw}/state/exec/programs.json", "w"))
    o = AP.open_now(sw)
    assert [r["group"] for r in o] == ["shadow", "quant"] and o[0]["until"] == 1793353600.0 and o[0]["coin"] == "DOGE"
    assert o[1]["until"] - o[1]["at"] == 3600 and o[1]["entry"] == 2263.21
    assert not ({"qty", "notional", "stop_ref", "stop"} & set().union(*o))


def test_risk_drawdown_and_sparks():
    h = [dict(at=1.0, pnl=0.0, start=5000.0), dict(at=2.0, pnl=10.0, start=5000.0, b={"a": 1.0}), dict(at=3.0, pnl=-15.0, start=5000.0, b={"a": -2.0}),
         dict(at=4.0, pnl=5.0, start=5000.0, b={"a": 3.0, "c": 1.0})]
    r = AP.risk(h, now=5.0)
    assert r["drawdown"] == {"usd": -25.0, "pct": -0.5} and r["sparks"]["a"] == [1.0, -2.0, 3.0] and r["sparks"]["c"] == [1.0]
    sc = dict(rows=[dict(group="퀀트 엔진", name="q", key="quant:q", start=100.0, now=101.0)], strategies=[])
    d = AP.public(sc, {}, dict(drawdown=r["drawdown"], sparks={"quant:q": [0.0, 1.0]}), now=1.0)
    assert d["books"][0]["spark"] == [0.0, 1.0] and d["total"]["mdd_pct"] == -0.5 and "sparks" not in d and "drawdown" not in d
