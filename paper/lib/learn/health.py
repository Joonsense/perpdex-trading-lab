"""Operations health (2026-10-24): is the paper machine itself running? OBSERVATION ONLY: reads file times and the live
job's feed health, changes nothing (no restart, no kill: owner 2026-09-28 rule, a person decides).

Why: on 2026-10-24 a Homebrew cleanup removed python@3.13 at about 14:37 KST. Every job runs .venv/bin/python, a link to
that interpreter: the signals loop failed every cycle (and logged it as "skipped (kill-switch)"), the live job lost its
Hyperliquid WebSocket (TLS could not verify after the reconnect) and ran 1 h 51 min without the HL mid, and nothing said so.
Checks, each judged on its own:
  venv     .venv/bin/python resolves to an existing file (a running job survives a broken link; a restart does not)
  live     state/live/now.json is fresh (the live job writes it every second)
  feeds    the core feeds (FEEDS) in now.json: last message within FEED_STALE_S
  jobs     each KeepAlive job's log written within its JOB_STALE_S (the hourly tournament / compound_all loops: their last
           'cycle_ok' line within CYCLE_OK_S, since a failing cycle still writes the log), and its .err.log not written in the last ERR_RECENT_S
           (these err logs stay empty when the job is healthy; the dashboard's is excluded: client broken pipes)
           lab (daily, not KeepAlive) is held to 27 h: after the 2026-10-25 reboot launchd's first spawn of every python job
           failed (OS_REASON_CODESIGNING); KeepAlive jobs came back on the retry, the daily lab job has none and silently
           skipped 10-26 05:10
  procs    every running com.swan.paper.* launchd job's executable still exists (2026-10-25: the dashboard ran 4 days on the
           interpreter Homebrew deleted on 10-24 and its /api/all hung; a link check alone does not see a running process)
  drought  hours since the last liquidation fade row in state/learn/ledger.json (base or extra coin) above DROUGHT_H: 5-year
           replay gaps' 95th percentile is 54~66 h (chronicle finding fade_drought_40h_is_normal), longer = check the path
  dash     the dashboard's /api/all answers within DASH_TIMEOUT_S, probed every DASH_EVERY_S on a background thread (the
           result lands in state/learn/dash_probe.json and is read on the next check: the live loop never waits on it)
  data     data quality, from the defects the 2026-11-01 QA found (cheap: file heads and tails only):
           csv     an appended CSV whose last row has a different column count than its header (features.csv took a
                   10th column under a 9-column header for 11 days: pandas could not read it)
           minute  state/live/minute.jsonl, last MINUTE_WINDOW_S: a duplicate (minute, coin) row or a hole over 3 min
                   while the live job is up (3 restarts wrote 18 duplicate rows)
           engine_gap  a liq_fade / oi_squeeze signal the engines computed (micro_scalp watch.csv) that micro_scalp or quant
                   neither traded nor skipped for a stated reason (engine_gaps)
           ledger  decision ledger rows not settled LEDGER_STUCK_H after the signal (settlement waits for bars from the
                   entry on: a frame that never covers them would hold a row forever)
learn.readiness turns each into one alert on the transition to bad and one on the way back (alert on news only)."""
from __future__ import annotations
import json, os, subprocess, threading, time, urllib.request

LIVE = False
SW = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../.."))
FEEDS = ("hyperliquid", "lighter")
FEED_STALE_S = 600
LIVE_STALE_S = 300
ERR_RECENT_S = 1800
ERR_NOISE = ("MallocStackLogging",)   # macOS 27: every subprocess this check spawns (ps, launchctl) writes one such line to the
                                      # caller's stderr, so the live job's err log was never empty and job:live was always bad
JOB_STALE_S = dict(live=600, learn=1800, zoo=1800, shadow=1800, onchain=2700, signals=2700, lab=27 * 3600,   # lab: daily 05:10 (calendar job)
                   quant=1800, micro_scalp=1800, hedge_volume=5400)   # 15 m, 15 m, hourly (2026-11-01: these three had no check)
CYCLE_OK_S = dict(tournament=5400, compound_all=5400)   # hourly loops that log cycle_FAIL too: judged by the last cycle_ok line
DROUGHT_H = 66                       # 5-year replay: 95 % of gaps between fade signals are shorter (2026-10-31)
FADE = "liquidation_cascade_fade"
LABEL = "com.swan.paper."
CSVS = ("state/learn/features.csv", "state/onchain/depth.csv", "state/learn/smart_hist.csv", "state/zoo/equity.csv",
        "state/quant/equity.csv", "state/micro_scalp/equity.csv", "state/exec/shadow_equity.csv", "state/learn/rolling.csv")
