"""Decision ledger (paper, observation): one row per live signal, settled on later HL 15m bars with the same yardstick.
Fixed bars only."""
import os, sys
import pandas as pd, pytest
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, os.path.join(HERE, ".."))
from learn import ledger as LG   # noqa: E402

T = pd.Timestamp("2026-10-21 02:05", tz="UTC")


def _sig(sid, decision, side="long", failed=(), rule=None):
    g = {k: k not in failed for k in ("strategy", "net_edge", "regime")}
    return dict(signal_id=sid, symbol="BTC", side=side, strategy_id=["a"], decision=decision, gates=g, expired=False, _px=100.0, _atr=0.01,
                estimated_cost_bps=4.0, exit_rule=None if rule is None else dict(rule=rule))


def _bars(rows, start="2026-10-21 02:15"):
    idx = pd.date_range(start, periods=len(rows), freq="15min", tz="UTC")
    return pd.DataFrame(rows, columns=["open", "high", "low", "close"], index=idx)


def test_ledger_settles_with_ref_and_rule_and_summarises():
    led = {}
    assert LG.add(led, _sig("s1", "plan", rule=dict(tp=3.0, sl=3.0, T=4, sig=True)), T)
    assert LG.add(led, _sig("s2", "reject", side="short", failed=("net_edge",)), T)
    assert not LG.add(led, _sig("s1", "plan"), T)                                       # one row per signal
    assert not LG.add(led, dict(_sig("s3", "reject"), expired=True), T)
    bars = _bars([(100, 101.1, 99.8, 101), (101, 101.5, 100.5, 101.2), (101.2, 101.3, 100.9, 101.0), (101, 101.4, 100.8, 101.3)])
    LG.settle(led, {"BTC": bars}, T + pd.Timedelta("2h"))
    r1, r2 = led["s1"], led["s2"]
    assert r1["ref"]["why"] == "take_profit" and r1["ref"]["ret_bp"] == pytest.approx(100 - 4.0)      # +1 ATR minus the round trip
    assert r1["rule_out"]["why"] == "time" and r1["rule_out"]["bars"] == 4 and r1["done"]
    assert r2["ref"]["why"] == "stop" and not r2["ref"]["win"] and r2["done"]
    s = LG.summary(led)
    assert s["by_decision"]["plan"]["ref"]["win"] == 1.0 and s["by_decision"]["reject"]["ref"]["win"] == 0.0
    assert s["by_failed_gate"]["net_edge"]["signals"] == 1 and s["all_gates_passed"]["signals"] == 1


def test_ledger_waits_for_closed_bars_and_ties_count_as_stop():
    led = {}; LG.add(led, _sig("s1", "wait", failed=("regime",)), T)
    LG.settle(led, {"BTC": _bars([(100, 100.5, 99.5, 100)])}, T + pd.Timedelta("15min"))   # bar not closed yet
    assert led["s1"]["ref"] is None and not led["s1"]["done"]
    LG.settle(led, {"BTC": _bars([(100, 101.5, 98.5, 100)])}, T + pd.Timedelta("1h"))
    assert led["s1"]["ref"]["why"] == "stop" and led["s1"]["ref"]["ret_bp"] == pytest.approx(-100 - 4.0)


def test_bridge_writes_each_plan_event_once_and_notify_stays_off(tmp_path):
    import json
    from learn import bridge as BR, notify as NT
    p = dict(position_plan_id="p1", signal_id="s1", symbol="BTC", side="long", venue="lighter", entry_zone=dict(min=99.0, max=101.0), initial_stop=97.0,
             take_profit_1=103.0, position_size=0.1, entry_ref=100.0, risk_amount=0.3, risk_pct=0.25, expires_at=None, state="pending",
             exit_rule=dict(strategy="a", source="a · 전체"), time_stop=dict(bars=4), log=[dict(reason="계획 생성")])
    out = tmp_path / "bridge"
    r1 = BR.export({"p1": p}, {"s1": dict(strategy_id=["a"], gates={"risk": True})}, {"a": dict(status="pass")}, str(out), T)
    assert r1[0]["kind"] == "request" and r1[0]["request"]["mode"] == "approval_required" and r1[0]["request"]["live"] is False
    assert BR.export({"p1": p}, {}, {}, str(out), T) == []                                  # same state: nothing new
    p2 = dict(p, state="stopped", filled=1.0, realized_r=-1.0, log=[dict(reason="손절")])
    r2 = BR.export({"p1": p2}, {}, {}, str(out), T)
    assert r2[0]["kind"] == "update" and r2[0]["state"] == "stopped"
    assert len(open(out / "perp_requests.jsonl").read().splitlines()) == 2
    sw = tmp_path; (sw / "config").mkdir(); (sw / "state" / "bridge").mkdir(parents=True)
    (sw / "config" / "notify.json").write_text(json.dumps(dict(enabled=False, channel="telegram")))
    assert NT.send(r1 + r2, str(sw)) == 0
    box = [json.loads(x) for x in open(sw / "state" / "bridge" / "outbox.jsonl")]
    assert len(box) == 2 and not any(b["sent"] for b in box) and "새 플랜" in box[0]["text"] and "손절" in box[1]["text"]


