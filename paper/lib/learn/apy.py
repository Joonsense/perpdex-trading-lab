"""Annualized return per book and the parking hurdle (owner 2026-10-23 "트레이딩 자동시스템 APY APR 고도화").

A book's return only means something next to (1) how long it took and (2) what the same dollars would have earned doing
nothing risky. So every scoreboard row gets:
  days      since the book's own start (machine timestamp, never typed)
  apr_pct   simple annualized: ret / days * 365
  apy_pct   compounded: (now / start) ** (365 / days) - 1; left out under MIN_DAYS_APY days (a 2-day +1% would read +500%)
  park_usd  what the start dollars would have earned in the hurdle deposit over the same days (simple, base rate only)
  vs_park   pnl - park_usd: dollars the book made over parking. Negative = parking would have been better.
  short     True under SHORT_DAYS: the annualized figures are shown but flagged as noise, not a rate.

Hurdle = the best stablecoin deposit in the yield map (state/exec/yield.json, written by the yield job) that is low risk
(yieldmeta risk <= HURDLE_RISK), large (TVL >= HURDLE_TVL), steady (>= HURDLE_STEADY) and judged 'clears'; its rate is
min(base, 30-day mean) so a spike or a reward program does not set the bar. If none qualifies the floor FALLBACK_APY is
used and marked as an estimate. Reads files only; no network, no writes."""
from __future__ import annotations
import json, os, sys
from datetime import datetime, timezone

LIVE = False
SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))
MIN_DAYS_APY = 7.0
SHORT_DAYS = 30.0
HURDLE_RISK = 2
HURDLE_TVL = 40e6
HURDLE_STEADY = 0.9
FALLBACK_APY = 4.0     # estimate: tier-1 stablecoin lending floor, used only when the yield map has nothing qualifying


def _j(p, d=None):
    try: return json.load(open(p))
    except Exception: return d   # noqa: BLE001


def ts(x) -> float | None:
    """Epoch seconds from an epoch number or an ISO string ('2026-10-20 03:23:05+00:00', 'Z' suffix, naive = UTC)."""
    if x is None or x == "": return None
    if isinstance(x, (int, float)): return float(x)
    try:
        d = datetime.fromisoformat(str(x).replace("Z", "+00:00").replace(" ", "T"))
        return (d if d.tzinfo else d.replace(tzinfo=timezone.utc)).timestamp()
    except ValueError: return None


def hurdle(sw: str = SW) -> dict:
    sys.path.insert(0, f"{sw}/lib")
    try: import yieldmeta as Y; meta = Y.PROJECTS
    except Exception: meta = {}   # noqa: BLE001
    y = _j(f"{sw}/state/exec/yield.json", {}) or {}; best = None
    for c in y.get("candidates") or []:
        p = meta.get(c.get("slug"))
        if not p or p["risk"] > HURDLE_RISK or c.get("verdict") != "clears": continue
        if (c.get("tvl_usd") or 0) < HURDLE_TVL or (c.get("steady") or 0) < HURDLE_STEADY: continue
        xs = [x for x in (c.get("base"), c.get("mean30")) if x is not None]; rate = min(xs) if xs else None
        if rate is None or rate <= 0: continue
        if best is None or rate > best["apy_pct"]:
            best = dict(apy_pct=round(rate, 3), label=c.get("label"), chain=c.get("sub"), slug=c.get("slug"), risk=p["risk"],
                        tvl_usd=c.get("tvl_usd"), at=y.get("at"), estimate=False)
    return best or dict(apy_pct=FALLBACK_APY, label="스테이블 렌딩 하한 (추정)", chain=None, slug=None, risk=None, tvl_usd=None,
                        at=None, estimate=True)


def annualize(start: float, now: float, days: float | None, park_apy_pct: float) -> dict:
    if not start or days is None or days <= 0:
        return dict(days=None, apr_pct=None, apy_pct=None, park_usd=None, vs_park=None, short=True)
    r = now / start - 1
    apy = None
    if days >= MIN_DAYS_APY and now > 0:
        try: apy = round(((now / start) ** (365 / days) - 1) * 100, 2)
        except OverflowError: apy = None
    park = start * park_apy_pct / 100 * days / 365
    return dict(days=round(days, 2), apr_pct=round(r / days * 365 * 100, 2), apy_pct=apy, park_usd=round(park, 2),
                vs_park=round(now - start - park, 2), short=days < SHORT_DAYS)


