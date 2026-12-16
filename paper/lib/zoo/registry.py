"""All zoo strategies: the 14 from money/backtest/strategies.py with the parameters the 2026-10-12 report selected in-sample
(results/summary.csv), plus lib/zoo/extra.py. key -> dict(name, fn, tf, params, source, kind)."""
from __future__ import annotations
import csv, importlib.util, json, os, re, sys

SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))
BT = os.path.join(SW, "money", "backtest")


def _bt():
    if BT not in sys.path: sys.path.insert(0, BT)
    spec = importlib.util.spec_from_file_location("bt_strategies", os.path.join(BT, "strategies.py"))
    m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
    return m


def slug(name):
    return re.sub(r"[^a-z0-9]+", "_", name.lower()).strip("_")[:40]


def load():
    from zoo import extra as X
    S = _bt()
    sel = {r["strategy"]: json.loads(r["params"]) for r in csv.DictReader(open(os.path.join(BT, "results", "summary.csv")))}
    out = {}
    for name, (fn, tf, _grid) in S.STRATS.items():
        p = dict(sel.get(name, {})); tf = p.pop("_tf", tf)
        out[slug(name)] = dict(name=name, fn=fn, tf=tf, params=p, source="money/backtest (2026-10-12 report, IS-selected params)", kind="basket")
    for name, (fn, tf, p, src) in X.EXTRA.items():
        out[slug(name)] = dict(name=name, fn=fn, tf=tf, params=p, source=src, kind="basket")
    n, tf, p, src = X.PAIR
    out[slug(n)] = dict(name=n, fn=X.pair_positions, tf=tf, params=p, source=src, kind="pair")
    return out
