from engine.core import route, venue_costs, risk_score
R = [dict(symbol="ETH", venue="hyperliquid", fundingRateHourly=0.0000125, fundingAprPct=10.95, openInterestUsd=1e9, markPrice=2400),
     dict(symbol="ETH", venue="lighter", fundingRateHourly=-0.00002, fundingAprPct=-17.5, openInterestUsd=7e7, markPrice=2400),
     dict(symbol="ETH", venue="dydx", fundingRateHourly=0.0, fundingAprPct=0, openInterestUsd=5e6, markPrice=2400)]
def test_best_long_is_negative_funding(): assert route("ETH", "long", 10000, 7, recs=R)["best"]["venue"] == "lighter"
def test_best_short_is_positive_funding(): assert route("eth", "short", 10000, 7, recs=R)["best"]["venue"] == "hyperliquid"
def test_saving_vs_hl_positive(): assert route("ETH", "long", 10000, 7, recs=R)["savingVsHyperliquidUsd"] > 0
def test_costs_math():
    c = {x["venue"]: x for x in venue_costs(R, "ETH", "long", 10000, 7)}
    assert c["hyperliquid"]["fundingUsd"] == 21.0 and c["hyperliquid"]["feesUsd"] == 9.0
def test_hedge_present(): assert route("ETH", "long", 10000, 7, recs=R)["hedge"]["shortVenue"] == "hyperliquid"
def test_unknown_symbol(): assert "error" in route("NOPE", "long", 1, 1, recs=R)
def test_risk_bounds(): assert 0 <= risk_score(R[0], 1e6, 30) <= 100
