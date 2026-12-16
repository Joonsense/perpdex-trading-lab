"""learn: no look-ahead in snapshots, trade extraction, filters must hold out of sample, goal ladder (win-rate trap),
round trips, entry-only gate in shadow, PAPER guard."""
import importlib.util, os, re, sys
import numpy as np, pandas as pd, pytest
HERE = os.path.dirname(os.path.abspath(__file__)); SW = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, os.path.join(SW, "lib"))
from learn import features as FT, journal as J, patterns as P, ladder as LD   # noqa: E402
from exec import ledger as L   # noqa: E402
spec = importlib.util.spec_from_file_location("shadowbin2", os.path.join(SW, "bin", "shadow.py")); SH = importlib.util.module_from_spec(spec); spec.loader.exec_module(SH)


def test_paper_only():
    for f in [os.path.join(SW, "lib", "learn", x) for x in os.listdir(os.path.join(SW, "lib", "learn")) if x.endswith(".py") and x != "__init__.py"] + [os.path.join(SW, "bin", "learn.py")]:
        s = open(f).read(); assert re.search(r"^LIVE = False\b", s, re.M), f
        for w in ("hyperliquid.xyz/exchange", "sendTx", "create_order", "sign_", "private_key", "eth_account", "API_SECRET"): assert w not in s


def _df(n=3000, seed=1):
    r = np.random.default_rng(seed); idx = pd.date_range("2026-01-01", periods=n, freq="15min", tz="UTC")
    c = 100 * np.exp(np.cumsum(r.normal(0, 0.003, n)))
    return pd.DataFrame(dict(close=c, high=c * 1.001, low=c * 0.999, oi=1e6 + np.cumsum(r.normal(0, 1e3, n)), hlfund_rate=r.normal(1e-5, 2e-5, n)), index=idx)


def test_snapshot_has_no_lookahead():
    d = _df(); full = FT.frame_features(d); cut = FT.frame_features(d.iloc[:2000])
    pd.testing.assert_frame_equal(full.iloc[:2000], cut)          # the future never changes a past snapshot
    assert set(full.session.unique()) <= {"asia", "europe", "us", "late"}


def test_trades_of_runs():
    idx = pd.date_range("2026-01-01", periods=8, freq="1h", tz="UTC")
    comp = pd.DataFrame(dict(held=[0, 1, 1, 0, -1, -1, -1, 0], gf=[0, .01, .01, 0, .02, -.01, .0, 0], cr=0.001), index=idx)
    t = J.trades_of(comp, idx)
    assert [(x["side"], x["bars"]) for x in t] == [(1, 2), (-1, 3)]
    assert t[0]["pnl"] == pytest.approx(0.02 - 0.002) and t[0]["decided"] == idx[0]


def _j(n, win_bucket_bad=True, seed=0):
    r = np.random.default_rng(seed); vol = r.choice(["low", "mid", "high"], n)
    pnl = r.normal(0.001, 0.01, n) - np.where((vol == "high") & win_bucket_bad, 0.01, 0)
    d = pd.DataFrame(dict(pnl=pnl, vol=vol)); d["win"] = (d.pnl > 0).astype(int)
    for k in FT.FEATURES: d[f"f_{k}"] = d.vol if k == "vol" else "x"
    d["side_lbl"] = "long"
    return d


def test_filter_kept_only_if_it_holds_out_of_sample():
    good = P.fit_one(_j(2000), _j(800, seed=3))
    assert good["validated"] and {"dim": "f_vol", "bucket": "high"} in good["rules"]
    fake = P.fit_one(_j(2000), _j(800, win_bucket_bad=False, seed=4))       # the pattern disappears out of sample
    assert not fake["validated"]


def test_ladder_win_rate_trap_and_rungs():
    trap = [dict(pnl=0.1, win=1)] * 18 + [dict(pnl=-2.0, win=0)] * 2         # 90% wins, money lost
    assert not LD.rung1(trap)["ok"]
    good = [dict(pnl=0.3, win=1)] * 16 + [dict(pnl=-0.2, win=0)] * 4
    assert LD.rung1(good)["ok"]
    days = [(f"d{i}", 1.0 + 0.1 * i) for i in range(12)]
    assert LD.rung2(days)["ok"] and LD.evaluate(good, days, 1000, 8)["stage"] == 2
    assert LD.evaluate(trap, days, 1000, 8)["stage"] == 0                        # rung 2 never counts without rung 1


def test_round_trips_and_flip():
    f = lambda s, q, px, ts: dict(status="filled", wallet="A", venue="lighter", symbol="BTC", side=s, qty=q, vwap=px, fee_usd=0.0, mode="shadow", ts=ts)
    rt = L.round_trips([f(1, 1, 100, 1), f(-1, 1, 110, 2), f(-1, 2, 110, 3), f(1, 3, 100, 4)])
    assert [(t["side"], round(t["pnl"], 6)) for t in rt] == [(1, 10.0), (-1, 20.0)]


