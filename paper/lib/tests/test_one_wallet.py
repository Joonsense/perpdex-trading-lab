"""One real wallet study (lib/lab/one_wallet.py): slots, one position per coin, first signal wins, shared day stop."""
import os, sys
import pandas as pd
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, os.path.join(HERE, ".."))
from lab import one_wallet as OW  # noqa: E402

T0 = pd.Timestamp("2024-01-02 00:00", tz="UTC")


def _sig(rows):
    return pd.DataFrame([dict(strategy=s, coin=c, side=sd, entry=T0 + pd.Timedelta(hours=h), exit=T0 + pd.Timedelta(hours=h + d), bp=b, year="y1")
                         for s, c, sd, h, d, b in rows])


def test_slots_coin_and_opposite_blocks():
    f, q = "liquidation_cascade_fade", "oi_funding_squeeze"
    r = OW.simulate(_sig([(f, "BTC", 1, 0, 4, 50), (q, "BTC", -1, 1, 4, 30), (f, "ETH", 1, 1, 4, 20), (q, "SOL", 1, 2, 4, 80), (f, "SOL", 1, 6, 1, 10)]), day_stop_usd=None)
    assert list(r.why) == ["", "", "same_coin_opposite", "slots_full", ""]   # same minute: the registered fade goes first
    assert r.pair_same.tolist()[1] is True and abs(r.pnl.sum() - (0.05 + 0.02 + 0.01)) < 1e-9
    s = OW.summarize(r)["all"]
    assert s["taken"] == 3 and s["blocked"] == {"same_coin_opposite": 1, "slots_full": 1} and s["blocked_mean_bp"] == 55.0


def test_day_stop_counts_only_losses_closed_that_day():
    f = "liquidation_cascade_fade"
    r = OW.simulate(_sig([(f, "BTC", 1, 0, 1, -1200), (f, "ETH", 1, 2, 1, 40), (f, "SOL", 1, 25, 1, 40)]), day_stop_usd=1.0)
    assert list(r.why) == ["", "day_stop", ""]                 # -$1.20 closed on day 1 stops day 1, day 2 trades again


def test_split_rule_reads_share_cost_and_opposite():
    sc = dict(two_wallets={y: dict(pnl_usd=10.0) for y in ("y1", "y2", "y3")},
              one_wallet=dict(all=dict(signals=100, blocked={"same_coin_opposite": 2}), y1=dict(pnl_usd=7.0), y2=dict(pnl_usd=7.4), y3=dict(pnl_usd=9.9)))
    v = OW.verdict(sc)
    assert v["split"] is True and v["years_over"] == 2 and v["opposite_share"] == 0.02
    sc["one_wallet"]["y2"]["pnl_usd"] = 9.0
    assert OW.verdict(sc)["split"] is False
