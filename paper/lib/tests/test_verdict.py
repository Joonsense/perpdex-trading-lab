"""Pre-registered verdict (lib/learn/verdict.py): criteria pinned before the forward sample exists. Fixed fixtures only."""
import json, os, sys
HERE = os.path.dirname(os.path.abspath(__file__)); SW = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, os.path.join(SW, "lib"))
from learn import verdict as V, freeze as FZ  # noqa: E402

# Registered 2026-10-21 before any forward liquidation fade signal. Changing these needs the owner's approval and a new hash.
PINNED = dict(strategy="liquidation_cascade_fade", since="2026-10-21",
              criteria=dict(n_min=30, mean_bp_min=10.0, win_min=0.55, pf_min=1.2, max_consec_losses=6, sealed_min_n=10))
PINNED_SHA = "e0553968e71e1c4ac139bfeb28eef048becf3a38f3df2df020b69a365ffce73c"          # first registration (2026-10-21), kept in history
# Re-registered by the owner's decisions of 2026-10-27 (verdict_exit_original, verdict_consec_events): same numbers, the sample reads the
# original exit (orig_out) and the losing run counts events. The unit tests below still use the first criteria on rule_out rows.
# Re-registered by the owner's decision B of 2026-11-01: at least 25 independent events, and the mean clears 0 by 1.28 event-level SEs.
LIVE_CRIT = dict(PINNED["criteria"], sample_exit="original", consec_unit="event", events_min=25, event_lb_sigma=1.28)
LIVE_SHA = "7774f73a0e697a1f1645f3e940da03992d68e8b5a155e54029ed501d368230f1"


def _cfg(**kw):
    v = dict(strategy="f", since="2026-10-21", criteria=dict(PINNED["criteria"], n_min=10, **kw))
    return dict(verdict=dict(v, sha256=V.digest(v)))


def _led(rets, k="f", start=0, **extra):
    return {f"r{start + i}": {**dict(at=f"2026-10-22 {(start + i) // 60:02d}:{(start + i) % 60:02d}", strategies=[k], done=True, decision="wait",
                                     rule_out=dict(ret_bp=float(x), win=x > 0)), **extra} for i, x in enumerate(rets)}


def test_config_matches_registration():
    c = json.load(open(os.path.join(SW, "config", "scoring.json")))
    v = c["verdict"]
    assert dict(strategy=v["strategy"], since=v["since"], criteria=v["criteria"]) == dict(PINNED, criteria=LIVE_CRIT)
    assert v["sha256"] == V.digest(v) == LIVE_SHA and v["history"][0]["sha256"] == PINNED_SHA
    assert (c["freeze"]["strategy"], c["freeze"]["since"], c["freeze"]["until_n"]) == (v["strategy"], v["since"], v["criteria"]["n_min"])


def test_changed_criteria_is_invalid():
    cfg = _cfg(); cfg["verdict"]["criteria"]["win_min"] = 0.40
    s = V.state(SW, cfg, dict(rows=_led([50] * 12)), {})
    assert s["status"] == "invalid" and "sha256" in s["why"]
    assert V.state(SW, {}, dict(rows={}), {})["status"] == "invalid"


def test_insufficient_then_pass():
    assert V.state(SW, _cfg(), dict(rows=_led([50] * 9)), {})["status"] == "insufficient"
    s = V.state(SW, _cfg(), dict(rows=_led([50] * 8 + [-30] * 2)), {})
    assert s["status"] == "pass" and s["sample"]["n"] == 10 and s["sample"]["mean_bp"] == 34.0 and all(s["checks"][x] for x in ("mean_bp", "win", "pf", "consec"))


