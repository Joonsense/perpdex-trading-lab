"""score.daily: one row per KST day, change from the previous day's last row; backfill rows never make a day."""
import json, os, sys
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path[:0] = [os.path.join(HERE, "..", "..", "lib")]
from learn import score as S  # noqa: E402


def test_daily_by_kst_day(tmp_path, monkeypatch):
    t0 = 1793372400.0                          # 2026-10-31 00:00 KST (10-30 15:00 UTC)
    rows = [dict(at=t0 - 86400 * 2, pnl=0.0, backfill=True), dict(at=t0 - 86400 + 60, pnl=1.0), dict(at=t0 - 60, pnl=4.0),
            dict(at=t0 + 60, pnl=3.0), dict(at=t0 + 3600, pnl=-2.0)]
    p = tmp_path / "h.jsonl"; p.write_text("".join(json.dumps(r) + "\n" for r in rows))
    monkeypatch.setattr(S, "path", lambda sw: str(p))
    assert S.daily(str(tmp_path), now=t0 + 7200) == [["2026-10-30", 3.0], ["2026-10-31", -6.0]]
