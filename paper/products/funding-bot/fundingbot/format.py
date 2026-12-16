"""Telegram message formatting (HTML parse mode). Neutral, data-only wording."""
from __future__ import annotations
import html
from datetime import datetime, timezone
from .fees import LABEL

FOOTER = "Data only, not financial advice. Not available in South Korea."
MAX_LEN = 4096
WAITLIST_PLACEHOLDER = "{{WAITLIST_URL}}"


def _venue(v, iv):
    return f"{LABEL.get(v, v)} ({iv:g}h)"


def _pct(x):
    return f"{x:+.1f}%" if abs(x) < 1000 else f"{x:+,.0f}%"


def row_block(i, r):
    e = html.escape
    lines = [
        f"<b>{i}. {e(r['symbol'])}</b>",
        f"Long {e(_venue(r['long_venue'], r['long_interval_h']))} · Short {e(_venue(r['short_venue'], r['short_interval_h']))}",
        f"Gross {_pct(r['gross_apr'])} APR · Net {_pct(r['net_apr'])} APR",
        f"Breakeven {r['breakeven_h']:.1f}h · Cost {r['cost_rt_pct']:.3f}% (fees {r['fees_rt_pct']:.3f}% + slippage {r['slippage_rt_pct']:.3f}%)",
    ]
    if r.get("flags"):
        lines.append("<i>" + e("; ".join(r["flags"])) + "</i>")
    return "\n".join(lines)


def free_message(rows, taken_at, waitlist_url=None, n=5, delayed_min=60):
    rows = rows[:n]
    ts = datetime.fromtimestamp(taken_at, timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    ref = rows[0] if rows else {"notional_usd": 10_000, "hold_hours": 168}
    head = [
        f"<b>Funding spreads · top {len(rows)}</b>",
        f"Snapshot {ts} " + (f"(free tier, delayed {delayed_min} min)" if delayed_min else "(live sample, not delayed)"),
        f"7 venues · ${ref['notional_usd']:,.0f} per leg · net assumes {ref['hold_hours'] // 24}-day hold",
        "",
    ]
    body = "\n\n".join(row_block(i + 1, r) for i, r in enumerate(rows)) if rows else "No pair passed the filters in this snapshot."
    url = html.escape(waitlist_url or WAITLIST_PLACEHOLDER)
    tail = [
        "",
        "APR = current rate annualized; rates change every hour. Cost = taker fees + order-book slippage, open and close, both legs.",
        f"Real-time, all symbols, custom thresholds: Pro waitlist {url}",
        "",
        f"<i>{FOOTER}</i>",
    ]
    msg = "\n".join(head) + "\n" + body + "\n" + "\n".join(tail)
    return msg if len(msg) <= MAX_LEN else free_message(rows[:-1], taken_at, waitlist_url, n - 1, delayed_min)


def status_line(status):
    return " ".join(f"{LABEL.get(s['venue'], s['venue'])}:{'ok' if s['ok'] else 'down'}" for s in status)