def test_each_criterion_fails():
    s = V.state(SW, _cfg(), dict(rows=_led([11] * 6 + [-6] * 4)), {}); assert s["status"] == "fail" and s["checks"]["mean_bp"] is False
    s = V.state(SW, _cfg(), dict(rows=_led([100] * 5 + [-20] * 5)), {}); assert s["status"] == "fail" and s["checks"]["win"] is False
    s = V.state(SW, _cfg(pf_min=3.0), dict(rows=_led([40] * 7 + [-40] * 3)), {}); assert s["checks"]["pf"] is False
    s = V.state(SW, _cfg(), dict(rows=_led([200] * 3 + [-10] * 7)), {}); assert s["checks"]["consec"] is False and s["sample"]["max_consec_losses"] == 7


def test_losing_run_uses_signal_time():
    rows = _led([-10, 50, -10, 50, -10, 50, -10, 50, -10, 50])
    ats = sorted(r["at"] for r in rows.values())
    for i, k in enumerate(sorted(rows, key=lambda k: rows[k]["rule_out"]["ret_bp"])): rows[k]["at"] = ats[i]   # losses first in time
    assert V.state(SW, _cfg(), dict(rows=rows), {})["sample"]["max_consec_losses"] == 5


def test_sample_excludes_stale_unsettled_other_and_early():
    rows = _led([50] * 9)
    rows.update(_led([-500], start=20, stale=True)); rows.update(_led([-500], start=21, done=False)); rows.update(_led([-500], k="g", start=22))
    rows["early"] = dict(at="2026-10-20 00:00", strategies=["f"], done=True, rule_out=dict(ret_bp=-500.0, win=False))
    rows["norule"] = dict(at="2026-10-22 05:00", strategies=["f"], done=True, rule_out=None)
    assert V.state(SW, _cfg(), dict(rows=rows), {})["sample"]["n"] == 9


def test_sealed_decides_only_with_enough_trades():
    led = dict(rows=_led([50] * 8 + [-30] * 2))
    assert V.state(SW, _cfg(), led, dict(result=dict(n=9, ret_pct=-3.0)))["status"] == "pass"
    s = V.state(SW, _cfg(), led, dict(result=dict(n=10, ret_pct=-0.1))); assert s["status"] == "fail" and s["checks"]["sealed"] is False
    assert V.state(SW, _cfg(), led, dict(result=dict(n=10, ret_pct=0.5)))["checks"]["sealed"] is True


def test_plan_only_shown_never_decides():
    rows = _led([50] * 8 + [-30] * 2); rows["r0"]["decision"] = "plan"
    s = V.state(SW, _cfg(), dict(rows=rows), {}); assert s["plan_only"]["n"] == 1 and s["status"] == "pass"


def test_freeze_stays_on_fail(tmp_path):
    cfg = dict(_cfg(), freeze=dict(on=True, strategy="f", until_n=10, since="2026-10-21"))
    s = FZ.state(str(tmp_path), cfg, dict(rows=_led([100] * 5 + [-20] * 5)))
    assert s["frozen"] and s["verdict"] == "fail" and "동결 유지" in s["why"]
    s = FZ.state(str(tmp_path), cfg, dict(rows=_led([50] * 8 + [-30] * 2)))
    assert not s["frozen"] and s["verdict"] == "pass"
    bad = json.loads(json.dumps(cfg)); bad["verdict"]["criteria"]["n_min"] = 5
    assert FZ.state(str(tmp_path), bad, dict(rows=_led([50] * 10)))["frozen"]


def test_observation_only():
    src = open(os.path.join(SW, "lib", "learn", "verdict.py")).read()
    assert "LIVE = False" in src and "open(p, \"w\")" not in src and "jdump" not in src and "os.replace" not in src


def test_pace_flags_a_silent_signal_path():
    import pandas as pd
    cfg = _cfg(); t0 = pd.Timestamp("2026-10-21", tz="UTC")
    p = V.pace(SW, cfg, dict(rows={}), t0 + pd.Timedelta(hours=20)); assert p["status"] == "ok" and p["n"] == 0
    p = V.pace(SW, cfg, dict(rows={}), t0 + pd.Timedelta(days=5)); assert p["status"] == "gap" and p["expected"] == 4.2
    p = V.pace(SW, cfg, dict(rows=_led([1] * 3)), t0 + pd.Timedelta(days=5)); assert p["status"] == "ok" and p["eta"] is not None


