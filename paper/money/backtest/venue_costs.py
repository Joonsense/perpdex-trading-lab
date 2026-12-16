"""Per-venue taker cost per side (bps) for paper trades. PAPER ONLY: reads the local swan API, never an exchange.

Source (127.0.0.1:8019, the swan site this machine already runs):
  /api/venues/fees           -> taker fee per venue (Lighter = Standard account, 0 bp, 300 ms taker delay)
                                + spread_basis.common: latest best bid/ask spread per coin per venue (hourly collection)
  /api/venues/cost?asset=X   -> size-aware slippage from mid at $10K (BTC, ETH, SOL, HYPE only)
Cost per side = taker fee + (slippage from mid at $10K if known, else spread / 2).
The venue list comes from the API, so a venue added to swan's venues.config.json shows up here with no code change.
If the API is down, the last snapshot in state/venue_costs.json is used; if there is none, Hyperliquid base-tier defaults.
Not modelled: funding paid while holding, cross-venue price basis (all trades are priced on Hyperliquid candles), Lighter's 300 ms delay.
"""
import json, os, time, urllib.request
BASE = os.environ.get("SWAN_SITE_API", "http://127.0.0.1:8019")
ST = os.path.join(os.path.dirname(os.path.abspath(__file__)), "state")
CACHE = f"{ST}/venue_costs.json"
COST_ASSETS = ("BTC", "ETH", "SOL", "HYPE")       # assets /api/venues/cost accepts
DISPLAY_ONLY = {"variational"}                    # no public order API (swan venues notes)
FALLBACK = {"hyperliquid": {"taker_bps": 4.5, "coins": {}, "est_default": 2.0}}   # matches the old SLIP/FEE_BPS model

def _get(path, timeout=15):
    with urllib.request.urlopen(BASE + path, timeout=timeout) as r:
        return json.loads(r.read())

def fetch():
    fees = _get("/api/venues/fees")
    venues = [v["id"] for v in fees.get("venues", [])] or [k for k in ("hyperliquid", "lighter", "extended", "pacifica", "bybit", "variational") if k in fees]
    out = {"fetched_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "source": BASE, "venues": {}}
    common = {c["canonical"]: c.get("venues", {}) for c in fees.get("spread_basis", {}).get("common", [])}
    for v in venues:
        f = fees.get(v, {})
        taker = f["accounts"]["standard"]["taker_bps"] if v == "lighter" and "accounts" in f else f.get("taker_bps")
        if taker is None: continue
        avg_spread = (f.get("spread") or {}).get("bps_vw")
        out["venues"][v] = {"taker_bps": float(taker), "avg_spread_bps": avg_spread, "display_only": v in DISPLAY_ONLY,
                            "coins": {c: {"spread_bps": s.get(v)} for c, s in common.items() if s.get(v) is not None}}
    for a in COST_ASSETS:
        try:
            d = _get(f"/api/venues/cost?asset={a}")
        except Exception:
            continue
        for row in d.get("venues", []):
            v = row.get("id"); s = (row.get("slip") or {}).get("10000") or {}
            if v not in out["venues"] or not s: continue
            b, sl = (s.get("buy") or {}).get("bps"), (s.get("sell") or {}).get("bps")
            if b is None or sl is None: continue
            out["venues"][v]["coins"].setdefault(a, {})["slip10k_bps"] = (float(b) + float(sl)) / 2
    return out

def snapshot():
    """Fresh snapshot (and cache it); on failure the cached one; else Hyperliquid defaults. Adds 'origin'."""
    try:
        s = fetch()
        if s["venues"]:
            os.makedirs(ST, exist_ok=True); json.dump(s, open(CACHE, "w"), indent=1); s["origin"] = "live"; return s
    except Exception as e:
        err = str(e)
    else:
        err = "empty venue list"
    if os.path.exists(CACHE):
        s = json.load(open(CACHE)); s["origin"] = f"cache ({err})"; return s
    return {"fetched_at": None, "origin": f"default ({err})", "venues": FALLBACK}

def side_cost(snap, venue, coin):
    """(bps per side, basis) where basis is 'slip10k', 'spread' or 'est'."""
    v = snap["venues"][venue]; c = v.get("coins", {}).get(coin, {})
    if c.get("slip10k_bps") is not None: return v["taker_bps"] + c["slip10k_bps"], "slip10k"
    if c.get("spread_bps") is not None: return v["taker_bps"] + c["spread_bps"] / 2, "spread"
    avg = v.get("avg_spread_bps")
    return v["taker_bps"] + (avg / 2 if avg is not None else v.get("est_default", 2.0)), "est"

def all_side_costs(snap, coin):
    return {v: side_cost(snap, v, coin) for v in snap["venues"]}

if __name__ == "__main__":
    s = snapshot(); print("origin", s["origin"], "fetched", s["fetched_at"])
    for coin in ("BTC", "ETH", "SOL", "XRP", "DOGE", "SUI"):
        print(coin, " ".join(f"{v}:{c:.2f}({b})" for v, (c, b) in all_side_costs(s, coin).items()))
