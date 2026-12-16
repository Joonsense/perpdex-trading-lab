"""ORB target position per 5m bar, from money/backtest/strategies.orb (the backtested function, unchanged).
or_min=30, anchor=ny: New York 09:30 open, first 30 minutes set the range, one breakout entry per session, exit on a close
back through the other side of the range or at the session end. Decided at each 5m bar close from bars <= that bar."""
from __future__ import annotations
import importlib.util, os, sys
import numpy as np, pandas as pd

_BT = os.path.join(os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../.."))), "money", "backtest")
PARAMS = dict(or_min=30, anchor="ny")   # money/backtest/signals.py ORB (IS-selected)


def _load():
    if _BT not in sys.path: sys.path.insert(0, _BT)          # strategies.py does `from lib import ...` (money/backtest/lib.py)
    spec = importlib.util.spec_from_file_location("bt_strategies", os.path.join(_BT, "strategies.py"))
    m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
    return m


_S = None


def targets(df5: pd.DataFrame, coin: str) -> pd.Series:
    global _S
    if _S is None: _S = _load()
    pos = _S.orb(df5[["open", "high", "low", "close"]].astype(float).assign(volume=0.0), coin, **PARAMS)
    return pd.Series(np.asarray(pos, dtype=int), index=df5.index)