MINUTE_WINDOW_S = 7200
GAP_WINDOW_H = 72                     # engine gap: signals entered in the last 72 h (and at least 2 h ago: both engines decided)
ENGINES = dict(micro_scalp=(0, 0), quant=(10, 10))   # minutes from the 15m signal bar to the engine's signal_bar
                                      # (micro_scalp: the same 15m bar; quant: the 5m bar closing with it, +10)
DATA_SKIPS = {"no_price_or_atr"}      # a skip for want of data is a gap, not a decision
GAP_SINCE = "2026-11-01 15:00"        # UTC; the one gap before it (micro_scalp ETH 10-30 00:15, HL 429) is fixed in 5a32439
LEDGER_STUCK_H = 36
DASH_URL, DASH_TIMEOUT_S, DASH_EVERY_S = "http://127.0.0.1:8062/api/all", 60, 900
LA = os.path.expanduser("~/Library/LaunchAgents")


def parked(la: str | None = None) -> set:
    """Jobs owner parked: com.swan.paper.<job>.plist renamed *.plist.disabled-* with no live plist beside it (2026-11-02 cleanup
    parked all 13, then micro_scalp + learn came back for the crash book). A parked job is not checked and sends no alert;
    neither does what only it feeds (live: feeds, minute holes; dashboard: the probe; zoo / signals: the fade drought; quant:
    its engine gaps)."""
    out, la = set(), la or LA
    try: names = os.listdir(la)
    except OSError: return out
    for n in names:
        if n.startswith(LABEL) and ".plist.disabled" in n:
            j = n[len(LABEL):n.index(".plist")]
            if not os.path.exists(f"{la}/{LABEL}{j}.plist"): out.add(j)
    return out


def _err_recent(p: str, now: float) -> bool:
    """The err log was written in the last ERR_RECENT_S and its tail holds a line that is not known OS noise (ERR_NOISE)."""
    try:
        if now - os.path.getmtime(p) > ERR_RECENT_S or os.path.getsize(p) == 0: return False
        with open(p, "rb") as f:
            o = max(0, os.path.getsize(p) - 16384); f.seek(o); tail = f.read().decode("utf-8", "replace").splitlines()[1 if o else 0:]
    except OSError: return False
    return any(x.strip() and not any(n in x for n in ERR_NOISE) for x in tail)


def fade_gap_h(sw: str, now: float) -> float | None:
    """Hours since the newest fade row (any coin) in the decision ledger, None without one."""
    try: rows = (json.load(open(f"{sw}/state/learn/ledger.json")) or {}).get("rows") or {}
    except Exception: return None   # noqa: BLE001
    import pandas as pd
    ts = [pd.Timestamp(r["at"]).timestamp() for r in rows.values() if r.get("at") and any(str(x).startswith(FADE) for x in r.get("strategies") or [])]
    return round((now - max(ts)) / 3600, 1) if ts else None


def _tail(p: str, n: int) -> list:
    with open(p, "rb") as f:
        f.seek(0, 2); size = f.tell(); f.seek(max(0, size - n)); lines = f.read().decode("utf-8", "replace").splitlines()
    return lines[1:] if size > n else lines