# Second, evidence-only verdict (owner 2026-10-22): the same fade on the 15 extra coins. Registered before any extra-coin forward row settled.
PINNED_X = dict(strategy="liquidation_cascade_fade@x", since="2026-10-22",
                criteria=dict(n_min=30, mean_bp_min=10.0, win_min=0.52, pf_min=1.2, max_consec_losses=6, sealed_min_n=None, loss_le_win=True))
PINNED_X_SHA = "27c941005353e55bbb72c9e4a8eccf0c40f6dff7a9cbf68ba8c6de6a3e12ee55"
LIVE_X_SHA = "105fe6c05bc0ad111a3ffa54884e1b77834c668d3fdcb49b9ffddd59f4b8b3aa"           # 2026-10-27 re-registration (same as the base)


def test_extra_verdict_matches_registration_and_never_touches_the_base():
    c = json.load(open(os.path.join(SW, "config", "scoring.json"))); v = c["verdict_x"]
    assert dict(strategy=v["strategy"], since=v["since"], criteria=v["criteria"]) == dict(PINNED_X, criteria=dict(PINNED_X["criteria"], sample_exit="original", consec_unit="event"))
    assert v["sha256"] == V.digest(v) == LIVE_X_SHA and v["history"][0]["sha256"] == PINNED_X_SHA and v["status"] == "proposed" and len(v["coins"]) == 15 and v["reading"]
    assert c["freeze"]["strategy"] == c["verdict"]["strategy"] != v["strategy"]           # the freeze still counts base rows only
    assert V.state(SW, _cfg(), dict(rows=_led([50] * 12, k="f@x")), {})["sample"]["n"] == 0   # base verdict ignores extra-coin rows


def _cfg_x(**kw):
    v = dict(strategy="f@x", since="2026-10-21", criteria=dict(PINNED_X["criteria"], n_min=10, **kw))
    return dict(verdict_x=dict(v, sha256=V.digest(v), rate_per_day=2.0))


def test_extra_verdict_loss_rule_and_sealed_never_decides():
    s = V.state(SW, _cfg_x(), dict(rows=_led([50] * 8 + [-30] * 2, k="f@x")), dict(result=dict(n=50, ret_pct=-5.0)), key="verdict_x")
    assert s["status"] == "pass" and s["checks"]["sealed"] is None and s["evidence_only"] and "기본 판정" in s["why"]
    s = V.state(SW, _cfg_x(), dict(rows=_led([60] * 7 + [-100] * 3, k="f@x")), {}, key="verdict_x")   # mean +12, win 70%, PF 1.4, but losses bigger
    assert s["status"] == "fail" and s["checks"]["loss_le_win"] is False and all(s["checks"][x] for x in ("mean_bp", "win", "pf", "consec"))
    assert "경고" in s["why"] and "동결은 그대로" in s["why"]
    assert V.state(SW, {}, dict(rows={}), {}, key="verdict_x")["status"] == "invalid"


def test_extra_pace_uses_its_own_rate():
    import pandas as pd
    t0 = pd.Timestamp("2026-10-21", tz="UTC")
    p = V.pace(SW, _cfg_x(), dict(rows={}), t0 + pd.Timedelta(days=5), key="verdict_x")
    assert p["expected"] == 10.0 and p["status"] == "gap"


# Early stop for futility (owner 2026-10-22), registered with 2 settled rows seen. Changing it needs the owner's approval and a new hash.
PINNED_F = dict(min_n=10, assume_mean_bp=39.5, assume_win=0.75)
PINNED_F_SHA = "f4f03a10b73caad469e94334c744fc8373118b03d5df73594e348fec485ae299"