def started(sw: str = SW) -> dict:
    """Start time (epoch) per scoreboard row key (group, name) source: engine status 'started', zoo members' earliest start,
    shadow programs' first creation."""
    out = {}
    for f in ("micro_scalp", "quant", "hedge_volume"):
        out[f] = ts((_j(f"{sw}/state/{f}/status.json", {}) or {}).get("started"))
    zs = [ts(v.get("started")) for v in ((_j(f"{sw}/state/zoo/state.json", {}) or {}).get("strategies") or {}).values()]
    zs = [x for x in zs if x]; out["zoo"] = min(zs) if zs else None
    ps = [ts(p.get("created")) for p in ((_j(f"{sw}/state/exec/programs.json", {}) or {}).get("programs") or {}).values()]
    ps = [x for x in ps if x]; out["shadow"] = min(ps) if ps else None
    return out


def total(rows: list, park_apy_pct: float) -> dict:
    """Dollar-weighted: total pnl over total start, days = start-weighted mean of the rows that have a start."""
    rs = [r for r in rows if r.get("days")]
    if not rs: return annualize(0, 0, None, park_apy_pct)
    st = sum(r["start"] for r in rs); now = sum(r["now"] for r in rs)
    d = sum(r["start"] * r["days"] for r in rs) / st
    out = annualize(st, now, d, park_apy_pct)
    out["park_usd"] = round(sum(r["park_usd"] for r in rs), 2); out["vs_park"] = round(now - st - out["park_usd"], 2)
    out["beat"] = sum(1 for r in rs if r["vs_park"] > 0); out["n"] = len(rs)
    return out


# ---- idle-cash interest (owner 2026-10-23 "계속 고도화 진행"): what the cash a book is NOT using would have earned in the
# hurdle deposit. Kept beside the book's own pnl, never folded into it. Accrues forward only from the first record (no
# backfill), 5-minute steps; a gap longer than MAX_STEP_S earns nothing for the gap. A book counts as busy (earning 0) for the
# share of its members holding a position, so the figure is a floor, not a promise.
MAX_STEP_S = 900


def idle_path(sw: str = SW) -> str:
    return f"{sw}/state/learn/idle_yield.json"


def idle_load(sw: str = SW) -> dict:
    return _j(idle_path(sw), {}) or {}


def accrue(sw: str, rows: list, apy_pct: float, now: float) -> dict:
    """rows carry key, now (equity) and busy (0..1). Writes the running interest per book. Never raises."""
    try:
        st = idle_load(sw); books = st.setdefault("books", {}); last = st.get("at")
        dt = 0.0 if last is None else max(0.0, now - last)
        if dt > MAX_STEP_S: dt = 0.0
        for r in rows:
            b = books.setdefault(r["key"], dict(usd=0.0, since=now))
            idle = max(0.0, r["now"]) * (1 - min(1.0, max(0.0, r.get("busy") or 0.0)))
            b["usd"] = round(b["usd"] + idle * apy_pct / 100 * dt / (365 * 86400), 6); b["idle_now"] = round(idle, 2)
        st.update(at=now, apy_pct=apy_pct, rule="idle equity x hurdle APY, simple, forward only")
        os.makedirs(os.path.dirname(idle_path(sw)), exist_ok=True)
        tmp = idle_path(sw) + ".tmp"; json.dump(st, open(tmp, "w")); os.replace(tmp, idle_path(sw))
        return st
    except Exception:   # noqa: BLE001
        return {}


# ---- public summary for swan.com /lab/ (owner 2026-10-23 공개 결정). Whitelisted fields only: no addresses, no keys,
# no account plans, no to-do items. Written atomically next to the history row every 5 minutes.
GROUP_ID = {"지갑 (전략 묶음)": "wallet", "단타 엔진": "scalp", "퀀트 엔진": "quant", "거래량 엔진": "volume", "Lighter $100 그림자 주문": "shadow"}
WALLET_ID = {"A": "stable", "B": "growth", "C": "aggressive", "X": "experimental"}
TIER_ID = {"운용": "live", "후보": "candidate", "관찰": "watch", "약함": "weak", "탈락": "rejected", "자료 부족": "insufficient"}
LABEL_EN = {"lab:btc_lead_lag": "BTC lead-lag", "lab:btc_lead_lag_5m": "BTC lead-lag, 5-minute", "lab:fade_fund_neg": "Liquidation fade when funding is negative",
            "lab:fade_idio": "Liquidation fade, single-coin crashes", "lab:fade_market": "Liquidation fade, market-wide crashes",
            "liquidation_cascade_fade@x": "Liquidation-cascade fade, 15 more coins"}