def test_notify_reads_secrets_file_and_only_plan_events_make_text(tmp_path, monkeypatch):
    from learn import notify as NT
    monkeypatch.delenv("SWAN_NOTIFY_TELEGRAM_TOKEN", raising=False); monkeypatch.delenv("SWAN_NOTIFY_TELEGRAM_CHAT", raising=False)
    f = tmp_path / "t.env"; f.write_text("# c\nTELEGRAM_BOT_TOKEN=abc\nTELEGRAM_CHAT_ID='42'\n")
    assert NT.creds(dict(secrets_file=str(f))) == ("abc", "42")
    assert NT.creds(dict(secrets_file=str(tmp_path / "none.env"))) == (None, None)
    assert NT.text(dict(kind="update", id="p1", state="losing", realized_r=0)) is None          # no message for a mark change
    assert "진입" in NT.text(dict(kind="update", id="p1", state="open", realized_r=0, last_log=dict(reason="진입 가격대 도달")))


def test_edge_decay_pauses_only_on_real_evidence():
    from learn import decay as DC
    hx = {"a": dict(has_exit=True, exit=dict(n=12, win=0.5, mean_bp=30.0, avg_win_bp=100.0, avg_loss_bp=40.0))}
    fw = DC.forward("a", hx, {})
    assert fw["n"] == 12 and fw["wins"] == 6 and DC.judge("a", 0.75, fw)["status"] == "insufficient"
    led = {f"s{i}": dict(done=True, strategies=["a"], rule_out=dict(ret_bp=-50.0, win=False)) for i in range(10)}
    j = DC.judge("a", 0.75, DC.forward("a", hx, led))                                  # 6 / 22 wins vs 75 % expected
    assert j["status"] == "pause" and j["p"] < 0.05
    led_ok = {f"s{i}": dict(done=True, strategies=["a"], rule_out=dict(ret_bp=60.0, win=True)) for i in range(10)}
    assert DC.judge("a", 0.75, DC.forward("a", hx, led_ok))["status"] == "ok"          # 16 / 22 = 73 %
    assert DC.binom_cdf(6, 12, 0.75) == pytest.approx(0.0544, abs=1e-3)


def test_extra_coin_observation_never_plans(tmp_path, monkeypatch):
    import json
    from learn import xcoins as XC
    monkeypatch.setattr(XC, "SW", str(tmp_path)); (tmp_path / "state" / "xcoins").mkdir(parents=True)
    (tmp_path / "state" / "xcoins" / "lighter_spread_bp.json").write_text(json.dumps({"UNI": 3.3, "STRK": 10.5}))
    assert XC.cost_side("UNI") == pytest.approx((3.3 / 2 * 1.15 + 0.5) / 1e4) and XC.cost_side("NONE") is None
    assert 2 * XC.cost_side("STRK") * 1e4 > XC.MAX_RT_COST_BP                              # left out before any result
    s = XC.as_ledger_sig(dict(coin="UNI", side=-1, bar="2026-10-21 02:00:00+00:00", close=5.0, atr=0.01), None, dict(tp=3.0, sl=3.0, T=4, sig=True))
    assert s["decision"] == "observe_extra" and s["strategy_id"] == [XC.OBS_ID] and s["side"] == "short" and not s["gates"]
    led = {}; assert LG.add(led, s, T) and led[s["signal_id"]]["decision"] == "observe_extra"


def test_gate_effect_buckets_and_weeks():
    led = {}
    for i in range(50):
        r = dict(at=str(T + pd.Timedelta(hours=i)), symbol="BTC", side=1, strategies=["a"], decision="reject" if i % 2 else "plan",
                 failed=["net_edge"] if i % 2 else [], px=100.0, atr=0.01, cost=0.0, rule=None, rule_out=None, done=True,
                 buckets=dict(fund="neg" if i % 4 < 2 else "norm"),
                 ref=dict(ret_bp=100.0 if (i % 2 == 0 or i % 10 == 1) else -100.0, win=(i % 2 == 0 or i % 10 == 1), why="x", bars=2))
        led[f"s{i}"] = r
    s = LG.summary(led)
    g = s["gate_effect"]["net_edge"]
    assert g["failed"]["n"] == 25 and g["passed"]["win"] == 1.0 and g["gap"] > 0.5 and g["verdict"].startswith("조건 유효")
    assert set(s["by_bucket"]["fund"]) == {"neg", "norm"} and sum(x["signals"] for x in s["by_bucket"]["fund"].values()) == 50
    assert sum(w["signals"] for w in s["by_week"].values()) == 50
