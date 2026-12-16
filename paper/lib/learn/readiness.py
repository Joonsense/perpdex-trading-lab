"""Live readiness (2026-10-22): one view of where the liquidation-cascade fade stands on its way to the Lighter $100 live
design, and phone alerts on decisions and bad news only. OBSERVATION ONLY: reads state files, writes its own memory
(state/learn/readiness.json) and alert rows; changes no config, plan, program or order.

Steps, in order (docs/LIGHTER_LIVE.md):
  freeze       observation freeze (lib/learn/freeze.py): live decisions n / until_n
  verdict      pre-registered verdict (lib/learn/verdict.py): insufficient -> pass / fail / invalid
  verdict_x    the second, evidence-only verdict (same fade, 15 extra coins; never a gate, never lifts the freeze) and its pace_x
  pace         are signals arriving at the backtest rate (verdict.pace): ok / gap
  shadow       order programs in shadow (lib/learn/orderprog.py): states, closed, mean, drag vs ledger, speed-bump cost
  gate         go-live gate (orderprog.gate, owner 2026-10-22): insufficient -> pass / fail
  exec_cost    measured round-trip cost at the signal (lib/learn/execcost.py) vs the cost the backtest assumed
  recon        the strategy recomputed from scratch vs the ledger rows (lib/learn/recon.py, every 6 h): missed signals
  decisions    owner decisions still open (config/live_lighter.json pending_decisions)
  health       the machine itself (lib/learn/health.py): venv interpreter, live job, core feeds, job logs and error logs
Alerts (memory "alert on bad news only"): a message only when something is decided or breaks -
  verdict leaves insufficient (pass, fail or invalid), the gate leaves insufficient, pace turns to gap (and back to ok),
  a shadow program is blind longer than the gate allows, the abort share passes the gate limit once >= 5 tries, the
  reconciliation finds a new missed signal, an operations check (health) turns bad, and again when it is back.
Each alert key fires once per transition (state kept in readiness.json); nothing is sent when everything is normal."""
from __future__ import annotations
import json, os, time

LIVE = False
SW = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../.."))
STORE = f"{SW}/state/learn/readiness.json"


def _j(p, d=None):
    try: return json.load(open(p))
    except Exception: return d   # noqa: BLE001


def snapshot(sw: str = SW) -> dict:
    """Everything the card shows. Each part is computed on its own: one broken part never hides the others."""
    from learn import verdict as V, freeze as F, orderprog as OP, execcost as EC
    cfg = _j(f"{sw}/config/scoring.json", {}) or {}; led = _j(f"{sw}/state/learn/ledger.json", {}) or {}
    lc = _j(f"{sw}/config/live_lighter.json", {}) or {}
    out = dict(at=time.time())
    def part(name, fn):
        try: out[name] = fn()
        except Exception as e:   # noqa: BLE001
            out[name] = dict(status="error", why=f"{type(e).__name__}: {e}"[:160])
    part("health", lambda: __import__("learn.health", fromlist=["check"]).check(sw))
    part("fwd_band", lambda: (json.load(open(f"{sw}/state/lab/forward_program.json")).get("band") or {}))
    part("freeze", lambda: F.state(sw, cfg, led))
    part("verdict", lambda: V.state(sw, cfg, led))
    part("pace", lambda: V.pace(sw, cfg, led))
    part("verdict_x", lambda: V.state(sw, cfg, led, key="verdict_x"))   # second, evidence-only verdict: the same fade on the 15 extra coins
    part("pace_x", lambda: V.pace(sw, cfg, led, key="verdict_x"))
    part("verdict_sq", lambda: V.state(sw, cfg, led, key="verdict_sq"))   # second income candidate (oi_funding_squeeze), evidence only (owner 2026-10-27)
    part("pace_sq", lambda: V.pace(sw, cfg, led, key="verdict_sq"))
    part("verdict_q", lambda: V.state(sw, cfg, led, key="verdict_q"))     # quant engine ORB on its paper fills, evidence only (owner 2026-10-29)
    part("pace_q", lambda: V.pace(sw, cfg, led, key="verdict_q"))
    def shadow():
        progs = (_j(f"{sw}/state/exec/programs.json", {}) or {}).get("programs") or {}
        sm = OP.summary(progs, led.get("rows") or {})
        g = OP.gate(sm, lc, progs)
        tried = [p for p in progs.values() if p["state"] in ("resting", "open", "sent", "closed", "aborted")]
        sm.update(blind_max_s=max([p.get("blind_s") or 0 for p in progs.values()] or [0]),
                  abort_share=round(sum(p["state"] == "aborted" for p in tried) / len(tried), 4) if tried else None, tried=len(tried),
                  open=[dict(symbol=p["symbol"], side=p["side"], state=p["state"], entry=p.get("entry"), stop=p.get("stop"), tp=p.get("tp"))
                        for p in progs.values() if p["state"] in ("resting", "open", "sent")])
        return dict(summary=sm, gate=g, config={k: lc.get(k) for k in ("notional_usd", "max_concurrent", "max_gross_usd", "max_loss_per_trade_usd",
                                                                          "daily_loss_usd", "account_tier", "taker_delay_ms", "trigger_ref", "entry_mode", "maker_wait_s")},
                    go_live_gate={k: v for k, v in (lc.get("go_live_gate") or {}).items() if not k.startswith("_")})
    part("shadow", shadow)
    part("exec_cost", lambda: EC.summary(EC.load(EC.OUT.replace(SW, sw)), led.get("rows") or {}, (cfg.get("verdict") or {}).get("strategy")))
    out["recon"] = _j(f"{sw}/state/learn/recon.json", {}) or {}         # lib/learn/recon.py: code signals vs ledger rows
    out["decisions"] = lc.get("pending_decisions") or []
    out["kai_actions"] = lc.get("kai_actions") or []                  # things only owner can do (accounts, keys, testnet)
    out["steps"] = steps(out)
    return out


