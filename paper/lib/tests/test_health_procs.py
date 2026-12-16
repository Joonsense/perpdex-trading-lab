import pytest
"""Operations health (lib/learn/health.py): a running job on a deleted executable, the dashboard probe."""
import json, os, sys, types
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path[:0] = [os.path.join(HERE, "..", "..", "lib")]
from learn import health as H  # noqa: E402


@pytest.fixture(autouse=True)
def _no_real_launch_agents(monkeypatch, tmp_path):
    monkeypatch.setattr(H, "LA", str(tmp_path / "no_launch_agents"))   # the machine's parked plists must not leak into tests


def test_deleted_executable_is_one_alert(monkeypatch, tmp_path):
    def run(cmd, **kw):
        if cmd[0] == "launchctl":
            return types.SimpleNamespace(stdout="PID\tStatus\tLabel\n11\t0\tcom.swan.paper.live\n12\t0\tcom.swan.paper.zoo\n-\t0\tcom.swan.paper.lab\n13\t0\tcom.other.x\n")
        return types.SimpleNamespace(stdout={"11": "/gone/python", "12": sys.executable}[cmd[2]] + "\n")
    monkeypatch.setattr(H.subprocess, "run", run)
    monkeypatch.setattr(H, "dash_probe", lambda sw, now: dict(ok=True, secs=1.0, started=now, running=False))
    os.makedirs(tmp_path / "state/live"); json.dump(dict(at=1e9, feeds={}), open(tmp_path / "state/live/now.json", "w"))
    h = H.check(str(tmp_path), now=1e9, machine=True)
    assert set(h["procs"]) == {"live", "zoo"} and h["procs"]["live"]["exe_ok"] is False and h["procs"]["zoo"]["exe_ok"] is True
    assert "procs" in h["bad"] and "dash" not in h["bad"] and "live" in H.text("procs", h) and "zoo" not in H.text("procs", h)


def test_stuck_dashboard_probe_is_bad(monkeypatch, tmp_path):
    monkeypatch.setattr(H, "procs", lambda: {})
    monkeypatch.setattr(H, "dash_probe", lambda sw, now: dict(running=True, started=now - 4 * H.DASH_TIMEOUT_S))
    os.makedirs(tmp_path / "state/live"); json.dump(dict(at=1e9, feeds={}), open(tmp_path / "state/live/now.json", "w"))
    h = H.check(str(tmp_path), now=1e9, machine=True)
    assert h["dash"]["ok"] is False and "dash" in h["bad"] and "멈춤" in H.text("dash", h)
    assert H.LIVE is False


def test_os_noise_in_err_log_is_not_an_error(tmp_path):
    p = tmp_path / "live.err.log"
    p.write_text("Python(46285) MallocStackLogging: can't turn off malloc stack logging because it was not enabled.\n" * 50)
    now = os.path.getmtime(p) + 5
    assert H._err_recent(str(p), now) is False
    p.write_text(p.read_text() + "Traceback (most recent call last):\n")
    assert H._err_recent(str(p), os.path.getmtime(p) + 5) is True
    assert H._err_recent(str(p), os.path.getmtime(p) + H.ERR_RECENT_S + 1) is False
    p.write_text(""); assert H._err_recent(str(p), os.path.getmtime(p)) is False


def test_fade_drought_is_bad_after_66h(tmp_path):
    os.makedirs(tmp_path / "state/learn")
    rows = {"a": dict(at="2026-10-30 02:45:00+00:00", strategies=["liquidation_cascade_fade@x"]), "b": dict(at="2026-10-31 00:00:00+00:00", strategies=["macd_12_26_9"])}
    json.dump(dict(rows=rows), open(tmp_path / "state/learn/ledger.json", "w"))
    t0 = 1793328300.0                                   # 2026-10-30 02:45 UTC
    assert H.fade_gap_h(str(tmp_path), t0 + 40 * 3600) == 40.0
    h = H.check(str(tmp_path), now=t0 + 40 * 3600, machine=False); assert "drought" not in h["bad"]
    h = H.check(str(tmp_path), now=t0 + 70 * 3600, machine=False); assert "drought" in h["bad"] and "70.0" in H.text("drought", h)
    assert H.fade_gap_h(str(tmp_path / "none"), t0) is None


