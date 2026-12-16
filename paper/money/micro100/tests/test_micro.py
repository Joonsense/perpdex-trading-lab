import os, sys
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import sources as S, run as RN
def rec(v, s, apr, px=1.0, key=None, iv=1): return dict(symbol=s, venue=v, hourly=apr / 100 / 8760, interval_h=iv, mark=px, oi_usd=5e6, vol_usd=5e6, book_key=key or s)
def test_min_notional_from_contract_size():
    assert S.min_notional(rec("okx", "BTC", 0, px=80000, key=("BTC-USDT-SWAP", 0.01))) == 800.0
    assert S.min_notional(rec("hyperliquid", "BTC", 0)) == 10
def test_funding_rule_counts_all_costs_and_blocks_min_notional():
    rows = S.funding([rec("hyperliquid", "X", 0, px=10), rec("okx", "X", 100, px=10, key=("X-USDT-SWAP", 50))])
    r = rows[0]; assert not r["ok"] and "min order" in r["blocker"]
    assert r["cost_usd"] >= r["transfer_usd"] > 0 and abs(r["exp_net_usd"] - (r["net_usd_day"] / 24 * r["hold_h"] - r["cost_usd"])) < 1e-3
    tiny = S.funding([rec("hyperliquid", "Y", 0), rec("lighter", "Y", 5)])[0]; assert tiny["exp_net_usd"] < 0   # 5% APR on $100 can't beat $1+ withdraw
def test_hold_covers_settlement_interval():
    r = S.funding([rec("hyperliquid", "Z", 0), rec("bybit", "Z", 500, iv=8)])[0]; assert r["hold_h"] >= 8
def test_sizing_grows_absolute_but_fraction_falls():
    a, b = RN.deploy_size(100), RN.deploy_size(200); assert b > a and b / 200 < a / 100 and RN.deploy_size(80) == 80
def test_opp_value_per_dollar_day():
    assert abs(RN.opp_value(dict(exp_net_usd=1.4, hold_h=168, capital=100)) - 0.002) < 1e-9