def test_entry_gate_blocks_at_entry_only(monkeypatch, tmp_path):
    monkeypatch.setenv("SHADOW_BLOCKED_LOG", str(tmp_path / "blocked.jsonl"))     # never write test rows into state/
    filt = {"s": {"rules": [{"dim": "f_vol", "bucket": "high"}]}}
    fresh = {}
    assert SH.entry_gate(fresh, "A", "s", "BTC", 1, filt, {"BTC": {"vol": "high"}})      # fresh state: a held position is kept
    st = {"gate_init_done": True}
    assert SH.entry_gate(st, "A", "s", "BTC", 1, filt, {"BTC": {"vol": "low"}})          # enters in a good state
    assert SH.entry_gate(st, "A", "s", "BTC", 1, filt, {"BTC": {"vol": "high"}})         # held: never cut by the filter
    assert SH.entry_gate(st, "A", "s", "BTC", 0, filt, {"BTC": {"vol": "high"}})
    assert not SH.entry_gate(st, "A", "s", "BTC", -1, filt, {"BTC": {"vol": "high"}})    # new entry in a bad state: skipped
    assert not SH.entry_gate(st, "A", "s", "BTC", -1, filt, {"BTC": {"vol": "low"}})     # the skipped trade stays skipped
    assert SH.entry_gate(st, "A", "s", "BTC", 0, filt, {}) and SH.entry_gate(st, "A", "s", "BTC", 1, filt, {"BTC": {"vol": "low"}})


def test_smart_money_verified_only_after_matured_samples(tmp_path):
    from learn import opportunity as OP
    import datetime as dt
    os.makedirs(tmp_path / "state" / "learn")
    t0 = dt.datetime(2026, 10, 1, tzinfo=dt.timezone.utc)

    def write(eth_drift, hours=24 * 12):
        rows = ["at,coin,n,n_long,n_short,bias_usd,mid"]
        for h in range(hours):                            # 6 of 7 wallets short BTC every hour, no consensus on ETH
            at = (t0 + dt.timedelta(hours=h)).strftime("%Y-%m-%dT%H:%M:%SZ")
            rows.append(f"{at},BTC,7,1,6,-0.9,{100 * 0.999 ** h * (1 + 0.002 * (h % 2))}")
            rows.append(f"{at},ETH,7,3,4,0,{100 * eth_drift ** h}")
        (tmp_path / "state" / "learn" / "smart_hist.csv").write_text("\n".join(rows) + "\n")

    write(1.0)                                            # BTC falls while the market is flat: the consensus earns its own
    r = OP.smart(str(tmp_path))
    assert r["hit"] == 1.0 and r["excess_bp"] > 0 and r["short_share"] == 1.0 and r["rows"][0]["verdict"] == "기회"
    write(0.999)                                          # everything falls alike: shorting the market did the same
    r = OP.smart(str(tmp_path))
    assert r["hit"] == 1.0 and abs(r["excess_bp"]) < 30 and r["rows"][0]["verdict"] == "아님"
    write(1.0, hours=24 * 4)                              # fewer than 7 days of matured snapshots
    assert OP.smart(str(tmp_path))["rows"][0]["verdict"] == "검증 중"


def test_overlay_hedge_pair_and_margin(tmp_path, monkeypatch):
    from learn import overlay as OV
    import json as _json
    d = tmp_path / "state"; (d / "hedge_volume").mkdir(parents=True); (d / "onchain").mkdir(); (d / "exec").mkdir()
    (d / "hedge_volume" / "state.json").write_text(_json.dumps({"books": {"x5": {"legs": {"extended": 50, "lighter": 50},
        "pos": {"coin": "LIT", "dir": -1, "qty": 72, "px": {"extended": 3.40, "lighter": 3.41}, "funding": 0.01}}}}))
    (d / "onchain" / "specs.json").write_text(_json.dumps({"venues": {"lighter": {"LIT": {"mmf": 0.12}}, "extended": {"LIT": {"mmf": 0.02}}}}))
    (d / "onchain" / "depth.json").write_text(_json.dumps({"rows": [{"venue": "extended", "coin": "LIT", "mid": 3.42}, {"venue": "lighter", "coin": "LIT", "mid": 3.36}]}))
    ps = OV.diagnose(str(tmp_path))
    lig = next(p for p in ps if p["venue"] == "lighter")
    assert lig["side"] == 1 and lig["liq_dist"] < 10 and any(a.startswith("증거금") for a in lig["actions"])
    assert lig["pair"]["moved_bp"] < -25 and any(a.startswith("베이시스") for a in lig["actions"])


