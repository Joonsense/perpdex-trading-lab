"""Since-you-last-looked brief (lib/dash/brief.py): windowed records and stale-code detection. Temp tree."""
import json, os, sys, time
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, os.path.join(HERE, ".."))
from dash import brief as BF  # noqa: E402


def test_series_every_15_minutes_inside_window_and_chronicle_kinds(tmp_path):
    sw = str(tmp_path); os.makedirs(f"{sw}/state/learn"); os.makedirs(f"{sw}/docs/research")
    now = 1_800_000_000.0
    with open(f"{sw}/state/learn/score_history.jsonl", "w") as f:
        for i in range(0, 60 * 72, 5):                                  # 72 h of 5-minute rows
            f.write(json.dumps(dict(at=now - 72 * 3600 + i * 60, pnl=i / 100, win_trades=i // 60, wins=i // 120)) + "\n")
    s = BF.series(sw, now)
    assert s[0][0] >= now - 48 * 3600 and all(b[0] - a[0] >= 870 for a, b in zip(s, s[1:-1])) and len(s) <= 48 * 4 + 2
    with open(f"{sw}/docs/research/chronicle.jsonl", "w") as f:
        for k, kind in enumerate(("board", "finding", "committee", "decision")):
            f.write(json.dumps(dict(at=now - 3600 + k, kind=kind, key=f"k{k}", data=dict(text=f"t{k}"))) + "\n")
        f.write(json.dumps(dict(at=now - 50 * 3600, kind="finding", key="old", data=dict(text="x"))) + "\n")
    c = BF.chronicle(sw, now)
    assert [x["key"] for x in c] == ["k3", "k1"] and c[1]["text"] == "t1"


def test_stale_code_lists_files_changed_after_process_start(tmp_path, monkeypatch):
    sw = str(tmp_path); os.makedirs(f"{sw}/bin"); os.makedirs(f"{sw}/lib/live")
    for f in ("bin/live.py", "lib/live/feed.py", "lib/live/book.py"): open(f"{sw}/{f}", "w").write("x")
    start = time.time() - 3600
    for f in ("bin/live.py",): os.utime(f"{sw}/{f}", (start - 60, start - 60))
    monkeypatch.setattr(BF, "_pids", lambda: {"com.swan.paper.live": 123})
    monkeypatch.setattr(BF, "_start_time", lambda pid: start)
    r = BF.stale_code(sw)
    assert len(r) == 1 and r[0]["files"] == ["lib/live/book.py"] and r[0]["cmd"].endswith("com.swan.paper.live")   # feed.py is hot-reloaded
    os.utime(f"{sw}/lib/live/book.py", (start - 60, start - 60))
    assert BF.stale_code(sw) == []
