#!/usr/bin/env python3
"""Strategy lab loop (owner 2026-10-21). RESEARCH / PAPER ONLY: backtests new strategy ideas, validates them with the same checks
as the rest of swan-paper, writes a reflection and the next step. Never touches the zoo, plans, shadow or orders.

  python bin/lab.py run [--n 1]     run the next n families by priority (launchd com.swan.paper.lab, once a day, n = 1)
  python bin/lab.py run --family K  run one family now
  python bin/lab.py status          print the lab table

Priority: never run > refine pending > recheck due (hold, 7 days) > nothing (retired / candidate families are not re-run).
Budget: one family per scheduled run (about 1-3 min CPU, holdout candles fetched only when a combo reaches validation).
Files: state/lab/state.json (per family: runs, last result, reflection, next), state/lab/trials.jsonl (every combo tried).
"""
from __future__ import annotations
import argparse, json, os, sys, time, traceback
import pandas as pd

SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")))
sys.path.insert(0, os.path.join(SW, "lib")); sys.path.insert(0, os.path.join(SW, "money", "backtest"))
from lab import engine as EN, reflect as RF, families as FA   # noqa: E402

LIVE = False
ST = f"{SW}/state/lab/state.json"
FROZEN = False   # set in main(): runs made during the observation freeze are marked research_only (recorded, never adopted)


def log(m): print(f"{time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())} {m}", flush=True)


def load():
    try: return json.load(open(ST))
    except Exception: return dict(families={})   # noqa: BLE001


def save(s):
    os.makedirs(os.path.dirname(ST), exist_ok=True); t = ST + ".tmp"; json.dump(s, open(t, "w"), ensure_ascii=False, indent=1, default=str); os.replace(t, ST)


def pick(s, n):
    now = pd.Timestamp.now("UTC"); q = []
    for k, f in list(s["families"].items()):                    # conditioned children proposed by a reflection, once each
        c = (f.get("reflection") or {}).get("condition")
        if c and "@" not in k and (f.get("reflection") or {}).get("next") != "wait_sample":
            child = f"{k}@{c['dim']}={c['bucket']}"
            if child not in s["families"]: q.append((1.5, child, False))
    for k in FA.FAMILIES:
        f = s["families"].get(k)
        if not f: q.append((0, k, False)); continue
        nx = (f.get("reflection") or {}).get("next")
        if nx == "refine": q.append((1, k, True))
        elif nx == "recheck" and now - pd.Timestamp(f["last_at"]) >= pd.Timedelta(days=RF.HOLD_DAYS): q.append((2, k, bool(f.get("refined"))))
        elif nx == "wait_sample" and now - pd.Timestamp(f["last_at"]) >= pd.Timedelta(days=2 * RF.HOLD_DAYS): q.append((2, k, False))
    return sorted(q)[:n]


def run_one(s, k, refine):
    if "@" in k: return run_child(s, k)
    from zoo import holdout as HO
    cache = {}
    def hold(tf):
        if tf not in cache: cache.update(HO.frames([tf]))
        return cache
    t0 = time.time()
    r = EN.run(k, refine=refine, holdout_frames=hold)
    f = s["families"].setdefault(k, dict(runs=[]))
    rf = RF.reflect(r, refined_before=refine or bool(f.get("refined")))   # a failed refinement run retires the family
    f.update(last_at=r["at"], last=r, reflection=rf, refined=bool(f.get("refined")) or refine, hypothesis=r["hypothesis"], tf=r["tf"])
    f["runs"].append(dict(at=r["at"], refine=refine, status=r["status"], params=r.get("params"), is_=r.get("is_"), oos=r.get("oos"),
                          diagnosis=rf["diagnosis"], next=rf["next"], secs=round(time.time() - t0), research_only=FROZEN))
    s["trials"] = sum(1 for _ in open(f"{SW}/state/lab/trials.jsonl")) if os.path.exists(f"{SW}/state/lab/trials.jsonl") else 0
    s["at"] = r["at"]; save(s)
    from lab import chronicle as CH
    CH.lab_run(SW, k, f)                                          # append-only research chronicle (docs/research/chronicle.jsonl)
    log(f"lab {k} refine={refine}: {r['status']} · {rf['diagnosis']} · next {rf['next']} ({time.time() - t0:.0f}s)")


