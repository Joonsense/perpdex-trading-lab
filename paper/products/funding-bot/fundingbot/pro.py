"""Pro / API tier interface STUB. No payments, no user accounts, no DMs are implemented.

Planned tiers (see landing page):
  Free  : top 5, hourly, 1h delayed, public channel
  Pro   : $19/mo (founding 50: $15/mo locked) - real-time, all symbols, custom thresholds
  API   : $49/mo - JSON feed of every ranked row
The pure functions below (filtering/formatting) work today so the product can be demoed;
Entitlements is the seam where a payment provider (Whop / Stripe / USDC invoice) plugs in later.
"""
from __future__ import annotations
from dataclasses import dataclass, field, asdict
from typing import Optional, Protocol
from .format import row_block, FOOTER


@dataclass
class AlertRule:
    min_net_apr: float = 20.0
    max_breakeven_h: Optional[float] = 48.0
    min_oi_usd: float = 1_000_000
    symbols: Optional[list] = None          # None = all symbols
    venues: Optional[list] = None           # restrict both legs to these venues
    notional_usd: float = 10_000            # reference size for slippage
    hourly_settlement_only: bool = False    # only 1h-settlement legs


class Entitlements(Protocol):
    def tier(self, user_id: str) -> str: ...   # "free" | "pro" | "api"


class NoPayments:
    """Placeholder: every user is free until a payment backend is chosen."""
    def tier(self, user_id: str) -> str:
        return "free"


class SubscriberStore(Protocol):
    def rules(self, user_id: str) -> list[AlertRule]: ...
    def active_pro_users(self) -> list[str]: ...


def match(rows, rule: AlertRule):
    out = []
    for r in rows:
        if r["net_apr"] < rule.min_net_apr or r["min_oi_usd"] < rule.min_oi_usd:
            continue
        if rule.max_breakeven_h is not None and (r["breakeven_h"] is None or r["breakeven_h"] > rule.max_breakeven_h):
            continue
        if rule.symbols and r["symbol"] not in {s.upper() for s in rule.symbols}:
            continue
        if rule.venues and not {r["long_venue"], r["short_venue"]} <= set(rule.venues):
            continue
        if rule.hourly_settlement_only and (r["long_interval_h"] != 1 or r["short_interval_h"] != 1):
            continue
        out.append(r)
    return out


def pro_alert(rows, rule: AlertRule, limit=10):
    hits = match(rows, rule)[:limit]
    head = f"<b>PRO PREVIEW · real-time · {len(hits)} match(es)</b>\nRule: net ≥ {rule.min_net_apr:g}% APR"
    if rule.max_breakeven_h:
        head += f", breakeven ≤ {rule.max_breakeven_h:g}h"
    if rule.hourly_settlement_only:
        head += ", 1h-settlement legs only"
    body = "\n\n".join(row_block(i + 1, r) for i, r in enumerate(hits)) or "No matches right now."
    return f"{head}\n\n{body}\n\n<i>{FOOTER}</i>"


def api_payload(rows, taken_at):
    """Shape of the planned $49/mo JSON API (read-only)."""
    return dict(schema="swan.funding.v1", taken_at=taken_at, count=len(rows), rows=rows, disclaimer=FOOTER)


def deliver_pro(*_a, **_k):
    raise NotImplementedError("Pro delivery requires a payment + subscriber backend (not chosen yet).")


__all__ = ["AlertRule", "NoPayments", "match", "pro_alert", "api_payload", "deliver_pro", "asdict", "field"]
