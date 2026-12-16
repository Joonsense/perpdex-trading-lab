"""Forward observation of lab hypotheses (owner 2026-10-22: "연구실 유망 가설의 실전 관찰 자동 연결"). OBSERVATION ONLY: no
plan, gate, program or order; kept apart from the decision ledger so the frozen verdict sample is untouched.

Watch list: config/forward_watch.json. A lab family whose latest result is candidate or hold, or whose reflection is
wait_sample (the lab passed everything but the sample size: forward samples are exactly what it waits for), joins
automatically, with its
chosen params and pre-registered criteria fixed at that moment (sha256 over family, params, since and criteria; a mismatch
reports "invalid"). Criteria default (proposal until owner confirms, never loosened after data):
  n_min 30 · mean_bp_min = max(5, a quarter of the smaller of the in-sample / out-of-sample mean) · win_min = the smaller
  win rate - 5pp · pf_min 1.2 · max_consec_losses 6.
Every 15 minutes (bin/learn.py, background): fresh HL candles (+ HL funding, + Binance OI when the family needs it) for the 6
base coins, the family's own code run on them (context families compare with these same frames, lab.families.CONTEXT), a
new entry on a closed bar after `since` becomes an observation row. A row settles exactly like the backtest: entry at the
decision bar's close, out at the close of the bar where the family's position ends, cost = the backtest's Lighter cost per
coin both ways, funding paid while held; the return is the exact entry-to-exit price ratio (the backtest sums bar returns,
a bp or two apart on a big move). Store state/learn/forward.json; every settled row and every verdict change is a chronicle line.
Entry path for 5-minute families (owner 2026-10-22 "5분봉 선행·지연 진입 경로 측정"): the 15-minute scan sees a 5m signal up to
15 minutes late, so kick_fast() runs scan_fast() from the minute judge right after each 5m bar closes: a new entry on the
just-closed bar becomes the same observation row at once and learn.timing.record samples the HL mid 0..900 s after it, with
the bar's close as reference. The pre-registered rule (watch[fam].entry_path, a proposal outside the hash until owner
confirms): once min_n rows recorded within max_record_lag_s of the close, the mean adverse move at at_s seconds (how far
the price had already gone the signal's way) over basis_mean_bp (the smaller of the lab's in-sample / out-of-sample mean)
>= max_decay_share means the edge lives in the first seconds after the close ("latency_edge"): the family fails its forward
verdict whatever the sample says. Under that: "tradable".
Early stop for futility (2026-10-22, the same rule as the liquidation fade's verdict, lib/learn/verdict.futility): config
futility = {min_n, sha256} applies to every watch; each family's optimistic assumption for the remaining trades is its own
lab out-of-sample mean and win rate (basis.oos, the in-sample one when there is none). Status "futile" before n_min."""
from __future__ import annotations
import hashlib, json, os, threading, time

LIVE = False
SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))
CFG, STORE = "config/forward_watch.json", "state/learn/forward.json"
LIVE_NEEDS_OK = {"oi"}             # data the live frames can carry (bnfund_h / taker flow are not in the HL frames)
_RUN = threading.Lock()


def _j(p, d=None):
    try: return json.load(open(p))
    except Exception: return d   # noqa: BLE001


def _dump(o, p):
    t = p + ".tmp"; json.dump(o, open(t, "w"), indent=1, ensure_ascii=False, default=str); os.replace(t, p)


def digest(fam: str, w: dict) -> str:
    core = dict(family=fam, params=w.get("params"), since=w.get("since"), criteria=w.get("criteria"))
    return hashlib.sha256(json.dumps(core, sort_keys=True).encode()).hexdigest()[:16]


def lab_module(name: str):
    """lab.<name>, re-imported when its file changed since it was loaded. The live job runs this code for days and hot-reloads
    only learn.* (bin/live.py), so a plain import keeps the lab file as it was at process start: families added later are
    missing from FAMILIES and the scan skipped them silently (found 2026-10-22)."""
    import importlib
    m = importlib.import_module(f"lab.{name}"); t = os.path.getmtime(m.__file__)
    if getattr(m, "_loaded_mtime", None) != t: m = importlib.reload(m); m._loaded_mtime = t   # unstamped = maybe stale: once
    return m


def criteria_for(last: dict) -> dict:
    i, o = last.get("is_") or {}, last.get("oos") or {}
    means = [x for x in (i.get("mean_bp"), o.get("mean_bp")) if x is not None]
    wins = [x for x in (i.get("win"), o.get("win")) if x is not None]
    return dict(n_min=30, mean_bp_min=round(max(5.0, min(means) / 4), 1) if means else 5.0,
                win_min=round(min(wins) - 0.05, 2) if wins else 0.5, pf_min=1.2, max_consec_losses=6)