def _cfg_f(**fk):
    v = dict(strategy="f", since="2026-10-21", criteria=dict(PINNED["criteria"]))
    v["futility"] = dict(PINNED_F, **fk); v["futility"]["sha256"] = V.futility_digest(v); v["sha256"] = V.digest(v)
    return dict(verdict=v)


def test_futility_registration_pinned():
    v = json.load(open(os.path.join(SW, "config", "scoring.json")))["verdict"]
    assert {k: v["futility"][k] for k in PINNED_F} == PINNED_F and v["futility"]["sha256"] == V.futility_digest(v) == PINNED_F_SHA
    assert v["futility"]["seen_at_registration"]["n"] == 2 and v["sha256"] == LIVE_SHA            # futility's own hash survives the 2026-10-27 re-registration


def test_futility_certain_and_projected():
    alive = V.state(SW, _cfg_f(), dict(rows=_led([-30] * 5)), {})
    assert alive["status"] == "insufficient" and alive["futility"]["status"] == "alive"              # 5 losses: not yet, and under min_n
    s = V.state(SW, _cfg_f(), dict(rows=_led([-10] * 7)), {})                                          # 7 losses in a row > 6
    assert s["status"] == "futile" and s["futility"]["hit"] == ["consec"] and "연패" in s["why"]
    rows = _led([-10, -10, 50] * 7)                                                                    # 21 trades, 14 losses, runs of 2: 30 - 17 = 13 allowed
    s = V.state(SW, _cfg_f(), dict(rows=rows), {}); assert s["status"] == "futile" and "wins" in s["futility"]["hit"] and "consec" not in s["futility"]["hit"]
    rows = _led([-60, 20] * 6)                                                                         # 12 trades, mean -20: (-240 + 18 x 39.5) / 30 = 15.7 >= 10, alive
    assert V.state(SW, _cfg_f(), dict(rows=rows), {})["futility"]["status"] == "alive"
    rows = _led([-120, 20] * 10)                                                                       # 20 trades, sum -1000: (-1000 + 10 x 39.5) / 30 = -20 < 10
    s = V.state(SW, _cfg_f(), dict(rows=rows), {}); assert s["status"] == "futile" and "mean_proj" in s["futility"]["hit"]
    assert V.state(SW, _cfg_f(), dict(rows=_led([50] * 31)), {})["status"] == "pass"                   # at n_min the normal verdict decides


def test_futility_changed_after_registration_is_ignored():
    c = _cfg_f(); c["verdict"]["futility"]["assume_mean_bp"] = 5.0                                     # made stricter after the fact: hash breaks
    s = V.state(SW, c, dict(rows=_led([-10] * 7)), {})
    assert s["status"] == "insufficient" and s["futility"]["status"] == "invalid"


def test_freeze_and_readiness_treat_futile_as_a_fail():
    from learn import readiness as R
    st = R.steps(dict(freeze=dict(frozen=True), verdict=dict(status="futile", why="x"), shadow={}))
    assert next(x for x in st if x["step"] == "사전 등록 판정")["state"] == "blocked"
    m, mem = R.alerts(dict(verdict=dict(status="insufficient"), pace={}, shadow=dict(summary={}, gate={}, go_live_gate={})), {})
    m, _ = R.alerts(dict(verdict=dict(status="futile", why="w"), pace={}, shadow=dict(summary={}, gate={}, go_live_gate={})), mem)
    assert len(m) == 1 and "futile" in m[0]


def test_extra_verdict_futility_registered():
    vx = json.load(open(os.path.join(SW, "config", "scoring.json")))["verdict_x"]
    assert vx["futility"]["min_n"] == 10 and vx["futility"]["assume_mean_bp"] == 49.7 and vx["futility"]["sha256"] == V.futility_digest(vx)
    assert vx["sha256"] == LIVE_X_SHA



