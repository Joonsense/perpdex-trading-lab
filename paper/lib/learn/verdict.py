"""Pre-registered verdict for the observation freeze (owner 2026-10-21): what the forward sample must show, fixed before it exists.

config/scoring.json verdict = {strategy, since, registered, criteria, sha256}. sha256 covers strategy, since and criteria
(json, sorted keys); a config whose hash does not match is reported as "invalid" and gives no pass / fail, so a criterion
cannot be loosened after the data is seen without changing the hash on purpose (lib/tests/test_verdict.py pins it too).

Sample = decision ledger rows (state/learn/ledger.json) of `strategy` since `since`, settled (done), not stale, with the
validated exit result (rule_out): every live signal of the strategy whatever the gate decision, because the question is
whether the edge holds forward, not whether the gates pick well (ledger.summary answers that). Plan-only rows are shown
next to it and never decide.
  insufficient  n < criteria.n_min
  pass          every criterion holds: next step is a shadow -> Lighter $100 live design, which needs the owner's approval
  fail          any criterion misses: the strategy leaves the live path, the freeze stays until owner picks the next candidate
Criteria (set from the 1-year backtest, cut below in-sample so a pass is not luck of the October regime):
  mean_bp_min        net bp per trade after cost (IS 17.6, OOS 39.5; the signals gate is 10)
  win_min            win rate (IS 0.59, OOS 0.75)
  pf_min             profit factor, sum of wins / sum of losses (IS 1.28, OOS 3.20)
  max_consec_losses  longest losing run, by signal time
  events_min         (2026-11-01 owner decision B) at least this many independent events (1-hour cascades) before pass / fail:
                     under it the status stays insufficient however many trades
  event_lb_sigma     (2026-11-01 owner decision B) mean bp per trade minus this many event-level standard errors must be > 0.
                     Why: the verdict is re-read on every new row, so a zero-edge fade "passes" at some look ~48 % of the time
                     (simulation, 150 trades); events 25 + 1.28 SE: ~20 %, a +38bp edge still passes ~73 % (estimates)
  sealed_min_n       the sealed holdout (state/learn/sealed.json, 2026-11-01 ->) counts once it has this many trades:
                     then a negative return fails the verdict; under it the sealed report does not decide
Second, evidence-only verdict (owner 2026-10-22 "확장 코인 두 번째 사전 등록 판정"): config/scoring.json verdict_x has the same
shape for the same strategy on the 15 extra coins (ledger rows decision observe_extra, strategy liquidation_cascade_fade@x),
its own since / criteria / sha256 and rate_per_day for the pace. Extra criteria keys it may carry: loss_le_win (average
losing trade <= average winning trade: the check the extra coins' October holdout failed) and sealed_min_n null (the sealed
holdout is base coins only, so it never decides here). READING RULE, fixed with it: verdict_x never replaces the base
verdict and never lifts or extends the freeze; a fail is a warning on the readiness card (evidence for the owner's live design),
a pass is recorded and adopts nothing. state() / pace() take `key` = "verdict" (default) or "verdict_x".
Early stop for futility (owner 2026-10-22 "30건 전에도 엣지가 확실히 없으면 바로 알 수 있게"): verdict.futility, its own sha256
(futility_digest: strategy, since and the futility body), registered when the sample held 2 settled rows. Status "futile"
before n_min when any of
  consec      the longest losing run already exceeds max_consec_losses: that criterion can no longer pass
  wins        losses already exceed n_min - ceil(win_min x n_min): the win-rate criterion can no longer pass
  mean_proj   n >= min_n and even if every remaining trade up to n_min earned assume_mean_bp (the backtest's OUT-OF-SAMPLE
              mean, the optimistic number on purpose: a real edge is not stopped by bad luck) the n_min mean stays under
              mean_bp_min
  win_proj    n >= min_n and even at assume_win for the remaining trades the n_min win rate stays under win_min
"futile" is a fail reached early: the strategy leaves the live path, the freeze stays (as a fail). A futility body whose hash
does not match is ignored (reported), never loosened silently.
Third source (owner 2026-10-29, evidence only, verdict_q): a strategy named "<engine strategy>@quant:<book>" reads its sample from
the quant engine's paper fills (state/quant/trades.jsonl, that book and strategy, net_bp after cost) instead of the decision
ledger, so the quant engine's ORB gets the same pre-registered check as the fade. The book sits inside the strategy name, so
the sha256 covers it. A pass adopts nothing (real money stays the owner's decision); a fail takes the strategy off the live path.
OBSERVATION ONLY: reads files, writes nothing, changes no config, plan or order."""
from __future__ import annotations
import hashlib, json, math, os

