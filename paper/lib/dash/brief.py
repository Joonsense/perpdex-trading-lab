"""Since-you-last-looked brief for the top of the dashboard (owner 2026-10-29 "내가 매우 편하도록"). READ ONLY: machine records of
the last WINDOW_H hours, and the page filters them by the time of the viewer's last visit (kept in the browser).

  series     score history (state/learn/score_history.jsonl) every 15 minutes: [at, pnl, closed trades, wins]
  samples    each pre-registered verdict's sample rows in the window: [at, ret_bp or None while unsettled]
  chronicle  research chronicle lines worth reading (findings, decisions, studies, lab runs, live path), newest first
  stale_code resident launchd jobs whose code changed after the process started and that do not reload it themselves:
             the restart owner has to approve (CLAUDE.md: no restart without owner), with the exact command
Nothing here sends an alert; alerts stay bad-news only (learn.readiness)."""
from __future__ import annotations
import glob, json, os, subprocess, time

WINDOW_H = 48
KINDS = ("finding", "decision", "study", "lab_run", "live_path", "idea", "forward_verdict")
VERDICTS = (("verdict", "청산 페이드 · 기본 6코인"), ("verdict_x", "청산 페이드 · 확장 15코인"), ("verdict_sq", "OI+펀딩 스퀴즈"), ("verdict_q", "quant 엔진 ORB"))
# resident jobs -> code they load once (hot-reloaded files are left out: live reloads lib/learn + bin/learn.py + lib/live/feed.py,
# the dashboard reloads lib/dash/data.py, lib/dash/brief.py and lib/zoo/wallets.py on every request)
JOBS = {
    "com.swan.paper.zoo": ("bin/zoo.py", "lib/zoo/*.py", "lib/micro_scalp/data.py", "lib/micro_scalp/signals.py", "money/backtest/strategies.py"),
    "com.swan.paper.learn": ("bin/learn.py", "lib/learn/*.py"),
    "com.swan.paper.live": ("bin/live.py", "lib/live/*.py", "lib/exec/*.py", "!lib/live/feed.py"),
    "com.swan.paper.quant": ("bin/quant.py", "lib/quant/*.py", "lib/micro_scalp/*.py"),
    "com.swan.paper.micro_scalp": ("bin/micro_scalp.py", "lib/micro_scalp/*.py"),
    "com.swan.paper.hedge_volume": ("bin/hedge_volume.py", "lib/hedge_volume/*.py"),
    "com.swan.paper.onchain": ("bin/onchain.py", "lib/onchain/*.py"),
    "com.swan.paper.shadow": ("bin/shadow.py", "lib/exec/*.py"),
    "com.swan.paper.dashboard": ("bin/paper_dashboard.py",),
}


def _jl_tail(p: str, n: int) -> list:
    if not os.path.exists(p): return []
    with open(p, "rb") as f:
        f.seek(0, 2); size = f.tell(); f.seek(max(0, size - n * 1200)); lines = f.read().decode("utf-8", "ignore").splitlines()[-n:]
    out = []
    for ln in lines:
        try: out.append(json.loads(ln))
        except ValueError: pass
    return out


def series(sw: str, now: float) -> list:
    out, last = [], None
    for r in _jl_tail(f"{sw}/state/learn/score_history.jsonl", 700):
        a = r.get("at")
        if not a or a < now - WINDOW_H * 3600: continue
        if last is None or a - last >= 900 - 30:
            out.append([round(a), r.get("pnl"), r.get("win_trades"), r.get("wins")]); last = a
    tail = _jl_tail(f"{sw}/state/learn/score_history.jsonl", 1)
    if tail and out and tail[0].get("at") != out[-1][0]:
        out.append([round(tail[0]["at"]), tail[0].get("pnl"), tail[0].get("win_trades"), tail[0].get("wins")])
    return out


def _txt(d: dict) -> str:
    d = d or {}
    for k in ("text", "why", "status"):
        if isinstance(d.get(k), str): return d[k]
    v = d.get("verdict")
    if isinstance(v, dict) and isinstance(v.get("why"), str): return v["why"]
    return ""


