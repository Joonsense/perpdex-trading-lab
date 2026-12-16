"""Live strategy evaluation: ten component scores per strategy, weights from config/scoring.json, a status and the reasons.
OBSERVATION ONLY: a `selected` strategy changes nothing (shadow, zoo and the engines never read this output).

Components (each in -1..1 unless noted; None = not enough data, never a made-up value and never the same as a 0 score)
  historical      1-year backtest out of sample: mean bp per trade after Lighter costs / scale_bp   (needs >= 20 trades)
  recent          rolling re-runs on live data: mean of the 30-day (>= 5 trades) and 14-day (>= 3) means / scale_bp
  live_shadow     live paper trades (signals engine + zoo live journal exits): mean bp / scale_bp       (needs >= 3)
  execution       shadow fills of this strategy's orders: 2 x fill rate - 1, averaged with the 5-min markout / 10bp
  cost            net edge per trade / round-trip cost (Lighter fee + measured slippage), / 5: 5x cost = 1
  regime_fit      how this strategy did in the market buckets seen now (1-year journal, in-sample, shrunk): mean of
                  (bucket win rate - base win rate) / 10pp over vol, trend7, day1, fund, oi4. None while the market
                  regime is not status ok (low_confidence / ambiguous / unknown): no regime bonus or penalty
  data_quality    +1 when the inputs it needs are fresh, -1 when any is stale
  freshness       an open position from a live signal: 1 when it started within 4 bars, 0.3 when older, 0 when none
  drawdown (penalty, 0..1)    live zoo drawdown / its suspend line (max(2 x OOS MDD, 3%)); 1 when suspended
  correlation (penalty, 0..1) (highest OOS daily-return correlation with a better-ranked strategy - 0.5) / 0.5
final = sum(weight x component over AVAILABLE components) x (total component weight / available component weight)
        - sum(weight x penalty over available penalties)
  i.e. missing components are left out and the rest is rescaled to the full weight, so thresholds keep their meaning.
  coverage = available component weight / total component weight; under min_coverage the final score is not computed
  (final_score null, status insufficient_data).
Status, first match: rejected (tier C, holdout < -2%, OOS mean <= 0) > paused (suspended / drawdown penalty 1) >
insufficient_data (historical or recent missing, or coverage < min_coverage) > selected (final >= select_min, a signal opened within 4 bars, data fresh, recent > 0)
> candidate (final >= candidate_min) > active (member of a shadow wallet) > shadow_only.
"""
from __future__ import annotations
import hashlib, json
import numpy as np, pandas as pd

LIVE = False
COMPONENTS = ("historical", "recent", "live_shadow", "execution", "cost", "regime_fit", "data_quality", "freshness")
PENALTIES = ("drawdown", "correlation")
TF_MIN = {"5m": 5, "15m": 15, "1h": 60, "4h": 240}


def _clip(x, lo=-1.0, hi=1.0):
    return None if x is None else float(max(lo, min(hi, x)))


ADOPT_SHRINK = 0.5   # an adopted exit / filter moves the OOS mean only half way: the same OOS helped pick it


def version(bt_entry: dict) -> str:
    return hashlib.sha1(json.dumps([bt_entry.get("name"), bt_entry.get("tf"), bt_entry.get("params")], sort_keys=True, default=str).encode()).hexdigest()[:8]


