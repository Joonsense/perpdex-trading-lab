"""Strategy board (owner 2026-10-22 "항상 좋은 봇들을 파악할 수 있어야 하고 항상 어떤 전략이 괜찮을지"): ONE ranked table of every
strategy and hypothesis the system knows, built only from the machine records already on disk, recomputed every 5 minutes
(learn.readiness.run) and after each lab run. OBSERVATION ONLY: it reads, ranks and records; it changes no plan, gate or
config. Deterministic: no model, no opinion, every tier has a rule and every row carries the one line that put it there.

Rows: the 19 zoo strategies (judge scores + validated exits + October holdout + rolling live results + account membership),
every lab hypothesis (state/lab/state.json + forward observation), the extra-coin fade (xcoins verdict + verdict_x).
Tiers, fixed:
  운용      the account takes it (account membership kept)
  후보      zoo status candidate (score, exit rule, holdout all pass) but not in the account; lab candidate / hold
  관찰      lab wait_sample or on the forward watch; extra coins observed (verdict_x running)
  약함      fails the gates but its out-of-sample mean is still > 0 and the lab has not retired it; or a zoo candidate the
            whole-account replay refused (it was tried in the account and did not earn there)
  탈락      retired, or rejected with out-of-sample mean <= 0
  자료 부족 not enough data to score
Order inside a tier (owner priority 1 = win rate): out-of-sample Wilson lower bound of the win rate, then out-of-sample mean
bp, then name. Recency sits NEXT to the rank, never in it (too few trades): rolling 7 / 30-day live results on HL bars, the
live ledger / forward sample, the decay watch. A tier change writes one chronicle line (kind "board"); the previous board is
kept in state/learn/board.json so the card can say what moved.
Next to the rank (2026-10-22 "계속 그 영역 초고도화"):
  signal pace   is each zoo strategy firing live at its backtest rate? ledger rows since the ledger began vs a Poisson count at
                the 1-year journal's signals per day (verdict.pace's rule, for every strategy); judged once >= PACE_MIN_EXPECTED
                signals were expected. A good bot that is not firing is the first thing to notice.
  fit now       the strategy's out-of-sample result inside the market buckets the live judge sees right now (dossier win
                dims x judge buckets_live, majority bucket per dimension over the 6 coins): the mean of those buckets' bp vs
                the strategy's overall out-of-sample bp. "유리" / "불리" beyond FIT_BP with >= FIT_MIN_N trades per bucket.
  history       one line per row per day in state/learn/board_history.jsonl: days in the current tier and the rank 7 days ago.
  alerts        learn.readiness: a 운용 / 후보 row dropping a tier is bad news, one message (never the good news)."""
from __future__ import annotations
import json, math, os, re, time

LIVE = False
SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))
TIERS = ("운용", "후보", "관찰", "약함", "탈락", "자료 부족")
PACE_MIN_EXPECTED, PACE_P = 3.0, 0.05
PACE_SINCE = "2026-10-29 14:11:45+00:00"   # ledger fix (plan.signals / ledger.add): before it a strategy joining a held coin was never logged
FIT_BP, FIT_MIN_N = 10.0, 10
DIMS = {"vol": "변동성", "trend7": "7일 추세", "day1": "24시간 등락", "fund": "펀딩", "oi4": "4시간 OI", "session": "세션"}
_ORD = {t: i for i, t in enumerate(TIERS)}


def _j(p, d=None):
    try: return json.load(open(p))
    except Exception: return d   # noqa: BLE001


