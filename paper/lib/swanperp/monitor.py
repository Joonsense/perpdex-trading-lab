"""Collection delay check (owner 2026-10-20): a venue whose last success is more than LATE_H hours old is late.

Site venues: newest venue_hourly row (swan collect-venues). swanperp venues: collector_status markets
last_ok_at (else newest ext_market_hourly row). Hold venues (GRVT, Aster) are listed, never late.

  python -m swanperp.monitor            table, exit 1 when any venue is late (0 when all are fresh)
  python -m swanperp.monitor --json     the same as JSON
Same rule as swan /api/ops/collectors (local only). Read-only.
"""
from __future__ import annotations

import datetime as dt
import json
import sys

from . import db as D

LATE_H = 2.0


def check():
    rows = D._q("""WITH site AS (SELECT venue, max(ts) AS ts FROM venue_hourly WHERE ts > now() - interval '7 days' GROUP BY venue),
        ext AS (SELECT venue, max(ts) AS ts FROM ext_market_hourly WHERE ts > now() - interval '7 days' GROUP BY venue)
      SELECT v.id, v.writer, v.hold, coalesce(site.ts, ext.ts), s.last_ok_at, s.fails_in_row, s.last_error
        FROM venues v
        LEFT JOIN site ON site.venue = v.id AND v.writer = 'collect-venues'
        LEFT JOIN ext ON ext.venue = v.id AND v.writer = 'swanperp'
        LEFT JOIN collector_status s ON s.venue = v.id AND s.job = 'markets'
       ORDER BY v.site DESC, v.id""")
    now = dt.datetime.now(dt.timezone.utc)
    out = []
    for vid, writer, hold, last_row, last_ok, fails, err in rows:
        last = (last_ok or last_row) if writer == "swanperp" else last_row
        age = round((now - last).total_seconds() / 3600, 2) if last else None
        late = (not hold) and writer != "none" and (age is None or age > LATE_H)
        out.append(dict(venue=vid, writer=writer, hold=hold, last=last.isoformat() if last else None, age_h=age,
                        fails_in_row=fails or 0, last_error=err, late=late))
    return out


def main(argv=None):
    argv = argv if argv is not None else sys.argv[1:]
    try:
        rows = check()
    except Exception as e:  # noqa: BLE001
        print(f"monitor: database read failed: {e}", file=sys.stderr)
        return 2
    late = [r["venue"] for r in rows if r["late"]]
    if "--json" in argv:
        print(json.dumps(dict(ok=not late, late=late, late_after_h=LATE_H, venues=rows), default=str))
    else:
        for r in rows:
            flag = "HOLD" if r["hold"] else ("LATE" if r["late"] else "ok")
            print(f'{r["venue"]:<12} {r["writer"]:<15} {flag:<5} age_h={r["age_h"]}  fails={r["fails_in_row"]}  {(r["last_error"] or "")[:80]}')
        print(f"late: {', '.join(late) if late else 'none'} (over {LATE_H:g} h)")
    return 1 if late else 0


if __name__ == "__main__":
    sys.exit(main())