def test_data_quality_catches_the_2026_11_01_defects(tmp_path):
    now = 1_800_000_000.0
    os.makedirs(tmp_path / "state/learn"); os.makedirs(tmp_path / "state/live")
    open(tmp_path / "state/learn/features.csv", "w").write("hour,coin,vol\n2026-10-21T01,BTC,low\n2026-10-21T02,BTC,low,unknown\n")
    m = int(now // 60) * 60
    rows = [dict(at=m - 60 * i, coin=c) for i in range(10) for c in ("BTC", "ETH")] + [dict(at=m - 120, coin="BTC")]
    open(tmp_path / "state/live/minute.jsonl", "w").write("".join(json.dumps(r) + "\n" for r in rows))
    json.dump(dict(rows=dict(a=dict(at="2026-01-01 00:00:00+00:00", done=False), b=dict(at="2026-01-01 00:00:00+00:00", done=True))),
              open(tmp_path / "state/learn/ledger.json", "w"))
    d = H.data_quality(str(tmp_path), now, live_ok=True)
    assert d["csv"] == {"state/learn/features.csv": [3, 4]} and d["minute"]["dup"] == 1 and not d["minute"]["ok"] and d["ledger_stuck"] == 1
    assert "features.csv 3/4" in H.text("data:csv", dict(data=d)) and "중복 1행" in H.text("data:minute", dict(data=d))
    open(tmp_path / "state/learn/features.csv", "w").write("hour,coin,vol,cascade\n2026-10-21T01,BTC,low,na\n")
    assert H.data_quality(str(tmp_path), now, live_ok=True)["csv"] == {}


def test_dash_probe_orphaned_by_a_one_off_check_is_not_stuck(tmp_path, monkeypatch):
    # 2026-11-01: a one-off health.check() from a shell started the probe thread and exited; dash_probe.json kept running=true
    # and the live job's next check read it as "응답 대기 중 멈춤"
    import json, time
    from learn import health as H
    (tmp_path / "state" / "learn").mkdir(parents=True); p = tmp_path / "state" / "learn" / "dash_probe.json"
    now = time.time(); started = []
    monkeypatch.setattr(H.threading, "Thread", lambda target, daemon: type("T", (), {"start": lambda self: started.append(1)})())
    p.write_text(json.dumps(dict(started=now - 400, running=True, pid=2 ** 22 + 12345, ok=True)))
    last = H.dash_probe(str(tmp_path), now)
    assert "running" not in last and started and json.loads(p.read_text())["pid"] == __import__("os").getpid()
    p.write_text(json.dumps(dict(started=now - 400, running=True, pid=__import__("os").getpid(), ok=True)))
    started.clear(); last = H.dash_probe(str(tmp_path), now)
    assert last["running"] and not started               # our own probe still in flight: wait for it


def test_hourly_loop_judged_by_last_cycle_ok_not_log_time(tmp_path):
    import datetime as dt, time
    from learn import health as H
    now = time.time(); iso = lambda t: dt.datetime.fromtimestamp(t, dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    p = tmp_path / "t.log"
    p.write_text(f"cycle_ok {iso(now - 9000)}\nx\ncycle_FAIL {iso(now - 3000)}\ncycle_FAIL {iso(now - 60)}\n")   # log fresh, cycles failing
    assert abs(H._cycle_ok_age(str(p), now) - 9000) < 2 and H._cycle_ok_age(str(p), now) > H.CYCLE_OK_S["tournament"]
    assert H._cycle_ok_age(str(tmp_path / "none.log"), now) is None


def test_engine_gap_names_an_engine_signal_no_engine_acted_on(tmp_path, monkeypatch):
    import json, pandas as pd
    from learn import health as H
    monkeypatch.setattr(H, "GAP_SINCE", "2026-01-01 00:00")
    for d in ("state/micro_scalp", "state/quant"): (tmp_path / d).mkdir(parents=True)
    t = pd.Timestamp("2026-10-30 00:15", tz="UTC"); now = (t + pd.Timedelta(hours=5)).timestamp()
    hdr = "bar,coin,close,atr_pct,z1h,oi1h_pct,oi4h_pct,fund_z,ret4h_pct,liq_progress,liq_met,sqz_progress,sqz_met,liq,sqz"
    w = lambda c, liq, sqz=0: f"{t},{c},1,0.1,-5,-3,0,0,0,1,2,0,0,{liq},{sqz}"
    (tmp_path / "state/micro_scalp/watch.csv").write_text("\n".join([hdr, w("BTC", 1), w("ETH", 1), w("SOL", 1), w("XRP", 0)]) + "\n")
    row = lambda c, sb, **k: json.dumps(dict(strategy="liq_fade", coin=c, signal_bar=str(sb), **k))
    (tmp_path / "state/micro_scalp/trades.jsonl").write_text(row("SOL", t) + "\n" + row("BTC", t + pd.Timedelta("15min")) + "\n")
    (tmp_path / "state/micro_scalp/skips.jsonl").write_text(row("ETH", t, reason="no_price_or_atr") + "\n")   # data, not a decision
    (tmp_path / "state/quant/trades.jsonl").write_text(row("SOL", t + pd.Timedelta("10min")) + "\n" + row("BTC", t + pd.Timedelta("10min")) + "\n")
    (tmp_path / "state/quant/skips.jsonl").write_text(row("ETH", t + pd.Timedelta("10min"), reason="same_side_limit") + "\n")
    g = H.engine_gaps(str(tmp_path), now)       # BTC in micro_scalp only on the next bar: not this signal
    assert sorted(g) == ["micro_scalp liq_fade BTC 10-30 00:15", "micro_scalp liq_fade ETH 10-30 00:15"]
    assert H.engine_gaps(str(tmp_path), (t + pd.Timedelta(hours=1)).timestamp()) == []          # engines still deciding
    assert H.engine_gaps(str(tmp_path), (t + pd.Timedelta(hours=80)).timestamp()) == []         # aged out of the window


def test_parked_jobs_are_not_checked_and_send_no_alert(tmp_path, monkeypatch):
    # owner 2026-11-02 cleanup parked all 13 jobs (plist -> *.plist.disabled-20261102), then micro_scalp + learn came back
    from learn import health as H, readiness as R
    la = tmp_path / "la"; la.mkdir()
    for j in ("zoo", "live", "quant", "dashboard", "signals", "micro_scalp"): (la / f"com.swan.paper.{j}.plist.disabled-20261102").write_text("")
    (la / "com.swan.paper.micro_scalp.plist").write_text("")                   # came back: checked again
    assert H.parked(str(la)) == {"zoo", "live", "quant", "dashboard", "signals"}
    monkeypatch.setattr(H, "LA", str(la))
    monkeypatch.setattr(H, "procs", lambda: {}); monkeypatch.setattr(H, "dash_probe", lambda sw, now: {"ok": False})
    h = H.check(str(tmp_path), now=2e9, machine=True)
    assert not any(k in h["bad"] for k in ("live", "feed:hyperliquid", "job:zoo", "job:quant", "dash", "drought"))
    assert "job:micro_scalp" in h["bad"]                                        # no log: still a real problem
    msgs, mem = R.alerts(dict(health=h, pace=dict(status="ok")), {})
    msgs, mem = R.alerts(dict(health=h, pace=dict(status="gap", why="x")), mem)
    assert not any("너무 적음" in m for m in msgs)