LIVE = False
SW = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../.."))
TRADES_PER_EVENT = 307 / 114     # 1-year journal: 307 trades in 114 one-hour events (lab.verdict_power)
RATE_PER_DAY = 307 / 365          # liquidation fade signals per day in the 1-year backtest (IS 232 + OOS 75, 6 base coins)
KEYS = ("mean_bp_min", "win_min", "pf_min", "max_consec_losses", "sealed_min_n")
# Real-money readiness (audit 2026-11-01 F06), read NEXT TO the registered verdict and never inside its hash: a "pass" on the
# registered criteria is recorded as it is, but money waits until the pass also stands on independent cascades, on rows that
# arrived after the registration date, and (base verdict) on a sealed holdout big enough to count. Stricter only, never looser.
EVENTS_MIN = 15


def _j(p, d):
    try: return json.load(open(p))
    except Exception: return d   # noqa: BLE001


def digest(v: dict) -> str:
    body = dict(strategy=v.get("strategy"), since=v.get("since"), criteria=v.get("criteria"))
    return hashlib.sha256(json.dumps(body, sort_keys=True).encode()).hexdigest()


def futility_digest(v: dict) -> str:
    body = dict(strategy=v.get("strategy"), since=v.get("since"), futility={k: x for k, x in (v.get("futility") or {}).items() if k not in ("sha256", "_note", "registered", "seen_at_registration")})
    return hashlib.sha256(json.dumps(body, sort_keys=True).encode()).hexdigest()


def futility(s: dict, c: dict, f: dict, rets: list) -> dict:
    """The early-stop checks on the sample so far (see the module doc). Returns {status: futile | alive, checks, why}."""
    import math
    N = int(c["n_min"]); n = s["n"]; wins = sum(1 for x in rets if x > 0); losses = n - wins
    need_w = math.ceil(c["win_min"] * N - 1e-9); tot = sum(rets)
    left = max(N - n, 0)
    proj_mean = (tot + left * f["assume_mean_bp"]) / N if n else None
    proj_win = (wins + left * f["assume_win"]) / N if n else None
    ck = dict(consec=dict(hit=(s.get("max_consec_losses") or 0) > c["max_consec_losses"], value=s.get("max_consec_losses"), need=f"<= {c['max_consec_losses']}"),
              wins=dict(hit=losses > N - need_w, value=losses, need=f"패 <= {N - need_w} (30건 중 승 {need_w} 필요)"),
              mean_proj=dict(hit=n >= f["min_n"] and proj_mean is not None and proj_mean < c["mean_bp_min"], value=None if proj_mean is None else round(proj_mean, 2),
                             need=f">= {c['mean_bp_min']}bp (남은 거래가 거래당 {f['assume_mean_bp']}bp 라고 가정, {f['min_n']}건부터)"),
              win_proj=dict(hit=n >= f["min_n"] and proj_win is not None and proj_win < c["win_min"], value=None if proj_win is None else round(proj_win, 4),
                            need=f">= {c['win_min']} (남은 거래 승률 {f['assume_win']} 가정, {f['min_n']}건부터)"))
    hit = [k for k, x in ck.items() if x["hit"]]
    lab = dict(consec="최장 연패 초과", wins="승률 기준 도달 불가", mean_proj="낙관 가정으로도 거래당 기준 미달", win_proj="낙관 가정으로도 승률 기준 미달")
    return dict(status="futile" if hit else "alive", checks=ck, hit=hit,
                why=("조기 중단: " + ", ".join(lab[k] for k in hit)) if hit else (f"조기 중단 아님 ({n}건, 낙관 가정 {N}건 평균 {round(proj_mean, 1)}bp)" if n else "조기 중단 검사: 정산 표본 없음"))


def quant_rows(sw: str, strategy: str) -> dict:
    """Ledger-shaped rows from the quant engine's paper fills for a "<strategy>@quant:<book>" verdict (see the module doc)."""
    st, book = strategy.split("@quant:", 1); out = {}
    try: lines = open(f"{sw}/state/quant/trades.jsonl").read().splitlines()
    except OSError: lines = []
    for ln in lines:
        try: t = json.loads(ln)
        except ValueError: continue
        if t.get("book") != book or t.get("strategy") != st: continue
        rid = f"{book}:{t['coin']}:{t['signal_bar']}"
        out[rid] = dict(at=str(t["signal_bar"]).replace(" ", "T"), symbol=t["coin"], side=t["side"], strategies=[strategy], decision="paper", done=True,
                        rule_out=dict(ret_bp=float(t["net_bp"])))
    return out