def test_original_exit_sample_and_event_losing_run():
    """sample_exit 'original' reads orig_out; consec_unit 'event' counts losing cascades (rows within an hour = one event)."""
    v = dict(strategy="f", since="2026-10-21", criteria=dict(LIVE_CRIT, n_min=4)); cfg = dict(verdict=dict(v, sha256=V.digest(v)))
    rows = _led([-50, -50, -50, 40, 40])                                       # five rows one minute apart: one event, sum -70
    for r in rows.values(): r["orig_out"] = dict(r["rule_out"]); r["rule_out"] = dict(ret_bp=999.0, win=True)
    s = V.state(SW, cfg, dict(rows=rows), {})
    assert s["sample_exit"] == "orig_out" and s["sample"]["mean_bp"] == -14.0 and s["sample"]["max_consec_losses"] == 1 and s["sample"]["max_consec_losses_trades"] == 3
    rows2 = {k: dict(r) for k, r in rows.items() if "orig_out" not in r}
    assert V.state(SW, cfg, dict(rows=_led([10] * 5)), {})["sample"]["n"] == 0                  # rows without orig_out are not counted


def test_ledger_original_exit_holds_four_bars_with_a_far_stop():
    import pandas as pd
    from learn import ledger as LG
    idx = pd.date_range("2026-10-27 00:00", periods=6, freq="15min", tz="UTC")
    bars = pd.DataFrame(dict(open=[100, 99, 98, 97, 102, 103], high=[101, 100, 99, 98, 103, 104], low=[99, 97, 96, 95, 101, 102], close=[99, 98, 97, 101, 103, 103]), index=idx)
    r = dict(px=100.0, atr=0.01, side=1, cost=0.0)
    o = LG.outcome(r, bars, LG.ORIG)
    assert o["why"] == "time" and o["bars"] == 4 and o["ret_bp"] == 100.0                       # out at the 4th bar's close, the -5% dip is far from the 20% stop
    assert LG.outcome(r, bars, dict(LG.ORIG, sl_frac=0.03))["why"] == "stop"


def test_squeeze_verdict_registered():
    v = json.load(open(os.path.join(SW, "config", "scoring.json")))["verdict_sq"]
    assert v["strategy"] == "oi_funding_squeeze" and v["criteria"]["consec_unit"] == "event" and v["sha256"] == V.digest(v) and v["status"] == "proposed"
    assert V.state(SW, None, dict(rows={}), {}, key="verdict_sq")["status"] == "insufficient"


def test_quant_verdict_reads_paper_fills_since_and_is_pinned(tmp_path):
    """verdict_q (owner 2026-10-29): '<strategy>@quant:<book>' reads state/quant/trades.jsonl of that book and strategy only."""
    import json as J
    sw = str(tmp_path); os.makedirs(f"{sw}/state/quant", exist_ok=True)
    rows = [dict(book="b1", strategy="orb", coin="BTC", side=1, signal_bar=f"2026-10-{d} 14:00:00+00:00", net_bp=x) for d, x in ((29, 50), (30, 20), (31, -10))]
    rows += [dict(book="b2", strategy="orb", coin="ETH", side=1, signal_bar="2026-10-30 14:00:00+00:00", net_bp=99), dict(book="b1", strategy="liq_fade", coin="SOL", side=1, signal_bar="2026-10-30 15:00:00+00:00", net_bp=99)]
    open(f"{sw}/state/quant/trades.jsonl", "w").write("\n".join(J.dumps(r) for r in rows) + "\n")
    v = dict(strategy="orb@quant:b1", since="2026-10-30", criteria=dict(n_min=2, mean_bp_min=5.0, win_min=0.42, pf_min=1.1, max_consec_losses=8, sealed_min_n=None))
    v["sha256"] = V.digest(v); v["tails"] = {"pass": "실돈 편입은 운영자 결정"}
    st = V.state(sw, dict(verdict_q=v), key="verdict_q")
    assert st["sample"]["n"] == 2 and st["sample"]["mean_bp"] == 5.0 and st["status"] == "pass" and st["why"].endswith("실돈 편입은 운영자 결정")
    live = J.load(open(os.path.join(SW, "config", "scoring.json")))["verdict_q"]
    assert live["strategy"] == "orb@quant:lighter_quant" and live["since"] == "2026-10-30" and live["sha256"] == V.digest(live) == "70c1dff40525cc7a5ee11c68139a5bde2efa7c0bdf4701704f89b137cb8e7bd7"


