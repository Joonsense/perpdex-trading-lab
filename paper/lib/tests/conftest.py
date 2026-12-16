"""Every test runs with zoo.holdout's caches (FROZEN, SEALED_STORE) in a tmp dir: a test once wrote fake bars into
the production state/holdout_sealed/ store."""
import os, sys
import pytest
SW = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
for p in (os.path.join(SW, "lib"), os.path.join(SW, "money", "backtest")):
    if p not in sys.path: sys.path.insert(0, p)
from zoo import holdout as HO   # noqa: E402


@pytest.fixture(autouse=True)
def _holdout_caches_in_tmp(monkeypatch, tmp_path_factory):
    d = tmp_path_factory.mktemp("holdout")
    monkeypatch.setattr(HO, "FROZEN", str(d / "oct")); monkeypatch.setattr(HO, "SEALED_STORE", str(d / "sealed"))
