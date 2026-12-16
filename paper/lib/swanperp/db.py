"""Database source for swanperp consumers (owner 2026-10-20: consumers only read; one switch reverts to direct fetching).

  SWANPERP_SOURCE=db    (default) markets, order-book costs and funding history from swan Postgres:
                        funding_snapshots (site venues from collect-venues, the rest from swanperp.collect),
                        orderbook_depth, funding_snapshots hourly history
  SWANPERP_SOURCE=live  the old path: every consumer calls the venue APIs itself
  The env var wins; without it <repo>/paper/config/swanperp_source ("db" or "live") is read, so a running launchd
  loop can be switched back without a restart. When the database cannot be read or its newest hour is older than
  STALE_H, collect() raises and rank.collect falls back to the live path for that run (logged).

DB records carry `_db: True`; venues.fills and history.Hist.get route those to this module, never to a venue API.
Read-only role: SWAN_MARKET_READ_DB, else SWAN_MARKET_DB. PAPER / DATA ONLY.
"""
from __future__ import annotations

import json
import os
import sys
import time

SWITCH_FILE = os.path.expanduser("<repo>/paper/config/swanperp_source")
STALE_H = 3
DEFAULT_SLIP_BPS = 2.0      # a side, when neither a book read nor a spread is stored (venue_costs.py side_cost rule)
_cx = None


def source():
    v = os.environ.get("SWANPERP_SOURCE")
    if not v:
        try:
            v = open(SWITCH_FILE).read().strip()
        except OSError:
            v = "db"
    return "live" if v.lower() == "live" else "db"


def _conn():
    global _cx
    if _cx is None or _cx.closed:
        import psycopg
        url = os.environ.get("SWAN_MARKET_READ_DB") or os.environ.get("SWAN_MARKET_DB") or _env_file_url()
        _cx = psycopg.connect(url, autocommit=True, connect_timeout=5)
    return _cx


def _env_file_url():
    """The launchd loops do not carry the env var: read it from the 600 secrets file (value never printed)."""
    try:
        for line in open(os.path.expanduser("~/.perpdex-lab/swan-market.env")):
            if line.startswith("SWAN_MARKET_DB="):
                return line.split("=", 1)[1].strip()
    except OSError:
        pass
    raise RuntimeError("SWAN_MARKET_DB not set and ~/.perpdex-lab/swan-market.env missing")


def _q(sql, args=()):
    return _conn().execute(sql, args).fetchall()


def collect(names=None):
    """Same return shape as rank.collect: (records, per-venue status). Each venue's newest hour within STALE_H."""
    names = list(names or [])
    t0 = time.time()
    rows = _q("""WITH lastv AS (SELECT venue, max(ts) AS ts FROM funding_snapshots
                   WHERE ts > now() - make_interval(hours => %s) AND venue = ANY(%s) GROUP BY venue)
        SELECT f.venue, f.symbol, f.canonical, f.ts, f.rate, f.interval_h, f.mark, f.oi_usd, f.vol24h_usd, f.spread_bps,
               e.book_key
          FROM funding_snapshots f JOIN lastv l ON l.venue = f.venue AND l.ts = f.ts
          LEFT JOIN ext_market_hourly e ON e.venue = f.venue AND e.venue_symbol = f.symbol AND e.ts = f.ts
         WHERE f.rate IS NOT NULL
         ORDER BY f.venue, f.vol24h_usd DESC NULLS LAST""", (STALE_H, names))
    if not rows:
        raise RuntimeError(f"no market rows in the last {STALE_H} h")
    recs, seen, by = [], set(), {}
    for v, sym, canon, ts, rate, iv, mark, oi, vol, spread, bk in rows:
        s = (canon or sym).upper()
        if (v, s) in seen:          # one listing per venue and asset: the first (biggest volume listings come first below)
            continue
        seen.add((v, s))
        recs.append(dict(symbol=s, venue=v, hourly=float(rate), interval_h=float(iv) if iv else 1.0, mark=float(mark or 0),
                         oi_usd=round(float(oi), 2) if oi is not None else -1.0, vol_usd=round(float(vol or 0), 2),
                         book_key=bk if bk is not None else sym, spread_bps=spread, ts=ts.isoformat(), _db=True))
        by[v] = by.get(v, 0) + 1
    ms = int((time.time() - t0) * 1000)
    status = [dict(venue=n, ok=n in by, markets=by.get(n, 0), ms=ms, source="db",
                   **({} if n in by else {"error": f"no row in {STALE_H} h"})) for n in names]
    return recs, status


def _depth(venue, asset):
    r = _q("""SELECT spread_bps, buy_1k_bps, sell_1k_bps, buy_10k_bps, sell_10k_bps, buy_100k_bps, sell_100k_bps
                FROM orderbook_depth WHERE venue = %s AND canonical = %s AND ts > now() - interval '6 hours'
               ORDER BY ts DESC LIMIT 1""", (venue, asset))
    return r[0] if r else None


def _interp(points, n):
    pts = [(s, b) for s, b in points if b is not None]
    if not pts:
        return None
    if n <= pts[0][0]:
        return pts[0][1]
    for (s0, b0), (s1, b1) in zip(pts, pts[1:]):
        if n <= s1:
            return b0 + (b1 - b0) * (n - s0) / (s1 - s0)
    return None     # bigger than the deepest stored size: too thin, as the live walk would say


def fills(rec, notional):
    """(buy_avg, sell_avg) at `notional` USD from the stored book summary, else half the stored spread, else 2 bp."""
    mark = rec.get("mark") or 0
    if mark <= 0:
        return None
    d = _depth(rec["venue"], rec["symbol"])
    if d:
        spread = d[0]
        b = _interp([(1e3, d[1]), (1e4, d[3]), (1e5, d[5])], notional)
        s = _interp([(1e3, d[2]), (1e4, d[4]), (1e5, d[6])], notional)
        if b is None or s is None:
            if notional > 1e5:
                return None
            b = s = (spread or 2 * DEFAULT_SLIP_BPS) / 2
    else:
        half = rec.get("spread_bps")
        b = s = half / 2 if half is not None else DEFAULT_SLIP_BPS
    return mark * (1 + b / 1e4), mark * (1 - s / 1e4)


def points(rec, days=31):
    """Hourly funding points [(ms, rate per hour)] for the last `days`, same unit as history.OwnStore."""
    rows = _q("""SELECT extract(epoch FROM ts)::bigint * 1000, rate FROM funding_snapshots
                  WHERE venue = %s AND coalesce(canonical, symbol) = %s AND ts > now() - make_interval(days => %s) AND rate IS NOT NULL
                  ORDER BY ts""", (rec["venue"], rec["symbol"], days))
    return [(int(t), float(r)) for t, r in rows]


def note(msg):
    print(json.dumps({"swanperp_source": source(), "note": msg}), file=sys.stderr, flush=True)
