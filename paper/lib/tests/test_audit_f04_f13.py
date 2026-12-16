"""Audit 2026-11-01: F04 a missing coin never reweights or drops (zoo basket, micro_scalp equity), F13 duplicate fills / trades count once."""
import json, os, sys
import pandas as pd
HERE = os.path.dirname(os.path.abspath(__file__)); SW = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, os.path.join(SW, "lib"))
from micro_scalp.core import Engine, new_trades   # noqa: E402
from zoo import live as Z   # noqa: E402
from exec import ledger as LG   # noqa: E402

IDX = pd.date_range("2026-10-30", periods=2, freq="1h", tz="UTC")
DF = pd.DataFrame({"ret": [0, 0.1], "fund": [0, 0]}, index=IDX)


def _advance(frames, kind="basket"):
    st = {"k": {"eq": {"lighter": 1.0, "hyperliquid": 1.0}, "last": str(IDX[0]), "pos": {"BTC": 1.0, "ETH": 0.0}, "bars": 0, "trades": 0}}
    Z.advance(st, "k", kind, lambda d, c: [1, 1] if c == "BTC" else [0, 0], {}, frames)
    return st["k"]


def test_zoo_missing_coin_does_not_reweight():
    full, miss = _advance({"BTC": DF, "ETH": DF}), _advance({"BTC": DF})
    assert abs(full["eq"]["lighter"] - 1.05) < 1e-12 and abs(miss["eq"]["lighter"] - 1.05) < 1e-12
    assert miss["pos"]["ETH"] == 0.0 and miss["pos"]["BTC"] == 1.0       # the missing coin's position is carried, not dropped


def test_zoo_missing_coin_keeps_its_held_position():
    st = {"k": {"eq": {"lighter": 1.0, "hyperliquid": 1.0}, "last": str(IDX[0]), "pos": {"BTC": 1.0, "ETH": -1.0}, "bars": 0, "trades": 0}}
    Z.advance(st, "k", "basket", lambda d, c: [1, 1], {}, {"BTC": DF})
    assert st["k"]["pos"]["ETH"] == -1.0 and abs(st["k"]["eq"]["lighter"] - 1.05) < 1e-12


def test_micro_scalp_missing_bar_marks_at_last_close():
    spec = {"lighter": {"BTC": {"min_quote": 1, "min_base": 0, "step": 0.001}}}
    eng = Engine(spec, {"lighter": 0}, lambda *a: 0, book_defs=(("lighter_fixed2", "lighter", "fixed2"),))
    eng.execute([{"coin": "BTC", "strategy": "liq_fade", "side": 1, "signal_bar": "t", "atr_frac": 0.01}], {"BTC": 100}, "2026-10-31")
    eng.on_bar("2026-10-31", {"BTC": {"open": 100, "high": 101, "low": 99, "close": 101}}, {})
    b = eng.books["lighter_fixed2"]; assert b["positions"] and abs(b["equity"] - 101) < 1e-9
    eng.on_bar("2026-10-31", {}, {})
    assert abs(b["equity"] - 101) < 1e-9
    json.dumps(b)                                                         # the book (with last_px) still persists as JSON


def _fill(intent, side=1, qty=1.0, px=100.0, **kw):
    return dict(intent=intent, ts=1.0, mode="shadow", wallet="A", venue="lighter", symbol="BTC", side=side, qty=qty, vwap=px, fee_usd=0.1, status="filled", **kw)


def test_ledger_duplicate_fill_counts_once():
    fills = [_fill("a"), _fill("b", side=-1, px=110.0)]
    once = LG.positions(fills); twice = LG.positions([fills[0], fills[0], fills[1], fills[1]])
    assert once == twice and once[("A", "lighter", "BTC")]["qty"] == 0.0 and once[("A", "lighter", "BTC")]["n"] == 2
    assert LG.positions([fills[0]] * 2)[("A", "lighter", "BTC")]["qty"] == 1.0
    assert LG.round_trips(fills) == LG.round_trips(fills + fills)
    prog = [dict(_fill(None), intent_id="p:entry"), dict(_fill(None, side=-1), intent_id="p:time")]
    assert LG.positions(prog + prog)[("A", "lighter", "BTC")]["n"] == 2


def test_trade_log_retry_writes_once(tmp_path):
    p = str(tmp_path / "trades.jsonl")
    t = [dict(book="b", coin="BTC", strategy="liq_fade", signal_bar="2026-10-31 00:00:00+00:00", exit_at="2026-10-31 01:00:00+00:00", pnl=1.0)]
    assert new_trades(p, t) == t                                          # no log yet
    open(p, "w").write(json.dumps(t[0]) + "\n")
    t2 = dict(t[0], exit_at="2026-10-31 02:00:00+00:00")
    assert new_trades(p, t + [t2]) == [t2]