def test_ready_needs_events_post_registration_and_sealed():
    """Audit F06: a pass on 30 rows from 8 cascades, some before registration, with no sealed sample, is not money-ready."""
    import copy
    rows = {str(i): dict(strategies=["s"], done=True, at=f"2026-10-{21 + i // 5:02d}T{i % 5:02d}:00:00", ts=1.0e9 + (i // 4) * 1e5 + i,
                         orig_out=dict(ret_bp=40.0 if i % 4 else -20.0, win=bool(i % 4))) for i in range(30)}
    crit = dict(n_min=30, mean_bp_min=10.0, win_min=0.55, pf_min=1.2, max_consec_losses=6, sealed_min_n=10, sample_exit="original")
    v = dict(strategy="s", since="2026-10-21", registered="2026-10-23", criteria=crit); v["sha256"] = V.digest(v)
    st = V.state(sw="/nonexistent", cfg=dict(verdict=v), ledger=dict(rows=rows), sealed=dict(result=dict(n=0)))
    assert st["status"] == "pass" and not st["ready"]["ok"]
    assert any(b.startswith("등록(2026-10-23) 이후 표본") for b in st["ready"]["blockers"])
    assert "봉인 표본 0/10" in st["ready"]["blockers"]


def test_decision_b_events_and_event_lower_bound():
    # 12 trades, 2 minutes apart = one event: enough trades, not enough events -> insufficient however good
    s = V.state(SW, _cfg(events_min=3, event_lb_sigma=1.28), dict(rows=_led([50] * 12)), {})
    assert s["status"] == "insufficient" and "독립 사건 1/3" in s["why"] and s["ready"]["events_min"] == 15
    # 4 events 2 h apart: steady winners clear the bound
    rows = {}
    for e in range(4): rows.update(_led([50, 40, 60], start=e * 120))
    s = V.state(SW, _cfg(events_min=3, event_lb_sigma=1.28), dict(rows=rows), {})
    assert s["status"] == "pass" and s["checks"]["event_lb"] and s["sample"]["event_lb_bp"] > 0
    # same mean per trade, but one huge event carries it: every other check passes, the event bound fails
    rows = {}
    for e, xs in enumerate([[500, 400, 300], [-60, 20, 10], [-70, 20, 15], [-80, 25, 10]]): rows.update(_led(xs, start=e * 120))
    s = V.state(SW, _cfg(events_min=3, event_lb_sigma=1.28, max_consec_losses=99), dict(rows=rows), {})
    assert s["status"] == "fail" and s["checks"]["event_lb"] is False and s["checks"]["mean_bp"]


def test_alt_reference_never_changes_the_verdict():
    """orig_al (base) / orig_obs (extra) are shown next to the verdict, never read by a check (2026-11-01)."""
    v = dict(strategy="f", since="2026-10-21", criteria=dict(LIVE_CRIT, n_min=4)); cfg = dict(verdict=dict(v, sha256=V.digest(v)))
    rows = _led([-50, -50, -50, 40, 40])
    for r in rows.values(): r["orig_out"] = dict(r["rule_out"])
    a = V.state(SW, cfg, dict(rows=rows), {})
    for r in rows.values(): r["orig_al"] = dict(ret_bp=500.0, win=True)
    b = V.state(SW, cfg, dict(rows=rows), {})
    assert a["status"] == b["status"] and a["sample"] == b["sample"] and a["alt"] is None
    assert b["alt"]["n"] == 5 and b["alt"]["mean_bp"] == 500.0 and "백테스트 시계, 판정 아님" in b["why"]
