"""Live readiness (lib/learn/readiness.py): alerts only on decisions and bad news, once per transition. Fixed fixtures."""
import os, sys
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, os.path.join(HERE, "..", ".."))
sys.path.insert(0, os.path.join(HERE, "..", "..", "lib"))
from learn import readiness as R, notify as NT  # noqa: E402

GL = dict(min_closed=20, max_blind_s=60.0, max_abort_share=0.1)


def S(v="insufficient", g="insufficient", pace="ok", blind=0.0, abort=None, tried=0):
    return dict(verdict=dict(status=v, why=f"v {v}"), pace=dict(status=pace, why="p"),
                shadow=dict(summary=dict(blind_max_s=blind, abort_share=abort, tried=tried), gate=dict(status=g, why=f"g {g}"), go_live_gate=GL))


def test_first_run_only_remembers_and_normal_is_silent():
    m, mem = R.alerts(S(), {})
    assert m == [] and mem["verdict"] == "insufficient" and mem["pace"] == "ok"
    for _ in range(3):
        m, mem = R.alerts(S(), mem); assert m == []


def test_decisions_alert_once():
    _, mem = R.alerts(S(), {})
    m, mem = R.alerts(S(v="pass"), mem); assert len(m) == 1 and "판정: pass" in m[0]
    m, mem = R.alerts(S(v="pass"), mem); assert m == []
    m, mem = R.alerts(S(v="pass", g="fail"), mem); assert len(m) == 1 and "관문: fail" in m[0]


def test_bad_news_and_recovery():
    _, mem = R.alerts(S(), {})
    m, mem = R.alerts(S(pace="gap"), mem); assert len(m) == 1 and "너무 적음" in m[0]
    m, mem = R.alerts(S(pace="ok"), mem); assert len(m) == 1 and "정상" in m[0]
    m, mem = R.alerts(S(blind=75.0), mem); assert len(m) == 1 and "끊김" in m[0]
    m, mem = R.alerts(S(blind=75.0), mem); assert m == []
    m, mem = R.alerts(S(abort=0.5, tried=4), mem); assert m == []                    # under 5 tries: not judged
    m, mem = R.alerts(S(abort=0.5, tried=6), mem); assert len(m) == 1 and "진입 실패" in m[0]


def test_milestone_text_passes_through_notify():
    assert NT.text(dict(kind="milestone", text="x")) == "x"


def test_snapshot_never_raises_on_an_empty_tree(tmp_path):
    os.makedirs(tmp_path / "config"); os.makedirs(tmp_path / "state" / "learn")
    s = R.snapshot(str(tmp_path))
    assert [x["step"] for x in s["steps"]][0] == "관찰 동결" and "verdict" in s and "shadow" in s


def test_recon_match_missed_extra_and_settling():
    import pandas as pd
    from learn import recon as RC
    t = pd.Timestamp("2026-10-22 00:00", tz="UTC"); now = t + pd.Timedelta(hours=5)
    exp = [dict(coin="BTC", side=1, bar=t), dict(coin="ETH", side=-1, bar=t + pd.Timedelta(hours=1)), dict(coin="SOL", side=1, bar=now - pd.Timedelta(minutes=20))]
    rows = {"a": dict(at=str(t + pd.Timedelta(minutes=17)), symbol="BTC", side=1, strategies=["k"]),
            "b": dict(at=str(t + pd.Timedelta(hours=3)), symbol="XRP", side=1, strategies=["k"]),
            "c": dict(at=str(t + pd.Timedelta(minutes=17)), symbol="ETH", side=-1, strategies=["other"])}
    r = RC.match(exp, rows, "k", now)
    assert r["expected"] == 2 and r["matched"] == 1 and r["young"] == 1 and r["status"] == "missed"
    assert [x["coin"] for x in r["missed"]] == ["ETH"] and [x["coin"] for x in r["extra"]] == ["XRP"] and r["matches"][0]["lag_min"] == 17.0


def test_recon_entries_turn_and_flip():
    import numpy as np, pandas as pd
    from learn import recon as RC
    idx = pd.date_range("2026-10-21", periods=8, freq="15min", tz="UTC")
    fn = lambda df, c: np.array([0, 0, 1, 1, 0, -1, 1, 1])
    e = RC.entries(fn, {}, {"BTC": pd.DataFrame(index=idx)}, idx[0])
    assert [(x["side"], x["bar"]) for x in e] == [(1, idx[2]), (-1, idx[5]), (1, idx[6])]


def test_recon_alert_only_on_new_misses():
    base = S()
    _, mem = R.alerts(dict(base, recon=dict(missed=[], why="ok")), {})
    m, mem = R.alerts(dict(base, recon=dict(missed=[], why="ok")), mem); assert m == []
    miss = [dict(coin="BTC", bar="2026-10-22 00:00")]
    m, mem = R.alerts(dict(base, recon=dict(missed=miss, why="1 missed")), mem); assert len(m) == 1 and "놓침" in m[0]
    m, mem = R.alerts(dict(base, recon=dict(missed=miss, why="1 missed")), mem); assert m == []


