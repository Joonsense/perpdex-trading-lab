"""Audit 2026-11-01 F02 F03 F07: shadow targets must match the model the strategy was evaluated with."""
import importlib.util, os
_p = os.path.join(os.path.dirname(__file__), "..", "..", "bin", "shadow.py")
_s = importlib.util.spec_from_file_location("shadow_bin", _p); S = importlib.util.module_from_spec(_s); _s.loader.exec_module(S)


def test_pair_legs_are_half_the_slice():
    zs = {"strategies": {"pairs_eth_btc_z_score": {"pos": {"PAIR": 1}}}}
    t = S.member_targets("pairs_eth_btc_z_score", "zoo", "lighter", 100, 1, zs, {})
    assert t == {("lighter", "ETH"): ("usd", 50.0), ("lighter", "BTC"): ("usd", -50.0)}


def test_carry_has_no_naked_perp_leg():
    zs = {"strategies": {"funding_carry_delta_neutral": {"pos": {"BTC": -1}}}}
    assert S.member_targets("funding_carry_delta_neutral", "zoo", "lighter", 100, 1, zs, {}) == {}


def test_members_drop_engines_removed_by_a_change():
    w = {"zoo_tiers": ["A"], "engines": ["quant:lighter_quant", "micro_scalp:lighter_fixed2"],
         "changes": [{"at": "2026-10-29", "removed": ["quant:lighter_quant"]}]}
    bt = {"orb": {"tier": "A"}, "macd": {"tier": "X"}}
    assert S.members("B", w, bt, {}) == [("orb", "zoo"), ("micro_scalp:lighter_fixed2", "engine")]
