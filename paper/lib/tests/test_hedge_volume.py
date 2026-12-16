"""hedge_volume: PAPER guard, sizing/min order, funding signs, direction choice, hold, cost cap, maker fee, kill-switches."""
import os, re, sys
import pytest
HERE = os.path.dirname(os.path.abspath(__file__)); SW = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, os.path.join(SW, "lib"))
from hedge_volume import core as C   # noqa: E402

CFG = dict(capital_usd=100.0, points_venue="extended", hedge_venue="lighter", leg_leverage=3.0, hold_hours=4,
           daily_cost_cap_usd=0.30, max_drawdown_pct=5.0, daily_loss_limit_pct=2.0, min_same_side_pct=85,
           rebalance_trigger_pct=40, rebalance_cost_usd=0.5, maint_margin_frac=0.03, liq_penalty_frac=0.01)
SPEC = {"extended": {"BTC": dict(min_base=0.0001, min_quote=0.0, step=1e-5), "ETH": dict(min_base=0.01, min_quote=0.0, step=1e-3)},
        "lighter": {"BTC": dict(min_base=0.00007, min_quote=10.0, step=1e-5), "ETH": dict(min_base=0.002, min_quote=10.0, step=1e-4)}}
FEES = {"extended": 0.00025, "lighter": 0.0}
PX = {"BTC": 100_000.0, "ETH": 2_500.0}


def q_flat(slip=0.0):
    return lambda v, coin, side, qty: (PX[coin] * (1 + side * slip), PX[coin])


def eng(cfg=None, quote=None):
    return C.Engine(dict(CFG, **(cfg or {})), SPEC, FEES, quote or q_flat())


def st(coins=("BTC",), avg=1e-5, same=0.95, cf=0.0005):
    return {c: dict(avg=avg, same=same, cost_frac=cf) for c in coins}


def run_hour(e, h, rates, stats, day="2026-10-01"):
    e.settle_funding(rates); e.mark({v: dict(PX) for v in ("extended", "lighter")}, day); e.step(h, stats)


def test_live_hardcoded_false_and_no_order_code():
    assert C.LIVE is False
    assert re.search(r"^LIVE = False\b", open(os.path.join(SW, "lib", "hedge_volume", "core.py")).read(), re.M)
    banned = ["/user/order", "sendTx", "create_order", "private_key", "stark_private", "api_key", "X-Api-Key", "eth_account", "keychain"]
    for f in (os.path.join(SW, "lib", "hedge_volume", "core.py"), os.path.join(SW, "bin", "hedge_volume.py")):
        s = open(f).read()
        for w in banned: assert w not in s, (w, f)


def test_round_qty_uses_coarser_step_and_minimums():
    q, ok = C.round_qty(150.0, 2500.0, [1e-3, 1e-4], [SPEC["extended"]["ETH"], SPEC["lighter"]["ETH"]])
    assert q == pytest.approx(0.06) and ok
    q, ok = C.round_qty(20.0, 2500.0, [1e-3, 1e-4], [SPEC["extended"]["ETH"], SPEC["lighter"]["ETH"]])
    assert not ok                                                    # 0.008 ETH < 0.01 Extended minimum


def test_open_equal_and_opposite_legs_at_3x_half_capital():
    e = eng(); run_hour(e, "h0", {"extended": {"BTC": 0.0, "ETH": 0.0}, "lighter": {"BTC": 0.0, "ETH": 0.0}}, st(("BTC", "ETH")))
    p = e.b["pos"]; assert p and p["qty"] * PX[p["coin"]] == pytest.approx(150.0, rel=0.01)
    assert e.b["volume"]["extended"] == pytest.approx(e.b["volume"]["lighter"], rel=1e-9)


def test_direction_follows_the_funding_gap_and_funding_sign():
    rates = {"extended": {"BTC": 0.0001, "ETH": 0.0}, "lighter": {"BTC": -0.0001, "ETH": 0.0}}   # Extended longs pay, Lighter shorts pay
    e = eng(); run_hour(e, "h0", rates, st(avg=-0.0002))                     # trailing gap (lighter - extended) < 0
    assert e.b["pos"]["dir"] == -1                                   # short Extended, long Lighter: both legs receive
    f = e.settle_funding(rates)
    assert f == pytest.approx(2 * 0.0001 * e.b["pos"]["qty"] * PX["BTC"])


