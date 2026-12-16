"""Decision ledger: every live signal followed on paper, whatever the decision, to check the gates with live data.
OBSERVATION ONLY: no plan, no order; nothing else reads it to trade. The live job (judge) adds and settles rows.

Row = one signal (signal_id) the first time it is seen live (not expired): coin, side, strategies, decision, failed gates,
HL price then (the base price), ATR, cost. Each strategy entry is counted once (2026-10-29): when the signal carries
member_entries (plan.signals), `strategies` = the members whose entry no earlier row of the same coin and side already
recorded, `with` = the members already recorded (context). A signal with no new member writes no row. Every reader counts
rows per strategy (verdict, pace, freeze, decay, tilt), so a strategy joining a held coin is counted and an already counted
one (the registered fade too) is not counted twice. Settled on the HL 15m bars that open after the signal (no partial bar), with two
exits, both conservative (a bar touching both counts as the stop, a gap fills at the worse open, cost both ways):
  ref   take profit 1 x ATR, stop 1 x ATR, time exit after 16 bars (4 h): the same yardstick for every signal, so win rates
        compare across decisions
  rule  the validated exit rule of the signal's strategy when it has one (lib/learn/exits.py), else not computed
summary(): per decision and per failed gate, settled count, win rate, average win / loss, mean per trade (bp) for both exits.
The question it answers: do the signals the gates refused really do worse than the ones they let through?
  gate_effect   per gate: signals that failed it vs signals that passed it (yardstick exit), the win-rate gap and a two-proportion
                z-test p-value; verdict "조건 유효" only with >= MIN_EFFECT_N settled on each side and p < 0.10
  by_bucket     yardstick results per market bucket at the signal (stored with the row since 2026-10-21)
  by_strategy   per strategy: validated-exit results (rule_out) per funding / volatility / OI bucket - forward evidence for
                filter candidates such as "liquidation fade only when funding is negative"
  by_week       per ISO week (UTC): settled signals, all-gates-passed vs failed-any, yardstick results
"""
from __future__ import annotations
import pandas as pd

LIVE = False
REF = dict(tp=1.0, sl=1.0, T=16, sig=False)
# the strategy's own (original) exit, owner 2026-10-27 (decision verdict_exit_original): hold 4 bars from the signal's bar, one
# catastrophe stop at 20 % of price (decision loss_cap), no take profit. orig_out = its result on every row (the verdict sample)
ORIG = dict(T=4, sl=None, sl_frac=0.20, tp=None, sig=False)
KEEP = 5000
MIN_EFFECT_N = 20
BUCKET_DIMS = ("vol", "trend7", "day1", "fund", "oi4", "session", "cascade")


def _z(c: pd.Series, bar) -> float | None:
    """The fade trigger's 1h move in sigma at `bar` (lab.families._fade_core on 15m: 4 bars over 30 days of 15m sd x 2)."""
    if bar not in c.index: return None
    i = c.index.get_loc(bar)
    if i < 500: return None
    w = c.iloc[max(0, i - 2880):i + 1]; sd = w.pct_change().std() * 2
    return None if not sd or pd.isna(sd) else round(float((c.iloc[i] / c.iloc[i - 4] - 1) / sd), 2)


def market_ctx(closes: dict, sym: str, bar, sym_close: pd.Series | None = None) -> dict:
    """Observation fields at the signal bar (open time), from 15m closes up to its close. lab.discrim (2026-11-02): a deep dump
    with BTC dumping too won in all three years (+128~275bp a trade) and most of the fade's profit came from a few such days,
    so live rows record it to be split by later. Not a verdict input. z: the coin's 1h move in sigma; btc_1h: BTC's 1h return;
    breadth: base coins at z < -3; trend_24h: the coin's return over the 24 h before the dump hour."""
    out = {}
    try:
        c = sym_close if sym_close is not None else (closes.get(sym))
        out["z"] = _z(c, bar) if c is not None else None
        b = closes.get("BTC")
        out["btc_1h"] = round(float(b[bar] / b.iloc[b.index.get_loc(bar) - 4] - 1), 5) if b is not None and bar in b.index and b.index.get_loc(bar) >= 4 else None
        zs = [_z(x, bar) for x in closes.values()]; zs = [z for z in zs if z is not None]
        out["breadth"] = int(sum(z < -3 for z in zs)) if zs else None
        i = c.index.get_loc(bar) if c is not None and bar in c.index else None
        out["trend_24h"] = round(float(c.iloc[i - 4] / c.iloc[i - 100] - 1), 5) if i is not None and i >= 100 else None
    except Exception: pass   # noqa: BLE001  an observation, never a failed row
    return out


