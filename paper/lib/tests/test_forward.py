"""Forward observation of lab hypotheses (lib/learn/forward.py): auto-join, pre-registration hash, settlement, verdict."""
import json, os, sys
import numpy as np, pandas as pd
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, os.path.join(HERE, "..", "..", "lib"))
from learn import forward as FW  # noqa: E402
from lab import families as FA  # noqa: E402


def _tree(tmp_path, lab_status="hold"):
    for d in ("config", "state/learn", "state/lab", "docs/research"): os.makedirs(tmp_path / d, exist_ok=True)
    last = dict(status=lab_status, params=dict(k=3.5, lag=0.33, H=4), at="2026-10-22", is_=dict(n=59, win=0.576, mean_bp=44.7), oos=dict(n=41, win=0.634, mean_bp=43.9))
    json.dump(dict(families={"btc_lead_lag": dict(tf="15m", last=last), "fade_big": dict(tf="15m", last=dict(last, status="fail"))}),
              open(tmp_path / "state/lab/state.json", "w"))
    return str(tmp_path)


def test_auto_join_criteria_and_hash(tmp_path):
    sw = _tree(tmp_path); now = pd.Timestamp("2026-10-22 00:00", tz="UTC")
    assert FW.sync_watch(sw, now) == ["btc_lead_lag"] and FW.sync_watch(sw, now) == []          # fail never joins, join once
    w = json.load(open(f"{sw}/config/forward_watch.json"))["watch"]["btc_lead_lag"]
    assert w["criteria"] == dict(n_min=30, mean_bp_min=11.0, win_min=0.53, pf_min=1.2, max_consec_losses=6) and w["status"] == "proposed"
    assert FW.verdicts(sw)["btc_lead_lag"]["status"] == "insufficient"
    c = json.load(open(f"{sw}/config/forward_watch.json")); c["watch"]["btc_lead_lag"]["criteria"]["win_min"] = 0.4
    json.dump(c, open(f"{sw}/config/forward_watch.json", "w"))
    assert FW.verdicts(sw)["btc_lead_lag"]["status"] == "invalid"                                # loosened after the fact


def test_scan_settles_like_the_backtest(tmp_path, monkeypatch):
    sw = _tree(tmp_path); FW.sync_watch(sw, pd.Timestamp("2026-01-01", tz="UTC"))
    idx = pd.date_range("2026-01-01", periods=12, freq="15min", tz="UTC")
    cl = np.array([100, 100, 100, 101, 102, 103, 104, 103, 103, 103, 103, 103], float)
    df = pd.DataFrame(dict(close=cl, fund=np.zeros(12)), index=idx)
    pos = np.array([0, 0, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0], float)                               # decided at bar 2, ends at bar 6
    monkeypatch.setitem(FA.FAMILIES, "btc_lead_lag", (lambda d, c, **p: pos[:len(d)],) + FA.FAMILIES["btc_lead_lag"][1:])
    monkeypatch.setattr(FW, "frames", lambda tf, coins, oi: {"SOL": df})
    monkeypatch.setattr(FW, "_cost_side", lambda c: 0.0002)
    r = FW.scan(sw)
    assert r == dict(new=1, settled=1)
    row = list(json.load(open(f"{sw}/state/learn/forward.json"))["rows"].values())[0]
    assert row["entry"] == 100 and row["exit"] == 104 and row["bars"] == 4 and row["ret_bp"] == round((104 / 100 - 1 - 0.0004) * 1e4, 2)
    assert FW.scan(sw) == dict(new=0, settled=0)                                                # idempotent
    lines = [json.loads(x)["kind"] for x in open(f"{sw}/docs/research/chronicle.jsonl")]
    assert "forward_watch" in lines and "forward_row" in lines and "forward_verdict" in lines


def test_wait_sample_joins_too(tmp_path):
    sw = _tree(tmp_path)
    st = json.load(open(f"{sw}/state/lab/state.json"))
    st["families"]["fade_big"]["reflection"] = dict(next="wait_sample")                     # failed, but only on sample size
    json.dump(st, open(f"{sw}/state/lab/state.json", "w"))
    assert sorted(FW.sync_watch(sw, pd.Timestamp("2026-10-22", tz="UTC"))) == ["btc_lead_lag", "fade_big"]
    assert "wait_sample" in json.load(open(f"{sw}/config/forward_watch.json"))["watch"]["fade_big"]["source"]