def label_en(r: dict) -> str:
    """Board labels are partly Korean or machine ids; the public page gets English (known ids, else the id spelled out)."""
    i = str(r.get("id") or ""); lab = str(r.get("label") or i)
    if i in LABEL_EN: return LABEL_EN[i]
    if lab.isascii() and not lab.replace("_", "").isalnum(): return lab
    base = i.split(":", 1)[-1].split("@")[0] or lab
    return base.replace("_", " ").strip().capitalize() if base.isascii() else "Strategy"


BOOK_FIELDS = ("name", "start", "now", "pnl", "ret_pct", "days", "apr_pct", "apy_pct", "park_usd", "vs_park", "interest_usd", "trades", "win", "running", "short")


def public_path(sw: str = SW) -> str:
    return f"{sw}/state/public/lab.json"


def public(sc: dict, hist: dict, extra: dict | None = None, now: float | None = None) -> dict:
    import time as _t
    def book(r):
        b = dict({k: r.get(k) for k in BOOK_FIELDS}, group=GROUP_ID.get(r.get("group"), "other"))
        if b["group"] == "wallet": b["name"] = WALLET_ID.get(str(b["name"])[:1], "wallet")
        if b["group"] == "shadow": b["name"] = "liquidation_cascade_fade"
        return b
    books = [book(r) for r in sc.get("rows") or []]
    strat = [{k: s.get(k) for k in ("id", "name", "ret_pct", "trades", "closed", "win", "bp")} for s in sc.get("strategies") or []]
    tot = {k: sc.get(k) for k in ("start", "now", "pnl", "ret_pct", "trades", "win_trades", "wins", "win", "books", "running")}
    tot.update(sc.get("annual") or {}); tot["interest_usd"] = sc.get("interest_usd")
    if (extra or {}).get("drawdown"): tot["mdd_usd"] = extra["drawdown"]["usd"]; tot["mdd_pct"] = extra["drawdown"]["pct"]
    park = {k: (sc.get("park") or {}).get(k) for k in ("apy_pct", "label", "chain", "estimate", "at")}
    ex = dict(extra or {}); ex.pop("drawdown", None); bd = ex.get("board"); sparks = ex.pop("sparks", None) or {}
    for b, r in zip(books, sc.get("rows") or []):
        if sparks.get(r.get("key")): b["spark"] = sparks[r["key"]]
    if bd:
        bd = dict(bd, counts={TIER_ID.get(k, k): v for k, v in (bd.get("counts") or {}).items()},
                  top=[dict(t, label=label_en(t), tier=TIER_ID.get(t.get("tier"), t.get("tier"))) for t in bd.get("top") or []]); ex["board"] = bd
    ex.setdefault("feed", [])
    return dict(schema=1, at=round(now or _t.time(), 1), paper=True, total=tot, park=park, books=books, strategies=strat,
                history=dict(today=hist.get("today"), week=hist.get("week"), since=hist.get("since"), curve=hist.get("curve") or []),
                **ex)


def write_public(sw: str, doc: dict) -> None:
    try:
        p = public_path(sw); os.makedirs(os.path.dirname(p), exist_ok=True)
        tmp = p + ".tmp"; json.dump(doc, open(tmp, "w"), ensure_ascii=False, separators=(",", ":")); os.replace(tmp, p)
    except Exception: pass   # noqa: BLE001


# ---- closed-trade feed for the public page: structured fields only (strategy id, coin, side, reason are machine values from
# the books' own logs), newest first. Zoo wallets keep no per-trade log, so they are not in it.
FEED_N = 30


def _jl(p: str) -> list:
    out = []
    try:
        for ln in open(p):
            try: out.append(json.loads(ln))
            except ValueError: pass
    except OSError: pass
    return out