def executor_state(repo: str = "~/swan", wt: str = "the SWAN executor worktree1", branch: str = "cp-l1-lighter-trading") -> str:
    """Read-only look at the the SWAN executor repo executor work (git only, never writes there): the branch head and whether its work tree
    has uncommitted changes (a session is building it)."""
    import subprocess
    repo, wt = os.path.expanduser(repo), os.path.expanduser(wt)
    try:
        head = subprocess.run(["git", "-C", repo, "log", "-1", "--format=%cs %s", branch], capture_output=True, text=True, timeout=5).stdout.strip()
        dirty = subprocess.run(["git", "-C", wt, "status", "--porcelain"], capture_output=True, text=True, timeout=5).stdout.strip() if os.path.isdir(wt) else ""
        n = len([x for x in dirty.splitlines() if x and not x.startswith("??")]) + len([x for x in dirty.splitlines() if x.startswith("??")])
        return (f"브랜치 {branch} 마지막: {head[:90]}" + (f" · 작업 트리 {wt.replace(os.path.expanduser('~'), '~')} 에 미커밋 변경 {n}개 (진행 중)" if n else "")
                + " · 메인넷 실주문·approve-live 는 운영자 몫") if head else "실행기 브랜치 없음"
    except Exception as e:   # noqa: BLE001
        return f"확인 실패 ({type(e).__name__})"


def steps(s: dict) -> list:
    """The path as a checklist: done / waiting / blocked, with the one line that says why."""
    fz, vd, sh = s.get("freeze") or {}, s.get("verdict") or {}, (s.get("shadow") or {})
    g = sh.get("gate") or {}
    return [dict(step="관찰 동결", state="done" if not fz.get("frozen") else "waiting", why=fz.get("why")),
            dict(step="사전 등록 판정", state={"pass": "done", "fail": "blocked", "futile": "blocked", "invalid": "blocked"}.get(vd.get("status"), "waiting"), why=vd.get("why")),
            dict(step="그림자 실행 관문", state={"pass": "done", "fail": "blocked"}.get(g.get("status"), "waiting"), why=g.get("why")),
            dict(step="the SWAN executor repo 실행기 (CP-L1 Lighter 어댑터·CP-L2 bracket 다리)", state="waiting", why=executor_state()),
            dict(step="운영자 결정", state="waiting" if s.get("decisions") else "done", why=" · ".join(d.get("q", "") for d in s.get("decisions") or []) or "남은 결정 없음"),
            dict(step="운영자 할 일 (계정·key·testnet)", state="waiting" if s.get("kai_actions") else "done", why=" · ".join(a.get("what", "") for a in s.get("kai_actions") or []) or "없음")]