def add(led: dict, sig: dict, now: pd.Timestamp, buckets: dict | None = None, tilt: float | None = None, mkt: dict | None = None) -> bool:
    """buckets: the coin's market buckets at the signal (stored so forward win rates can be split by them later)."""
    if sig.get("expired") or sig["signal_id"] in led or sig.get("_px") is None or not sig.get("_atr"): return False
    ex = sig.get("exit_rule") or {}; side = 1 if sig["side"] == "long" else -1
    new, ctx = list(sig["strategy_id"]), []
    if sig.get("member_entries") is not None:                          # count each strategy entry once (module doc)
        me = sig["member_entries"]
        prior = [r for r in led.values() if r.get("symbol") == sig["symbol"] and r.get("side") == side]
        def covered(k):
            if k not in me: return True                                  # no entry of its own in this signal (held before tracking)
            t = pd.Timestamp(me[k])
            return any(k in (r.get("strategies") or []) + (r.get("with") or []) and pd.Timestamp(r["at"]) >= t for r in prior)
        ctx = [k for k in new if covered(k)]; new = [k for k in new if k not in ctx]
        if not new: return False
    led[sig["signal_id"]] = dict(at=str(now), symbol=sig["symbol"], side=side, strategies=new, **({"with": ctx} if ctx else {}),
                                 decision=sig["decision"], failed=[k for k, v in (sig.get("gates") or {}).items() if not v],
                                 px=sig["_px"], atr=sig["_atr"], cost=(sig.get("estimated_cost_bps") or 0) / 2 / 1e4,   # per side (estimated_cost_bps is the round trip)
                                 rule=ex.get("rule"), ref=None, rule_out=None, done=False,
                                 tilt=tilt, buckets=None if not buckets else {k: v for k, v in buckets.items() if isinstance(v, (str, int, float)) or v is None},
                                 committee=None if not sig.get("committee") else {k: sig["committee"].get(k) for k in ("score", "bucket", "n_for", "n_against")},
                                 **({"mkt": mkt} if mkt else {}))
    if len(led) > KEEP:
        for k in sorted(led, key=lambda k: led[k]["at"])[: len(led) - KEEP]: led.pop(k)
    return True


def outcome(r: dict, bars: pd.DataFrame, rule: dict) -> dict | None:
    """bars: HL 15m bars opening at or after the signal. None until the exit is known."""
    e, a, s = r["px"], r["atr"], r["side"]
    sl = e * (1 - s * rule["sl"] * a) if rule.get("sl") else e * (1 - s * rule["sl_frac"])   # sl_frac: a stop as a share of price
    tp = None if rule.get("tp") is None else e * (1 + s * rule["tp"] * a)
    be = rule.get("be"); trig = None if be is None else e * (1 + s * be * a); armed = False
    for i, b in enumerate(bars.itertuples()):
        hit_sl = b.low <= sl if s > 0 else b.high >= sl
        hit_tp = tp is not None and (b.high >= tp if s > 0 else b.low <= tp)
        if hit_sl:
            px = min(sl, b.open) if s > 0 else max(sl, b.open); why = "stop"
        elif hit_tp: px, why = tp, "take_profit"
        elif i + 1 >= rule["T"]: px, why = b.close, "time"
        else:
            if trig is not None and not armed and (b.high >= trig if s > 0 else b.low <= trig):
                armed = True; lk = e * (1 + s * (2 * r["cost"] + 1e-4))
                if s * lk > s * sl: sl = lk
            continue
        ret = s * (px / e - 1) - 2 * r["cost"]
        return dict(ret_bp=round(ret * 1e4, 2), win=ret > 0, why=why, bars=i + 1)
    return None



def contiguous(bars: pd.DataFrame, t0: pd.Timestamp) -> pd.DataFrame:
    """The bars from t0 on without a hole: empty when the frame starts after t0, cut at the first missing 15m bar.
    2026-11-01: the extra-coin frames held 4 days; on 10-27 a 10-22 XMR row was settled from bars starting 10-23 08:00, its
    "4 bars later" was 10-23 08:15 and orig_out +439.38bp (the bars from its entry give +75.76bp)."""
    if not len(bars) or bars.index[0] != t0: return bars.iloc[:0]
    exp = pd.date_range(t0, periods=len(bars), freq="15min", tz=bars.index.tz)
    bad = bars.index != exp
    return bars.iloc[:int(bad.argmax())] if bad.any() else bars


def settle(led: dict, frames: dict, now: pd.Timestamp) -> int:
    n = 0
    for r in led.values():
        if r.get("stale") or (r["done"] and r.get("orig_out") is not None and "orig_al" in r and (not r.get("px_obs") or r.get("orig_obs") is not None)): continue
        df = frames.get(r["symbol"])
        if df is None: continue
        t0 = pd.Timestamp(r["at"]).ceil("15min")
        full = df[(df.index >= t0) & (df.index + pd.Timedelta("15min") <= now)]
        bars = contiguous(full, t0)
        if r.get("orig_out") is None: r["orig_out"] = outcome(r, bars, ORIG)   # also fills rows settled before 2026-10-27
        if r.get("orig_al") is None:                                    # observation: ORIG on the backtest's clock (2026-11-01)
            ta = pd.Timestamp(r["at"]).floor("15min")
            r["orig_al"] = outcome(r, contiguous(df[(df.index >= ta) & (df.index + pd.Timedelta("15min") <= now)], ta), ORIG)
        if r.get("px_obs") and r.get("orig_out") is not None and r.get("orig_obs") is None:   # observation: ORIG from the observed entry
            r["orig_obs"] = outcome(dict(r, px=r["px_obs"]), bars, ORIG)
        if r["done"]: continue
        if r["ref"] is None: r["ref"] = outcome(r, bars, REF)
        if r["rule"] and r["rule_out"] is None: r["rule_out"] = outcome(r, bars, r["rule"])
        if r["ref"] is not None and (not r["rule"] or r["rule_out"] is not None): r["done"] = True; n += 1
        elif len(full) > 80: r["done"] = True; r["stale"] = True; n += 1      # data gap: stop waiting
    return n


