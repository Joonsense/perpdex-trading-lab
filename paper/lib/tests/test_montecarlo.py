import json, os, re
import numpy as np, pandas as pd
from lab import montecarlo as MC

SW = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))


def _events(mean=0.01, sd=0.03, n=120, seed=0, start="2021-10-01", end="2026-09-20"):
    rng = np.random.default_rng(seed)
    t = pd.to_datetime(np.sort(rng.integers(pd.Timestamp(start).value, pd.Timestamp(end).value, n)), utc=True)
    per = np.where(t < pd.Timestamp("2023-10-01", tz="UTC"), "2021-10..22-09", "2024-10..25-09")
    return pd.DataFrame(dict(entry=t, period=per, r=rng.normal(mean, sd, n), n=1))


def test_paper_only_and_not_read_by_trading_code():
    s = open(os.path.join(SW, "lib/lab/montecarlo.py")).read()
    assert re.search(r"^LIVE = False\b", s, re.M)
    for w in ("/exchange", "sendTx", "create_order", "private_key", "plans.json"): assert w not in s
    for f in ("bin/micro_scalp.py", "lib/micro_scalp/core.py", "bin/zoo.py", "bin/live.py"):
        assert "montecarlo" not in open(os.path.join(SW, f)).read(), f


def test_group_and_cap():
    a = pd.DataFrame(dict(entry=pd.to_datetime(["2024-01-01 00:00", "2024-01-01 01:00", "2024-01-01 09:00"], utc=True),
                          period="p", bp=[100.0, -50.0, 20.0]))
    g = MC.group_events(a)
    assert list(g.n) == [2, 1] and np.allclose(g.r, [0.005, 0.002])
    many = pd.DataFrame(dict(entry=pd.to_datetime(["2024-01-01 00:00"] * 8 + ["2024-01-01 05:00"], utc=True), period="p", bp=1.0))
    assert len(MC.cap_slots(many, 6, 4.0)) == 7                     # 6 at once, the 9th comes after the first 6 closed


def test_months_keep_empty_and_stationary_idx():
    m = MC.month_table(_events(n=10))
    assert len(m) == 60 and sum(len(x) for x in m) == 10
    idx = MC.stationary_idx(np.random.default_rng(1), 60, 5000, 3.0)
    assert idx.min() >= 0 and idx.max() < 60
    runs = np.mean(np.diff(idx) == 1) if len(idx) > 1 else 0
    assert 0.55 < runs < 0.75                                        # continue prob 1 - 1/3 (minus the circular wrap and chance)


def test_path_stats_drawdown():
    y, d, u = MC.path_stats([np.array([0.1]), np.array([-0.5]), np.array([])], 1.0)
    assert abs(y - (1.1 * 0.5 - 1)) < 1e-12 and abs(d + 0.5) < 1e-12 and u == 2


def test_kelly_known_bet():
    r = np.array([0.1, -0.1] * 50 + [0.1] * 20)                     # p = 70/120 win, even odds: Kelly f* = 2p - 1 = 0.1667 / 0.1
    assert abs(MC.kelly(r) - (2 * 70 / 120 - 1) / 0.1) < 0.05
    assert MC.kelly(np.array([-0.01, -0.02])) == 0.0


def test_selection_null_vs_edge():
    rng = np.random.default_rng(3)
    edge = MC.selection(rng.normal(0.02, 0.03, 100), 10, rng)
    null = MC.selection(rng.normal(0, 0.03, 100), 10, rng)
    assert edge["p_flip"] < 0.01 and edge["survives"] and null["p_flip"] > 0.01
    assert edge["p_sidak_normal"] >= edge["p_normal"]


def test_cone_and_haircut_order(tmp_path):
    rng = np.random.default_rng(5)
    r = rng.normal(0.01, 0.03, 200)
    c = MC.cone(r, [dict(at="x", r=-0.5, n=1)], rng, k_max=40, nsim=2000)
    assert c["live_pct"] < 0.05 and c["live_status"].startswith("표본 부족") and c["band"]["p5"][0] < c["band"]["p95"][0]
    os.makedirs(tmp_path / "state/lab"); (tmp_path / "state/lab/trials.jsonl").write_text("{}\n" * 3)
    res = MC.run(str(tmp_path), books=("lighter_crash",), events={"lighter_crash": _events()})
    v = res["books"]["lighter_crash"]
    assert [v["haircut"][k]["p_loss"] for k in ("1.0", "0.5", "0.0")] == sorted(v["haircut"][k]["p_loss"] for k in ("1.0", "0.5", "0.0"))
    assert v["selection"]["trials"] == 3 and v["cone"]["live_events"] == 0
    assert json.load(open(tmp_path / MC.OUT))["research_only"] is True
