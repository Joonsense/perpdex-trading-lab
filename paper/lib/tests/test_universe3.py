"""Third coin set (lib/lab/universe3.py): cost from the measured spread, and the not_<universe> filter in the APR map."""
import json, os, sys
import pandas as pd
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path[:0] = [os.path.join(HERE, "..", "..", "lib")]
from lab import universe3 as U3, apr_frontier as AF  # noqa: E402


def test_cost_side_matches_xcoins_formula(tmp_path):
    os.makedirs(tmp_path / "state/xcoins")
    json.dump({"OP": dict(spread_bp=4.44), "TRX": dict(spread_bp=0.5)}, open(tmp_path / "state/xcoins/universe3.json", "w"))
    co = U3.cost_side(str(tmp_path))
    assert abs(co("OP") * 1e4 - (4.44 / 2 * 1.15 + 0.5)) < 1e-9 and co("TRX") * 1e4 == 1.0 and co("BTC") is None
    assert U3.LIVE is False


def test_not_universe_filter():
    t = pd.DataFrame(dict(universe=["base", "x", "u3", "u3"]))
    assert AF.keep(t, "not_u3").tolist() == [True, True, False, False] and AF.keep(t, "base").tolist() == [True, False, False, False]
