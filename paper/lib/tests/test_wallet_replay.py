"""Wallet counterfactual (lib/lab/wallet_replay.py): rebuild = recorded mean, exclusion averages the rest. Temp tree."""
import csv, json, os, sys
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, os.path.join(HERE, ".."))
from lab import wallet_replay as R  # noqa: E402


def _tree(tmp):
    sw = str(tmp)
    for d in ("config", "state/zoo", "state/quant", "state/micro_scalp", "state/hedge_volume", "docs/research"): os.makedirs(f"{sw}/{d}", exist_ok=True)
    json.dump(dict(wallets=[dict(id="B", label="B", zoo_tiers=["A"], zoo_leverage=2.0, engines=["quant:q"])]), open(f"{sw}/config/wallets.json", "w"))
    json.dump(dict(strategies={"s1": dict(tier="A")}), open(f"{sw}/state/zoo/backtest.json", "w"))
    z = csv.writer(open(f"{sw}/state/zoo/equity.csv", "w")); z.writerow(["time", "strategy", "eq_lighter", "eq_hl", "open"])
    q = csv.writer(open(f"{sw}/state/quant/equity.csv", "w")); q.writerow(["bar5", "book", "equity", "cash", "open"])
    w = csv.writer(open(f"{sw}/state/zoo/wallets.csv", "w")); w.writerow(["time", "wallet", "live_ret_pct"])
    for h in range(30):
        s1 = 0.001 * (h % 5); qq = 100 + h * 0.2
        z.writerow([f"2026-10-21T{h % 24:02d}:00" if h < 24 else f"2026-10-22T{h - 24:02d}:00", "s1", 1 + s1, 1, 0])
        t = f"2026-10-21 {h % 24:02d}:00:00+00:00" if h < 24 else f"2026-10-22 {h - 24:02d}:00:00+00:00"
        q.writerow([t, "q", qq, qq, 0])
        w.writerow([t[:16].replace(" ", "T"), "B", round((2 * s1 * 100 + (qq - 100)) / 2, 4)])
    return sw


def test_rebuild_matches_and_exclusion(tmp_path):
    sw = _tree(tmp_path)
    for f in ("z", "q", "w"): pass
    r = R.replay(sw, exclude=("quant:q",), wallets=("B",))
    b = r["wallets"]["B"]
    assert b["rows"] == 30 and b["rebuild_max_err_pct"] < 1e-3 and b["excluded"] == ["quant:q"]
    assert b["without_quant"]["ret_pct"] == round(2 * 0.001 * (29 % 5) * 100, 3)          # only s1 x leverage 2
    assert b["quant_alone"]["ret_pct"] == round(29 * 0.2, 3)
    assert os.path.exists(f"{sw}/state/lab/wallet_replay.json")
