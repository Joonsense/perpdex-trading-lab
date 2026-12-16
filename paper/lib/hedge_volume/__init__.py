"""hedge_volume: PAPER hedge volume book. Opens equal and opposite perp legs on a points venue (Extended) and a cheap hedge
venue (Lighter), holds for a set time on the side where the funding gap pays, closes, and rotates. Goal: points-venue volume
at a known cost per $10K, plus funding. PAPER ONLY: core.LIVE is hardcoded False; no order, signing or key code."""
