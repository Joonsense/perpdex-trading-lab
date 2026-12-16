import os, sys
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))
from perpdata import find_arbitrage, annualize

def r(v, s, h, oi=5e6, px=1.0): return dict(symbol=s, venue=v, fundingRateHourly=h, markPrice=px, openInterestUsd=oi)

def test_annualize(): assert round(annualize(0.0000125), 3) == 10.95

def test_net_apr_matches_known_row():
    # GRAM row from 2026-10-16 briefing: spread 72.277, HL+Lighter fees 0.09% -> net 67.584, BE 10.9h
    a = find_arbitrage([r("hyperliquid", "GRAM", -72.277 / 876000 / 2), r("lighter", "GRAM", 72.277 / 876000 / 2)])[0]
    assert a["longVenue"] == "hyperliquid" and a["roundTripFeesPct"] == 0.09
    assert abs(a["netAprPctAfterFees"] - 67.584) < 0.01 and a["breakevenHours"] == 10.9
    assert "both legs earn funding" in a["flags"]

def test_oi_filter_and_single_venue():
    assert find_arbitrage([r("hyperliquid", "X", 0.0001), r("lighter", "X", 0, oi=10)]) == []

def test_price_gap_flag():
    a = find_arbitrage([r("dydx", "Y", 0, px=1), r("orderly", "Y", 1e-4, px=1.5)])[0]
    assert any("price gap" in f for f in a["flags"])