def components(k: str, I: dict, cfg: dict) -> tuple[dict, dict]:
    """Returns (scores, facts) for one strategy. I = inputs from load_inputs()."""
    sc = cfg["scale_bp"]; bt = I["bt"][k]; pat = (I["patterns"].get(k) or {}); oos = pat.get("base_oos") or {}
    s, f = {}, {}
    ad = (I.get("adopted") or {}).get(k)
    if ad and oos.get("mean_bp") is not None:                # adopted exit / filter (passed IS, OOS and holdout): half of the gain,
        a = ad["oos"]["mean_bp"]; m = round(oos["mean_bp"] + ADOPT_SHRINK * (a - oos["mean_bp"]), 3)   # the OOS chose it too
        f["adopted"] = dict(what=ad["what"], oos_mean_bp=a, original_mean_bp=oos["mean_bp"], used_mean_bp=m, shrink=ADOPT_SHRINK,
                            holdout=dict(status=ad["holdout"]["status"], n=ad["holdout"]["n"]))
        oos = dict(oos, mean_bp=m)
    s["historical"] = _clip(oos["mean_bp"] / sc) if oos.get("n", 0) >= 20 and oos.get("mean_bp") is not None else None
    r = I["rolling"].get(k) or {}; parts = []
    for w, mn in ((30, 5), (14, 3)):
        x = r.get(w) or {}
        if x.get("n", 0) >= mn and x.get("mean_bp") is not None: parts.append(_clip(x["mean_bp"] / sc))
    s["recent"] = float(np.mean(parts)) if parts else None
    lv = I["live"].get(k, []); f["live_n"] = len(lv); f["live_mean_bp"] = round(float(np.mean(lv)), 2) if lv else None
    s["live_shadow"] = _clip(np.mean(lv) / sc) if len(lv) >= 3 else None
    ex = I["execution"].get(k)
    if ex and ex["n"]:
        e = 2 * ex["fill_rate"] - 1
        s["execution"] = float(np.mean([e, _clip(ex["m5"] / 10)])) if ex.get("m5") is not None else e
        f["fill_rate"] = ex["fill_rate"]
    else:
        s["execution"] = None; f["fill_rate"] = None
    cost = I["cost_bp"]
    f["cost_bp"] = cost; f["edge_bp"] = None if oos.get("mean_bp") is None or cost is None else round(oos["mean_bp"] + cost, 2)
    s["cost"] = _clip(oos["mean_bp"] / cost / 5) if cost and oos.get("mean_bp") is not None and oos.get("n", 0) >= 20 else None
    fit = []
    base = (pat.get("base_is") or {}).get("win")
    for dim, b in (I["buckets"] or {}).items():
        row = next((x for x in pat.get("buckets") or [] if x["dim"] == f"f_{dim}" and x["bucket"] == b and x["n"] >= 10), None)
        if row and base is not None: fit.append(_clip((row["shrunk"] - base) / 0.10))
    s["regime_fit"] = float(np.mean(fit)) if fit else None
    if not I.get("regime_usable", True):                  # low_confidence / ambiguous regime: shown, never scored
        s["regime_fit"] = None; f["regime_fit_excluded"] = f"시장 국면 {I.get('market_regime_status')}: 국면 적합 점수 제외"
    s["data_quality"] = 1.0 if I["fresh"] else -1.0
    z = (I["zoo"].get(k) or {}); held = [c for c, p in (z.get("pos") or {}).items() if p]
    if not held: s["freshness"] = 0.0; f["signal_age_min"] = None
    else:
        age = I["entry_age_min"].get(k)
        f["signal_age_min"] = age
        s["freshness"] = 1.0 if age is not None and age <= 4 * TF_MIN.get(bt.get("tf"), 60) else 0.3
    f["held"] = held
    mdd_live = abs(z.get("mdd") or 0.0); line = max(2 * abs((bt["lighter"]["oos"].get("mdd") or 0.0)), 0.03)
    s["drawdown"] = 1.0 if k in I["suspended"] else _clip(mdd_live / line, 0.0, 1.0)
    return s, f


def combine(s: dict, W: dict, min_coverage: float) -> dict:
    """Weighted score over the components that have data, rescaled to the full weight. None when coverage is too low."""
    tot = sum(W[c] for c in COMPONENTS); avail = [c for c in COMPONENTS if s.get(c) is not None]
    wa = sum(W[c] for c in avail); cov = round(wa / tot, 4) if tot > 0 else 0.0
    pen = sum(W[p] * s[p] for p in PENALTIES if s.get(p) is not None)
    final = None if cov < min_coverage or wa <= 0 else sum(W[c] * s[c] for c in avail) * tot / wa - pen
    return dict(final=final, coverage=cov, available=avail, missing=[c for c in COMPONENTS + PENALTIES if s.get(c) is None],
                weight_used=round(wa, 4), weight_total=round(tot, 4), rescale=round(tot / wa, 4) if wa > 0 else None,
                min_coverage=min_coverage, penalty=round(pen, 4))