def futility_digest(fc: dict) -> str:
    return hashlib.sha256(json.dumps({k: v for k, v in fc.items() if k not in ("sha256", "_note", "registered")}, sort_keys=True).encode()).hexdigest()[:16]


def entry_path_for(last: dict) -> dict:
    i, o = last.get("is_") or {}, last.get("oos") or {}
    means = [x for x in (i.get("mean_bp"), o.get("mean_bp")) if x is not None]
    return dict(at_s=60, max_record_lag_s=30, min_n=20, max_decay_share=0.5, basis_mean_bp=round(min(means), 2) if means else None, status="proposed")


def sync_watch(sw: str = SW, now=None) -> list:
    """Add lab families whose latest result is candidate / hold. Existing entries are never changed. Returns new keys."""
    import pandas as pd
    FAMILIES = lab_module("families").FAMILIES
    p = f"{sw}/{CFG}"; c = _j(p, None) or dict(_note=__doc__.split("\n")[0], watch={})
    lab = (_j(f"{sw}/state/lab/state.json", {}) or {}).get("families") or {}
    now = now or pd.Timestamp.now("UTC"); new = []
    for k, f in lab.items():
        l = f.get("last") or {}
        nxt = (f.get("reflection") or {}).get("next")
        if "@" in k or k in c["watch"] or k not in FAMILIES: continue
        if not (l.get("status") in ("candidate", "hold") or nxt == "wait_sample"): continue   # wait_sample = the lab is waiting on exactly this
        needs = FAMILIES[k][4]; miss = [n for n in needs if n not in LIVE_NEEDS_OK]
        w = dict(params=l.get("params"), tf=f.get("tf"), since=str(now.floor("min")), registered=str(now.date()), source=f"lab {l.get('status')}/{nxt} {str(l.get('at'))[:10]}",
                 criteria=criteria_for(l), status="proposed", live_data="ok" if not miss else f"실시간 데이터에 {', '.join(miss)} 없음: 관찰 불가",
                 basis=dict(is_=l.get("is_"), oos=l.get("oos")))
        if f.get("tf") == "5m": w["entry_path"] = entry_path_for(l)       # seconds-level entry path rule (outside the hash: a proposal)
        w["sha256"] = digest(k, w); c["watch"][k] = w; new.append(k)
    if new:
        _dump(c, p)
        try:
            CH = lab_module("chronicle")
            for k in new: CH.append(sw, "forward_watch", k, {x: c["watch"][k][x] for x in ("params", "tf", "since", "criteria", "status", "sha256", "live_data")})
        except Exception: pass   # noqa: BLE001
    return new


DAYS = {"5m": 17, "15m": 40, "1h": 60}   # history the families' rolling windows need (HL keeps ~5000 bars per interval: 5m ≈ 17 days)


def candles(coin: str, tf: str, now_ms: int, days: int):
    from learn import candles as KC                 # cached, topped up (2026-11-01: full reads every scan fed HL 429s at the 15m close)
    return KC.get(coin, tf, days, now_ms)


def frames(tf: str, coins: list, oi: bool) -> dict:
    from micro_scalp import data as D
    from zoo import live as L
    from learn import candles as KC
    now_ms = int(time.time() * 1000); out = {}; days = DAYS.get(tf, L.DAYS.get(tf, 40))
    for c in coins:
        k = candles(c, tf, now_ms, days)
        fund = KC.funding(c, days + 2, now_ms)
        o = D.binance_oi(c, now_ms - 29 * 86_400_000, now_ms) if oi else None
        out[c] = L.frame(k, tf, fund, o); time.sleep(0.25)
    return out


def _cost_side(c: str) -> float:
    import sys
    sys.path.insert(0, f"{SW}/money/backtest")
    from zoo import evaluate as E
    return E.BL.SLIPPAGE[c] * E.slip_mult("lighter", c)


