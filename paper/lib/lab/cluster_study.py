"""Cluster-confirmed liquidation fade (2026-10-24, "트레이딩 자동시스템 초고도화"). RESEARCH ONLY: reads the 1-year fade journal
(6 base coins, exact price accounting after Lighter costs), writes state/lab/cluster_confirm.json and a chronicle line;
changes no plan, verdict, program or order.

Question: the 2026-10-22 finding (fade_event_cap_not_better) split out-of-sample fade trades into "another entry within an
hour" (+43.7 bp, 76 % win) and "alone" (+0.4 bp). That split looked both ways in time, so it is not a rule anyone could
trade. The tradable version: at the decision bar, count the base coins whose fade decided on this bar or the previous
WINDOW_BARS - 1 bars (known then); enter only when that count, this coin included, is >= K.
Caveat: the journal holds trades, not raw signals; a coin already in a fade position does not show its repeat signal, so
the count is a lower bound of the signals the live judge would see.
Reading, fixed before the result (chronicle decision fade_cluster_confirm_rule, 2026-10-24): a K is "worth proposing" when
in BOTH the in-sample and the out-of-sample part (BL.SPLIT) the mean per trade beats the baseline by >= MIN_GAIN_BP, the
total bp keeps >= MIN_KEEP of the baseline total, average loss <= average win and n >= MIN_N; else "not_better"."""
from __future__ import annotations
import json, os, time
import numpy as np, pandas as pd

LIVE = False
SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))
STRAT = "liquidation_cascade_fade"
WINDOW_BARS, BAR = 4, pd.Timedelta(minutes=15)       # this bar and the 3 before it: one hour of 15m bars
KS = (2, 3)
MIN_GAIN_BP, MIN_KEEP, MIN_N = 5.0, 0.7, 20


def trades(sw: str = SW) -> pd.DataFrame:
    # (safe: local file written by this repo, not downloaded) the journal is this repo's own state file (bin/learn.py writes it), the same pickle every learn module reads
    j = pd.read_pickle(f"{sw}/state/learn/journal_bt.pkl")
    t = j[j.strategy == STRAT][["coin", "decided", "entry", "pnl"]].copy()
    t["decided"] = pd.DatetimeIndex(t.decided); t = t.sort_values("decided").reset_index(drop=True)
    d = t.decided.values; lo = d - np.timedelta64(int((WINDOW_BARS - 1) * BAR.total_seconds()), "s")
    t["coins_1h"] = [t.coin[(d >= a) & (d <= b)].nunique() for a, b in zip(lo, d)]   # decided at or before this bar only
    t["bp"] = t.pnl * 1e4
    return t


def stats(x: pd.Series) -> dict:
    x = x.astype(float); w, l = x[x > 0], -x[x <= 0]
    return dict(n=int(len(x)), win=round(float((x > 0).mean()), 4) if len(x) else None, mean_bp=round(float(x.mean()), 2) if len(x) else None,
                sum_bp=round(float(x.sum()), 1), pf=round(float(w.sum() / l.sum()), 3) if l.sum() > 0 else None,
                avg_win_bp=round(float(w.mean()), 2) if len(w) else None, avg_loss_bp=round(float(l.mean()), 2) if len(l) else None)


def study(t: pd.DataFrame, split) -> dict:
    parts = dict(is_=t.decided < split, oos=t.decided >= split)
    base = {p: stats(t.bp[m]) for p, m in parts.items()}
    out = dict(baseline=base, variants={}, alone={p: stats(t.bp[m & (t.coins_1h == 1)]) for p, m in parts.items()})
    for k in KS:
        v = {p: stats(t.bp[m & (t.coins_1h >= k)]) for p, m in parts.items()}
        ok = {p: (v[p]["n"] >= MIN_N and v[p]["mean_bp"] is not None and v[p]["mean_bp"] >= base[p]["mean_bp"] + MIN_GAIN_BP
                  and v[p]["sum_bp"] >= MIN_KEEP * base[p]["sum_bp"] and (v[p]["avg_loss_bp"] or 0) <= (v[p]["avg_win_bp"] or 0)) for p in parts}
        out["variants"][f"k{k}"] = dict(v, ok=ok, verdict="worth_proposing" if all(ok.values()) else "not_better")
    good = [k for k, x in out["variants"].items() if x["verdict"] == "worth_proposing"]
    out.update(status="worth_proposing" if good else "not_better", best=good[0] if good else None,
               why=(f"{good[0]}: 앞·뒤 구간 모두 거래당 +{MIN_GAIN_BP}bp 이상 개선, 합계 {int(MIN_KEEP * 100)}% 이상 유지" if good
                    else "어느 K 도 앞·뒤 구간 모두에서 기준(평균 개선·합계 유지·손실 ≤ 이익·20건)을 넘지 못함"))
    return out


def run(sw: str = SW) -> dict:
    from zoo import evaluate as E
    split = pd.Timestamp(E.BL.SPLIT); split = split.tz_localize("UTC") if split.tzinfo is None else split
    t = trades(sw); res = study(t, split)
    res.update(at=time.time(), n=int(len(t)), split=str(split)[:10], window_bars=WINDOW_BARS, rule=__doc__.split("Reading, fixed")[1].strip())
    os.makedirs(f"{sw}/state/lab", exist_ok=True)
    p = f"{sw}/state/lab/cluster_confirm.json"; tmp = p + ".tmp"; json.dump(res, open(tmp, "w"), ensure_ascii=False, indent=1); os.replace(tmp, p)
    try:
        from lab import chronicle as CH
        CH.append(sw, "study", "fade_cluster_confirm", dict(status=res["status"], why=res["why"], baseline=res["baseline"], alone=res["alone"],
                                                            variants={k: {p: v[p] for p in ("is_", "oos")} for k, v in res["variants"].items()}))
    except Exception: pass   # noqa: BLE001
    return res


if __name__ == "__main__":
    import sys
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
    r = run(); print(r["status"], "·", r["why"])
    f = lambda s: f"{s['n']:>4}건 승률 {s['win']} 평균 {s['mean_bp']:>+7}bp 합 {s['sum_bp']:>+8} PF {s['pf']} 손실/이익 {s['avg_loss_bp']}/{s['avg_win_bp']}"
    for name, v in [("baseline", r["baseline"]), ("alone", r["alone"])] + [(k, x) for k, x in r["variants"].items()]:
        print(f"{name:9s} 앞 {f(v['is_'])}\n{'':9s} 뒤 {f(v['oos'])}")