def alerts(s: dict, prev: dict) -> tuple[list, dict]:
    """(messages, new memory). One message per transition; the memory keeps the last seen value of each key."""
    mem = dict(prev or {}); msgs = []
    vd, pc, sh = s.get("verdict") or {}, s.get("pace") or {}, s.get("shadow") or {}
    sm, g, gl = sh.get("summary") or {}, sh.get("gate") or {}, sh.get("go_live_gate") or {}
    def edge(key, now, text):
        if now is None or mem.get(key) == now: return
        first = key not in mem; mem[key] = now
        if not first and text: msgs.append(text)
    pk = set((s.get("health") or {}).get("parked") or [])        # jobs owner parked (health.parked): their silence is not news
    if pk & {"zoo", "signals"}: pc = {}                         # the base fade arrives from zoo: no zoo, no pace or missed-signal alert
    vs = vd.get("status")
    edge("verdict", vs, None if vs == "insufficient" else f"[SWAN 판정] 청산 페이드 사전 등록 판정: {vs} · {vd.get('why')}")
    gs = g.get("status")
    edge("gate", gs, None if gs == "insufficient" else f"[SWAN 판정] Lighter 그림자 실행 관문: {gs} · {g.get('why')}")
    ps = pc.get("status")
    edge("pace", ps, {"gap": f"[SWAN 점검] 청산 페이드 신호가 백테스트보다 너무 적음: {pc.get('why')}",
                      "ok": "[SWAN 점검] 신호 도착 속도 정상으로 돌아옴"}.get(ps))
    vq = s.get("verdict_sq") or {}
    edge("verdict_sq", vq.get("status"), None if vq.get("status") in (None, "insufficient") else f"[SWAN 증거] OI 펀딩 스퀴즈 실전 판정: {vq.get('status')} · {vq.get('why')}")
    vo = s.get("verdict_q") or {}
    edge("verdict_q", vo.get("status"), None if vo.get("status") in (None, "insufficient") else f"[SWAN 증거] quant ORB 실전 판정: {vo.get('status')} · {vo.get('why')}")
    vx, px = s.get("verdict_x") or {}, s.get("pace_x") or {}
    edge("verdict_x", vx.get("status"), None if vx.get("status") == "insufficient" else f"[SWAN 증거] 확장 코인 15개 청산 페이드 두 번째 판정: {vx.get('status')} · {vx.get('why')}")
    edge("pace_x", px.get("status"), {"gap": f"[SWAN 점검] 확장 코인 청산 페이드 신호가 백테스트보다 너무 적음: {px.get('why')}",
                                      "ok": "[SWAN 점검] 확장 코인 신호 속도 정상으로 돌아옴"}.get(px.get("status")))
    for m in ((s.get("board") or {}).get("moved") or []):           # a good bot dropping a tier is bad news; promotions stay quiet
        if m.get("from_") in ("운용", "후보") and m.get("to") not in ("운용", "후보"): msgs.append(f"[SWAN 순위판] {m['id']}: {m['from_']} → {m['to']} · {m.get('why')}")
    rc = s.get("recon") or {}
    if "missed" in rc and not pk & {"zoo", "signals"}:                                          # the sample lost a trade the strategy's code fired: tell once per new miss
        nm = len(rc["missed"]); last = mem.get("recon_missed")
        if last is not None and nm > last:
            msgs.append(f"[SWAN 점검] 판단 장부가 청산 페이드 신호를 놓침: {rc.get('why')} · " + ", ".join(f"{x['coin']} {x['bar']}" for x in rc["missed"][-3:]))
        mem["recon_missed"] = nm
    lim = gl.get("max_blind_s")
    if lim is not None:
        edge("blind", bool((sm.get("blind_max_s") or 0) > lim),
             f"[SWAN 점검] 그림자 프로그램 호가 끊김 {sm.get('blind_max_s')}초 > 한도 {lim}초" if (sm.get("blind_max_s") or 0) > lim else None)
    ab = gl.get("max_abort_share")
    if ab is not None:                                          # judged from 5 tries on; before that the key rests at False
        bad = (sm.get("tried") or 0) >= 5 and (sm.get("abort_share") or 0) > ab
        edge("abort", bad, f"[SWAN 점검] 그림자 진입 실패 비율 {sm.get('abort_share'):.0%} > 한도 {ab:.0%} ({sm.get('tried')}회)" if bad else None)
    fb = s.get("fwd_band") or {}
    if fb.get("read"):                                          # lab.forward_program: the proposal design's live result vs its past range
        bad = fb["read"] == "감쇠 경보"
        edge("fwd_decay", bad, f"[SWAN 점검] 제안 설계 실전 손익 ${fb.get('live_usd')} 가 과거 기대 범위 5%(${fb.get('p5')}) 아래 (사건 {fb.get('n')}개): 엣지 감쇠 의심" if bad
             else "[SWAN 점검] 복구: 제안 설계 실전 손익이 기대 범위 안")
    hl = s.get("health") or {}
    if hl.get("jobs") is not None:                              # operations: one line when something breaks, one when it is back
        from learn import health as HL
        keys = ["venv", "live"] + [f"feed:{f}" for f in HL.FEEDS] + [f"job:{j}" for j in (*HL.JOB_STALE_S, *HL.CYCLE_OK_S)] + ["procs", "dash", "data:csv", "data:minute", "data:ledger", "data:engine_gap"]
        for k in keys:                                          # a recovery only follows a problem that was announced (2026-11-01:
            bad = k in (hl.get("bad") or []); n0 = len(msgs)    # a new key first seen bad stays silent, and its recovery was sent alone)
            edge(f"health:{k}", bad, HL.text(k, hl) if bad else (f"[SWAN 점검] 복구: {k}" if mem.get(f"told:{k}") else None))
            if len(msgs) > n0: mem[f"told:{k}"] = bad
    return msgs, mem