def scan(sw: str = SW, fr_cache: dict | None = None) -> dict:
    """New observation rows and settlements for every watched family (live_data ok). Returns counts."""
    import numpy as np, pandas as pd
    from micro_scalp import data as D
    FA = lab_module("families")
    c = _j(f"{sw}/{CFG}", {}) or {}; st = _j(f"{sw}/{STORE}", {}) or dict(rows={})
    rows = st.setdefault("rows", {}); fr_cache = {} if fr_cache is None else fr_cache; n_new = n_done = 0; settled = []
    for fam, w in (c.get("watch") or {}).items():
        if w.get("live_data") != "ok" or fam not in FA.FAMILIES or w.get("status") == "retired": continue
        fn, tf, needs = FA.FAMILIES[fam][0], w["tf"], FA.FAMILIES[fam][4]
        key = (tf, "oi" in needs)
        if key not in fr_cache: fr_cache[key] = frames(tf, D.COINS, "oi" in needs)
        fr = fr_cache[key]; since = pd.Timestamp(w["since"])
        FA.CONTEXT[tf] = pd.DataFrame({k: d.close for k, d in fr.items()})
        FA.CONTEXT_OI[tf] = pd.DataFrame({k: d["oi"] for k, d in fr.items() if "oi" in d})
        try:
            for coin, df in fr.items():
                p, df, fill = FA.positions(fn, df, coin, w.get("params") or {})   # params may carry sl (ATR stop overlay)
                p = np.nan_to_num(np.sign(np.asarray(p, dtype=float)))
                idx = df.index; cl = df.close.values
                for d in np.where((p != 0) & (np.r_[0.0, p[:-1]] != p))[0]:
                    if idx[d] < since: continue
                    rid = f"{fam}|{coin}|{idx[d]}"
                    if rid not in rows:
                        rows[rid] = dict(family=fam, coin=coin, side=int(p[d]), bar=str(idx[d]), entry=float(cl[d]), seen=str(pd.Timestamp.now("UTC")), done=False,
                                         cost_side=_cost_side(coin)); n_new += 1
                for rid, r in rows.items():
                    if r["family"] != fam or r["coin"] != coin or r["done"]: continue
                    pos = idx.get_indexer([pd.Timestamp(r["bar"])])[0]
                    if pos < 0: continue
                    e = next((i for i in range(pos + 1, len(p)) if p[i] != r["side"]), None)
                    if e is None: continue                                   # still held (or the bar has not closed yet)
                    fund = float(np.nansum(df["fund"].values[pos + 1:e + 1])) if "fund" in df else 0.0   # funding paid while held, as the backtest
                    px = fill[e] if np.isfinite(fill[e]) else cl[e]                # a stopped bar exits at the stop fill
                    ret = r["side"] * (px / r["entry"] - 1) - 2 * r["cost_side"] - r["side"] * fund
                    r.update(done=True, exit=float(px), stopped=bool(np.isfinite(fill[e])), exit_bar=str(idx[e]), bars=int(e - pos), ret_bp=round(ret * 1e4, 2), win=int(ret > 0)); n_done += 1; settled.append(rid)
        finally:
            FA.CONTEXT.pop(tf, None); FA.CONTEXT_OI.pop(tf, None)
    st.update(at=str(pd.Timestamp.now("UTC"))); _dump(st, f"{sw}/{STORE}")
    try:
        CH = lab_module("chronicle")
        for rid in settled:
            r = rows[rid]; CH.append(sw, "forward_row", rid, {k: r.get(k) for k in ("family", "coin", "side", "bar", "exit_bar", "bars", "ret_bp")}, dedupe=False)
        for fam, v in verdicts(sw).items(): CH.append(sw, "forward_verdict", fam, {k: v.get(k) for k in ("status", "n", "why")})
    except Exception: pass   # noqa: BLE001
    return dict(new=n_new, settled=n_done)


def _new_row(fam, coin, side, bar, entry):
    import pandas as pd
    return dict(family=fam, coin=coin, side=int(side), bar=str(bar), entry=float(entry), seen=str(pd.Timestamp.now("UTC")), done=False, cost_side=_cost_side(coin))


