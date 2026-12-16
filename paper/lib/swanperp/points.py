"""DEX points programs (research, checked 2026-10-20). BONUS ONLY: never added to net profit.
We cannot compute points for weekly-pool programs (share depends on everyone else), so we log activity units per venue:
volume_usd (both open+close fills) and oi_usd_h (notional x hours held). points_est only where a public per-unit rule exists (none today)."""
PROGRAMS = {
 "extended":    dict(live=True,  rule="weekly pool up to 600k pts; trading, liquidity, referrals; formula private", ends="not announced", src="swan.com/venues/points (checked 10-12)"),
 "variational": dict(live=True,  rule="weekly pts (Fri 00:00 UTC), 'variety of activity metrics'; 30d-volume tier +0-5%; referral 1/10", ends="by end Q4 2026", src="swan.com/venues/points; 32% supply to points holders"),
 "pacifica":    dict(live=True,  rule="10M pts/week (Thu), real trading via app/API, formula 'opaque by design'", ends="not announced", src="swan.com/venues/points"),
 "paradex":     dict(live=True,  rule="Season 3: 4M XP/week (Wed); volume, limit orders/maker, OI, consistency; new mechanic TBD", ends="TBD", src="github tradeparadex/paradex-docs xp.mdx; perpfinder"),
 "lighter":     dict(live=False, rule="main exchange S2 ended 2025-12-26, S3 not announced (Robinhood Chain program separate, not this venue)", ends="-", src="swan.com/venues/points"),
 "hyperliquid": dict(live=False, rule="no program since Nov 2024", ends="-", src="swan.com/venues/points"),
 "dydx":        dict(live=False, rule="no points; periodic Surge fee-rebate/reward campaigns (status unverified)", ends="-", src="dydx.xyz/rewards"),
 "aster":       dict(live=False, rule="Stardust paused 2026-08-30; Stage 6 claim Nov 4 (prior users); fixed-pool campaigns only", ends="-", src="cipher-intelligence.io (checked 10-14)"),
 "grvt":        dict(live=False, rule="Season 2 ended 2026-06-30, TGE 2026-07-30", ends="ended", src="help.grvt.io; theblock 2026-03-12"),
 "apex":        dict(live=False, rule="ApeX Social Points (mystery boxes), not a trading airdrop program", ends="-", src="omni.apex.exchange/points"),
 "edgex":       dict(live=True,  rule="Airdrop Season 2 since 2026-03-25: trading, positions, liquidity; formula private (venue not in engine: API fails)", ends="not announced", src="swan.com/rewards/p/edgex"),
}
VALUATIONS = {"paradex": "S1+S2: 250M DIME for ~336M XP at $0.04 (2026-03-05) = ~$0.03/XP (ESTIMATE, past seasons; S3 conversion not promised)"}
def live(v): return PROGRAMS.get(v, {}).get("live", False)
def add(store, venue, vol=0.0, oih=0.0):
    """store: dict venue -> {volume_usd, oi_usd_h}; only venues with live programs are logged."""
    if not live(venue): return
    s = store.setdefault(venue, dict(volume_usd=0.0, oi_usd_h=0.0)); s["volume_usd"] = round(s["volume_usd"] + vol, 2); s["oi_usd_h"] = round(s["oi_usd_h"] + oih, 2)
