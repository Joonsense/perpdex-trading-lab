"""Research chronicle (lib/lab/chronicle.py): append-only, deduped per (kind, key), lab runs never deduped."""
import json, os, sys
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, os.path.join(HERE, "..", "..", "lib"))
from lab import chronicle as CH  # noqa: E402


def test_append_only_and_dedupe(tmp_path):
    sw = str(tmp_path)
    assert CH.append(sw, "finding", "a", dict(text="x", ref="r")) and not CH.append(sw, "finding", "a", dict(text="x", ref="r"))
    assert CH.append(sw, "finding", "a", dict(text="y", ref="r")) and CH.append(sw, "finding", "a", dict(text="x", ref="r"))   # back to x: a new line
    before = open(CH.path(sw)).read()
    CH.append(sw, "finding", "b", dict(text="z", ref="r"))
    after = open(CH.path(sw)).read()
    assert after.startswith(before) and len(CH.read(sw)) == 4                         # earlier lines untouched


def test_lab_runs_are_never_deduped_and_live_path_is(tmp_path):
    sw = str(tmp_path); f = dict(last=dict(status="fail", is_=dict(n=40, win=0.5, mean_bp=1.0)), reflection=dict(diagnosis="d", next="retire"), runs=[{}])
    assert CH.lab_run(sw, "k", f) and CH.lab_run(sw, "k", f)
    snap = dict(freeze=dict(n=0, need=30), verdict=dict(status="insufficient"), pace=dict(status="ok", n=0, expected=0.6), recon=dict(status="ok", missed=[]))
    assert CH.live_path(sw, snap)
    snap["pace"]["expected"] = 0.7                                                      # moves every minute: not a new line
    assert not CH.live_path(sw, snap)
    snap["freeze"]["n"] = 1
    assert CH.live_path(sw, snap)
    kinds = [r["kind"] for r in CH.read(sw)]
    assert kinds == ["lab_run", "lab_run", "live_path", "live_path"]