def scan_fast(sw: str = SW, now=None, fr_cache: dict | None = None, recorder=None) -> dict:
    """Right after a 5m bar closes: new entries of the 5m families on that bar -> observation rows now (not 15 minutes later)
    + a timing record each (learn.timing.record with the bar close as reference). Settlement stays with scan()."""
    import numpy as np, pandas as pd
    from micro_scalp import data as D
    FA = lab_module("families")
    c = _j(f"{sw}/{CFG}", {}) or {}; st = _j(f"{sw}/{STORE}", {}) or dict(rows={}); rows = st.setdefault("rows", {})
    now = pd.Timestamp.now("UTC") if now is None else now; bar = now.floor("5min") - pd.Timedelta("5min")   # the bar that just closed
    fams = [(k, w) for k, w in (c.get("watch") or {}).items() if w.get("tf") == "5m" and w.get("live_data") == "ok" and k in FA.FAMILIES and w.get("status") != "retired"]
    if not fams or st.get("fast_bar") == str(bar): return dict(new=0, bar=str(bar))
    fr_cache = {} if fr_cache is None else fr_cache; n_new = 0
    if recorder is None:
        from learn import timing as TM
        recorder = lambda **kw: TM.record(out=f"{sw}/state/learn/timing.jsonl", **kw)
    for fam, w in fams:
        fn, needs = FA.FAMILIES[fam][0], FA.FAMILIES[fam][4]; key = ("5m", "oi" in needs)
        if key not in fr_cache: fr_cache[key] = frames("5m", D.COINS, "oi" in needs)
        fr = fr_cache[key]; since = pd.Timestamp(w["since"])
        FA.CONTEXT["5m"] = pd.DataFrame({k: d.close for k, d in fr.items()}); FA.CONTEXT_OI["5m"] = pd.DataFrame({k: d["oi"] for k, d in fr.items() if "oi" in d})
        try:
            for coin, df in fr.items():
                if not len(df) or df.index[-1] != bar: continue                  # that coin's bar is not in yet: the 15-minute scan catches it
                p, df, _ = FA.positions(fn, df, coin, w.get("params") or {}); p = np.nan_to_num(np.sign(np.asarray(p, dtype=float)))
                if p[-1] == 0 or (len(p) > 1 and p[-2] == p[-1]) or bar < since: continue
                rid = f"{fam}|{coin}|{bar}"
                if rid in rows: continue
                rows[rid] = _new_row(fam, coin, p[-1], bar, df.close.values[-1]); n_new += 1
                close_at = bar + pd.Timedelta("5min")
                recorder(signal_id=rid, coin=coin, side=int(p[-1]), strategy=fam, at=str(close_at), lag_s=(pd.Timestamp.now("UTC") - close_at).total_seconds(),
                         ref_px=float(df.close.values[-1]))
        finally:
            FA.CONTEXT.pop("5m", None); FA.CONTEXT_OI.pop("5m", None)
    st.update(fast_bar=str(bar), fast_at=str(pd.Timestamp.now("UTC"))); _dump(st, f"{sw}/{STORE}")
    return dict(new=n_new, bar=str(bar))


def entry_path(sw: str, fam: str, ep: dict) -> dict:
    """The pre-registered entry path reading for one family (see the module doc)."""
    from learn import timing as TM
    a = TM.adverse_at(TM.load(f"{sw}/state/learn/timing.jsonl"), fam, int(ep.get("at_s") or 60), float(ep.get("max_record_lag_s") or 30))
    base = ep.get("basis_mean_bp"); n = a["n"]
    out = dict(ep, n=n, adverse_bp=a["mean_bp"], share_worse=a["share_worse"], decay_share=None)
    if n < (ep.get("min_n") or 20) or not base:
        return dict(out, status="measuring", why=f"봉 마감 {ep.get('at_s')}초 뒤 경로 {n}/{ep.get('min_n')}건" + (f" · 지금까지 평균 {a['mean_bp']:+.1f}bp" if a["mean_bp"] is not None else ""))
    dec = max(a["mean_bp"], 0.0) / base; out["decay_share"] = round(dec, 3)
    if dec >= (ep.get("max_decay_share") or 0.5):
        return dict(out, status="latency_edge", why=f"봉 마감 {ep['at_s']}초 뒤 이미 {a['mean_bp']:+.1f}bp 움직임 = 백테스트 거래당 {base}bp 의 {dec:.0%}: 지연 엣지, 실전 후보 제외")
    return dict(out, status="tradable", why=f"봉 마감 {ep['at_s']}초 뒤 움직임 {a['mean_bp']:+.1f}bp = 백테스트 거래당 {base}bp 의 {dec:.0%}: 진입 가능")