def run_child(s, k):
    """family@dim=bucket: the parent family with the condition its reflection proposed (one run, no refinement, no further conditions)."""
    from zoo import holdout as HO
    parent, cond = k.split("@", 1); dim, bucket = cond.split("=", 1)
    pc = ((s["families"].get(parent) or {}).get("reflection") or {}).get("condition") or {}
    cache = {}
    def hold(tf):
        if tf not in cache: cache.update(HO.frames([tf]))
        return cache
    t0 = time.time()
    r = EN.run(parent, refine=False, holdout_frames=hold, condition=(dim, bucket, int(pc.get("considered") or 20)))
    rf = RF.reflect(r, refined_before=True)                       # a child gets one run: fail -> retire
    f = s["families"].setdefault(k, dict(runs=[]))
    f.update(last_at=r["at"], last=r, reflection=rf, refined=True, hypothesis=r["hypothesis"], tf=r["tf"], parent=parent)
    f["runs"].append(dict(at=r["at"], refine=False, status=r["status"], params=r.get("params"), is_=r.get("is_"), oos=r.get("oos"),
                          diagnosis=rf["diagnosis"], next=rf["next"], secs=round(time.time() - t0), research_only=FROZEN))
    s["trials"] = sum(1 for _ in open(f"{SW}/state/lab/trials.jsonl")) if os.path.exists(f"{SW}/state/lab/trials.jsonl") else 0
    s["at"] = r["at"]; save(s)
    from lab import chronicle as CH
    CH.lab_run(SW, k, s["families"][k])
    log(f"lab {k}: {r['status']} · {rf['diagnosis']} · next {rf['next']} ({time.time() - t0:.0f}s)")


