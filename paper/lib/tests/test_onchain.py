"""On-chain precision: tick / lot grids, order minimums, book walk, liquidation price, funding sign, and the micro_scalp
fill simulator using them (entry slippage charged, tick against us, basis, PnL attribution, cross-margin liquidation)."""
import copy, os, re, sys
import pandas as pd, pytest
HERE = os.path.dirname(os.path.abspath(__file__)); SW = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, os.path.join(SW, "lib"))
from onchain import fill as F   # noqa: E402
from micro_scalp import core as C   # noqa: E402

T0 = pd.Timestamp("2026-10-01 00:00", tz="UTC"); BAR = pd.Timedelta("15min")
BASE = dict(min_quote=10.0, min_base=0.00007, step=1e-5, key="BTC")


# ---------------- paper only ----------------
def test_paper_only():
    assert F.LIVE is False
    for f in os.listdir(os.path.join(SW, "lib", "onchain")):
        if not f.endswith(".py"): continue
        s = open(os.path.join(SW, "lib", "onchain", f)).read()
        if f in ("fill.py", "specs.py"): assert re.search(r"^LIVE = False\b", s, re.M)
        for w in ("hyperliquid.xyz/exchange", "sendTx", "create_order", "sign_", "private_key", "privateKey", "eth_account", "keychain", "API_SECRET"):
            assert w not in s, f"{w} in {f}"


# ---------------- grids ----------------
def test_hl_tick_rule():
    assert F.hl_tick(82_803.0, 5) == 1.0            # 5 sig figs would be 10, integers always allowed
    assert F.hl_tick(2_441.37, 4) == pytest.approx(0.1)
    assert F.hl_tick(0.21345, 0) == pytest.approx(1e-5)
    assert F.hl_tick(0.0001234, 0) == pytest.approx(1e-6)   # 6 - szDecimals decimals cap


def test_round_px_against_the_taker():
    sp = dict(tick=0.1)
    assert F.round_px(100.01, sp, 1) == pytest.approx(100.1)
    assert F.round_px(100.09, sp, -1) == pytest.approx(100.0)
    assert F.round_px(100.1, sp, 1) == pytest.approx(100.1)       # already on the grid: unchanged
    assert F.round_px(100.01, {}, 1) == 100.01                     # unknown tick: no rounding


def test_lot_and_minimums():
    assert F.round_qty(0.123456, dict(step=1e-3)) == pytest.approx(0.123)
    assert F.order_reject(0.00005, 80_000, BASE) == "below_min_base"
    assert F.order_reject(0.0001, 80_000, BASE) == "below_min_quote"
    assert F.order_reject(0.0002, 80_000, BASE) is None


def test_walk_and_book_metrics():
    asks = [(101.0, 1.0), (102.0, 1.0)]; bids = [(99.0, 1.0), (98.0, 1.0)]
    vwap, worst, used = F.walk_qty(asks, 1.5)
    assert vwap == pytest.approx((101 + 0.5 * 102) / 1.5) and worst == 102.0 and used == 2
    assert F.walk_qty(asks, 3.0) is None
    m = F.book_metrics(bids, asks, notionals=(100.0,), band_bp=150)
    assert m["spread_bp"] == pytest.approx(200.0) and m["slip_bp"]["100"] == pytest.approx(100.0)
    assert m["depth_bid_usd"] == pytest.approx(99.0)               # 98 is outside +-1.5% of mid 100


def test_liq_price_and_funding_sign():
    # long 1 @100 with $10 margin, mmf 1%: 10 + (P - 100) = 0.01 P  -> P = 90 / 0.99
    assert F.liq_price(100, 1, 1, 10, 0.01) == pytest.approx(90 / 0.99)
    assert F.liq_price(100, -1, 1, 10, 0.01) == pytest.approx(110 / 1.01)
    assert F.funding_usd(1, 2, 100, 0.0001) == pytest.approx(-0.02)   # + rate: long pays
    assert F.funding_usd(-1, 2, 100, 0.0001) == pytest.approx(0.02)


# ---------------- micro_scalp fill simulator ----------------
def _eng(slip=2.0, spec_extra=None, basis=None):
    spec = {v: {"BTC": dict(BASE, **(spec_extra or {}))} for v in ("lighter", "hyperliquid")}
    return C.Engine(spec, {"lighter": 0.0, "hyperliquid": 0.00045}, lambda v, c, s, n: slip, books=None, basis=basis)