def verdicts(sw: str = SW) -> dict:
    c = _j(f"{sw}/{CFG}", {}) or {}; rows = ((_j(f"{sw}/{STORE}", {}) or {}).get("rows") or {}).values(); out = {}
    for fam, w in (c.get("watch") or {}).items():
        if w.get("status") == "retired":                          # taken off the watch by owner (kept for the record, never scanned)
            out[fam] = dict(status="retired", why=f"관찰 종료 ({w.get('retired')}): {w.get('retired_why') or ''}", n=0, sample={}, criteria=w.get("criteria") or {},
                            since=w.get("since"), proposal=False, params=w.get("params"), recent=[], entry_path=None, futility=None)
            continue
        ok_hash = w.get("sha256") == digest(fam, w); cr = w.get("criteria") or {}
        rs = sorted([r for r in rows if r["family"] == fam and r.get("done") and r["bar"] >= w["since"]], key=lambda r: r["bar"])
        x = [r["ret_bp"] for r in rs]; n = len(x)
        wins = sum(v > 0 for v in x); g = sum(v for v in x if v > 0); l = -sum(v for v in x if v < 0)
        run = mx = 0
        for v in x: run = run + 1 if v <= 0 else 0; mx = max(mx, run)
        smp = dict(n=n, win=round(wins / n, 4) if n else None, mean_bp=round(sum(x) / n, 2) if n else None, pf=round(g / l, 3) if l > 0 else None, max_consec_losses=mx,
                   open=sum(1 for r in rows if r["family"] == fam and not r.get("done")))
        fu = None
        fc = c.get("futility") or {}
        if fc and n < cr.get("n_min", 30) and ok_hash:
            if fc.get("sha256") != futility_digest(fc): fu = dict(status="invalid", why="조기 중단 규칙이 등록 뒤 바뀜: 적용 안 함")
            else:
                from learn import verdict as V
                b = (w.get("basis") or {}).get("oos") or (w.get("basis") or {}).get("is_") or {}
                if b.get("mean_bp") is not None and b.get("win") is not None:
                    fu = V.futility(smp, dict(n_min=cr.get("n_min", 30), mean_bp_min=cr["mean_bp_min"], win_min=cr["win_min"], max_consec_losses=cr["max_consec_losses"]),
                                    dict(min_n=fc["min_n"], assume_mean_bp=b["mean_bp"], assume_win=b["win"]), x)
        if not ok_hash: st, why = "invalid", "사전 등록 해시 불일치 (기준이 바뀜)"
        elif fu and fu.get("status") == "futile": st, why = "futile", f"조기 탈락 ({n}/{cr.get('n_min', 30)}건): " + fu["why"][len("조기 중단: "):]
        elif w.get("live_data") != "ok": st, why = "unobservable", w.get("live_data")
        elif n < cr.get("n_min", 30): st, why = "insufficient", f"실전 관찰 {n}/{cr.get('n_min', 30)}건"
        else:
            ck = dict(mean=smp["mean_bp"] >= cr["mean_bp_min"], win=smp["win"] >= cr["win_min"], pf=(smp["pf"] is None and smp["mean_bp"] > 0) or (smp["pf"] or 0) >= cr["pf_min"],
                      consec=mx <= cr["max_consec_losses"])
            miss = [k for k, v in ck.items() if not v]
            st, why = ("fail", "미달 " + ", ".join(miss)) if miss else ("pass", "사전 등록 기준 통과")
        ep = None
        if w.get("entry_path"):
            try: ep = entry_path(sw, fam, w["entry_path"])
            except Exception as e: ep = dict(status="error", why=f"{type(e).__name__}: {e}"[:120])   # noqa: BLE001
            if ep.get("status") == "latency_edge" and st not in ("invalid", "unobservable"): st, why = "fail", f"진입 지연 엣지 ({ep['why']})"
        out[fam] = dict(status=st, why=why, n=n, sample=smp, criteria=cr, since=w.get("since"), proposal=w.get("status") == "proposed", params=w.get("params"),
                        recent=[{k: r.get(k) for k in ("coin", "side", "bar", "ret_bp", "bars")} for r in rs[-8:]], entry_path=ep, futility=fu)
    return out


_FAST = threading.Lock()


def kick_fast(sw: str = SW) -> None:
    """From the minute judge: once per closed 5m bar, when a 5m family is watched (scan_fast in a background thread)."""
    import pandas as pd
    c = _j(f"{sw}/{CFG}", {}) or {}
    if not any(w.get("tf") == "5m" and w.get("live_data") == "ok" and w.get("status") != "retired" for w in (c.get("watch") or {}).values()): return
    bar = str(pd.Timestamp.now("UTC").floor("5min") - pd.Timedelta("5min"))
    if (_j(f"{sw}/{STORE}", {}) or {}).get("fast_bar") == bar or _FAST.locked(): return
    def go():
        with _FAST:
            try: scan_fast(sw)
            except Exception: pass   # noqa: BLE001
    threading.Thread(target=go, daemon=True, name="forward-fast").start()


def kick(sw: str = SW, every_s: int = 900) -> None:
    """From the minute judge: sync the watch list, then scan in a background thread at most every every_s."""
    p = f"{sw}/{STORE}"
    try: sync_watch(sw)
    except Exception: pass   # noqa: BLE001
    if not (_j(f"{sw}/{CFG}", {}) or {}).get("watch"): return
    if os.path.exists(p) and time.time() - os.path.getmtime(p) < every_s: return
    if _RUN.locked(): return
    def go():
        with _RUN:
            try: scan(sw)
            except Exception: pass   # noqa: BLE001
    threading.Thread(target=go, daemon=True, name="forward").start()
