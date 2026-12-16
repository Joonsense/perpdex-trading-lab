"""Edge decay (lib/learn/decay.py) judges the exit version the plans use: original exit after a failed holdout."""
import os, sys
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path[:0] = [os.path.join(HERE, "..", "..", "lib")]
from learn import decay as D  # noqa: E402


def test_failed_holdout_reads_original_exit():
    hx = dict(f=dict(status="fail", has_exit=True, has_filter=False, exit=dict(n=25, win=0.6, mean_bp=44.19, avg_win_bp=99.0, avg_loss_bp=38.0),
                     original=dict(n=25, win=0.6, mean_bp=44.91, avg_win_bp=93.2, avg_loss_bp=27.5)))
    led = {str(i): dict(done=True, strategies=["f"], rule_out=None if i > 2 else dict(ret_bp=-30.0, win=False),
                        orig_out=dict(ret_bp=80.0 if i < 13 else -20.0, win=i < 13)) for i in range(16)}
    fw = D.forward("f", hx, led)
    assert fw["n"] == 41 and fw["wins"] == 28 and fw["ledger_n"] == 16
    assert D.judge("f", 0.7534, fw)["status"] == "watch"
    hx["f"]["status"] = "pass"; fw = D.forward("f", hx, led)
    assert fw["n"] == 28 and fw["wins"] == 15 and D.judge("f", 0.7534, fw)["status"] == "pause"
