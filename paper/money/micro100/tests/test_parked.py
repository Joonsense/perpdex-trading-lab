import os, sys
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import parked as PK, costs as K
def rec(v, s, apr, px=10.0): return dict(symbol=s, venue=v, hourly=apr / 100 / 8760, interval_h=1, mark=px, oi_usd=5e6, vol_usd=5e6, book_key=s)
class FH:
    def __init__(self, avg): self.avg = avg
    def get(self, r):
        import time; now = int(time.time() * 1000); v = (self.avg / 100 / 8760) if r["venue"] == "lighter" else 0.0
        return [(now - h * 3600_000, v) for h in range(48)], "api"
def test_setup_cost_once_not_per_trade():
    assert PK.setup_cost(["hyperliquid", "lighter"]) == round(2 * K.DEPOSIT_GAS + 1.0 + 0.0, 2)
    r = PK.funding([rec("hyperliquid", "X", 0), rec("lighter", "X", 30)], ["hyperliquid", "lighter"], FH(30))[0]
    assert r["cost_usd"] == r["fee_usd"] and abs(r["fee_usd"] - 2 * 100 * (0.00045 + 0.0)) < 1e-9   # no transfer in per-trade cost
def test_min_current_24h_rule():
    r = PK.funding([rec("hyperliquid", "X", 0), rec("lighter", "X", 300)], ["hyperliquid", "lighter"], FH(20))[0]
    assert abs(r["signal_apr"] - 20) < 1.5   # spike capped by 24h avg
def test_maker_cheaper():
    a = PK.funding([rec("hyperliquid", "X", 0), rec("lighter", "X", 30)], ["hyperliquid", "lighter"], FH(30))[0]
    b = PK.funding([rec("hyperliquid", "X", 0), rec("lighter", "X", 30)], ["hyperliquid", "lighter"], FH(30), maker=True)[0]
    assert b["fee_usd"] < a["fee_usd"]
def test_systematic_offset_excluded(monkeypatch):
    import sources as S
    fake = [dict(key=f"gap|{s}|variational|hyperliquid", lv="variational", sv="hyperliquid", exec_gap_pct=0.9, cost_usd=1.2, exp_net_usd=0.5, net_usd_day=0.5) for s in "ABC"]
    monkeypatch.setattr(S, "price_gaps", lambda recs, n=15: [dict(x) for x in fake])
    assert all(x["systematic_offset"] and x["exp_net_usd"] < 0 for x in PK.gaps([], ["variational", "hyperliquid"]))