def _rows(sw: str, v: dict, ledger: dict | None) -> dict:
    if "@quant:" in str(v.get("strategy") or ""): return quant_rows(sw, v["strategy"])
    return ((_j(f"{sw}/state/learn/ledger.json", {}) if ledger is None else ledger) or {}).get("rows") or {}


def _field(c: dict) -> str:
    """The ledger outcome the sample reads: criteria.sample_exit 'original' = orig_out (owner 2026-10-27), else rule_out."""
    return "orig_out" if (c or {}).get("sample_exit") == "original" else "rule_out"


def _stats(rows: list, field: str = "rule_out") -> dict:
    xs = [r[field]["ret_bp"] for r in rows]
    if not xs: return dict(n=0)
    w = [x for x in xs if x > 0]; l = [-x for x in xs if x <= 0]
    run = best = 0
    for x in xs:
        run = run + 1 if x <= 0 else 0; best = max(best, run)
    return dict(n=len(xs), win=round(len(w) / len(xs), 4), mean_bp=round(sum(xs) / len(xs), 2),
                pf=round(sum(w) / sum(l), 3) if l and sum(l) > 0 else None, max_consec_losses=best,
                avg_win_bp=round(sum(w) / len(w), 2) if w else None, avg_loss_bp=round(sum(l) / len(l), 2) if l else None, **events(rows, field))


EVENT_GAP_S = 3600


def events(rows: list, field: str = "rule_out") -> dict:
    """INFORMATION ONLY, never a criterion (the registered criteria and hash stay as they are): one cascade fires the fade on
    several coins inside the hour, so the sample's independent draws are its events, not its trades (lab.verdict_power,
    2026-10-23: 2.7 trades per event in the 1-year journal). An event = rows whose signal times sit within EVENT_GAP_S of the
    previous row; its result = the sum of its trades. n_events and the longest run of losing events read next to n."""
    from datetime import datetime
    try: ts = [datetime.fromisoformat(str(r["at"])).timestamp() for r in rows]
    except Exception: ts = []   # noqa: BLE001  (information only: an unreadable time never breaks the verdict)
    if len(ts) != len(rows) or not rows: return dict(n_events=None, max_consec_losing_events=None)
    sums, cnt, prev = [], [], None
    for t, r in zip(ts, rows):
        if prev is None or t - prev > EVENT_GAP_S: sums.append(0.0); cnt.append(0)
        sums[-1] += r[field]["ret_bp"]; cnt[-1] += 1; prev = t
    run = best = 0
    for x in sums:
        run = run + 1 if x <= 0 else 0; best = max(best, run)
    return dict(n_events=len(sums), event_win=round(sum(x > 0 for x in sums) / len(sums), 4), max_consec_losing_events=best,
                event_se_bp=event_se(sums, cnt))


def event_se(sums: list, cnt: list) -> float | None:
    """Standard error of the mean bp per trade with whole events as the draws (ratio estimator, cluster-robust): one cascade's
    trades move together, so 30 trades in 11 events carry about 11 draws of information (2026-11-01 owner decision B)."""
    k = len(sums)
    if k < 2: return None
    r = sum(sums) / sum(cnt)
    return round(math.sqrt(sum((x - r * n) ** 2 for x, n in zip(sums, cnt)) * k / (k - 1)) / sum(cnt), 3)