def test_extra_verdict_alerts_once_as_evidence():
    _, mem = R.alerts(S(), {})
    s = S(); s["verdict_x"] = dict(status="insufficient", why="x"); m, mem = R.alerts(s, mem); assert m == []
    s["verdict_x"] = dict(status="fail", why="x fail"); m, mem = R.alerts(s, mem); assert len(m) == 1 and "증거" in m[0] and "fail" in m[0]
    m, mem = R.alerts(s, mem); assert m == []


def _H(bad):
    from learn import health as HL
    return dict(venv="venv" not in bad, live_age_s=1.0, feeds={f: dict(age_s=900.0 if f"feed:{f}" in bad else 1.0, last_error="ssl") for f in HL.FEEDS},
                jobs={j: dict(log_age_s=10, stale=False, err_recent=f"job:{j}" in bad) for j in HL.JOB_STALE_S}, bad=list(bad))


def test_health_alerts_on_break_and_on_recovery():
    _, mem = R.alerts(dict(S(), health=_H([])), {})
    m, mem = R.alerts(dict(S(), health=_H(["feed:hyperliquid", "venv"])), mem)
    assert len(m) == 2 and any("hyperliquid 실시간 피드 끊김 15분" in x for x in m) and any("python" in x for x in m)
    m, mem = R.alerts(dict(S(), health=_H(["feed:hyperliquid", "venv"])), mem); assert m == []
    m, mem = R.alerts(dict(S(), health=_H([])), mem); assert sorted(m) == ["[SWAN 점검] 복구: feed:hyperliquid", "[SWAN 점검] 복구: venv"]


def test_health_check_on_a_tree(tmp_path):
    import json, time
    from learn import health as HL
    for d in ("state/live", "logs", ".venv/bin"): os.makedirs(tmp_path / d, exist_ok=True)
    now = time.time()
    json.dump(dict(at=now, feeds=dict(hyperliquid=dict(last=now - 1000, last_error="SSLCertVerificationError"), lighter=dict(last=now - 1))), open(tmp_path / "state/live/now.json", "w"))
    for j in HL.JOB_STALE_S: open(tmp_path / f"logs/{j}.log", "w").write("x"); open(tmp_path / f"logs/{j}.err.log", "w").close()
    for j in HL.CYCLE_OK_S:
        open(tmp_path / f"logs/{j}.log", "w").write(f"cycle_ok {time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(now - 60))}\n"); open(tmp_path / f"logs/{j}.err.log", "w").close()
    open(tmp_path / "logs/signals.err.log", "w").write("python: No such file or directory\n")
    h = HL.check(str(tmp_path), now)
    assert h["bad"] == ["venv", "feed:hyperliquid", "job:signals"]       # no interpreter in the temp tree, HL silent 1000 s, signals err log fresh
    open(tmp_path / ".venv/bin/python", "w").close(); os.utime(tmp_path / "logs/signals.err.log", (now - 4000, now - 4000))
    assert HL.check(str(tmp_path), now)["bad"] == ["feed:hyperliquid"]
    assert HL.LIVE is False


def test_health_procs_alert_is_sent_once():
    h = _H([]); h["procs"] = dict(live=dict(pid=1, exe="/gone/python", exe_ok=False)); h["dash"] = dict(ok=True)
    _, mem = R.alerts(dict(S(), health=_H([])), {})
    m, mem = R.alerts(dict(S(), health=dict(h, bad=["procs"])), mem)
    assert len(m) == 1 and "지워진 python" in m[0] and "live" in m[0]
    m, mem = R.alerts(dict(S(), health=dict(h, bad=["procs"])), mem); assert m == []


def test_forward_decay_alert_after_first_sight():
    band = lambda read: dict(read=read, live_usd=-3.0, p5=-1.2, n=12)
    _, mem = R.alerts(dict(S(), fwd_band=band("표본 부족")), {})
    m, mem = R.alerts(dict(S(), fwd_band=band("감쇠 경보")), mem)
    assert len(m) == 1 and "감쇠" in m[0]
    m, mem = R.alerts(dict(S(), fwd_band=band("범위 안")), mem); assert len(m) == 1 and "복구" in m[0]


def test_health_recovery_only_after_an_announced_problem():
    # 2026-11-01 23:58: data:engine_gap was first seen bad (silent by design), then its recovery was sent with no problem before it
    h = lambda bad: dict(_H(bad), procs={}, dash=dict(ok=True), data=dict(engine_gap=["micro_scalp liq_fade ETH 10-30 00:15"], ledger_stuck=0))
    m, mem = R.alerts(dict(S(), health=h(["data:engine_gap"])), {})
    assert m == []
    m, mem = R.alerts(dict(S(), health=h([])), mem); assert m == []                      # no orphan "복구"
    m, mem = R.alerts(dict(S(), health=h(["data:engine_gap"])), mem); assert len(m) == 1 and "실행 엔진" in m[0]
    m, mem = R.alerts(dict(S(), health=h([])), mem); assert m == ["[SWAN 점검] 복구: data:engine_gap"]
    m, mem = R.alerts(dict(S(), health=h([])), mem); assert m == []