def wilson_lo(w, n, z=1.96):
    if not n: return 0.0
    p = w / n; d = 1 + z * z / n
    return (p + z * z / (2 * n) - z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / d


def _slim(x: dict | None) -> dict | None:
    if not x or not x.get("n"): return None
    n = int(x["n"]); win = x.get("win")
    return dict(n=n, win=win, win_lo=round(x["win_lo"], 4) if x.get("win_lo") is not None else (round(wilson_lo(win * n, n), 4) if win is not None else None),
                mean_bp=x.get("mean_bp"), pf=x.get("pf"), loss_ok=None if x.get("avg_win_bp") is None else (x.get("avg_loss_bp") is None or x["avg_loss_bp"] <= x["avg_win_bp"]))


def _rolling(rows: list, k: str) -> dict:
    out = {}
    for r in rows or []:
        if r.get("strategy") == k and r.get("window") in (7, 30): out[f"r{r['window']}"] = dict(n=r.get("n"), win=r.get("win"), mean_bp=r.get("mean_bp"))
    return out


def _rates(sw: str) -> dict:
    """Backtest signals per day per strategy (the 1-year journal); cached per journal mtime."""
    p = f"{sw}/state/learn/journal_bt.pkl"
    if not os.path.exists(p): return {}
    m = os.path.getmtime(p); c = globals().setdefault("_RATES", {})
    if c.get("m") != m:
        import pandas as pd
        j = pd.read_pickle(p)           # this repo's own state file (bin/learn.py writes it)
        days = max((pd.DatetimeIndex(j.entry).max() - pd.DatetimeIndex(j.entry).min()).days, 1)
        c.update(m=m, rates={k: round(v / days, 4) for k, v in j.groupby("strategy").size().items()})
    return c["rates"]


def pace(sw: str, k: str, rates: dict, ledger: dict, now: float) -> dict | None:
    """Live signal count of strategy k since the ledger began vs the backtest rate (Poisson)."""
    import math
    rate = rates.get(k)
    rows = ledger.get("rows") or {}
    if not rate or not rows: return None
    first = max(min(str(r.get("at") or "") for r in rows.values()), PACE_SINCE)   # count from the ledger fix (PACE_SINCE)
    try:
        import pandas as pd
        days = max((pd.Timestamp(now, unit="s", tz="UTC") - pd.Timestamp(first)).total_seconds() / 86400, 0.0)
    except Exception: return None   # noqa: BLE001
    n = sum(1 for r in rows.values() if k in (r.get("strategies") or []) and str(r.get("at") or "") >= first); lam = rate * days
    p_low = sum(math.exp(-lam) * lam ** i / math.factorial(i) for i in range(n + 1)) if lam < 500 else None
    st = "pending" if lam < PACE_MIN_EXPECTED else ("gap" if p_low is not None and p_low < PACE_P else "ok")
    return dict(n=n, days=round(days, 2), expected=round(lam, 1), per_day=rate, p_low=None if p_low is None else round(p_low, 4), status=st,
                why={"pending": f"기대 {lam:.1f}건 < {PACE_MIN_EXPECTED:g}건: 아직 판단 안 함", "gap": f"실전 {n}건 / 기대 {lam:.1f}건: 신호 경로 점검", "ok": f"실전 {n}건 / 기대 {lam:.1f}건"}[st])


def market_now(judge: dict) -> dict:
    """Majority bucket per dimension over the coins the live judge sees (buckets_live)."""
    from collections import Counter
    bl = judge.get("buckets_live") or {}; out = {}
    for d in DIMS:
        c = Counter(str(v.get(d)) for v in bl.values() if isinstance(v, dict) and v.get(d) not in (None, "na", "unknown"))
        if c:
            b, n = c.most_common(1)[0]
            if n * 2 > sum(c.values()): out[d] = b                  # a real majority, else no call for that dimension
    return out


def fit_now(dossier_row: dict, market: dict) -> dict | None:
    """The strategy's out-of-sample result in today's buckets vs overall (dossier wins.dims)."""
    w = (dossier_row or {}).get("wins") or {}; dims = w.get("dims") or {}
    if not dims or not market or not w.get("n"): return None
    hits = []
    for d, b in market.items():
        for x in dims.get(DIMS[d]) or []:
            if str(x.get("bucket")) == b and (x.get("n") or 0) >= FIT_MIN_N: hits.append(dict(dim=DIMS[d], bucket=b, n=x["n"], win=x.get("win"), mean_bp=x.get("mean_bp")))
    if not hits: return dict(status="none", why="지금 국면에 해당하는 뒤 구간 표본 부족", hits=[])
    m = sum(h["mean_bp"] for h in hits) / len(hits); base = w.get("mean_bp") or 0.0; delta = m - base
    st = "유리" if delta >= FIT_BP else "불리" if delta <= -FIT_BP else "비슷"
    return dict(status=st, delta_bp=round(delta, 1), now_bp=round(m, 1), base_bp=round(base, 1), hits=hits,
                why=f"지금 국면({', '.join(h['bucket'] for h in hits)})에서 뒤 구간 {m:+.1f}bp vs 전체 {base:+.1f}bp")


def zoo_rows(sw: str) -> list:
    j = _j(f"{sw}/state/learn/judge.json", {}) or {}; ex = (_j(f"{sw}/state/learn/exits.json", {}) or {}).get("strategies") or {}
    hx = (_j(f"{sw}/state/learn/holdout_x.json", {}) or {}).get("strategies") or {}; roll = (_j(f"{sw}/state/learn/rolling.json", {}) or {}).get("rows") or []
    mem = (_j(f"{sw}/state/learn/account.json", {}) or {}).get("membership") or {}
    kept = set(mem.get("kept") or []); refused = {r["strategy"]: r.get("why") for r in (mem.get("rows") or []) if not r.get("kept")}
    rates = _rates(sw); led = _j(f"{sw}/state/learn/ledger.json", {}) or {}; now = time.time()
    doss = (_j(f"{sw}/state/learn/dossier.json", {}) or {}).get("strategies") or {}; mkt = market_now(j)
    out = []
    for s in j.get("scores") or []:
        k = s["strategy_id"]; e = ex.get(k) or {}
        oos = _slim(e.get("oos") if e.get("status") == "validated" else ((e.get("original") or {}).get("oos")))
        is_ = _slim(e.get("is_") if e.get("status") == "validated" else ((e.get("original") or {}).get("is_")))
        h = hx.get(k) or {}; hold = dict(status=h.get("status"), n=h.get("n"), mean_bp=((h.get("original") if h.get("status") == "fail" else h.get("exit") or h.get("original")) or {}).get("mean_bp"))   # fail: the original exit is in use
        fx = s.get("facts") or {}; dec = fx.get("decay") or {}
        live = dict(_rolling(roll, k), ledger_n=fx.get("live_n"), ledger_mean_bp=fx.get("live_mean_bp"), decay=dec.get("status"), decay_why=dec.get("why"))
        st = s.get("status"); om = (oos or {}).get("mean_bp")
        if k in kept: tier, why = "운용", "계좌 통합 재생이 네 표본 모두에서 편입"
        elif st == "candidate" and k in refused: tier, why = "약함", "검사는 통과했지만 계좌 통합 재생에서 거부: " + (refused[k] or "")[:110]
        elif st == "candidate": tier, why = "후보", ("점수·청산 규칙·10월 holdout 통과, 계좌 편입은 안 됨" if hold.get("status") == "pass" else
                                                    f"점수 통과, 10월 holdout 에서 청산 규칙 탈락: 원래 청산 그대로 {(h.get('original') or {}).get('mean_bp')}bp ({h.get('n')}건)" if hold.get("status") == "fail" else
                                                    "점수·청산 규칙 통과, 10월 holdout " + str(hold.get("status") or "미판정"))
        elif st == "insufficient_data": tier, why = "자료 부족", "; ".join(s.get("reasons") or [])[:120]
        elif om is not None and om > 0: tier, why = "약함", f"뒤 구간 {om:+.1f}bp 지만 관문 미달: " + "; ".join(s.get("reasons") or [])[:100]
        else: tier, why = "탈락", "뒤 구간 비용 후 이익 없음" + ("; " + "; ".join(s.get("reasons") or [])[:80] if s.get("reasons") else "")
        out.append(dict(id=k, kind="zoo", label=s.get("name") or k, tf=s.get("tf"), tier=tier, tier_why=why, score=s.get("final_score"), status=st,
                        is_=is_, oos=oos, other=None, holdout=hold, live=live, forward=None, account_kept=k in kept, exit_rule=e.get("rule") if e.get("status") == "validated" else None,
                        pace=pace(sw, k, rates, led, now), fit=fit_now(doss.get(k), mkt)))
    return out


def lab_rows(sw: str) -> list:
    st = (_j(f"{sw}/state/lab/state.json", {}) or {}).get("families") or {}
    try:
        from learn import forward as FW
        fv = FW.verdicts(sw)
    except Exception: fv = {}   # noqa: BLE001
    out = []
    for k, f in st.items():
        l = f.get("last") or {}; rf = f.get("reflection") or {}; nxt = rf.get("next"); s = l.get("status")
        is_, oos, oth, hold = (_slim(l.get(x)) for x in ("is_", "oos", "other", "holdout"))
        fw = fv.get(k); fwd = None if not fw else dict(status=fw.get("status"), n=fw.get("n"), need=(fw.get("criteria") or {}).get("n_min"), mean_bp=(fw.get("sample") or {}).get("mean_bp"),
                                                       entry_path=((fw.get("entry_path") or {}).get("status")))
        im = (is_ or {}).get("mean_bp")
        if fw and fw.get("status") in ("futile", "fail"): tier, why = "탈락", "실전 관찰 " + (fw.get("why") or fw.get("status"))   # live evidence outranks the backtest
        elif fw and fw.get("status") == "retired": tier, why = "탈락", fw.get("why") or "관찰 종료"                              # owner took it off the watch
        elif s == "candidate": tier, why = "후보", "앞·뒤 구간·다른 코인·10월 모두 통과"
        elif s == "hold": tier, why = "후보", "앞·뒤 구간·다른 코인 통과, 10월 표본 대기"
        elif nxt == "wait_sample" or fw: tier, why = "관찰", ("실전 관찰 중 " + (f"{fwd['n']}/{fwd['need']}건" if fwd else "")) if fw else "표본 수만 부족, 실전 표본 대기"
        elif nxt == "retire": tier, why = "탈락", rf.get("diagnosis") or "중단"
        elif im is not None and im > 0: tier, why = "약함", (rf.get("diagnosis") or "검증 실패") + " · 정밀화 대기"
        else: tier, why = "탈락", rf.get("diagnosis") or "비용 후 엣지 없음"
        out.append(dict(id=f"lab:{k}", kind="lab", label=k, tf=f.get("tf"), tier=tier, tier_why=why, score=None, status=s, next=nxt, hypothesis=f.get("hypothesis"),
                        is_=is_, oos=oos, other=oth, holdout=None if not hold else dict(status=None, n=hold["n"], mean_bp=hold["mean_bp"]), live={}, forward=fwd, account_kept=False))
    return out


def x_rows(sw: str) -> list:
    v = _j(f"{sw}/state/xcoins/verdict.json", {}) or {}
    if not v: return []
    try:
        from learn import verdict as V
        vx = V.state(sw, key="verdict_x")
    except Exception: vx = {}   # noqa: BLE001
    acc = ((_j(f"{sw}/state/learn/account.json", {}) or {}).get("membership") or {}).get("kept") or []
    reg = bool(vx.get("strategy")) and vx.get("status") != "invalid"
    if vx.get("status") in ("futile", "fail"): tier, why = "탈락", f"실전 판정 verdict_x {vx.get('status')}: {vx.get('why')}"
    elif "liquidation_cascade_fade@x" in acc: tier, why = "운용", "계좌 편입"
    elif v.get("status") == "observe_only" or reg: tier, why = "관찰", f"백테스트 {v.get('status')} · 실전 판정 verdict_x {vx.get('status')} {(vx.get('sample') or {}).get('n', 0)}/{(vx.get('criteria') or {}).get('n_min', 30)}건"
    else: tier, why = "탈락", f"백테스트 {v.get('status')}"
    h = v.get("holdout") or {}
    return [dict(id="liquidation_cascade_fade@x", kind="x", label="청산 페이드 · 확장 15코인", tf="15m", tier=tier, tier_why=why, score=None, status=v.get("status"),
                 is_=_slim(v.get("is_")), oos=_slim(v.get("oos")), other=None, holdout=dict(status=None, n=h.get("n"), mean_bp=h.get("mean_bp")), live={},
                 forward=None if not reg else dict(status=vx.get("status"), n=(vx.get("sample") or {}).get("n"), need=(vx.get("criteria") or {}).get("n_min"), mean_bp=(vx.get("sample") or {}).get("mean_bp")),
                 account_kept=False)]


MEANINGFUL_RULE = "뒤 구간(학습에 안 쓴 3.5개월) 20건 이상 · 비용 뒤 거래당 +5bp 이상 · 평균 손실 ≤ 평균 이익 · 앞 구간도 플러스"


def is_meaningful(r: dict) -> bool:
    """A backtest worth listing (owner 2026-10-22 "백테스트한 것들 유의미한 것은 리스트업"): it earned out of sample after cost with
    losses no bigger than wins, and was not negative in sample. Says nothing about live use: the tier does."""
    o, i = r.get("oos") or {}, r.get("is_") or {}
    return (o.get("n") or 0) >= 20 and (o.get("mean_bp") or -1e9) >= 5 and o.get("loss_ok") is not False and (i.get("mean_bp") or -1e9) > 0


def rank(rows: list) -> list:
    key = lambda r: (_ORD.get(r["tier"], 9), -((r.get("oos") or {}).get("win_lo") or 0.0), -((r.get("oos") or {}).get("mean_bp") or -1e9), r["id"])
    rows = sorted(rows, key=key)
    for i, r in enumerate(rows): r["rank"] = i + 1
    return rows


def history(sw: str, rows: list, day: str | None = None) -> dict:
    """Append today's line per row (once a day) to board_history.jsonl; return per id: days in the current tier, rank 7 days ago."""
    p = f"{sw}/state/learn/board_history.jsonl"; day = day or time.strftime("%Y-%m-%d", time.gmtime())
    old = []
    if os.path.exists(p):
        for ln in open(p):
            try: old.append(json.loads(ln))
            except ValueError: pass
    have = {(x["day"], x["id"]) for x in old}
    new = [dict(day=day, id=r["id"], tier=r["tier"], rank=r["rank"], win_lo=(r.get("oos") or {}).get("win_lo")) for r in rows if (day, r["id"]) not in have]
    if new:
        with open(p, "a") as f:
            for x in new: f.write(json.dumps(x, ensure_ascii=False) + "\n")
    allr = old + new; out = {}
    import datetime as dt
    d0 = dt.date.fromisoformat(day); ago = (d0 - dt.timedelta(days=7)).isoformat()
    for r in rows:
        mine = sorted([x for x in allr if x["id"] == r["id"]], key=lambda x: x["day"])
        days_in = 0
        for x in reversed(mine):
            if x["tier"] == r["tier"]: days_in += 1
            else: break
        past = [x for x in mine if x["day"] <= ago]
        out[r["id"]] = dict(days_in_tier=days_in, rank_7d_ago=past[-1]["rank"] if past else None, tier_7d_ago=past[-1]["tier"] if past else None)
    return out


def build(sw: str = SW) -> dict:
    rows = rank(zoo_rows(sw) + lab_rows(sw) + x_rows(sw))
    prev = (_j(f"{sw}/state/learn/board.json", {}) or {}).get("rows") or []
    pm = {r["id"]: r for r in prev}
    try:
        h = history(sw, rows)
        for r in rows: r.update(h.get(r["id"]) or {})
    except Exception: pass   # noqa: BLE001
    moved = []
    for r in rows:
        p = pm.get(r["id"])
        r["moved"] = None if not p else (f"{p['tier']} → {r['tier']}" if p.get("tier") != r["tier"] else (f"순위 {p.get('rank')} → {r['rank']}" if abs((p.get("rank") or 0) - r["rank"]) >= 3 else None))
        if r["moved"] and p.get("tier") != r["tier"]: moved.append(dict(id=r["id"], from_=p["tier"], to=r["tier"], why=r["tier_why"]))
    from collections import Counter
    good = [r for r in rows if r["tier"] in ("운용", "후보")]
    head = (f"지금 괜찮은 전략 {len(good)}개: " + ", ".join(f"{r['label']}({r['tier']})" for r in good[:6])) if good else "지금 '운용·후보' 등급 전략 없음"
    meaningful = [dict(rank=r["rank"], id=r["id"], label=r["label"], kind=r["kind"], tf=r.get("tf"), tier=r["tier"], why=r["tier_why"], is_=r.get("is_"), oos=r.get("oos"),
                       holdout=r.get("holdout"), r30=(r.get("live") or {}).get("r30"), forward=r.get("forward"))
                  for r in rows if is_meaningful(r)]
    gaps = [r["label"] for r in rows if (r.get("pace") or {}).get("status") == "gap" and r["tier"] in ("운용", "후보", "약함")]
    fav = [r["label"] for r in good if (r.get("fit") or {}).get("status") == "유리"]; unf = [r["label"] for r in good if (r.get("fit") or {}).get("status") == "불리"]
    notes = ([f"신호가 백테스트보다 너무 적음: {', '.join(gaps[:4])}"] if gaps else []) + ([f"지금 국면 유리: {', '.join(fav)}"] if fav else []) + ([f"지금 국면 불리: {', '.join(unf)}"] if unf else [])
    return dict(at=time.time(), rule=__doc__.split("\n\n")[0], rows=rows, counts=dict(Counter(r["tier"] for r in rows)), head=head, notes=notes, moved=moved,
                meaningful=meaningful, meaningful_rule=MEANINGFUL_RULE,
                market_now=market_now(_j(f"{sw}/state/learn/judge.json", {}) or {}), prev_at=(_j(f"{sw}/state/learn/board.json", {}) or {}).get("at"))


_REGIME_NOTE = re.compile(r"(; )?시장 국면 [^;]*")   # any regime note, also one cut short by the reason's length cap ("시장 국면 ambiguous:")


def stable_why(why: str | None) -> str | None:
    """The tier reason as chronicled: without the regime-fit note, which comes and goes with the 5-minute market regime label
    (ambiguous / low_confidence / ok) while the tier stays put. With it, an unchanged row wrote a line every few minutes
    (644 of 765 chronicle lines by 2026-10-23). 2026-10-29: the note also arrives cut short ("시장 국면 ambiguous:") or as the plan's
    "자동 승격 안 함", which the first pattern missed: about 60 flip lines a day for four rejected strategies."""
    return _REGIME_NOTE.sub("", why).strip() if why else why


def run(sw: str = SW) -> dict:
    """Build, store, chronicle the tier changes. Never raises."""
    try:
        b = build(sw)
        p = f"{sw}/state/learn/board.json"; t = p + ".tmp"; json.dump(b, open(t, "w"), ensure_ascii=False, default=str); os.replace(t, p)
        try:
            from learn import forward as FW
            CH = FW.lab_module("chronicle")
            for r in b["rows"]:
                CH.append(sw, "board", r["id"], dict(tier=r["tier"], why=stable_why(r["tier_why"]), oos=r.get("oos"), rank=None))   # deduped: a line only when the tier / reason moves
            CH.append(sw, "board", "top", dict(head=b["head"], top=[dict(id=r["id"], tier=r["tier"]) for r in b["rows"][:8]]))
        except Exception: pass   # noqa: BLE001
        return b
    except Exception as e:   # noqa: BLE001
        return dict(at=time.time(), error=f"{type(e).__name__}: {e}"[:160], rows=[])
