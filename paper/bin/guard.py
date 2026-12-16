#!/usr/bin/env python3
"""PAPER kill-switch. exit 0 = OK to run, exit 3 = paused. Never places orders."""
import os, sys, json, csv, datetime as dt
SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))); M = f"{SW}/money"
CFG = json.load(open(f"{SW}/config/killswitch.json")); FLAG = f"{SW}/state/PAUSED"
def series_compound():
    p = f"{M}/compound/state/equity_log.csv"
    if not os.path.exists(p): return []
    return [(r["time"], float(r["equity"])) for r in csv.DictReader(open(p))]
def check(ser, dl, mdd, name):
    if not ser: return None
    eq = [e for _, e in ser]; now = eq[-1]; peak = max(eq)
    t_now = dt.datetime.fromisoformat(ser[-1][0]); day = [e for t, e in ser if dt.datetime.fromisoformat(t) >= t_now - dt.timedelta(hours=24)]
    d_loss = (now / max(day) - 1) * 100; dd = (now / peak - 1) * 100
    if d_loss <= -dl: return f"{name}: 24h loss {d_loss:.2f}% <= -{dl}%"
    if dd <= -mdd: return f"{name}: drawdown {dd:.2f}% <= -{mdd}%"
    return None
def evidence_series():
    p = f"{SW}/state/evidence_equity.csv"; b = f"{M}/build/perp-router/journal/book.json"
    if os.path.exists(b):
        e = float(json.load(open(b)).get("equity", 10000.0)); t = dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds")
        new = not os.path.exists(p)
        with open(p, "a") as f:
            if new: f.write("time,equity\n")
            f.write(f"{t},{e}\n")
    if not os.path.exists(p): return []
    return [(r["time"], float(r["equity"])) for r in csv.DictReader(open(p))]
if __name__ == "__main__":
    if os.path.exists(FLAG): print("PAUSED:", open(FLAG).read().strip()); sys.exit(3)
    which = sys.argv[1] if len(sys.argv) > 1 else "all"
    reasons = [check(series_compound(), CFG["daily_loss_limit_pct"], CFG["max_drawdown_pct"], "compound")]
    if which == "evidence": reasons.append(check(evidence_series(), CFG["evidence_daily_loss_limit_pct"], CFG["evidence_max_drawdown_pct"], "evidence"))
    reasons = [r for r in reasons if r]
    if reasons:
        open(FLAG, "w").write(dt.datetime.now().isoformat(timespec="seconds") + " " + "; ".join(reasons) + "\n"); print("KILL-SWITCH TRIPPED:", reasons); sys.exit(3)
    sys.exit(0)
