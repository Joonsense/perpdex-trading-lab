import json, os, re
import numpy as np, pandas as pd
from lab import quant_kit as Q, crash_portfolio as CPF, crash_review as CRV

SW = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))


def test_paper_only():
    for f in ("lib/lab/quant_kit.py", "lib/lab/crash_portfolio.py", "lib/lab/crash_review.py"):
        s = open(os.path.join(SW, f)).read(); assert re.search(r"^LIVE = False\b", s, re.M), f
        for w in ("/exchange", "sendTx", "create_order", "private_key", "plans.json", "claude", "anthropic"): assert w not in s, (w, f)
    for f in ("bin/micro_scalp.py", "lib/micro_scalp/core.py", "bin/zoo.py", "bin/live.py"):
        s = open(os.path.join(SW, f)).read(); assert "quant_kit" not in s and "crash_review" not in s, f


def test_risk_metrics_basic():
    r = np.array([0.1, -0.05, 0.02, -0.1, 0.03] * 20)
    m = Q.risk_metrics(r, 5.0)
    assert m["max_dd"] < 0 and m["var95"] >= 0 and m["cvar95"] >= m["var95"] and m["cvar99"] >= m["cvar95"] - 1e-12
    assert abs(m["omega"] - r[r > 0].sum() / -r[r < 0].sum()) < 0.01


def test_gpd_recovers_exponential_tail():
    rng = np.random.default_rng(0); r = -rng.exponential(0.02, 20000)    # exponential losses = GPD with xi 0
    t = Q.gpd_tail(r, per_year=20.0)
    assert t["status"] == "ok" and abs(t["xi"]) < 0.08 and abs(t["beta"] - 0.02) < 0.004
    assert t["loss_1_in_5y"] < t["loss_1_in_10y"] < t["loss_1_in_20y"]


def test_psr_mintrl_dsr():
    rng = np.random.default_rng(1); good = rng.normal(0.01, 0.05, 400); none = rng.normal(0.0, 0.05, 400)
    assert Q.psr(good) > 0.95 and 0.05 < Q.psr(none) < 0.95 or Q.psr(none) < 0.95
    n = Q.min_trl(good); assert n and n < 400
    assert Q.expected_max_sr(100, 0.01) > Q.expected_max_sr(10, 0.01) > 0
    d = Q.dsr(good, 1000, 0.04); assert d["dsr"] < d["psr0"]


def test_sprt_decides():
    rng = np.random.default_rng(2)
    assert Q.sprt(rng.normal(0.02, 0.05, 300), 0.02, 0.05)["status"] == "엣지 있음 채택"
    assert Q.sprt(rng.normal(-0.01, 0.05, 300), 0.02, 0.05)["status"] == "엣지 없음 채택"
    assert Q.sprt(np.zeros(0), 0.02, 0.05)["status"] == "계속 관찰"


def test_bayes_and_beta():
    prior = np.random.default_rng(3).normal(0.02, 0.05, 100)
    a = Q.bayes_edge(prior, np.array([])); b = Q.bayes_edge(prior, np.full(50, -0.05))
    assert a["live_n"] == 0 and b["p_pos"] < a["p_pos"] and abs(a["post_mean"] - a["prior_mean"]) < 1e-9
    w = Q.beta_win(0.6, 0, 6); assert w["post_win"] < 0.6


def test_sizing_and_growth():
    r = np.array([0.1, -0.08] * 30)
    th = Q.sizing_policy(r, "throttle", 1.0, cap=1.0); fx = Q.sizing_policy(r, "fixed", 1.0, cap=1.0)
    dd = lambda e: (e / np.maximum.accumulate(np.r_[1.0, e])[1:] - 1).min()
    assert dd(th) >= dd(fx)
    R = np.c_[np.array([0.05, -0.01] * 50), np.array([0.0, -0.01] * 50)]
    assert Q.max_growth_w(R, 1.0)[0] == 1.0 and abs(Q.simplex_grid(3, 0.5).sum(axis=1) - 1).max() < 1e-12


def _trades(n, mean, seed, start="2021-10-05"):
    rng = np.random.default_rng(seed)
    t = pd.to_datetime(pd.Timestamp(start, tz="UTC").value + np.sort(rng.integers(0, int(1.5e17), n)), utc=True)
    per = np.where(t < pd.Timestamp("2023-10-01", tz="UTC"), "2021-10..22-09", "2024-10..25-09")
    return pd.DataFrame(dict(entry=t, coin="BTC", period=per, bp=rng.normal(mean, 300, n)))


def test_portfolio_and_review_run(tmp_path, monkeypatch):
    os.makedirs(tmp_path / "state/lab")
    (tmp_path / "state/lab/trials.jsonl").write_text("\n".join(json.dumps(dict(is_=dict(win=0.5 + i / 100, mean_bp=i, avg_win_bp=100, avg_loss_bp=90))) for i in range(10)))
    monkeypatch.setattr(CPF, "NSIM", 200); monkeypatch.setattr(CPF, "NRESAMPLE", 10)
    tr = {"lighter_crash": _trades(200, 80, 1), "lighter_crash_b2": _trades(250, 60, 2), "lighter_crash4h": _trades(60, 300, 3)}
    tr["lighter_crash_b2"] = pd.concat([tr["lighter_crash"], tr["lighter_crash_b2"]]).sort_values("entry").reset_index(drop=True)
    from lab import montecarlo as MC
    monkeypatch.setattr(MC, "NSIM", 200)
    MC.run(str(tmp_path), events={b: MC.group_events(t) for b, t in tr.items()})
    pf = CPF.run(str(tmp_path), trades=tr)
    assert set(pf["alloc"]) >= {"지금 (각 0.2)", "최대 성장 (켈리)"} and pf["alloc"]["지금 (각 0.2)"]["max_gross"] <= 0.6 * 6
    assert pf["overlap"]["pairs"]["lighter_crash~lighter_crash_b2"]["share_of_a"] == 1.0
    knob = {h: dict(registered="5.4|0.028", grid={}, share_positive=1.0, registered_rank=1, n_neighbours=24,
                    one_knob=dict(rule="x", n_events=10, mean=0.01, t=1.0), one_knob_keeps=0.9, one_knob_t_vs_registered=(1, 2)) for h in ("1h", "4h")}
    rv = CRV.run(str(tmp_path), knob=knob)
    assert all(j["verdict"] in ("통과", "주의", "탈락") for js in rv["books"].values() for j in js)
    assert any("한 손잡이" in x for x in rv["recommend"]) and rv["research_only"] is True


def test_max_gross_overlap():
    t = pd.DataFrame(dict(entry=pd.to_datetime(["2024-01-01 00:00", "2024-01-01 00:30", "2024-01-01 02:00"], utc=True)))
    assert CPF.max_gross({"lighter_crash": t, "lighter_crash4h": t}, {"lighter_crash": 0.2, "lighter_crash4h": 0.2}) == 0.8   # 02:00: both 1 h trades closed, three 4 h + one 1 h open