def score_all(I: dict, cfg: dict) -> list:
    W = cfg["weights"]; MC = cfg.get("min_coverage", 0.6); out = []
    for k, bt in I["bt"].items():
        s, f = components(k, I, cfg)
        out.append(dict(strategy_id=k, name=bt.get("name", k), strategy_version=version(bt), tier=bt.get("tier"), tf=bt.get("tf"), scores=s, facts=f))
    # correlation penalty: walk best-first by the provisional score, compare with strategies already above
    def prov(x):
        f = combine(dict(x["scores"], correlation=None), W, MC)["final"]
        return -1e9 if f is None else f
    out.sort(key=lambda x: -prov(x)); above = []
    for x in out:
        cur = I["curves"].get(x["strategy_id"]); best = None
        for y in above:
            o = I["curves"].get(y)
            if cur is not None and o is not None:
                n = min(len(cur), len(o))
                if n >= 20:
                    c = float(np.corrcoef(cur[-n:], o[-n:])[0, 1])
                    if np.isfinite(c) and (best is None or c > best[0]): best = (c, y)
        x["scores"]["correlation"] = None if cur is None else _clip(((best[0] if best else 0.0) - 0.5) / 0.5, 0.0, 1.0)
        x["facts"]["most_correlated"] = None if not best else dict(strategy=best[1], corr=round(best[0], 3))
        above.append(x["strategy_id"])
    for x in out:
        s = x["scores"]; k = x["strategy_id"]; bt = I["bt"][k]; oos = (I["patterns"].get(k) or {}).get("base_oos") or {}
        if x["facts"].get("adopted"): oos = dict(oos, mean_bp=x["facts"]["adopted"]["used_mean_bp"])
        cb = combine(s, W, MC); final = cb["final"]
        h = (((bt.get("holdout") or {}).get("lighter") or {}).get("net"))
        why = []
        if bt.get("tier") == "C": why.append("등급 C (백테스트 기준 미달)")
        if h is not None and h < cfg["holdout_min"]: why.append(f"holdout {h * 100:+.1f}% < {cfg['holdout_min'] * 100:.0f}%")
        if oos.get("mean_bp") is None: why.append("뒤 구간 거래 기록 없음")
        elif oos["mean_bp"] <= 0: why.append(f"뒤 구간 거래당 {oos['mean_bp']}bp ≤ 0")
        if why: st = "rejected"
        elif k in I["suspended"] or (s["drawdown"] or 0) >= 1: st, why = "paused", ["자동 관리 보류" if k in I["suspended"] else "실시간 낙폭이 보류선 도달"]
        elif ((I.get("decay") or {}).get(k) or {}).get("status") == "pause": st, why = "paused", ["엣지 약화: " + I["decay"][k]["why"]]
        elif s["historical"] is None or s["recent"] is None or final is None:
            st = "insufficient_data"; why = [f"{c} 데이터 부족" for c in ("historical", "recent") if s[c] is None]
            if final is None: why.append(f"유효 점수 비중 {cb['coverage']:.0%} < {MC:.0%}: 최종 점수 계산 안 함")
        else:
            ok_sel = final >= cfg["select_min"] and (s["freshness"] or 0) >= 1.0 and s["data_quality"] > 0 and (s["recent"] or 0) > 0
            if ok_sel: st = "selected"
            elif final >= cfg["candidate_min"]:
                st = "candidate"
                if final < cfg["select_min"]: why.append(f"점수 {final:.2f} < 선택 기준 {cfg['select_min']}")
                if (s["freshness"] or 0) == 0: why.append("지금 열린 신호 없음")
                elif (s["freshness"] or 0) < 1.0: why.append("열린 신호가 4봉보다 오래됨 (늦은 진입 금지)")
                if s["data_quality"] <= 0: why.append("입력 데이터 오래됨")
                if (s["recent"] or 0) <= 0: why.append("최근 성과 마이너스")
            else:
                st = "active" if k in I["shadow_members"] else "shadow_only"
                why.append(f"점수 {final:.2f} < 후보 기준 {cfg['candidate_min']}")
        missing = cb["missing"]
        dk = (I.get("decay") or {}).get(k)
        if dk and dk["status"] == "watch": why.append("엣지 약화 관찰: " + dk["why"])
        x["facts"]["decay"] = dk
        if x["facts"].get("regime_fit_excluded"): why.append(x["facts"]["regime_fit_excluded"])
        x.update(final_score=None if final is None else round(final, 4), score_basis=cb, status=st, reasons=why, missing=missing, weights=W, regime=I["market_regime"],
                 signal_count=oos.get("n"), win_rate=oos.get("win"), profit_factor=oos.get("pf"), net_pnl=(bt["lighter"]["oos"].get("net")),
                 max_drawdown=bt["lighter"]["oos"].get("mdd"), expected_edge_bps=x["facts"]["edge_bp"], estimated_cost_bps=x["facts"]["cost_bp"],
                 realized_shadow_edge_bps=x["facts"]["live_mean_bp"] if x["facts"]["live_n"] >= 3 else None,
                 execution_quality=x["facts"]["fill_rate"], confidence=round(1 - len(missing) / (len(COMPONENTS) + len(PENALTIES)), 2),
                 scores={c: (None if v is None else round(v, 4)) for c, v in s.items()})
    order = {"selected": 0, "candidate": 1, "active": 2, "shadow_only": 3, "insufficient_data": 4, "paused": 5, "rejected": 6}
    return sorted(out, key=lambda x: (order[x["status"]], -(x["final_score"] if x["final_score"] is not None else -1e9)))
