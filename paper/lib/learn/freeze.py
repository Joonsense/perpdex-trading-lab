"""Observation freeze (owner 2026-10-21): no new rules until the forward sample is big enough to judge the ones we have.

config/scoring.json freeze = {on, strategy, until_n, since}. While on and the decision ledger (state/learn/ledger.json)
holds fewer than until_n finished signals of `strategy` since `since`:
  bin/learn.py fit     only re-checks the holdout (holdx, which the decay watch reads) and writes the sealed report;
                       no journal rebuild, no exit / entry filter / tilt refit
  bin/learn.py account the policy search still runs, an "adopt" is recorded as a proposal and config is not written
  bin/lab.py run       no new hypothesis run
Kept running: the live judge, decay auto-pause, the forward tilt ladder (they act on forward data, not on a new fit).
It lifts itself only when the count is reached AND the pre-registered verdict (lib/learn/verdict.py) says pass; a fail or an
invalid verdict (criteria changed after registration) keeps it on. Set on=false to lift it by hand."""
from __future__ import annotations
import json, os

LIVE = False
SW = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../.."))


def _j(p, d):
    try: return json.load(open(p))
    except Exception: return d   # noqa: BLE001


def state(sw: str = SW, cfg: dict | None = None, ledger: dict | None = None) -> dict:
    cfg = _j(f"{sw}/config/scoring.json", {}) if cfg is None else cfg
    fz = (cfg or {}).get("freeze") or {}
    rows = ((_j(f"{sw}/state/learn/ledger.json", {}) if ledger is None else ledger) or {}).get("rows") or {}
    k, need, since = fz.get("strategy"), int(fz.get("until_n") or 0), str(fz.get("since") or "")
    n = sum(1 for r in rows.values() if k in (r.get("strategies") or []) and r.get("done") and str(r.get("at") or "") >= since)
    from learn import verdict as V
    vd = V.state(sw, cfg, ledger) if n >= need else None
    frozen = bool(fz.get("on")) and bool(k) and (n < need or (vd or {}).get("status") != "pass")
    why = (f"관찰 동결: {k} 실전 판단 {n}/{need}건" if n < need else f"관찰 동결 유지: {(vd or {}).get('why')}") if frozen else \
        ("동결 해제 (사전 등록 판정 통과)" if fz.get("on") else "동결 꺼짐")
    return dict(on=bool(fz.get("on")), frozen=frozen, strategy=k, n=n, need=need, since=since, why=why, verdict=(vd or {}).get("status"))
