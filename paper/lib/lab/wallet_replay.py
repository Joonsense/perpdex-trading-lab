"""Wallet counterfactual (owner 2026-10-29 "quant 엔진을 지갑 B·C 구성원에서 뺐을 때 재생해서 비교해라 (지갑 구성 변경은 아직
안 함)"). RESEARCH ONLY: reads the recorded member curves and writes state/lab/wallet_replay.json and a chronicle line; it changes
no wallet, config, plan or order.

A wallet's live return is the equal-weight mean of its members' returns (zoo.wallets.rollup: zoo strategies x leverage, engine
books as they are). The wallets' own history (state/zoo/wallets.csv) is rebuilt here from the member curves (zoo:
state/zoo/equity.csv, engines: state/<engine>/equity.csv, all $100 books) at every wallet row, first WITH the current members to
check the rebuild matches the record, then WITHOUT the excluded engines. Only rows where every member has a value count, so the
two curves cover the same hours. Current membership is used for the whole span (a re-tier in between is reported as a rebuild
error, not hidden). After a membership change (config/wallets.json `changes`, owner 2026-10-29: quant out of B and C) the record
chains on the new membership, so the replay stops at the change and keeps the comparison as it stood then."""
from __future__ import annotations
import bisect, csv, json, os, time
from datetime import datetime, timezone

LIVE = False
SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))
EXCLUDE = ("quant:lighter_quant", "quant:lighter_quant_eq")
ENGINE_FILES = dict(micro_scalp=("bar", "equity.csv"), hedge_volume=("hour", "equity.csv"), quant=("bar5", "equity.csv"))


def _t(s: str, local_naive: bool) -> float:
    s = s.strip().replace("T", " ")
    d = datetime.fromisoformat(s)
    if d.tzinfo is None: d = d.astimezone() if local_naive else d.replace(tzinfo=timezone.utc)
    return d.timestamp()


class Series:
    """As-of lookup of one member's return (fraction) at a time; None before its first point."""
    def __init__(self): self.ts, self.v = [], []
    def add(self, t, v): self.ts.append(t); self.v.append(v)
    def done(self):
        o = sorted(range(len(self.ts)), key=self.ts.__getitem__); self.ts = [self.ts[i] for i in o]; self.v = [self.v[i] for i in o]; return self
    def at(self, t):
        i = bisect.bisect_right(self.ts, t) - 1
        return self.v[i] if i >= 0 else None


def load_members(sw: str, local_naive: bool) -> dict:
    out = {}
    for r in csv.DictReader(open(f"{sw}/state/zoo/equity.csv")):
        try: out.setdefault(r["strategy"], Series()).add(_t(r["time"], local_naive), float(r["eq_lighter"]) - 1)
        except (ValueError, KeyError): pass
    for eng, (col, fn) in ENGINE_FILES.items():
        p = f"{sw}/state/{eng}/{fn}"
        if not os.path.exists(p): continue
        for r in csv.DictReader(open(p)):
            try: out.setdefault(f"{eng}:{r['book']}", Series()).add(_t(r[col], False), float(r["equity"]) / 100 - 1)
            except (ValueError, KeyError): pass
    return {k: s.done() for k, s in out.items()}


def wallet_rows(sw: str, local_naive: bool) -> dict:
    out = {}
    for r in csv.DictReader(open(f"{sw}/state/zoo/wallets.csv")):
        if r["live_ret_pct"] in ("", "None"): continue
        out.setdefault(r["wallet"], []).append((_t(r["time"], local_naive), float(r["live_ret_pct"])))
    return out


def members_now(sw: str) -> dict:
    """Current membership and leverage per wallet, the way zoo.wallets.rollup builds it (suspended zoo members stay in, frozen)."""
    cfg = json.load(open(f"{sw}/config/wallets.json"))
    bt = (json.load(open(f"{sw}/state/zoo/backtest.json")) or {}).get("strategies", {})
    return {w["id"]: dict(label=w["label"], lev=w["zoo_leverage"], zoo=[k for k, v in bt.items() if v["tier"] in w["zoo_tiers"]], engines=list(w["engines"]),
                          until=_t(w["changes"][0]["at"].replace("Z", "+00:00"), False) if w.get("changes") else None)
            for w in cfg["wallets"]}


def _stats(curve: list) -> dict:
    """curve: [(t, ret_pct)]. Final return, max drawdown on equity 1+r, worst hour."""
    if not curve: return dict(n=0)
    pk = None; mdd = 0.0
    for _, r in curve:
        e = 1 + r / 100; pk = e if pk is None else max(pk, e); mdd = min(mdd, e / pk - 1)
    return dict(n=len(curve), ret_pct=round(curve[-1][1], 3), mdd_pct=round(mdd * 100, 3), ret_over_dd=round(curve[-1][1] / abs(mdd * 100), 2) if mdd else None)