def test_history_long_enough_for_the_windows():
    assert FW.DAYS["5m"] * 288 >= 5 * 288 + 288 and FW.DAYS["15m"] >= 30                    # min_periods 5 days (5m), 30-day std (15m)


def test_lab_module_picks_up_a_changed_lab_file():
    """The live job keeps a module for days: a lab file changed since it was loaded must be re-imported (stale FAMILIES)."""
    from lab import chronicle as CH
    real = CH.append; CH.append = None; CH._loaded_mtime = -1.0           # as if loaded before the file last changed
    m = FW.lab_module("chronicle")
    assert m.append is not None and m._loaded_mtime == os.path.getmtime(m.__file__)
    m.append = "kept"; assert FW.lab_module("chronicle").append == "kept"   # unchanged file: no re-import
    m.append = real


def test_fast_scan_records_the_entry_path_once_per_bar(tmp_path, monkeypatch):
    sw = _tree(tmp_path)
    st = json.load(open(f"{sw}/state/lab/state.json")); st["families"]["btc_lead_lag"]["tf"] = "5m"; json.dump(st, open(f"{sw}/state/lab/state.json", "w"))
    FW.sync_watch(sw, pd.Timestamp("2026-01-01", tz="UTC"))
    w = json.load(open(f"{sw}/config/forward_watch.json"))["watch"]["btc_lead_lag"]
    assert w["entry_path"] == dict(at_s=60, max_record_lag_s=30, min_n=20, max_decay_share=0.5, basis_mean_bp=43.9, status="proposed")
    idx = pd.date_range("2026-01-01", periods=12, freq="5min", tz="UTC"); df = pd.DataFrame(dict(close=np.linspace(100, 111, 12), fund=np.zeros(12)), index=idx)
    pos = np.array([0] * 11 + [1], float)                                                     # enters on the last (just closed) bar
    monkeypatch.setitem(FA.FAMILIES, "btc_lead_lag", (lambda d, c, **p: pos[:len(d)],) + FA.FAMILIES["btc_lead_lag"][1:])
    monkeypatch.setattr(FW, "frames", lambda tf, coins, oi: {"SOL": df}); monkeypatch.setattr(FW, "_cost_side", lambda c: 0.0002)
    rec = []
    now = idx[-1] + pd.Timedelta("5min") + pd.Timedelta(seconds=4)
    r = FW.scan_fast(sw, now=now, recorder=lambda **kw: rec.append(kw))
    assert r["new"] == 1 and len(rec) == 1 and rec[0]["strategy"] == "btc_lead_lag" and rec[0]["ref_px"] == 111.0 and rec[0]["at"] == str(idx[-1] + pd.Timedelta("5min"))
    assert FW.scan_fast(sw, now=now, recorder=lambda **kw: rec.append(kw))["new"] == 0           # same bar: once
    assert "btc_lead_lag|SOL|" + str(idx[-1]) in json.load(open(f"{sw}/state/learn/forward.json"))["rows"]


def test_entry_path_rule_fails_a_latency_edge(tmp_path):
    sw = _tree(tmp_path)
    st = json.load(open(f"{sw}/state/lab/state.json")); st["families"]["btc_lead_lag"]["tf"] = "5m"; json.dump(st, open(f"{sw}/state/lab/state.json", "w"))
    FW.sync_watch(sw, pd.Timestamp("2026-01-01", tz="UTC"))
    ep = json.load(open(f"{sw}/config/forward_watch.json"))["watch"]["btc_lead_lag"]["entry_path"]
    def rows(adv_bp, n=20, lag=3.0):
        return [dict(signal_id=str(i), coin="SOL", side=1, strategy="btc_lead_lag", lag_s=lag, ref_px=100.0, mids={"0": 100.0, "60": 100.0 * (1 + adv_bp / 1e4)}) for i in range(n)]
    with open(f"{sw}/state/learn/timing.jsonl", "w") as f:
        for r in rows(30.0, n=10): f.write(json.dumps(r) + "\n")
    assert FW.entry_path(sw, "btc_lead_lag", ep)["status"] == "measuring"
    with open(f"{sw}/state/learn/timing.jsonl", "w") as f:
        for r in rows(30.0) + rows(30.0, n=5, lag=120.0): f.write(json.dumps(r) + "\n")          # late recordings do not count
    e = FW.entry_path(sw, "btc_lead_lag", ep)
    assert e["status"] == "latency_edge" and e["n"] == 20 and e["decay_share"] == round(30.0 / 43.9, 3)
    assert FW.verdicts(sw)["btc_lead_lag"]["status"] == "fail" and "지연 엣지" in FW.verdicts(sw)["btc_lead_lag"]["why"]
    with open(f"{sw}/state/learn/timing.jsonl", "w") as f:
        for r in rows(5.0): f.write(json.dumps(r) + "\n")
    assert FW.entry_path(sw, "btc_lead_lag", ep)["status"] == "tradable" and FW.verdicts(sw)["btc_lead_lag"]["status"] == "insufficient"