_LAST = 0.0


def run(sw: str = SW, every_s: float = 300.0, send=True) -> dict | None:
    """Called from the minute judge: at most every every_s, snapshot -> readiness.json, transition alerts -> notify.
    Never raises."""
    global _LAST
    now = time.time()
    if now - _LAST < every_s: return None
    _LAST = now
    try:
        from learn import recon as RC
        RC.kick(sw)                                              # background, at most every 6 h
        s = snapshot(sw); prev = (_j(f"{sw}/state/learn/readiness.json", {}) or {}).get("memory") or {}
        try:
            from learn import score as SC
            SC.record(sw)                                            # profit history: the scoreboard total every 5 min
        except Exception: pass   # noqa: BLE001
        try:
            from learn import board as BD
            b = BD.run(sw)                                           # the ranked strategy board (state/learn/board.json), every 5 min
            s["board"] = dict(head=b.get("head"), moved=b.get("moved") or [], notes=b.get("notes") or [], counts=b.get("counts"))
        except Exception: pass   # noqa: BLE001
        msgs, mem = alerts(s, prev)
        if msgs and send:
            from learn import notify as NT
            NT.send([dict(kind="milestone", text=m) for m in msgs], sw)
        try:
            from learn import morning as MO
            MO.run(sw, s, send=send)                             # one morning summary a day, only when owner turned it on (config/notify.json morning)
        except Exception: pass   # noqa: BLE001
        try:
            from learn import forward as FW
            CH = FW.lab_module("chronicle")
            CH.live_path(sw, s)                                  # append-only: a line when the live path moved, at most daily otherwise
            CH.live_path(sw, s, key="liquidation_cascade_fade@x", vk="verdict_x", pk="pace_x")   # the evidence-only verdict's own line
        except Exception: pass   # noqa: BLE001
        p = f"{sw}/state/learn/readiness.json"; t = p + ".tmp"
        json.dump(dict(snapshot=s, memory=mem, sent=msgs), open(t, "w"), default=str, ensure_ascii=False); os.replace(t, p)
        return s
    except Exception:   # noqa: BLE001
        return None