def engine_gaps(sw: str, now: float, engines: dict | None = None) -> list:
    """Signals the execution engines computed themselves (state/micro_scalp/watch.csv liq / sqz, Binance OI) that micro_scalp or
    quant (same rules, same data) neither traded nor skipped for a stated reason: '<engine> <strategy> <coin> <bar>'.
    Not against the signals loop: it reads HL OI snapshots every 900 s off the bar clock, a different detector by design (its
    liq_fade BTC 2026-10-30 00:15 had Binance OI 1h -0.95%, no engine signal; a first version of this check called that a gap)."""
    import csv, pandas as pd
    def jl(p, n=400_000):
        out = []
        try: lines = _tail(p, n)
        except OSError: return out
        for ln in lines:
            try: out.append(json.loads(ln))
            except ValueError: pass
        return out
    try: lines = _tail(f"{sw}/state/micro_scalp/watch.csv", 400_000)
    except OSError: return []
    since = pd.Timestamp(GAP_SINCE, tz="UTC"); sig = []
    for r in csv.reader(lines):
        if len(r) != 15 or r[0] == "bar": continue
        try: t = pd.Timestamp(r[0])
        except ValueError: continue
        if t < since or not 2 * 3600 <= now - t.timestamp() <= GAP_WINDOW_H * 3600: continue
        for strat, v in (("liq_fade", r[13]), ("oi_squeeze", r[14])):
            if v not in ("0", "", "nan"): sig.append((strat, r[1], t))
    gaps = []
    for eng, (lo, hi) in (ENGINES if engines is None else engines).items():
        seen = [x for x in jl(f"{sw}/state/{eng}/trades.jsonl") + jl(f"{sw}/state/{eng}/skips.jsonl")
                if x.get("signal_bar") and x.get("reason") not in DATA_SKIPS]
        for strat, coin, t in sig:
            if not any(y.get("strategy") == strat and y.get("coin") == coin
                       and lo <= (pd.Timestamp(y["signal_bar"]) - t).total_seconds() / 60 <= hi for y in seen):
                gaps.append(f"{eng} {strat} {coin} {t:%m-%d %H:%M}")
    return gaps


def data_quality(sw: str, now: float, live_ok: bool, skip: set = frozenset()) -> dict:
    """csv: {file: (header columns, last row columns)} that differ; minute: duplicate rows and the longest hole in the last
    MINUTE_WINDOW_S; ledger: rows unsettled after LEDGER_STUCK_H. Missing files are skipped."""
    import csv, io
    try: eg = engine_gaps(sw, now, {k: v for k, v in ENGINES.items() if k not in skip}) if "micro_scalp" not in skip else []
    except Exception: eg = []   # noqa: BLE001  an observation, never a crash of the check
    out = dict(csv={}, minute=None, ledger_stuck=0, engine_gap=eg)
    for rel in CSVS:
        p = f"{sw}/{rel}"
        try:
            with open(p) as f: head = next(csv.reader([f.readline()]))
            last = next((x for x in reversed(_tail(p, 8192)) if x.strip()), None)
            if last is None: continue
            n = len(next(csv.reader(io.StringIO(last))))
            if n != len(head): out["csv"][rel] = [len(head), n]
        except (OSError, StopIteration): continue
    p = f"{sw}/state/live/minute.jsonl"
    try:
        seen, dup, ts = set(), 0, []
        for ln in _tail(p, 3_000_000):
            try: e = json.loads(ln)
            except ValueError: continue
            if now - e["at"] > MINUTE_WINDOW_S: continue
            k = (e["at"], e.get("coin")); dup += k in seen; seen.add(k); ts.append(e["at"])
        u = sorted(set(ts)); gap = max([b - a for a, b in zip(u, u[1:])] + ([now - u[-1]] if u else []), default=None)
        out["minute"] = dict(dup=dup, max_gap_s=gap, ok=dup == 0 and (not live_ok or gap is None or gap <= 180))
    except OSError: pass
    try:
        import pandas as pd
        rows = (json.load(open(f"{sw}/state/learn/ledger.json")) or {}).get("rows") or {}
        out["ledger_stuck"] = sum(1 for r in rows.values() if not r.get("done") and now - pd.Timestamp(r["at"]).timestamp() > LEDGER_STUCK_H * 3600)
    except Exception: pass   # noqa: BLE001
    return out


def procs() -> dict:
    """{label: dict(pid, exe, exe_ok)} for the running swan-paper launchd jobs (macOS ps prints the executable's path)."""
    out = {}
    try: rows = subprocess.run(["launchctl", "list"], capture_output=True, text=True, timeout=5).stdout.splitlines()
    except Exception: return out   # noqa: BLE001
    for r in rows:
        f = r.split("\t")
        if len(f) != 3 or not f[2].startswith(LABEL) or not f[0].isdigit(): continue
        try: exe = subprocess.run(["ps", "-p", f[0], "-o", "comm="], capture_output=True, text=True, timeout=5).stdout.strip()
        except Exception: exe = ""   # noqa: BLE001
        if exe: out[f[2][len(LABEL):]] = dict(pid=int(f[0]), exe=exe, exe_ok=os.path.exists(exe))
    return out


def _alive(pid) -> bool:
    try: os.kill(int(pid), 0); return True
    except (TypeError, ValueError, ProcessLookupError): return False
    except PermissionError: return True