def _corr(a: list, b: list, step: float = 3600.0):
    """Correlation of hourly changes of two aligned curves [(t, v)]."""
    import numpy as np
    ha, hb = {}, {}
    for (t, x), (_, y) in zip(a, b): ha[int(t // step)] = x; hb[int(t // step)] = y
    ks = sorted(set(ha) & set(hb))
    if len(ks) < 12: return None
    da = np.diff([ha[k] for k in ks]); db = np.diff([hb[k] for k in ks])
    if da.std() == 0 or db.std() == 0: return None
    return round(float(np.corrcoef(da, db)[0, 1]), 3)


def replay(sw: str = SW, exclude=EXCLUDE, wallets=("B", "C")) -> dict:
    mem = members_now(sw); best = None
    for local_naive in (False, True):                      # wallet/zoo rows carry no zone: keep the reading the record agrees with
        S = load_members(sw, local_naive); WR = wallet_rows(sw, local_naive); res = {}
        for wid in wallets:
            m = mem[wid]; keys = m["zoo"] + m["engines"]; keep = [k for k in keys if k not in exclude]
            if len(keep) == len(keys): continue
            rows = []
            for t, rec in WR.get(wid, []):
                if m["until"] is not None and t >= m["until"]: continue
                v = {k: S[k].at(t) if k in S else None for k in keys}
                if any(x is None for x in v.values()): continue
                f = lambda k: v[k] * (m["lev"] if k in m["zoo"] else 1.0) * 100
                rows.append((t, rec, sum(f(k) for k in keys) / len(keys), sum(f(k) for k in keep) / len(keep), {k: f(k) for k in exclude if k in keys}))
            if not rows: continue
            errs = sorted(abs(r[1] - r[2]) for r in rows); err = errs[-1]; med = errs[len(errs) // 2]
            ex = [k for k in exclude if k in keys]
            with_q = [(r[0], r[2]) for r in rows]; wo_q = [(r[0], r[3]) for r in rows]; q = [(r[0], sum(r[4].values()) / max(1, len(r[4]))) for r in rows]
            step = max(1, len(rows) // 300)
            res[wid] = dict(label=m["label"], members=len(keys), excluded=ex, applied_at=m["until"], since=round(rows[0][0]), at=round(rows[-1][0]), rows=len(rows),
                            rebuild_max_err_pct=round(err, 3), rebuild_median_err_pct=round(med, 4), recorded=_stats([(r[0], r[1]) for r in rows]), with_quant=_stats(with_q), without_quant=_stats(wo_q),
                            quant_alone=_stats(q), corr_with_quant=dict(with_=_corr(with_q, q), without=_corr(wo_q, q)),
                            curve=[[round(r[0]), round(r[2], 3), round(r[3], 3)] for r in rows[::step]] + ([[round(rows[-1][0]), round(rows[-1][2], 3), round(rows[-1][3], 3)]] if (len(rows) - 1) % step else []))
        score_ = sum(v["rebuild_max_err_pct"] for v in res.values()) if res else 1e9
        if best is None or score_ < best[0]: best = (score_, res, local_naive)
    _, res, ln = best
    out = dict(at=time.time(), exclude=list(exclude), times_local=ln, wallets=res,
               rule=__doc__.split("A wallet's")[1].split("Only rows")[0].strip(),
               note="연구 전용: 지갑 구성은 바꾸지 않음. 같은 시각만 비교. 지갑 구성 변경은 운영자 결정")
    os.makedirs(f"{sw}/state/lab", exist_ok=True)
    p = f"{sw}/state/lab/wallet_replay.json"; tmp = p + ".tmp"; json.dump(out, open(tmp, "w"), ensure_ascii=False); os.replace(tmp, p)
    try:
        from lab import chronicle as CH
        CH.append(sw, "study", "wallet_without_quant", {k: {f: v[f] for f in ("with_quant", "without_quant", "quant_alone", "corr_with_quant", "rebuild_max_err_pct", "rows")} for k, v in res.items()})
    except Exception: pass   # noqa: BLE001
    return out


if __name__ == "__main__":
    import sys
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
    r = replay()
    print("times_local", r["times_local"])
    for k, v in r["wallets"].items():
        print(k, v["label"], "rows", v["rows"], "rebuild err", v["rebuild_max_err_pct"], "excluded", v["excluded"])
        for f in ("recorded", "with_quant", "without_quant", "quant_alone"): print("  ", f, v[f])
        print("   corr with quant", v["corr_with_quant"])
