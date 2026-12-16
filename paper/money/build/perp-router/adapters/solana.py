"""Solana Perps hackathon adapter: restricts routing to Solana-native venues once integrated.
TODO (after hackathon starts): Drift / Jupiter Perps / Pacifica (already live in perpdata) via OrbitFlare RPC."""
from engine.core import route, snapshot
SOLANA_VENUES = {"pacifica"}  # + drift, jupiter once added
def route_solana(symbol, side, notional, days):
    recs = [r for r in snapshot()[0] if r["venue"] in SOLANA_VENUES or r["venue"] == "hyperliquid"]
    return route(symbol, side, notional, days, recs=recs)