def dash_probe(sw: str, now: float) -> dict:
    """The last finished /api/all probe; starts a new one on a daemon thread when the last is older than DASH_EVERY_S."""
    p = f"{sw}/state/learn/dash_probe.json"
    try: last = json.load(open(p))
    except Exception: last = {}   # noqa: BLE001
    orphan = bool(last.get("running")) and not _alive(last.get("pid"))   # a one-off check() (status.py, a shell) exited mid-probe
    if orphan or now - float(last.get("started") or 0) >= DASH_EVERY_S:
        if orphan: last = {k: v for k, v in last.items() if k not in ("running", "pid")}
        st = dict(last, started=now, running=True, pid=os.getpid())
        def run():
            t0 = time.time()
            try: urllib.request.urlopen(DASH_URL, timeout=DASH_TIMEOUT_S).read(); ok, err = True, None
            except Exception as e: ok, err = False, f"{type(e).__name__}: {e}"[:120]   # noqa: BLE001
            r = dict(started=st["started"], running=False, ok=ok, secs=round(time.time() - t0, 1), error=err, at=time.time())
            try:
                tmp = p + ".tmp"; json.dump(r, open(tmp, "w")); os.replace(tmp, p)
            except OSError: pass
        try:
            tmp = p + ".tmp"; json.dump(st, open(tmp, "w")); os.replace(tmp, p)
            threading.Thread(target=run, daemon=True).start()
        except OSError: pass
    return last


def _age(p: str, now: float) -> float | None:
    try: return now - os.path.getmtime(p)
    except OSError: return None


def _cycle_ok_age(p: str, now: float) -> float | None:
    """Seconds since the last 'cycle_ok <UTC ISO>' line in the log's last 64 KB (bin/loop_*.sh), or None."""
    import datetime as dt
    try:
        with open(p, "rb") as f:
            f.seek(max(0, os.path.getsize(p) - 65536)); lines = f.read().decode("utf-8", "replace").splitlines()
        for l in reversed(lines):
            if l.startswith("cycle_ok "):
                return now - dt.datetime.fromisoformat(l.split()[1].replace("Z", "+00:00")).timestamp()
    except (OSError, ValueError, IndexError): pass
    return None


def check(sw: str = SW, now: float | None = None, machine: bool | None = None) -> dict:
    """machine: also the machine-wide checks (launchd processes, dashboard); default only for the real install."""
    now = time.time() if now is None else now
    out = dict(at=now, venv=os.path.exists(f"{sw}/.venv/bin/python"))
    machine = os.path.realpath(sw) == os.path.realpath(SW) if machine is None else machine
    pk = parked() if machine else set(); out["parked"] = sorted(pk)
    try: nj = json.load(open(f"{sw}/state/live/now.json"))
    except Exception: nj = {}   # noqa: BLE001
    la = None if not nj.get("at") else round(now - float(nj["at"]), 1)
    out["live_age_s"] = la; out["live_ok"] = la is not None and la <= LIVE_STALE_S
    feeds = {}
    for f in FEEDS:
        h = (nj.get("feeds") or {}).get(f) or {}
        age = None if not h.get("last") else round(now - float(h["last"]), 1)
        feeds[f] = dict(age_s=age, ok=age is not None and age <= FEED_STALE_S, last_error=(h.get("last_error") or "")[:120] or None)
    out["feeds"] = feeds
    jobs = {}
    for j, lim in JOB_STALE_S.items():
        if j in pk: continue
        la_, err = _age(f"{sw}/logs/{j}.log", now), _err_recent(f"{sw}/logs/{j}.err.log", now)
        jobs[j] = dict(log_age_s=None if la_ is None else round(la_), stale=la_ is None or la_ > lim, err_recent=err)
    for j, lim in CYCLE_OK_S.items():
        if j in pk: continue
        la_, err = _cycle_ok_age(f"{sw}/logs/{j}.log", now), _err_recent(f"{sw}/logs/{j}.err.log", now)
        jobs[j] = dict(log_age_s=None if la_ is None else round(la_), stale=la_ is None or la_ > lim, err_recent=err, cycle=True)
    out["jobs"] = jobs
    out["procs"] = procs() if machine else {}
    dp = dash_probe(sw, now) if machine and "dashboard" not in pk else {}
    stuck = bool(dp.get("running")) and now - float(dp.get("started") or now) > 2 * DASH_TIMEOUT_S + 60
    out["dash"] = dict(ok=None if "ok" not in dp and not stuck else (False if stuck else dp.get("ok")), secs=dp.get("secs"), error="응답 대기 중 멈춤" if stuck else dp.get("error"))
    out["fade_gap_h"] = fade_gap_h(sw, now)
    dq = out["data"] = data_quality(sw, now, out["live_ok"] and "live" not in pk, pk)
    lv = "live" not in pk
    bad = (["venv"] if not out["venv"] else []) + (["live"] if lv and not out["live_ok"] else []) \
        + [f"feed:{f}" for f, x in feeds.items() if lv and not x["ok"] and out["live_ok"]] \
        + [f"job:{j}" for j, x in jobs.items() if x["stale"] or x["err_recent"]] \
        + (["procs"] if any(not x["exe_ok"] for x in out["procs"].values()) else []) + (["dash"] if out["dash"]["ok"] is False else []) \
        + (["drought"] if (out["fade_gap_h"] or 0) > DROUGHT_H and not pk & {"zoo", "signals"} else []) + (["data:csv"] if dq["csv"] else []) \
        + (["data:minute"] if dq["minute"] and not dq["minute"]["ok"] else []) + (["data:ledger"] if dq["ledger_stuck"] else []) \
        + (["data:engine_gap"] if dq["engine_gap"] else [])
    out["bad"] = bad; out["status"] = "ok" if not bad else "bad"
    return out