def main():
    a = argparse.ArgumentParser(); a.add_argument("cmd", choices=["run", "status", "report"]); a.add_argument("--n", type=int, default=1); a.add_argument("--family")
    a = a.parse_args(); s = load()
    if a.cmd == "status":
        for k, f in s["families"].items(): print(k, f["last"]["status"], f["reflection"]["diagnosis"], "->", f["reflection"]["next"])
        return
    from lab import report as RP
    if a.cmd == "report": log(f"research log: {RP.write(SW)}"); return
    from learn import freeze as FZ
    fz = FZ.state(SW)
    global FROZEN
    FROZEN = bool(fz["frozen"])                                  # owner 2026-10-22 "계속 찾고 기록": during the freeze the lab keeps
    if FROZEN: log(f"lab: research-only run ({fz['why']}); results are recorded, nothing is adopted")   # running, record only
    todo = [(0, a.family, "@" not in a.family and bool((s["families"].get(a.family) or {}).get("reflection", {}).get("next") == "refine"))] if a.family else pick(s, a.n)
    if not todo: log("lab: nothing due (all families candidate / retired / waiting)"); return
    for _, k, refine in todo:
        try: run_one(s, k, refine)
        except Exception: log(f"lab {k} failed\n" + traceback.format_exc()[-800:])
    try:
        from learn import committee as CM
        c = CM.research(SW); log(f"committee: proposals {c['proposals'] or 'none'}")
        from lab import chronicle as CH
        log(f"chronicle: committee lines {CH.committee(SW, c)}")
    except Exception: log("committee research failed\n" + traceback.format_exc()[-400:])
    try:
        from lab import basis_study as BS
        b = BS.run(SW); log(f"lighter-hl gap study: {b['status']} · {b['why']}")
    except Exception: log("gap study failed\n" + traceback.format_exc()[-400:])
    try:
        from learn import timing as TM
        tm = TM.run(SW); log(f"fade entry timing: {tm['minute']['why']} (paths added {tm['added']})")
    except Exception: log("timing study failed\n" + traceback.format_exc()[-400:])
    try:
        from lab import exec_study as XS
        xs = XS.run(SW); log(f"fade entry execution: {xs['status']} · {xs['why']} · 상대 읽기 {xs['relative']['status']} {xs['relative'].get('best') or ''}")
    except Exception: log("entry execution study failed\n" + traceback.format_exc()[-400:])
    try:
        from lab import prehist as PH
        if os.path.exists(f"{PH.PRE}/clean/BTC_5m.pkl"):                # the archive years are fetched once by hand (money/backtest/data/pre)
            ph = PH.run(SW); log(f"fade prehistory: {ph['status']} · {ph.get('why')}")
            pl = PH.plateau(SW); log(f"fade plateau: {pl['status']} · {pl['why']}")
            sp = PH.squeeze_plateau(SW); log(f"squeeze plateau: {sp['status']} · {sp['why']}")
            fw = PH.forward(SW); log("forward watch prehistory: " + " · ".join(f"{k} {v.get('status') or ''} {v['all'].get('mean_bp')}bp" for k, v in fw.items()))
    except Exception: log("prehistory study failed\n" + traceback.format_exc()[-400:])
    try:
        from lab import second_stream as SS, prehist as PH
        if os.path.exists(f"{PH.PRE}/clean/BTC_5m.pkl") and time.gmtime().tm_wday == 6:      # weekly (Sunday): ~6 min, the archives do not change
            from lab import zoo_prehist as ZP
            zp = ZP.run(SW); log(f"zoo prehistory: {zp['why']}")
            ss = SS.run(SW); log(f"second stream: {ss['why']}")
    except Exception: log("second stream study failed\n" + traceback.format_exc()[-400:])
    try:
        from lab import deep_prehist as DP
        if os.path.exists(f"{DP.DEEP}/BTC_5m.pkl") and time.gmtime().tm_wday == 6:      # weekly (Sunday), fetched once by hand: python lib/lab/deep_prehist.py fetch
            dp = DP.run(SW); log(f"deep prehistory: {dp['why']}")
            dc = DP.candidate_map(SW); log(f"deep candidates: {dc['why']}")
            fy = DP.five_year(SW); log(f"five year map: {fy['why']}")
            for fn in (DP.regime, DP.split, DP.coin_breaker):
                x = fn(SW); log(f"deep {fn.__name__}: {x['status']} · {x['why']}")
    except Exception: log("deep prehistory study failed\n" + traceback.format_exc()[-400:])
    try:
        from lab import park_llp as PL
        PL.history(SW)                                                                   # daily: keep LLP share prices (the API could trim)
        if time.gmtime().tm_wday == 6:
            pl = PL.run(SW); log(f"LLP parking: {pl['status']} · {pl['why']}")
    except Exception: log("LLP parking study failed\n" + traceback.format_exc()[-400:])
    try:
        from lab import universe3 as U3
        if os.path.exists(f"{U3.PRE3}/OP_5m.pkl") and time.gmtime().tm_wday == 6:     # weekly (Sunday), fetched once by hand: python lib/lab/universe3.py fetch
            u3 = U3.study(SW); log(f"universe3: {u3['why']}")
    except Exception: log("universe3 study failed\n" + traceback.format_exc()[-400:])
    try:
        from lab import forward_program as FP
        fp = FP.run(SW); log(f"forward program: {fp.get('status')} · {fp.get('why')}")
    except Exception: log("forward program failed\n" + traceback.format_exc()[-400:])
    try:
        from lab import prehist_x as PX
        if any(os.path.exists(f"{PX.PRE_X}/{c}_5m.pkl") for c in PX.coins(SW)):   # fetched once by hand: python lib/lab/prehist_x.py fetch
            px = PX.run(SW); log(f"fade prehistory x: {px['status']} · {px['why']}")
            pxp = PX.plateau(SW); log(f"fade plateau x: {pxp['status']} · {pxp['why']}")
    except Exception: log("extended prehistory study failed\n" + traceback.format_exc()[-400:])
    try:
        from lab import apr_frontier as AF, prehist as PH
        if os.path.exists(f"{PH.PRE}/clean/BTC_5m.pkl"):
            af = AF.run(SW); log(f"apr frontier: {af['status']} · {af['why']}")
    except Exception: log("apr frontier study failed\n" + traceback.format_exc()[-400:])
    try:
        from lab import cluster_study as CS
        cs = CS.run(SW); log(f"fade cluster confirm: {cs['status']} · {cs['why']}")
    except Exception: log("cluster confirm study failed\n" + traceback.format_exc()[-400:])
    try:
        from lab import verdict_power as VP
        vp = VP.run(SW); log(f"verdict power: {vp['status']} · {vp['why']}")
    except Exception: log("verdict power study failed\n" + traceback.format_exc()[-400:])
    try:
        from lab import montecarlo as MC
        mc = MC.run(SW); log(f"monte carlo: {mc['why']}")
    except Exception: log("monte carlo study failed\n" + traceback.format_exc()[-400:])
    try:
        from lab import crash_portfolio as CPF, crash_review as CRV
        log(f"crash portfolio: {CPF.run(SW)['why']}")
        rv = CRV.run(SW); log("crash review: " + " · ".join(f"{k} {v}" for k, v in rv["tally"].items()))
    except Exception: log("crash portfolio / review failed\n" + traceback.format_exc()[-400:])
    try:
        from lab import edge_drift as ED
        ed = ED.run(SW); log(f"edge drift: {ed['drift']['status']} · {ed['why']}")
    except Exception: log("edge drift study failed\n" + traceback.format_exc()[-400:])
    try:
        from lab import latency as LT
        lt = LT.run(SW); log(f"latency: {lt['why']}")
    except Exception: log("latency study failed\n" + traceback.format_exc()[-400:])
    try:
        from lab import maker_lag as ML
        ml = ML.run(SW); log(f"maker lag: {ml['why']}")
    except Exception: log("maker lag study failed\n" + traceback.format_exc()[-400:])
    try:
        from lab import wallet_replay as WRP
        wr = WRP.replay(SW); log("wallet without quant: " + " · ".join(f"{k} {v['with_quant']['ret_pct']}% → {v['without_quant']['ret_pct']}%" for k, v in wr["wallets"].items()))
    except Exception: log("wallet replay failed\n" + traceback.format_exc()[-400:])
    try:
        from lab import one_wallet as OW
        ow = OW.run(SW); log(f"one wallet: {ow['verdict']['why']}")
    except Exception: log("one wallet study failed\n" + traceback.format_exc()[-400:])
    try:
        from learn import board as BD
        bd = BD.run(SW); log(f"board: {bd.get('head') or bd.get('error')} · 이동 {len(bd.get('moved') or [])}건")
    except Exception: log("board failed\n" + traceback.format_exc()[-300:])
    try: log(f"research log: {RP.write(SW)}")
    except Exception: log("research log failed\n" + traceback.format_exc()[-400:])
    log(f"research commit: {commit_research()}")


def commit_research() -> str:
    """Keep the accumulation in git history (owner 2026-10-22): commit ONLY the chronicle and the research log when they
    changed (git commit --only, so nothing a working session has staged or edited is included). Local commit, no push."""
    import subprocess
    files = ["docs/research/chronicle.jsonl", "docs/RESEARCH_LOG.md"]
    try:
        if subprocess.run(["git", "-C", SW, "rev-parse", "--git-dir"], capture_output=True).returncode != 0: return "no repo"
        ch = subprocess.run(["git", "-C", SW, "status", "--porcelain", "--", *files], capture_output=True, text=True).stdout.strip()
        if not ch: return "nothing new"
        subprocess.run(["git", "-C", SW, "add", "--", *files], check=True, capture_output=True)
        r = subprocess.run(["git", "-C", SW, "commit", "--only", "-m", f"연구 기록 자동 누적 {time.strftime('%Y-%m-%d')} (bin/lab.py)", "--", *files],
                           capture_output=True, text=True)
        return "committed" if r.returncode == 0 else f"commit failed: {(r.stderr or r.stdout).strip()[:160]}"
    except Exception as e:   # noqa: BLE001
        return f"commit error: {type(e).__name__}"


if __name__ == "__main__":
    main()