def feed(sw: str = SW, n: int = FEED_N) -> list:
    rows = []
    for eng, grp in (("quant", "quant"), ("micro_scalp", "scalp")):
        for r in _jl(f"{sw}/state/{eng}/trades.jsonl")[-200:]:
            rows.append(dict(at=ts(r.get("exit_at")), group=grp, book=r.get("book"), strategy=r.get("strategy"), coin=r.get("coin"),
                             side=r.get("side"), reason=r.get("exit_reason"), usd=r.get("pnl"), bp=r.get("net_bp"), hold_h=None))
    for r in _jl(f"{sw}/state/hedge_volume/events.jsonl")[-200:]:
        if r.get("ev") != "close": continue
        rows.append(dict(at=ts(r.get("at")), group="volume", book=r.get("book"), strategy="funding_pair", coin=r.get("coin"), side=r.get("dir"),
                         reason=r.get("reason"), usd=round((r.get("price_pnl") or 0) + (r.get("funding") or 0) - (r.get("fees") or 0), 6), bp=None,
                         hold_h=r.get("held_h")))
    for p in ((_j(f"{sw}/state/exec/programs.json", {}) or {}).get("programs") or {}).values():
        if p.get("state") != "closed": continue
        rows.append(dict(at=ts(p.get("closed_at")), group="shadow", book="lighter_100", strategy=p.get("strategy"), coin=p.get("symbol"),
                         side=p.get("side"), reason=p.get("exit_leg"), usd=p.get("pnl_usd"), bp=p.get("ret_bp"), hold_h=None))
    for r in ((_j(f"{sw}/state/learn/forward.json", {}) or {}).get("rows") or {}).values():
        if r.get("done"):
            rows.append(dict(at=ts(r.get("exit_bar")), group="forward", book=None, strategy=r.get("family"), coin=r.get("coin"), side=r.get("side"),
                             reason="hypothesis_exit", usd=None, bp=r.get("ret_bp"), hold_h=None))
    rows = sorted([r for r in rows if r["at"]], key=lambda r: -r["at"])[:n]
    for r in rows:
        v = r["usd"] if r["usd"] is not None else r["bp"]
        r["win"] = None if v is None else v > 0
        for k in ("usd", "bp"):
            if r[k] is not None: r[k] = round(float(r[k]), 4 if k == "usd" else 2)
    return rows


# ---- positions open right now, for the public page's "Open now" list: the same structured fields as the feed plus the
# entry price and the latest time the rule closes it. No size, stop or target. Shadow programs count once they hold a fill.
HOLD_H = {"liq_fade": 1.0, "oi_squeeze": 8.0, "orb": 7.0}   # max hold, bin/quant.py STRATS and micro_scalp core.STRATS


def open_now(sw: str = SW) -> list:
    rows = []
    for eng, grp in (("quant", "quant"), ("micro_scalp", "scalp")):
        for name, b in ((_j(f"{sw}/state/{eng}/state.json", {}) or {}).get("books") or {}).items():
            for p in b.get("positions") or []:
                at, h = ts(p.get("entry_at")), HOLD_H.get(p.get("strategy"))
                rows.append(dict(at=at, group=grp, book=name, strategy=p.get("strategy"), coin=p.get("coin"), side=p.get("side"),
                                 entry=p.get("entry_px"), until=at + h * 3600 if at and h else None))
    for p in ((_j(f"{sw}/state/exec/programs.json", {}) or {}).get("programs") or {}).values():
        if p.get("state") != "open": continue
        rows.append(dict(at=ts(p.get("entry_at")), group="shadow", book="lighter_100", strategy=p.get("strategy"), coin=p.get("symbol"),
                         side=p.get("side"), entry=p.get("entry"), until=ts(p.get("time_exit_at"))))
    rows = sorted([r for r in rows if r["at"]], key=lambda r: -r["at"])[:FEED_N]
    for r in rows:
        if r["entry"] is not None: r["entry"] = float(r["entry"])
        r["at"] = round(r["at"], 1); r["until"] = r["until"] and round(r["until"], 1)
    return rows


# ---- risk beside return: the largest fall of the all-book total from its running peak (dollars and % of the start), from
# the 5-minute history; and per-book sparklines from the per-book pnl the history carries since 2026-10-23.
SPARK_DAYS = 7.0
SPARK_PTS = 48


def risk(hist: list, now: float | None = None) -> dict:
    import time as _t
    now = now or _t.time()
    pk = None; mdd = 0.0; start = None
    for r in hist:
        p = r.get("pnl")
        if p is None: continue
        pk = p if pk is None else max(pk, p); mdd = min(mdd, p - pk)
        if r.get("start"): start = r["start"]
    sp = {}
    rows = [r for r in hist if r.get("b") and r["at"] >= now - SPARK_DAYS * 86400]
    step = max(1, len(rows) // SPARK_PTS)
    pick = rows[::step] + ([rows[-1]] if rows and (len(rows) - 1) % step else [])
    for r in pick:
        for k, v in r["b"].items(): sp.setdefault(k, []).append(round(v, 2))
    return dict(drawdown=dict(usd=round(mdd, 2), pct=round(mdd / start * 100, 3) if start else None), sparks=sp)
