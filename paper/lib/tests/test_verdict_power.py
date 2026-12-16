"""Verdict error-rate study (lib/lab/verdict_power.py): it judges with verdict.state itself and never touches the registration."""
import json, os, sys
import numpy as np, pandas as pd
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, os.path.join(HERE, "..", "..", "lib"))
from lab import verdict_power as VP  # noqa: E402
from learn import verdict as V  # noqa: E402

REG = json.load(open(os.path.join(HERE, "..", "..", "config", "scoring.json")))["verdict"]


def _t(bps, per_event):
    n = len(bps); return pd.DataFrame(dict(bp=np.asarray(bps, float), event=np.arange(n) // per_event))


def test_cfg_variant_is_valid_and_registration_untouched():
    before = json.dumps(REG, sort_keys=True)
    c = VP._cfg(REG, 50)["verdict"]
    assert c["criteria"]["n_min"] == 50 and c["sha256"] == V.digest(c) and json.dumps(REG, sort_keys=True) == before
    assert VP._cfg(REG, 30)["verdict"]["sha256"] == REG["sha256"]          # n 30 is the registered verdict itself


def test_judge_uses_the_verdict_rule():
    cfg = VP._cfg(REG, 30)
    assert VP.judge([40.0] * 24 + [-20.0] * 6, cfg) == "pass"
    assert VP.judge([-30.0] * 7 + [200.0] * 23, cfg) == "futile"             # 7 losses in a row: consec can no longer pass


def test_clustering_breaks_the_losing_run_criterion():
    rng = np.random.default_rng(1)
    ev = np.repeat(rng.choice([60.0, -60.0], size=200, p=[0.7, 0.3]), 6)     # 6 coins move together, 70 % good events
    cfg = VP._cfg(REG, 30)
    iid = VP.simulate(_t(ev, 1), cfg, float(ev.mean()), "iid", sims=200)["pass_rate"]
    clu = VP.simulate(_t(ev, 6), cfg, float(ev.mean()), "event", sims=200)["pass_rate"]
    assert clu < iid


def test_paper_only():
    assert VP.LIVE is False