def test_hold_hours_then_rotate_and_volume_grows():
    e = eng(); r = {"extended": {"BTC": 0.0}, "lighter": {"BTC": 0.0}}
    run_hour(e, "h0", r, st()); v0 = e.b["volume"]["extended"]
    for i in range(1, 4): run_hour(e, f"h{i}", r, st())
    assert e.b["volume"]["extended"] == v0 and e.b["rotations"] == 1     # held 3h < 4h
    run_hour(e, "h4", r, st())
    assert e.b["rotations"] == 2 and e.b["volume"]["extended"] == pytest.approx(3 * v0, rel=0.01)   # close + reopen


def test_daily_cost_cap_holds_instead_of_rotating():
    e = eng(dict(hold_hours=1, daily_cost_cap_usd=0.10), quote=q_flat(0.0002)); r = {"extended": {"BTC": 0.0}, "lighter": {"BTC": 0.0}}
    for i in range(6): run_hour(e, f"h{i}", r, st(cf=0.0004))
    assert e.b["holds_cost_cap"] > 0 and e.b["day_cost"] <= 0.10 + 1e-9
    run_hour(e, "next", r, st(cf=0.0004), day="2026-10-02")      # new day: budget resets
    assert e.b["skipped"].get("daily_cost_cap", 0) >= 1 and e.b["last_reason"].startswith("open")


def test_extended_taker_fee_vs_maker_zero():
    e = eng(); run_hour(e, "h0", {"extended": {"BTC": 0.0}, "lighter": {"BTC": 0.0}}, st())
    assert e.b["fees"] == pytest.approx(0.00025 * e.b["volume"]["extended"])
    mk = lambda v, coin, side, qty: (PX[coin], PX[coin], 0.0, "maker") if v == "extended" and qty else (PX[coin], PX[coin])
    e2 = eng(quote=mk); run_hour(e2, "h0", {"extended": {"BTC": 0.0}, "lighter": {"BTC": 0.0}}, st())
    assert e2.b["fees"] == 0.0 and e2.b["fills"]["extended:maker"] == 1


def test_hedged_price_move_cancels():
    e = eng(); run_hour(e, "h0", {"extended": {"BTC": 0.0}, "lighter": {"BTC": 0.0}}, st())
    e.mark({v: dict(PX) for v in ("extended", "lighter")}, "2026-10-01"); eq0 = e.b["equity"]
    e.mark({v: {"BTC": 90_000.0} for v in ("extended", "lighter")}, "2026-10-01")
    assert e.b["equity"] == pytest.approx(eq0, abs=1e-9)


def test_drawdown_stop_closes_and_stops():
    e = eng(); r = {"extended": {"BTC": 0.0}, "lighter": {"BTC": 0.0}}
    run_hour(e, "h0", r, st()); e.b["cash"] -= 6.0
    run_hour(e, "h1", r, st())
    assert e.b["halted_dd"] and e.b["pos"] is None and e.b["skipped"]["halted_drawdown"] == 1
    run_hour(e, "h9", r, st()); assert e.b["pos"] is None


def test_global_pause_blocks_new_pairs():
    e = eng(); r = {"extended": {"BTC": 0.0}, "lighter": {"BTC": 0.0}}
    e.settle_funding(r); e.mark({v: dict(PX) for v in ("extended", "lighter")}, "2026-10-01"); e.step("h0", st(), paused_global=True)
    assert e.b["pos"] is None and e.b["skipped"] == {"paused_global": 1}



def test_pick_needs_persistence_and_prefers_the_best_gap():
    cfg = dict(CFG)
    assert C.pick({"A": dict(avg=5e-5, same=0.80, cost_frac=0.0)}, cfg) is None              # 80% < 85% same side
    b = C.pick({"A": dict(avg=2e-5, same=0.9, cost_frac=0.0), "B": dict(avg=-4e-5, same=0.95, cost_frac=0.0)}, cfg)
    assert b[1] == "B" and b[2] == -1


def test_rebalance_moves_margin_between_legs():
    e = eng(dict(leg_leverage=5)); run_hour(e, "h0", {"extended": {"BTC": 0.0}, "lighter": {"BTC": 0.0}}, st(avg=1e-5))
    long_v = "extended" if e.b["pos"]["dir"] > 0 else "lighter"
    up = {v: {"BTC": 88_000.0} for v in ("extended", "lighter")}                              # -12%: long leg loses ~$30 of $50
    e.mark(up, "2026-10-01", "h1")
    assert e.b["rebalances"] == 1 and abs(e.b["legs"]["extended"] + e.leg_unreal({v: 88_000.0 for v in up})["extended"]
                                          - e.b["legs"]["lighter"] - e.leg_unreal({v: 88_000.0 for v in up})["lighter"]) == pytest.approx(0.5)   # equal, minus the transfer cost on one leg
    assert e.b["cash"] == pytest.approx(100 - e.b["fees"] - 0.5, abs=1e-6)


