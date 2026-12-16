"""Fade entry timing (lib/learn/timing.py): sampler, candle path, waiting gain sign. Fakes only, nothing is fetched."""
import json, os, sys
import pandas as pd
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, os.path.join(HERE, "..", "..", "lib"))
from learn import timing as TM  # noqa: E402


def test_sampler_and_gain_sign(tmp_path):
    out = str(tmp_path / "t.jsonl"); px = iter([100.0, 99.8, 99.5, 99.0, 99.2, 99.9, 100.5, 101.0])   # a long signal that dips first
    r = TM.record("s1", "BTC", 1, "liquidation_cascade_fade", "2026-10-22", out=out, mid_fn=lambda c: next(px), sleep=lambda s: None, background=False, lag_s=0)
    assert set(r["mids"]) == {str(o) for o in TM.OFFSETS}
    st = TM.study(TM.load(out))
    assert st["by_offset"]["60"]["mean_bp"] == round((100 / 99.0 - 1) * 1e4, 2) > 0              # waiting a minute was cheaper
    assert st["by_offset"]["900"]["mean_bp"] < 0 and st["status"] == "insufficient"
    assert st["worst_adverse_15m_bp"]["worst"] == round((99.0 / 100 - 1) * 1e4, 2)


def test_late_rows_kept_but_not_studied(tmp_path):
    out = str(tmp_path / "t.jsonl")
    TM.record("s1", "BTC", 1, "x", "t", out=out, mid_fn=lambda c: 100.0, sleep=lambda s: None, background=False, lag_s=600)
    assert TM.study(TM.load(out))["n"] == 0 and TM.study(TM.load(out))["late"] == 1


def test_candle_path_from_1m_bars():
    t = pd.Timestamp("2026-10-22 01:00", tz="UTC"); s = int(t.timestamp() * 1000)
    bars = [dict(t=s + i * 60_000, o=100 + i, c=100.5 + i) for i in range(16)]
    cp = TM.candle_path("BTC", "2026-10-22 01:00:40+00:00", post=lambda body: bars)
    assert cp["0"] == 100 and cp["60"] == 100.5 and cp["300"] == 104.5 and cp["900"] == 114.5
    assert TM.candle_path("BTC", "2026-10-22 01:00:40+00:00", post=lambda body: []) is None


def test_adverse_at_reads_against_the_reference_close():
    from learn import timing as TM
    rows = [dict(strategy="f", side=1, lag_s=2.0, ref_px=100.0, mids={"0": 100.1, "60": 100.2}),      # long: price already up 20bp at 60s
            dict(strategy="f", side=-1, lag_s=2.0, ref_px=100.0, mids={"0": 100.0, "60": 99.9}),       # short: down 10bp = worse by 10
            dict(strategy="f", side=1, lag_s=90.0, ref_px=100.0, mids={"0": 100.0, "60": 150.0}),      # recorded too late: ignored
            dict(strategy="g", side=1, lag_s=1.0, ref_px=100.0, mids={"0": 100.0, "60": 150.0})]       # other strategy
    a = TM.adverse_at(rows, "f", 60, 30.0)
    assert a["n"] == 2 and a["mean_bp"] == 15.0 and a["share_worse"] == 1.0