def test_forward_futility_stops_a_hopeless_watch_early(tmp_path):
    sw = _tree(tmp_path); FW.sync_watch(sw, pd.Timestamp("2026-01-01", tz="UTC"))
    c = json.load(open(f"{sw}/config/forward_watch.json")); c["futility"] = dict(min_n=10); c["futility"]["sha256"] = FW.futility_digest(c["futility"])
    json.dump(c, open(f"{sw}/config/forward_watch.json", "w"))
    def rows(rets):
        return {f"btc_lead_lag|SOL|{i}": dict(family="btc_lead_lag", coin="SOL", side=1, bar=f"2026-01-02 {i // 60:02d}:{i % 60:02d}", done=True, ret_bp=float(x)) for i, x in enumerate(rets)}
    json.dump(dict(rows=rows([-20] * 5)), open(f"{sw}/state/learn/forward.json", "w"))
    v = FW.verdicts(sw)["btc_lead_lag"]; assert v["status"] == "insufficient" and v["futility"]["status"] == "alive"
    json.dump(dict(rows=rows([-20] * 7)), open(f"{sw}/state/learn/forward.json", "w"))                 # 7 losses in a row > 6
    v = FW.verdicts(sw)["btc_lead_lag"]; assert v["status"] == "futile" and "연패" in v["why"]
    json.dump(dict(rows=rows([-150, 40] * 10)), open(f"{sw}/state/learn/forward.json", "w"))           # 20 trades, sum -1100: (-1100 + 10 x 43.9) / 30 < 11
    v = FW.verdicts(sw)["btc_lead_lag"]; assert v["status"] == "futile" and "mean_proj" in v["futility"]["hit"]
    c["futility"]["min_n"] = 5; json.dump(c, open(f"{sw}/config/forward_watch.json", "w"))           # changed after registration: ignored
    v = FW.verdicts(sw)["btc_lead_lag"]; assert v["status"] == "insufficient" and v["futility"]["status"] == "invalid"


def test_live_forward_futility_registered():
    c = json.load(open(os.path.join(HERE, "..", "..", "config", "forward_watch.json")))
    assert c["futility"]["min_n"] == 10 and c["futility"]["sha256"] == FW.futility_digest(c["futility"]) == "c3444bb5eca1d2dc"


def test_retired_watch_is_reported_and_never_scanned(tmp_path, monkeypatch):
    sw = _tree(tmp_path); FW.sync_watch(sw, pd.Timestamp("2026-01-01", tz="UTC"))
    c = json.load(open(f"{sw}/config/forward_watch.json")); c["watch"]["btc_lead_lag"].update(status="retired", retired="2026-10-27", retired_why="x")
    json.dump(c, open(f"{sw}/config/forward_watch.json", "w"))
    monkeypatch.setattr(FW, "frames", lambda tf, coins, oi: (_ for _ in ()).throw(AssertionError("scanned a retired watch")))
    assert FW.scan(sw) == dict(new=0, settled=0)
    v = FW.verdicts(sw)["btc_lead_lag"]; assert v["status"] == "retired" and "관찰 종료" in v["why"]
    assert FW.sync_watch(sw, pd.Timestamp("2026-10-28", tz="UTC")) == []                                   # never re-added


def test_live_lead_lag_watches_retired():
    c = json.load(open(os.path.join(HERE, "..", "..", "config", "forward_watch.json")))
    assert all(c["watch"][k]["status"] == "retired" for k in ("btc_lead_lag", "btc_lead_lag_5m"))
    assert all(c["watch"][k]["sha256"] == FW.digest(k, c["watch"][k]) for k in c["watch"])               # retiring never touches a registration