def test_liquidation_inside_the_hour_at_10x():
    e = eng(dict(leg_leverage=10)); run_hour(e, "h0", {"extended": {"BTC": 0.0}, "lighter": {"BTC": 0.0}}, st(avg=1e-5))
    n = e.b["pos"]["qty"] * PX["BTC"]
    e.mark({v: dict(PX) for v in ("extended", "lighter")}, "2026-10-01", "h1", hi_lo={v: (108_500.0, 91_500.0) for v in ("extended", "lighter")})
    assert e.b["liquidations"] == 1 and e.b["pos"] is None
    liq_leg = e.log[-1]["leg"]; worst = e.log[-1]["px"]
    assert liq_leg in ("extended", "lighter")
    assert e.b["liq_cost"] == pytest.approx(0.01 * n / PX["BTC"] * worst)     # penalty on position value at the worst price


def test_per_coin_onchain_margin_overrides_config():
    """mmf / liq_fee from lib/onchain/specs.py beat the config estimate: a 1% maintenance leg survives a move that 3% liquidates."""
    import copy
    hi_lo = {v: (108_000.0, 92_000.0) for v in ("extended", "lighter")}
    def go(extra):
        e = eng(dict(leg_leverage=10)); e.specs = copy.deepcopy(SPEC)
        for v in e.specs: e.specs[v]["BTC"].update(extra)
        run_hour(e, "h0", {"extended": {"BTC": 0.0}, "lighter": {"BTC": 0.0}}, st(avg=1e-5))
        e.mark({v: dict(PX) for v in ("extended", "lighter")}, "2026-10-01", "h1", hi_lo=hi_lo)
        return e.b["liquidations"]
    assert go({}) == 1                                   # config 3%: an 8% adverse move at 10x leaves $10 < 3% x $460
    assert go(dict(mmf=0.005, liq_fee=0.005)) == 0        # venue 0.5%: $10 > 0.5% x $460, no liquidation


def test_shared_maker_fill_is_not_reused_after_60s(monkeypatch):
    import importlib.util
    spec = importlib.util.spec_from_file_location("hvbin", os.path.join(SW, "bin", "hedge_volume.py")); hv = importlib.util.module_from_spec(spec); spec.loader.exec_module(hv)
    calls = []
    monkeypatch.setattr(hv, "maker_fill", lambda sp, coin, side, qty, w: calls.append(1) or (100.0 + len(calls), 100.0, 0.0, "maker"))
    now = [1000.0]; monkeypatch.setattr(hv.time, "time", lambda: now[0])
    q = hv.make_quote({"extended": {"X": dict(key="X-USD")}}, maker_wait_min=10)
    a = q("extended", "X", 1, 1.0); b = q("extended", "X", 1, 0.5)
    assert a == b and len(calls) == 1                       # same moment: shared
    now[0] += 600; c = q("extended", "X", 1, 0.5)
    assert len(calls) == 2 and c[0] != a[0]                 # 10 minutes later: a new simulation


def test_venue_leverage_limits_exclude_coin():
    """x5 legs on a coin whose venue allows 5x with 12% maintenance (Lighter LIT, 2026-10-21) are not opened; x3 is."""
    import copy
    spec = copy.deepcopy(SPEC)
    spec["lighter"]["ETH"].update(max_lev=5.0, mmf=0.12); spec["extended"]["ETH"].update(max_lev=25.0, mmf=0.02)
    st2 = {"ETH": dict(avg=5e-5, same=0.95, cost_frac=0.0005), "BTC": dict(avg=1e-5, same=0.95, cost_frac=0.0005)}
    e5 = C.Engine(dict(CFG, leg_leverage=5), spec, FEES, q_flat())
    e5.settle_funding({}); e5.mark({v: dict(PX) for v in ("extended", "lighter")}, "2026-10-01"); e5.step("h0", st2)
    assert e5.b["pos"]["coin"] == "BTC" and e5.b["skipped"]["venue_leverage_limit"] == 1     # best gap ETH blocked, BTC taken
    e3 = C.Engine(dict(CFG, leg_leverage=3), spec, FEES, q_flat())
    e3.settle_funding({}); e3.mark({v: dict(PX) for v in ("extended", "lighter")}, "2026-10-01"); e3.step("h0", st2)
    assert e3.b["pos"]["coin"] == "ETH"