def state(sw: str = SW, cfg: dict | None = None, ledger: dict | None = None, sealed: dict | None = None, key: str = "verdict") -> dict:
    cfg = _j(f"{sw}/config/scoring.json", {}) if cfg is None else cfg
    v = (cfg or {}).get(key) or {}
    c = v.get("criteria") or {}
    if not v or any(k not in c for k in ("n_min",) + KEYS):
        return dict(status="invalid", why=f"판정 기준 없음 (config/scoring.json {key})")
    if v.get("sha256") != digest(v):
        return dict(status="invalid", why="판정 기준이 등록 후 바뀜 (sha256 불일치): 판정하지 않음")
    rows = _rows(sw, v, ledger)
    k, since = v["strategy"], str(v["since"])
    fld = _field(c); ev_unit = c.get("consec_unit") == "event"
    mine = sorted([r for r in rows.values() if k in (r.get("strategies") or []) and r.get("done") and not r.get("stale")
                   and r.get(fld) and str(r.get("at") or "") >= since], key=lambda r: str(r["at"]))
    s, sp = _stats(mine, fld), _stats([r for r in mine if r.get("decision") == "plan"], fld)
    if ev_unit and s.get("n"):                                       # consec_unit 'event': the losing run counts cascades, not trades
        s["max_consec_losses_trades"] = s["max_consec_losses"]; s["max_consec_losses"] = s.get("max_consec_losing_events") or 0
    af, al = ("orig_obs", "관측 진입가") if key != "verdict" else ("orig_al", "백테스트 시계")      # reference only, never a check
    am = [r for r in mine if r.get(af)] if fld == "orig_out" else []
    a_ = _stats(am, af) if am else dict(n=0)
    alt = "" if not a_["n"] else f" · 참고 ({al}, 판정 아님): {a_['n']}건 평균 {a_['mean_bp']:+.1f}bp 승률 {a_['win']:.0%}"
    sl = _j(f"{sw}/state/learn/sealed.json", {}) if sealed is None else sealed
    res = (sl or {}).get("result") or {}
    extra = key != "verdict"
    base = dict(strategy=k, since=since, registered=v.get("registered"), criteria=c, sample=s, plan_only=sp, coins=v.get("coins"), sample_exit=fld,
                sealed=None if extra else dict(n=res.get("n"), ret_pct=res.get("ret_pct")), evidence_only=extra, proposal=v.get("status") == "proposed",
                reading=v.get("reading"), alt=dict(field=af, **{k_: a_.get(k_) for k_ in ("n", "mean_bp", "win", "pf")}) if a_["n"] else None)
    reg = str(v.get("registered") or since)
    post = sum(1 for r in mine if str(r.get("at") or "") >= reg); sn = res.get("n") or 0
    em = max(EVENTS_MIN, int(c.get("events_min") or 0))
    blk = ([] if (s.get("n_events") or 0) >= em else [f"독립 사건 {s.get('n_events') or 0}/{em}"]) \
        + ([] if post >= c["n_min"] else [f"등록({reg}) 이후 표본 {post}/{c['n_min']}"]) \
        + ([] if extra or c.get("sealed_min_n") is None or sn >= c["sealed_min_n"] else [f"봉인 표본 {sn}/{c['sealed_min_n']}"])
    base["ready"] = dict(ok=not blk, blockers=blk, post_registration=post, events_min=em)
    f = v.get("futility") or {}
    if s["n"] < c["n_min"] and f:
        if f.get("sha256") != futility_digest(v):
            base["futility"] = dict(status="invalid", why="조기 중단 규칙이 등록 뒤 바뀜 (sha256 불일치): 적용 안 함")
        else:
            fu = futility(s, c, f, [r[fld]["ret_bp"] for r in mine]); base["futility"] = fu
            if fu["status"] == "futile":
                return dict(base, status="futile", checks={},
                            why=f"사전 등록 판정 조기 탈락 ({s['n']}/{c['n_min']}건): {fu['why'][len('조기 중단: '):]} · 실전 경로 제외, 동결 유지" + alt)
    if s["n"] < c["n_min"]:
        return dict(base, status="insufficient", checks={}, why=f"사전 등록 판정: 표본 {s['n']}/{c['n_min']}건" + (f" (독립 사건 {s['n_events']}개)" if s.get("n_events") else "")
                    + (f" · {base['futility']['why']}" if base.get("futility") else "") + alt)
    if c.get("events_min") and (s.get("n_events") or 0) < c["events_min"]:
        return dict(base, status="insufficient", checks={}, why=f"사전 등록 판정: 독립 사건 {s.get('n_events') or 0}/{c['events_min']}개 ({s['n']}건)" + alt)
    sealed_on = c.get("sealed_min_n") is not None and (res.get("n") or 0) >= c["sealed_min_n"]
    checks = dict(mean_bp=s["mean_bp"] >= c["mean_bp_min"], win=s["win"] >= c["win_min"],
                  pf=s["pf"] is None or s["pf"] >= c["pf_min"], consec=s["max_consec_losses"] <= c["max_consec_losses"],
                  sealed=None if not sealed_on else (res.get("ret_pct") or 0) >= 0)
    if c.get("event_lb_sigma") is not None:                          # 2026-11-01 owner B: the mean must clear 0 by z event-level SEs
        se = s.get("event_se_bp"); s["event_lb_bp"] = None if se is None else round(s["mean_bp"] - c["event_lb_sigma"] * se, 2)
        checks["event_lb"] = s["event_lb_bp"] is not None and s["event_lb_bp"] > 0
    if c.get("loss_le_win"): checks["loss_le_win"] = s["avg_loss_bp"] is None or s["avg_win_bp"] is None or s["avg_loss_bp"] <= s["avg_win_bp"]
    miss = [x for x, ok in checks.items() if ok is False]
    st = "fail" if miss else "pass"
    tail = (" · " + v["tails"][st]) if (v.get("tails") or {}).get(st) else ((" · 증거 기록만: 기본 판정·동결은 그대로 (읽기 규칙)" if st == "pass" else " · 경고: 같은 엣지가 확장 코인 실전에서 미달 (기본 판정·동결은 그대로)") if extra
            else (" · 다음: shadow → Lighter $100 실주문 설계 (운영자 승인)" if st == "pass" else " · 실전 경로 제외, 동결 유지"))
    why = (f"사전 등록 판정 {'통과' if st == 'pass' else '탈락'}: {s['n']}건 승률 {s['win']:.0%} 평균 {s['mean_bp']:+.1f}bp "
           f"PF {s['pf'] if s['pf'] is not None else '손실 없음'} 최장 연패 {s['max_consec_losses']}{'(사건)' if ev_unit else ''}"
           + (f" · 손실/이익 {s['avg_loss_bp']}/{s['avg_win_bp']}bp" if "loss_le_win" in checks else "")
           + (f" · 미달 {', '.join(miss)}" if miss else "") + (f" · 독립 사건 {s['n_events']}개, 사건 최장 연패 {s['max_consec_losing_events']} (참고)" if s.get("n_events") else "")
           + (f" · 실돈 전 남은 조건: {', '.join(blk)}" if st == "pass" and blk else "") + tail + alt)
    return dict(base, status=st, checks=checks, why=why)


