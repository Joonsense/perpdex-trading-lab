"""Research chronicle (owner 2026-10-22: "그런 것들은 지속적으로 누적 기록되어야 함"). APPEND-ONLY: a line is never edited or
deleted. RESEARCH / PAPER ONLY.

docs/research/chronicle.jsonl, tracked in git (state/ is not): one JSON object per line
  {at, kind, key, digest, data}
kinds
  lab_run      every lab run of a hypothesis (status, stats per sample, diagnosis, next, research_only)
  committee    the strategy-bot committee's verdicts, written only when they differ from the last line of the same key
  live_path    the live candidate's progress (freeze, verdict, pace, shadow, gate, reconciliation), once a day or on change
  finding      a conclusion worth keeping, in words (numbers stay in the line they cite: `ref` points to it)
  idea         an idea added to or moved in config/research_ideas.json
Dedupe: append(..., dedupe=True) skips a line whose digest equals the latest line of the same (kind, key), so a daily job
that sees nothing new writes nothing. Everything here comes from machine records; a finding cites the record it rests on."""
from __future__ import annotations
import hashlib, json, os, time

LIVE = False
SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))


def path(sw: str = SW) -> str:
    return f"{sw}/docs/research/chronicle.jsonl"


def _digest(data) -> str:
    return hashlib.sha256(json.dumps(data, sort_keys=True, default=str, ensure_ascii=False).encode()).hexdigest()[:16]


def read(sw: str = SW) -> list:
    p = path(sw)
    if not os.path.exists(p): return []
    out = []
    for ln in open(p):
        try: out.append(json.loads(ln))
        except ValueError: pass
    return out


def last(sw: str, kind: str, key: str) -> dict | None:
    for r in reversed(read(sw)):
        if r.get("kind") == kind and r.get("key") == key: return r
    return None


def append(sw: str, kind: str, key: str, data: dict, dedupe: bool = True, at: float | None = None) -> bool:
    """Append one line; with dedupe, nothing when the data equals the latest line of the same kind and key."""
    d = _digest(data)
    if dedupe:
        l = last(sw, kind, key)
        if l and l.get("digest") == d: return False
    p = path(sw); os.makedirs(os.path.dirname(p), exist_ok=True)
    row = dict(at=at or time.time(), at_kst=time.strftime("%Y-%m-%d %H:%M", time.localtime(at or time.time())), kind=kind, key=key, digest=d, data=data)
    with open(p, "a") as f: f.write(json.dumps(row, ensure_ascii=False, default=str) + "\n")
    return True


_SLIM = ("n", "win", "mean_bp", "pf", "avg_win_bp", "avg_loss_bp")


def slim(x: dict | None) -> dict | None:
    return None if not x else {k: x.get(k) for k in _SLIM}


def lab_run(sw: str, family: str, f: dict) -> bool:
    """One line per lab run (never deduped: a rerun is a fact too, it raises the multiple-testing count)."""
    l = f.get("last") or {}; rf = f.get("reflection") or {}; run = (f.get("runs") or [{}])[-1]
    return append(sw, "lab_run", family, dict(status=l.get("status"), params=l.get("params"), tf=f.get("tf"), hypothesis=f.get("hypothesis"),
                                             is_=slim(l.get("is_")), oos=slim(l.get("oos")), other=slim(l.get("other")), holdout=slim(l.get("holdout")),
                                             failed=[c.get("name") for c in l.get("checks") or [] if not c.get("ok")], diagnosis=rf.get("diagnosis"),
                                             next=rf.get("next"), refine=run.get("refine"), research_only=run.get("research_only"), run_at=l.get("at")),
                  dedupe=False)


def committee(sw: str, c: dict) -> int:
    """Per strategy, the committee verdicts (both variants); a line only when they changed."""
    n = 0
    for k in sorted(set(c.get("study") or {}) | set(c.get("trust") or {})):
        a, t = (c.get("study") or {}).get(k) or {}, (c.get("trust") or {}).get(k) or {}
        n += append(sw, "committee", k, dict(weighted=a.get("status"), weighted_rule=a.get("rule"), trust=t.get("status"), trust_threshold=t.get("threshold"),
                                             trust_is=slim(t.get("is_")), trust_oos=slim(t.get("oos")), base_oos=slim((t.get("base") or {}).get("oos")),
                                             why=t.get("why") or a.get("why")))
    return n


def live_path(sw: str, snap: dict, key: str = "liquidation_cascade_fade", vk: str = "verdict", pk: str = "pace") -> bool:
    """The live candidate's progress, deduped on the content (a new line when anything moved, else at most once a day).
    key / vk / pk pick the verdict: the base one (default) or the evidence-only extra-coin one (verdict_x / pace_x), which
    has no freeze, shadow or reconciliation of its own."""
    vd, pc = (snap.get(k) or {} for k in (vk, pk))
    data = dict(verdict=vd.get("status"), sample=slim((vd.get("sample") or {})), pace=pc.get("status"), pace_n=pc.get("n"), eta=pc.get("eta"),
                day=time.strftime("%Y-%m-%d"))
    if vk == "verdict":
        fz, sh, rc = (snap.get(k) or {} for k in ("freeze", "shadow", "recon"))
        data.update(freeze_n=fz.get("n"), freeze_need=fz.get("need"),
                    shadow_closed=((sh.get("summary") or {}).get("closed")), gate=((sh.get("gate") or {}).get("status")),
                    recon=rc.get("status"), recon_expected=rc.get("expected"), recon_missed=len(rc.get("missed") or []) if "missed" in rc else None)
    if vd.get("status") is None: return False                        # not configured: no line
    return append(sw, "live_path", key, data)


def finding(sw: str, key: str, text: str, ref: str) -> bool:
    """A conclusion in words; ref = the chronicle line / state file it rests on (numbers stay there)."""
    return append(sw, "finding", key, dict(text=text, ref=ref))


def backfill_lab(sw: str = SW) -> int:
    """Seed lab_run lines from state/lab/state.json runs that predate the chronicle (once: skipped when any lab_run exists)."""
    if any(r.get("kind") == "lab_run" for r in read(sw)): return 0
    st = json.load(open(f"{sw}/state/lab/state.json")) if os.path.exists(f"{sw}/state/lab/state.json") else {}
    rows = []
    for k, f in (st.get("families") or {}).items():
        for r in f.get("runs") or []:
            import pandas as pd
            t = pd.Timestamp(r["at"]).timestamp() if r.get("at") else time.time()
            rows.append((t, k, dict(status=r.get("status"), params=r.get("params"), tf=f.get("tf"), hypothesis=f.get("hypothesis"), is_=slim(r.get("is_")),
                                    oos=slim(r.get("oos")), diagnosis=r.get("diagnosis"), next=r.get("next"), refine=r.get("refine"),
                                    research_only=r.get("research_only"), run_at=r.get("at"), backfilled=True)))
    for t, k, d in sorted(rows, key=lambda x: x[0]): append(sw, "lab_run", k, d, dedupe=False, at=t)
    return len(rows)