def test_trades_of_exact_price_ratio_vs_bar_sum():
    """A volatile round trip: the bar-return sum says +12.2 %, the entry-to-exit ratio says +10 % (the money that is there)."""
    import numpy as np, pandas as pd
    idx = pd.date_range("2026-01-01", periods=5, freq="15min", tz="UTC")
    close = np.array([100.0, 100.0, 90.0, 110.0, 110.0]); ret = np.r_[0.0, close[1:] / close[:-1] - 1]
    held = np.array([0, 0, 1.0, 1.0, 0]); fund = np.array([0, 0, 0.001, 0.0, 0]); cr = 0.0005
    comp = pd.DataFrame(dict(held=held, gf=held * ret - held * fund, cr=cr), index=idx)
    t_sum = J.trades_of(comp, idx)[0]; t_ex = J.trades_of(comp, idx, close=close, fund=fund)[0]
    assert t_sum["entry"] == idx[2] and t_sum["exit"] == idx[4] and t_sum["bars"] == 2
    assert t_sum["pnl"] == pytest.approx((90 / 100 - 1) + (110 / 90 - 1) - 0.001 - 2 * cr)
    assert t_ex["pnl"] == pytest.approx(110 / 100 - 1 - 0.001 - 2 * cr)
    s_ = J.trades_of(comp, idx, close=close, fund=fund, )[0]; assert s_["side"] == 1
    comp2 = pd.DataFrame(dict(held=-held, gf=-held * ret + held * fund, cr=cr), index=idx)               # a short: funding received
    assert J.trades_of(comp2, idx, close=close, fund=fund)[0]["pnl"] == pytest.approx(-(110 / 100 - 1) + 0.001 - 2 * cr)
    df = pd.DataFrame(dict(close=close, fund=fund, ret=ret), index=idx)
    assert set(J.price_args(df)) == {"close", "fund"} and J.price_args(df, False) == {}


def test_carry_is_opportunity_only_above_park_yield(tmp_path):
    """2026-10-29: a carry whose lower of 7d / 30d net APR does not beat the park deposit is 관찰, never 기회."""
    from learn import opportunity as OP
    import json as _json
    (tmp_path / "money" / "compound_all" / "state").mkdir(parents=True); (tmp_path / "state" / "lab").mkdir(parents=True)
    row = lambda sym, n7, n30: dict(symbol=sym, long_venue="a", short_venue="b", category="DEX-DEX", p_ok=True, breakeven7_h=50, hold_hours=168, p_net7=n7, p_net30=n30, p_why="ok")
    (tmp_path / "money" / "compound_all" / "state" / "opps_latest.json").write_text(_json.dumps(dict(rows=[row("LOW", 9.0, 3.0), row("HIGH", 12.0, 9.0)])))
    c = {r["id"].split("|")[0]: r for r in OP.carry(str(tmp_path))}
    assert c["LOW"]["verdict"] == "기회" and c["LOW"]["beats_park"] is None                 # no park number: old rule
    (tmp_path / "state" / "lab" / "apr_frontier.json").write_text(_json.dumps(dict(park=dict(apy_pct=7.2, label="USDC"))))
    c = {r["id"].split("|")[0]: r for r in OP.carry(str(tmp_path))}
    assert c["LOW"]["verdict"] == "관찰" and "예치 7.2%" in c["LOW"]["why"] and c["HIGH"]["verdict"] == "기회" and c["HIGH"]["beats_park"] is True


def test_carry_from_a_stopped_scanner_is_not_judged(tmp_path):
    from learn import opportunity as OP
    import json as _json, time as _t
    (tmp_path / "money" / "compound_all" / "state").mkdir(parents=True)
    f = tmp_path / "money" / "compound_all" / "state" / "opps_latest.json"
    f.write_text(_json.dumps(dict(rows=[dict(symbol="X", long_venue="a", short_venue="b", p_ok=True, breakeven7_h=50, p_net7=20.0, p_net30=20.0, p_why="ok")])))
    assert OP.carry(str(tmp_path))[0]["verdict"] == "기회"
    old = _t.time() - 8 * 86400; os.utime(f, (old, old))
    r = OP.carry(str(tmp_path))[0]
    assert r["verdict"] == "자료 오래됨" and r["age_h"] >= 191 and "판정 안 함" in r["why"]


def test_carry_book_return_since_rule_change(tmp_path):
    import json as _json
    from learn import opportunity as OP
    st = tmp_path / "money" / "compound_all" / "state"; st.mkdir(parents=True)
    (st / "events.csv").write_text("100,CEX-CEX,enter,X|a|b,-1\n1793539627,ALL,rule_change,,held pairs kept\n")
    (st / "equity_log.csv").write_text("time,book,equity,pos,settles,enters,exits,rotations,paused\n"
                                       "2026-11-01T13:07:47Z,CEX-CEX,9900.0,-,0,0,0,0,\n2026-11-01T14:07:47Z,CEX-CEX,9950.0,-,0,0,0,0,\n")
    assert OP.since_rule_change(str(tmp_path)) == {"CEX-CEX": 9900.0}   # the last row at or before the change
    (st / "events.csv").write_text("100,CEX-CEX,enter,X|a|b,-1\n"); assert OP.since_rule_change(str(tmp_path)) == {}
