"""Per-strategy risk weights from the book's own closed trades, shrunk toward a prior.

  posterior mean R = (N0 x prior + sum of observed R) / (N0 + n)        R = trade pnl / risk at entry
  weight = clip(0.5 + 2.5 x posterior, 0.25, 1.5)
A strategy that keeps losing falls to 0.25 (probe size: it keeps trading small so it can earn its way back) instead of
being switched off; one that keeps winning grows to 1.5x. With few trades the prior dominates, so one lucky or unlucky
trade moves the weight little. PRIOR values are conservative guesses below the micro_scalp backtests (2026-10-20), not fits.
"""
from __future__ import annotations

N0 = 20
PRIOR = {"liq_fade": 0.2, "oi_squeeze": 0.1, "orb": 0.05}
LO, HI = 0.25, 1.5
WINDOW = 50


def posterior(rs: list[float], prior: float) -> float:
    rs = rs[-WINDOW:]
    return (N0 * prior + sum(rs)) / (N0 + len(rs))


def weight(rs: list[float], prior: float) -> float:
    return min(HI, max(LO, 0.5 + 2.5 * posterior(rs, prior)))


def scale_for(book_name: str):
    """risk_scale callable for core.Engine: allocator on `book_name`, 1.0 for every other book (the control)."""
    def f(b, strategy):
        if b["name"] != book_name: return 1.0
        return weight(b.get("strat_R", {}).get(strategy, []), PRIOR.get(strategy, 0.0))
    return f


def table(b) -> dict:
    return {s: dict(n=len(b.get("strat_R", {}).get(s, [])), post_R=round(posterior(b.get("strat_R", {}).get(s, []), p), 4),
                    weight=round(weight(b.get("strat_R", {}).get(s, []), p), 3)) for s, p in PRIOR.items()}