def text(key: str, h: dict) -> str:
    """The alert line for one bad key."""
    if key == "venv": return "[SWAN 점검] .venv/bin/python 경로가 깨짐: 잡이 재시작되면 뜨지 못함 (Homebrew python 정리 의심, brew install python@3.13)"
    if key == "live": return f"[SWAN 점검] live 잡 멈춤 의심: now.json {h.get('live_age_s')}초 전"
    if key.startswith("feed:"):
        f = key[5:]; x = h["feeds"][f]
        return f"[SWAN 점검] {f} 실시간 피드 끊김 {round((x.get('age_s') or 0) / 60)}분 · {x.get('last_error') or ''}"
    if key == "procs":
        bad = sorted(k for k, x in h["procs"].items() if not x["exe_ok"])
        return f"[SWAN 점검] 지워진 python 으로 도는 잡 {len(bad)}개: {', '.join(bad)}. 지금은 돌아도 새로 불러오는 모듈·TLS 가 깨질 수 있음, 재시작은 운영자 승인"
    if key == "drought":
        return f"[SWAN 점검] 청산 페이드 신호 {h.get('fade_gap_h')}시간째 없음 (5년 재생 공백 95% 가 {DROUGHT_H}시간 이하): zoo·확장 코인 읽기·OI 입력 확인"
    if key == "dash":
        return f"[SWAN 점검] 대시보드 /api/all 응답 없음 ({h['dash'].get('error') or ''}): 재시작은 운영자 승인"
    if key == "data:csv":
        return "[SWAN 점검] CSV 열 수 불일치 (헤더 / 마지막 행): " + ", ".join(f"{k} {a}/{b}" for k, (a, b) in h["data"]["csv"].items())
    if key == "data:minute":
        m = h["data"]["minute"]
        return f"[SWAN 점검] minute.jsonl 최근 2시간: 중복 {m['dup']}행, 최장 공백 {round((m['max_gap_s'] or 0) / 60)}분"
    if key == "data:engine_gap":
        g = h["data"]["engine_gap"]
        return f"[SWAN 점검] 실행 엔진이 신호 {len(g)}건을 거래도, 이유 있는 건너뜀도 안 함: " + ", ".join(g[:4]) + (" 외" if len(g) > 4 else "") + " (OI 공개 지연·기준가 실패 의심, logs/micro_scalp.log·quant.log)"
    if key == "data:ledger":
        return f"[SWAN 점검] 판정 기록 {h['data']['ledger_stuck']}행이 {LEDGER_STUCK_H}시간 넘게 정산 안 됨: 정산 봉 프레임 확인"
    j = key[4:]; x = h["jobs"][j]
    return f"[SWAN 점검] {j} 잡 이상: " + (("성공한 회차 " if x.get("cycle") else "로그 ") + str(round((x.get('log_age_s') or 0) / 60)) + "분째 없음" if x["stale"] else "최근 30분 안에 오류 기록 (logs/" + j + ".err.log)")
