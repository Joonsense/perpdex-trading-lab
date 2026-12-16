"""Strategy lab (research / paper): reflection rules, run priority, and that the lab never reaches trading code. Fixed inputs."""
import os, re, sys
import pandas as pd
HERE = os.path.dirname(os.path.abspath(__file__)); SW = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, os.path.join(SW, "lib"))
from lab import reflect as RF, families as FA   # noqa: E402


def test_reflection_rules():
    c = lambda n, ok: dict(name=n, value=0, need="", ok=ok)
    assert RF.reflect(dict(status="candidate", checks=[c("뒤 구간 표본", True)]), False)["next"] == "observe"
    assert RF.reflect(dict(status="hold", holdout_note="holdout 4건 < 10건"), False)["next"] == "recheck"
    r = RF.reflect(dict(status="fail", stage="in_sample", is_=dict(n=200, win=0.6, mean_bp=-3.0)), False)
    assert r["diagnosis"] == "자주 이기지만 크게 짐" and r["next"] == "refine"
    assert RF.reflect(dict(status="fail", stage="in_sample", is_=dict(n=200, win=0.4, mean_bp=1.0)), True)["next"] == "retire"
    r = RF.reflect(dict(status="fail", stage="in_sample", is_=dict(n=200, win=0.6, mean_bp=23.0, avg_win_bp=140.0, avg_loss_bp=158.0)), False)
    assert r["diagnosis"] == "이기지만 평균 손실이 더 큼" and r["next"] == "refine"
    assert RF.reflect(dict(status="fail", stage="in_sample", is_=dict(n=200, win=0.5, mean_bp=2.0, avg_win_bp=100.0, avg_loss_bp=110.0)), False)["diagnosis"] == "비용 후 엣지 없음"
    assert RF.reflect(dict(status="fail", stage="in_sample", is_=dict(n=300, win=0.4, mean_bp=14.0, pf=1.1, avg_win_bp=240.0, avg_loss_bp=190.0)), False)["diagnosis"] == "엣지가 얇음 (PF 미달)"
    s = RF.reflect(dict(status="fail", stage="out_of_sample", checks=[c("승률 유지", False), c("다른 코인 15개", False)]), False)
    assert s["next"] == "retire" and "일반화 안 됨" in s["lesson"] and "과적합" in s["lesson"]


def test_priority_and_families_shape():
    import importlib.util
    spec = importlib.util.spec_from_file_location("labcli", os.path.join(SW, "bin", "lab.py")); L = importlib.util.module_from_spec(spec); spec.loader.exec_module(L)
    now = str(pd.Timestamp.now("UTC"))
    st = dict(families={k: dict(last_at=now, reflection=dict(next="retire")) for k in FA.FAMILIES})
    assert L.pick(st, 3) == []
    k0 = next(iter(FA.FAMILIES)); st["families"].pop(k0)
    k1 = list(FA.FAMILIES)[1]; st["families"][k1]["reflection"]["next"] = "refine"
    assert L.pick(st, 2) == [(0, k0, False), (1, k1, True)]
    for k, (fn, tf, grid, grid2, needs, hyp) in FA.FAMILIES.items():
        assert callable(fn) and tf in ("5m", "15m", "1h", "4h") and 1 <= len(grid) <= 12 and len(grid2) <= 18 and hyp


def test_lab_is_paper_only_and_not_read_by_trading_code():
    for f in ("bin/lab.py", "lib/lab/engine.py", "lib/lab/families.py", "lib/lab/reflect.py"):
        s = open(os.path.join(SW, f)).read(); assert re.search(r"^LIVE = False\b", s, re.M), f
        for w in ("/exchange", "sendTx", "create_order", "private_key", "plans.json", "state/zoo/state.json"): assert w not in s, (w, f)
    for f in ("bin/shadow.py", "bin/zoo.py", "lib/zoo/live.py", "bin/micro_scalp.py", "bin/quant.py", "bin/hedge_volume.py"):
        s = open(os.path.join(SW, f)).read(); assert "state/lab" not in s and "from lab" not in s, f