def _enter(e, ts=T0, px=100_000.0, side=1, atr=0.005):
    e.execute([dict(coin="BTC", strategy="liq_fade", side=side, signal_bar=str(ts - BAR), atr_frac=atr)], {"BTC": px}, ts)


def test_round_trip_pays_entry_and_exit_slippage():
    """Flat price, 2bp slippage each way, Lighter fee 0: the round trip must cost ~4bp (the old formula refunded the entry slip)."""
    e = _eng(slip=2.0); _enter(e)
    b = e.books["lighter_kai"]; p = b["positions"][0]
    e._close(b, p, T0 + BAR, 100_000.0, "test", 2.0)
    t = e.trades[-1]
    assert t["net_bp"] == pytest.approx(-4.0, abs=0.01)
    assert t["attrib"]["slippage"] == pytest.approx(t["pnl"], rel=1e-6)


def test_tick_rounding_is_against_us_and_attributed():
    e = _eng(slip=0.3, spec_extra=dict(tick=10.0)); _enter(e)          # coarse $10 tick to make the effect visible
    b = e.books["lighter_kai"]; p = b["positions"][0]
    assert p["entry_px"] % 10 == pytest.approx(0) and p["entry_px"] >= 100_000 * (1 + 0.3e-4)
    e._close(b, p, T0 + BAR, 100_000.0, "test", 0.3)
    a = e.trades[-1]["attrib"]
    assert a["tick"] < 0
    assert sum(a.values()) == pytest.approx(e.trades[-1]["pnl"], abs=1e-9)


def test_basis_moves_fill_and_attribution_sums():
    k = iter([0.0005, 0.0002])           # Lighter 5bp over HL at entry, 2bp at exit
    e = _eng(slip=0.0, basis=lambda v, c: next(k) if v == "lighter" else 0.0)
    e.books = {n: b for n, b in e.books.items() if n == "lighter_kai"}
    _enter(e); b = e.books["lighter_kai"]; p = b["positions"][0]
    assert p["entry_px"] == pytest.approx(100_000 * 1.0005)
    e._close(b, p, T0 + BAR, 100_000.0, "test", 0.0)
    t = e.trades[-1]
    assert t["attrib"]["basis"] == pytest.approx(p["qty"] * 100_000 * (0.0002 - 0.0005))
    assert t["basis_in_bp"] == pytest.approx(5.0) and t["basis_out_bp"] == pytest.approx(2.0)
    assert sum(t["attrib"].values()) == pytest.approx(t["pnl"], abs=1e-9)


def test_absurd_basis_is_ignored():
    e = _eng(slip=0.0, basis=lambda v, c: 0.05)       # 500bp: a broken reading, not a market
    _enter(e)
    assert e.books["lighter_kai"]["positions"][0]["entry_px"] == pytest.approx(100_000.0)


def test_cross_margin_liquidation_on_chain():
    e = _eng(slip=0.0, spec_extra=dict(mmf=0.5, liq_fee=0.01))       # absurd 50% maintenance forces the event
    _enter(e); b = e.books["lighter_kai"]
    e.on_bar(T0 + BAR, {"BTC": dict(open=100_000, high=100_050, low=99_950, close=100_000)}, {})
    assert not b["positions"] and e.trades[-1]["exit_reason"] == "liquidation"
    assert e.trades[-1]["attrib"]["liq_fee"] < 0
    assert any("LIQUIDATED" in m for m in e.events)


def test_no_liquidation_with_real_maintenance():
    e = _eng(slip=0.0, spec_extra=dict(mmf=0.012, liq_fee=0.01)); _enter(e); b = e.books["lighter_kai"]
    e.on_bar(T0 + BAR, {"BTC": dict(open=100_000, high=100_050, low=99_950, close=100_000)}, {})
    assert b["positions"]


def test_funding_on_mark_value():
    e = _eng(slip=0.0); _enter(e); b = e.books["lighter_kai"]; p = b["positions"][0]
    e.on_bar(T0 + 3 * BAR, {"BTC": dict(open=100_400, high=100_410, low=100_390, close=100_400)}, {},
             funding={"lighter": {"BTC": 0.0001}})      # inside stop and take-profit: the position is still open at the hour
    assert p["funding"] == pytest.approx(-p["qty"] * 100_400 * 0.0001)
