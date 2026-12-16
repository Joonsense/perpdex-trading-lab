"""Dashboard builder (bin/paper_dashboard.py): one build at a time, last good body served, 503 when stuck, stack dump once."""
import importlib.util, json, os, threading, time
HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("paper_dashboard", os.path.join(HERE, "..", "..", "bin", "paper_dashboard.py"))
PD = importlib.util.module_from_spec(spec); spec.loader.exec_module(PD)


def test_build_then_cached_within_fresh():
    n = []
    b = PD.Builder(build_fn=lambda: n.append(1) or {"x": len(n)}, dump=lambda: None)
    code, body, _ = b.get(wait=2)
    assert code == 200 and json.loads(body) == {"x": 1}
    code, body, _ = b.get(wait=2)                                    # within FRESH_S: no second build
    assert json.loads(body) == {"x": 1} and len(n) == 1


def test_hung_build_serves_last_body_then_503_and_dumps_once():
    gate = threading.Event(); clock = [1000.0]; dumps = []
    calls = []
    def build():
        calls.append(1)
        if len(calls) > 1: gate.wait(5)                              # the second build hangs
        return {"v": len(calls)}
    b = PD.Builder(build_fn=build, dump=lambda: dumps.append(1), now=lambda: clock[0])
    assert b.get(wait=2)[0] == 200
    clock[0] += PD.FRESH_S + 1
    code, body, note = b.get(wait=0.2)                               # second build stuck: last body, still fresh enough
    assert code == 200 and json.loads(body) == {"v": 1} and "build running" in note
    clock[0] += PD.DUMP_S + 1
    assert b.get(wait=0.1)[0] == 200 and dumps == [1]                # stack written once
    clock[0] += PD.STALE_S
    code, body, note = b.get(wait=0.1)
    assert code == 503 and b"build running" in body and dumps == [1] and len(calls) == 2   # no pile-up of builds
    gate.set(); time.sleep(0.2)


def test_failed_build_is_503_with_reason():
    b = PD.Builder(build_fn=lambda: 1 / 0, dump=lambda: None)
    code, body, _ = b.get(wait=2)
    assert code == 503 and b"ZeroDivisionError" in body