def chronicle(sw: str, now: float) -> list:
    out = []
    for r in reversed(_jl_tail(f"{sw}/docs/research/chronicle.jsonl", 400)):
        if r.get("kind") not in KINDS or (r.get("at") or 0) < now - WINDOW_H * 3600: continue
        out.append(dict(at=round(r["at"]), kind=r["kind"], key=r.get("key"), text=_txt(r.get("data"))[:220]))
        if len(out) >= 30: break
    return out


def samples(sw: str) -> list:
    import sys
    if f"{sw}/lib" not in sys.path: sys.path.insert(0, f"{sw}/lib")
    import importlib
    from learn import verdict as V
    V = importlib.reload(V)                                   # the dashboard never restarts; read the verdict rules as edited
    cfg = V._j(f"{sw}/config/scoring.json", {}) or {}; led = V._j(f"{sw}/state/learn/ledger.json", {}) or {}
    out = []
    for key, name in VERDICTS:
        v = cfg.get(key)
        if not v: continue
        rows = V._rows(sw, v, led); fld = V._field(v.get("criteria") or {}); k = v["strategy"]
        mine = sorted([r for r in rows.values() if k in (r.get("strategies") or []) and str(r.get("at") or "") >= str(v.get("since") or "")], key=lambda r: str(r["at"]))
        pts = []
        for r in mine:
            try:
                import pandas as pd
                t = pd.Timestamp(str(r["at"])).timestamp()
            except Exception: continue   # noqa: BLE001
            pts.append([round(t), (r.get(fld) or {}).get("ret_bp") if r.get("done") else None])
        out.append(dict(key=key, name=name, n_min=(v.get("criteria") or {}).get("n_min"), points=pts))
    return out


def _start_time(pid: int) -> float | None:
    try:
        s = subprocess.run(["ps", "-o", "lstart=", "-p", str(pid)], capture_output=True, text=True, timeout=3).stdout.strip()
        return time.mktime(time.strptime(s, "%a %b %d %H:%M:%S %Y")) if s else None
    except Exception: return None   # noqa: BLE001


def _pids() -> dict:
    try: out = subprocess.run(["launchctl", "list"], capture_output=True, text=True, timeout=3).stdout
    except Exception: return {}   # noqa: BLE001
    p = {}
    for ln in out.splitlines():
        x = ln.split("\t")
        if len(x) == 3 and x[2] in JOBS and x[0].isdigit(): p[x[2]] = int(x[0])
    return p


def stale_code(sw: str) -> list:
    out = []
    for job, pid in _pids().items():
        st = _start_time(pid)
        if st is None: continue
        skip = {os.path.join(sw, g[1:]) for g in JOBS[job] if g.startswith("!")}
        files = [f for g in JOBS[job] if not g.startswith("!") for f in glob.glob(os.path.join(sw, g)) if f not in skip]
        newer = sorted([(os.path.getmtime(f), os.path.relpath(f, sw)) for f in files if os.path.getmtime(f) > st + 5], reverse=True)
        if newer:
            out.append(dict(job=job, pid=pid, started=round(st), changed=round(newer[0][0]), files=[f for _, f in newer[:4]], n=len(newer),
                            cmd=f"launchctl kickstart -k gui/{os.getuid()}/{job}"))
    return sorted(out, key=lambda x: x["job"])


_CACHE: dict = {}


def build(sw: str, health: list | None = None) -> dict:
    now = time.time()
    if _CACHE.get("at", 0) > now - 30: d = dict(_CACHE["d"])
    else:
        d = dict(window_h=WINDOW_H, series=series(sw, now), chronicle=chronicle(sw, now), samples=samples(sw), stale_code=stale_code(sw))
        _CACHE.update(at=now, d=d)
    m = {}
    try: m = json.load(open(f"{sw}/state/learn/morning.json"))
    except Exception: pass   # noqa: BLE001
    d["morning"] = dict(enabled=m.get("enabled"), at_kst=m.get("at_kst"), preview=m.get("preview"), sent_at=m.get("sent_at"))
    d["health_bad"] = [h for h in (health or []) if h.get("state") in ("지연", "멈춤", "없음")]
    d["at"] = round(now)
    return d