def test_dossier_attribution_and_history(tmp_path):
    import json, numpy as np
    from learn import dossier as DS
    d = pd.DataFrame(dict(pnl=[0.01, 0.012, -0.004, 0.009, -0.02, 0.011, 0.01, -0.003, 0.008, 0.01], bars=[2] * 10,
                          f_vol=["high"] * 6 + ["low"] * 4, side_lbl=["long"] * 10, coin=["BTC"] * 10))
    d["win"] = (d.pnl > 0).astype(int)
    a = DS.attribution(d)
    assert a["n"] == 10 and a["best"][0]["bucket"] in ("high", "long") and any(x["bucket"] == "low" for x in a["dims"]["변동성"])
    assert "이익은" in DS._story(a)
    scores = [dict(strategy_id="a", status="candidate", final_score=4.0, reasons=["지금 열린 신호 없음"], expected_edge_bps=40.0, win_rate=0.7)]
    v1 = DS.build(scores, None, None, {}, {}, {}, {}, {})
    assert v1["a"]["why_alive"] and v1["a"]["why_out"] == ["점수: 지금 열린 신호 없음"]
    pj, ph = str(tmp_path / "d.json"), str(tmp_path / "h.jsonl")
    assert DS.record(v1, pj, ph, "t1") >= 1                                              # first sight is recorded
    assert DS.record(v1, pj, ph, "t2") == 0                                              # nothing changed
    v2 = DS.build([dict(scores[0], status="paused", reasons=["엣지 약화"])], None, None, {}, {}, {}, {}, {})
    assert DS.record(v2, pj, ph, "t3") == 1
    last = [json.loads(x) for x in open(ph)][-1]
    assert last["field"] == "status" and last["frm"] == "candidate" and last["to"] == "paused" and "엣지 약화" in " ".join(last["why_out"])


def test_near_miss_waits_for_samples_instead_of_more_grids():
    c = lambda n, ok: dict(name=n, value=0, need="", ok=ok)
    r = dict(status="fail", stage="out_of_sample", proposal=dict(dim="session", bucket="asia", considered=6, label="세션 asia"),
             checks=[c("뒤 구간 표본", False), c("우연 아님", False), c("뒤 구간 손실 ≤ 이익", True), c("다른 코인 15개", True), c("월별 이익", True)])
    out = RF.reflect(r, False)
    assert out["next"] == "wait_sample" and "condition" not in out


def test_tilt_sizes_up_only_when_all_three_samples_agree():
    import numpy as np
    from learn import tilt as TL
    def sample(n, neg_mean, rest_mean, seed):
        rng = np.random.default_rng(seed)
        f = np.where(np.arange(n) % 3 == 0, "neg", "norm")
        r = np.where(f == "neg", neg_mean, rest_mean) + np.where(np.arange(n) % 2 == 0, 0.002, -0.0015)
        return r, pd.DataFrame(dict(f_fund=f))
    good = {k: sample(300, 0.004, 0.0005, i) for i, k in enumerate(("is", "oos", "other"))}
    t = TL.fit_one(good)
    assert t["status"] == "adopted" and t["tilt"]["label"] == "펀딩 neg"
    assert TL.multiplier({"a": t}, "a", dict(fund="neg"))[0] == TL.WEIGHT and TL.multiplier({"a": t}, "a", dict(fund="norm"))[0] == 1.0
    bad = dict(good, other=sample(300, -0.001, 0.0005, 9))                            # the extra coins disagree: no size-up
    assert TL.fit_one(bad)["status"] == "none"


def test_no_size_up_for_a_strategy_that_loses():
    import numpy as np
    from learn import tilt as TL
    def sample(n, neg_mean, rest_mean):
        f = np.where(np.arange(n) % 3 == 0, "neg", "norm")
        r = np.where(f == "neg", neg_mean, rest_mean) + np.where(np.arange(n) % 2 == 0, 0.002, -0.0015)
        return r, pd.DataFrame(dict(f_fund=f))
    losing = {k: sample(300, 0.0, -0.002) for k in ("is", "oos", "other")}             # the bucket only loses less
    assert TL.fit_one(losing)["status"] == "none"