def pace(sw: str = SW, cfg: dict | None = None, ledger: dict | None = None, now=None, key: str = "verdict") -> dict:
    """Is the forward sample arriving at the backtest rate? Ledger rows of the verdict strategy since `since` (settled or
    not) vs a Poisson count at RATE_PER_DAY. p_low < 0.05 means a gap in the signal path is likelier than bad luck."""
    import math
    import pandas as pd
    cfg = _j(f"{sw}/config/scoring.json", {}) if cfg is None else cfg
    v = (cfg or {}).get(key) or {}; k, since = v.get("strategy"), str(v.get("since") or "")
    if not k or not since: return dict(status="n/a")
    rate = float(v.get("rate_per_day") or RATE_PER_DAY)                 # verdict_x carries its own backtest rate (15 coins)
    rows = _rows(sw, v, ledger)
    n = sum(1 for r in rows.values() if k in (r.get("strategies") or []) and str(r.get("at") or "") >= since)
    now = pd.Timestamp.now("UTC") if now is None else now
    days = max((now - pd.Timestamp(since, tz="UTC")).total_seconds() / 86400, 0.0); lam = rate * days
    p = sum(math.exp(-lam) * lam ** i / math.factorial(i) for i in range(n + 1))
    need = (v.get("criteria") or {}).get("n_min") or 0
    eta = None if n >= need else pd.Timestamp(now + pd.Timedelta(days=(need - n) / rate)).strftime("%Y-%m-%d")
    em = int((v.get("criteria") or {}).get("events_min") or 0)       # decision B: the independent events usually arrive last
    if em:
        ts = sorted(pd.Timestamp(r["at"]).timestamp() for r in rows.values() if k in (r.get("strategies") or []) and str(r.get("at") or "") >= since)
        ne = sum(1 for i, t in enumerate(ts) if i == 0 or t - ts[i - 1] > EVENT_GAP_S)
        if ne < em:
            e2 = pd.Timestamp(now + pd.Timedelta(days=(em - ne) / (rate / TRADES_PER_EVENT))).strftime("%Y-%m-%d")
            eta = max(eta or e2, e2)
    st = "gap" if p < 0.05 else "ok"
    return dict(status=st, n=n, days=round(days, 2), expected=round(lam, 1), p_low=round(p, 4), eta=eta,
                why=f"신호 {n}건 / {days:.1f}일 (기대 {lam:.1f}건, 이보다 적을 확률 {p:.0%})" + (" · 신호 경로 점검 필요" if st == "gap" else "")
                    + (f" · {need}건{f'·사건 {em}개' if em else ''} 예상 {eta}" if eta else ""))