def _agg(rows: list, key: str) -> dict:
    xs = [r[key] for r in rows if r.get(key)]
    if not xs: return dict(n=0)
    w = [x["ret_bp"] for x in xs if x["win"]]; l = [-x["ret_bp"] for x in xs if not x["win"]]
    return dict(n=len(xs), win=round(len(w) / len(xs), 4), avg_win_bp=round(sum(w) / len(w), 2) if w else None,
                avg_loss_bp=round(sum(l) / len(l), 2) if l else None, mean_bp=round(sum(x["ret_bp"] for x in xs) / len(xs), 2))


def _p2(a: dict, b: dict) -> float | None:
    """Two-proportion z-test, one-sided (a's win rate below b's)."""
    import math
    if not a.get("n") or not b.get("n"): return None
    p = (a["win"] * a["n"] + b["win"] * b["n"]) / (a["n"] + b["n"])
    se = math.sqrt(p * (1 - p) * (1 / a["n"] + 1 / b["n"])) if 0 < p < 1 else 0
    if se == 0: return None
    return round(0.5 * math.erfc(-((a["win"] - b["win"]) / se) / math.sqrt(2)), 4)


def summary(led: dict) -> dict:
    rows = list(led.values())
    by_dec = {}
    for r in rows: by_dec.setdefault(r["decision"], []).append(r)
    by_gate = {}
    for r in rows:
        for g in r["failed"]: by_gate.setdefault(g, []).append(r)
    passed = [r for r in rows if not r["failed"]]
    judged = [r for r in rows if r["decision"] != "observe_extra"]
    gates = sorted({g for r in judged for g in r["failed"]})
    ge = {}
    for g in gates:
        fa, pa = _agg([r for r in judged if g in r["failed"]], "ref"), _agg([r for r in judged if g not in r["failed"]], "ref")
        pv = _p2(fa, pa); enough = fa.get("n", 0) >= MIN_EFFECT_N and pa.get("n", 0) >= MIN_EFFECT_N
        ge[g] = dict(failed=fa, passed=pa, gap=None if not fa.get("n") or not pa.get("n") else round(pa["win"] - fa["win"], 4), p=pv,
                     verdict=("조건 유효: 걸러낸 신호가 더 나빴음" if enough and pv is not None and pv < 0.10 else
                              "차이 없음" if enough else f"표본 부족 (각 {MIN_EFFECT_N}건 필요)"))
    bb = {}
    for d in BUCKET_DIMS:
        grp = {}
        for r in rows:
            b = (r.get("buckets") or {}).get(d)
            if b is not None: grp.setdefault(str(b), []).append(r)
        if grp: bb[d] = {b: dict(ref=_agg(x, "ref"), signals=len(x)) for b, x in grp.items()}
    bs = {}
    for r in rows:
        if not r.get("rule_out"): continue
        for k in r["strategies"]:
            for d in ("fund", "vol", "oi4"):
                b = (r.get("buckets") or {}).get(d)
                if b is not None: bs.setdefault(k, {}).setdefault(d, {}).setdefault(str(b), []).append(r)
    by_strat = {k: {d: {b: _agg(x, "rule_out") for b, x in v.items()} for d, v in dd.items()} for k, dd in bs.items()}
    wk = {}
    for r in rows:
        w = pd.Timestamp(r["at"]).strftime("%G-W%V"); wk.setdefault(w, []).append(r)
    by_week = {w: dict(signals=len(x), settled=sum(bool(r["ref"]) for r in x), all_passed=_agg([r for r in x if not r["failed"] and r["decision"] != "observe_extra"], "ref"),
                       failed_any=_agg([r for r in x if r["failed"]], "ref"), extra=_agg([r for r in x if r["decision"] == "observe_extra"], "ref"))
               for w, x in sorted(wk.items())}
    return dict(rows=len(rows), open=sum(not r["done"] for r in rows), ref_rule=REF, gate_effect=ge, by_bucket=bb, by_strategy=by_strat, by_week=by_week,
                by_decision={d: dict(ref=_agg(x, "ref"), rule=_agg(x, "rule_out"), signals=len(x)) for d, x in by_dec.items()},
                by_failed_gate={g: dict(ref=_agg(x, "ref"), signals=len(x)) for g, x in by_gate.items()},
                all_gates_passed=dict(ref=_agg(passed, "ref"), signals=len(passed)),
                recent=[dict(at=r["at"], symbol=r["symbol"], side=r["side"], strategies=r["strategies"], decision=r["decision"], failed=r["failed"],
                             ref=r["ref"], rule_out=r["rule_out"]) for r in sorted(rows, key=lambda r: r["at"], reverse=True)[:30]])
