"""Unified hourly market collector (owner 2026-10-20, option B: one collector -> Postgres -> consumers only read).

swan's collect-venues keeps writing the six site venues (venue_market_hourly, :05). This job writes every
other venue swanperp knows into the same database (swan, 127.0.0.1:5433, migration 057):

  markets   ext_market_hourly        swanperp market fetchers, venues not on the site and not on hold (GRVT, Aster)
  fees      fees                     swanperp fees.py + micro100 maker estimates; site venues from /api/venues/fees (local)
  history   funding_history          SWAN collector.db funding_hist copied read-only (HL, Lighter, Pacifica)
                                     + swanperp history for the legs of the best pairs (6 h per symbol, capped per run)
  depth     orderbook_depth          cost_snapshots (site venues, BTC ETH SOL HYPE, no call) + live books for the
                                     non-site legs of the best pairs (capped per run; site legs use the site's spread)
  daily     funding_daily            daily aggregate of the hourly rows (kept forever)
  prune     ext_market_hourly, orderbook_depth older than 90 days, only days already in funding_daily (00 UTC run)
  status    collector_status         per venue and job: last success, last error, failures in a row

One venue failing never stops the others: every fetch runs in its own worker with retries (2 s, 6 s; a 403/429/451
answer is not retried) and a time limit, and its result is written as soon as it is in. PAPER / DATA ONLY, no keys,
no orders. HL, Lighter and Pacifica market lists are never fetched here (SWAN engine budget, swan has them).

  python -m swanperp.collect [--only markets,fees,...] [--venues a,b] [--dry-run] [--prune]
  env SWAN_MARKET_DB = postgres URL (role swan_market)
"""
from __future__ import annotations

import argparse
import datetime as dt
import fcntl
import importlib.util
import json
import os
import sqlite3
import sys
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed

import requests

from . import venues as V   # first: venues imports ext at its end (circular otherwise)
from . import ext as E
from . import history as H
from .fees import CHECKED_ON, SOURCE, TAKER

SITE = ("hyperliquid", "lighter", "extended", "variational", "pacifica", "bybit")   # swan venues.config.json
EXT_VENUES = [v for v in V.MARKETS_ALL if v not in SITE and v not in E.HOLD]
RETRY_WAIT = (2, 6)
NO_RETRY = (403, 429, 451)
VENUE_TIMEOUT = 120          # s, whole venue fetch
DEPTH_PAIRS = 60             # best pairs whose legs get a live book read each run
DEPTH_MAX_CALLS = 120
HIST_MAX_CALLS = 30
HIST_TTL_H = 6
SIZES = (1_000, 10_000, 100_000)
KEEP_DAYS = 90
SWAN_COLLECTOR_DB = os.path.expanduser("the SWAN executor repo var/collector/collector.db")
SITE_API = os.environ.get("SWAN_SITE_API", "http://127.0.0.1:8019")
LOCK = os.path.expanduser("<repo>/paper/state/market-collect.lock")
MAKER_FILE = os.path.expanduser("<repo>/paper/money/micro100/costs.py")


def log(**kw):
    print(json.dumps({"t": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), **kw}, default=str), flush=True)


def hour_floor(t=None):
    t = t or dt.datetime.now(dt.timezone.utc)
    return t.replace(minute=0, second=0, microsecond=0)


def retry(fn):
    last = None
    for i, w in enumerate((0, *RETRY_WAIT)):
        if w:
            time.sleep(w)
        try:
            return fn()
        except requests.HTTPError as e:
            last = e
            if e.response is not None and e.response.status_code in NO_RETRY:
                break
        except Exception as e:  # noqa: BLE001
            last = e
    raise last


class Status:
    def __init__(self, cx, dry):
        self.cx, self.dry = cx, dry

    def ok(self, venue, job, rows=None, ms=None):
        if self.dry:
            return
        self.cx.execute("""INSERT INTO collector_status (venue, job, last_ok_at, fails_in_row, rows_last, ms_last, updated_at)
            VALUES (%s, %s, now(), 0, %s, %s, now())
            ON CONFLICT (venue, job) DO UPDATE SET last_ok_at = now(), fails_in_row = 0, rows_last = EXCLUDED.rows_last,
              ms_last = EXCLUDED.ms_last, updated_at = now()""", (venue, job, rows, ms))

    def err(self, venue, job, error, ms=None):
        if self.dry:
            return
        self.cx.execute("""INSERT INTO collector_status (venue, job, last_err_at, last_error, fails_in_row, ms_last, updated_at)
            VALUES (%s, %s, now(), %s, 1, %s, now())
            ON CONFLICT (venue, job) DO UPDATE SET last_err_at = now(), last_error = EXCLUDED.last_error,
              fails_in_row = collector_status.fails_in_row + 1, ms_last = EXCLUDED.ms_last, updated_at = now()""",
            (venue, job, str(error)[:300], ms))


def key_str(k):
    if isinstance(k, (list, tuple)):
        return str(k[0])
    if isinstance(k, dict):
        return json.dumps(k, sort_keys=True)[:200]
    return str(k)


def canon_of(rec, known):
    """swanperp symbol -> swan canonical (asset_map): KPEPE from a 1000PEPE listing is PEPE there."""
    s = rec["symbol"]
    if s in known:
        return s
    if s.startswith("K") and s[1:] in known:
        return s[1:]
    return s


# ---------------- steps ----------------
def step_markets(cx, st, venues, dry):
    from psycopg.types.json import Jsonb
    known = {r[0] for r in cx.execute("SELECT canonical FROM asset_map")}
    ts = hour_floor()
    recs_by_venue = {}

    def one(v):
        t0 = time.time()
        recs = retry(V.MARKETS_ALL[v])
        return v, recs, int((time.time() - t0) * 1000)

    ex = ThreadPoolExecutor(6)
    futs = {ex.submit(one, v): v for v in venues}
    try:
        for f in as_completed(futs, timeout=VENUE_TIMEOUT + 30):
            v = futs[f]
            try:
                _, recs, ms = f.result()
            except Exception as e:  # noqa: BLE001
                st.err(v, "markets", e)
                log(step="markets", venue=v, ok=False, error=str(e)[:160])
                continue
            rows, seen = [], set()
            for r in recs:
                vs = key_str(r["book_key"]) or r["symbol"]
                if vs in seen:
                    continue
                seen.add(vs)
                iv = r.get("interval_h") or None
                rows.append((v, vs, ts, canon_of(r, known), r["mark"] or None, None, r["hourly"],
                             r["hourly"] * iv if iv else None, int(iv * 3600) if iv else None, None,
                             r["oi_usd"] if r["oi_usd"] is not None and r["oi_usd"] >= 0 else None, r["vol_usd"], Jsonb(r["book_key"])))
            if not dry:
                with cx.cursor() as cur:
                    cur.executemany("""INSERT INTO ext_market_hourly (venue, venue_symbol, ts, canonical, mark_px, index_px, funding_1h,
                        funding_raw, funding_interval_s, next_funding_ts, oi_usd, vol24_usd, book_key)
                        VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
                        ON CONFLICT (venue, venue_symbol, ts) DO UPDATE SET canonical = EXCLUDED.canonical, mark_px = EXCLUDED.mark_px,
                          funding_1h = EXCLUDED.funding_1h, funding_raw = EXCLUDED.funding_raw, funding_interval_s = EXCLUDED.funding_interval_s,
                          oi_usd = EXCLUDED.oi_usd, vol24_usd = EXCLUDED.vol24_usd, book_key = EXCLUDED.book_key, read_at = now()""", rows)
            recs_by_venue[v] = recs
            st.ok(v, "markets", len(rows), ms)
            log(step="markets", venue=v, ok=True, rows=len(rows), ms=ms)
    except TimeoutError:
        for f, v in futs.items():
            if not f.done():
                st.err(v, "markets", f"timeout after {VENUE_TIMEOUT}s")
                log(step="markets", venue=v, ok=False, error="timeout")
    ex.shutdown(wait=False, cancel_futures=True)
    return recs_by_venue


def _maker():
    try:
        spec = importlib.util.spec_from_file_location("micro100_costs", MAKER_FILE)
        m = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(m)
        return dict(m.MAKER)
    except Exception:  # noqa: BLE001
        return {}


def step_fees(cx, st, dry):
    maker = _maker()
    rows = [(v, maker.get(v), TAKER[v], SOURCE.get(v), CHECKED_ON, "swanperp fees.py base tier; maker from micro100 costs.py (estimate)")
            for v in EXT_VENUES if v in TAKER]
    try:
        with urllib.request.urlopen(SITE_API + "/api/venues/fees", timeout=20) as r:
            d = json.load(r)
        for v in d.get("venues", []):
            vid = v.get("id")
            if vid not in SITE:
                continue
            tk = v.get("taker_bps") if v.get("taker_bps") is not None else (d.get(vid) or {}).get("taker_bps")
            mk = v.get("maker_bps") if v.get("maker_bps") is not None else (d.get(vid) or {}).get("maker_bps")
            if vid == "lighter":
                acc = ((d.get("lighter") or {}).get("accounts") or {}).get("standard") or {}
                tk = acc.get("taker_bps", tk)
                mk = acc.get("maker_bps", mk)
            if tk is None:
                continue
            rows.append((vid, mk / 1e4 if mk is not None else None, tk / 1e4, "swan lib/fees.mjs (/api/venues/fees)",
                         d.get("fees_checked_on") or d.get("checked_on"), "site fee table, base tier"))
        st.ok("site", "fees", len(rows))
    except Exception as e:  # noqa: BLE001
        st.err("site", "fees", e)
        for v in SITE:   # fall back to swanperp constants so the pair view keeps a cost
            rows.append((v, maker.get(v), TAKER[v], "swanperp fees.py (site API unreachable)", CHECKED_ON, "fallback"))
    if not dry:
        with cx.cursor() as cur:
            cur.executemany("""INSERT INTO fees (venue, maker, taker, source_url, checked_at, note, written_at) VALUES (%s,%s,%s,%s,%s,%s, now())
                ON CONFLICT (venue) DO UPDATE SET maker = EXCLUDED.maker, taker = EXCLUDED.taker, source_url = EXCLUDED.source_url,
                  checked_at = EXCLUDED.checked_at, note = EXCLUDED.note, written_at = now()""", rows)
    log(step="fees", rows=len(rows))


def refresh_pairs(cx, dry):
    if dry:
        return
    t0 = time.time()
    cx.execute("REFRESH MATERIALIZED VIEW CONCURRENTLY pair_net_yield")
    log(step="pairs", ms=int((time.time() - t0) * 1000), rows=cx.execute("SELECT count(*) FROM pair_net_yield").fetchone()[0])


def best_legs(cx, n):
    rows = cx.execute("""SELECT canonical, long_venue, long_symbol, short_venue, short_symbol FROM pair_net_yield
        WHERE (oi_min_usd IS NULL OR oi_min_usd >= 1e6) ORDER BY coalesce(net_apr_7d, gross_apr - cost_bps / 1e4 * 52) DESC LIMIT %s""", (n,)).fetchall()
    legs = {}
    for c, lv, ls, sv, ss in rows:
        legs[(lv, ls)] = c
        legs[(sv, ss)] = c
    return legs


def step_history(cx, st, recs_by_venue, dry):
    # 1. SWAN collector funding_hist (read-only), incremental per venue
    try:
        src = sqlite3.connect(f"file:{SWAN_COLLECTOR_DB}?mode=ro", uri=True, timeout=10)
        cmap = {(v, vs): c for v, vs, c in cx.execute("""SELECT DISTINCT ON (venue, venue_symbol) venue, venue_symbol, canonical
            FROM venue_market_hourly WHERE ts > now() - interval '2 days' AND venue IN ('hyperliquid', 'lighter', 'pacifica')
            ORDER BY venue, venue_symbol, ts DESC""").fetchall()}
        for venue in ("hyperliquid", "lighter", "pacifica"):
            since = cx.execute("SELECT coalesce(max(ts), 'epoch'::timestamptz) FROM funding_history WHERE venue = %s AND source = 'swan-collector'", (venue,)).fetchone()[0]
            ms = int(since.timestamp() * 1000)
            rows = src.execute("SELECT symbol, ts, rate_1h FROM funding_hist WHERE venue = ? AND ts > ? ORDER BY ts", (venue, ms)).fetchall()
            if rows and not dry:
                with cx.cursor() as cur, cur.copy("COPY funding_history (venue, venue_symbol, ts, canonical, rate, interval_h, rate_1h, source) FROM STDIN") as cp:
                    for sym, t, r in rows:
                        x = float(r)
                        cp.write_row((venue, sym, dt.datetime.fromtimestamp(t / 1000, dt.timezone.utc), cmap.get((venue, sym), sym), x, 1, x, "swan-collector"))
            st.ok(venue, "history", len(rows))
            log(step="history", venue=venue, source="swan-collector", rows=len(rows))
        src.close()
    except Exception as e:  # noqa: BLE001
        st.err("swan-collector", "history", e)
        log(step="history", source="swan-collector", ok=False, error=str(e)[:160])
    # 2. swanperp public history for the legs of the best pairs, venues with a history endpoint, 6 h per symbol
    legs = best_legs(cx, DEPTH_PAIRS)
    fresh = {(v, s) for v, s in cx.execute("""SELECT venue, venue_symbol FROM funding_history WHERE source = 'swanperp'
        GROUP BY 1, 2 HAVING max(ts) > now() - make_interval(hours => %s)""", (HIST_TTL_H,)).fetchall()}
    todo = []
    for (venue, vs), c in legs.items():
        if venue not in EXT_VENUES or venue not in H.FETCH or (venue, vs) in fresh:
            continue
        rec = next((r for r in recs_by_venue.get(venue, []) if key_str(r["book_key"]) == vs), None)
        if rec:
            todo.append((venue, vs, c, rec))
    calls = 0
    for venue, vs, c, rec in todo[:HIST_MAX_CALLS]:
        try:
            pts = retry(lambda: H.FETCH[venue](rec))
            calls += 1
            iv = rec.get("interval_h") or 1
            if pts and not dry:
                with cx.cursor() as cur:
                    cur.executemany("""INSERT INTO funding_history (venue, venue_symbol, ts, canonical, rate, interval_h, rate_1h, source)
                        VALUES (%s,%s,%s,%s,%s,%s,%s,'swanperp') ON CONFLICT (venue, venue_symbol, ts) DO NOTHING""",
                        [(venue, vs, dt.datetime.fromtimestamp(t / 1000, dt.timezone.utc), c, r, iv, r / iv) for t, r in pts])
            st.ok(venue, "history", len(pts))
        except Exception as e:  # noqa: BLE001
            st.err(venue, "history", e)
    log(step="history", source="swanperp", calls=calls, todo=len(todo))


def _bps(levels_b, levels_a):
    if not levels_b or not levels_a:
        return None
    mid = (levels_b[0][0] + levels_a[0][0]) / 2
    if mid <= 0:
        return None
    out = dict(mid=mid, spread=(levels_a[0][0] - levels_b[0][0]) / mid * 1e4)
    for n in SIZES:
        b, s = V.walk(levels_a, n), V.walk(levels_b, n)
        out[f"buy_{n}"] = (b / mid - 1) * 1e4 if b else None
        out[f"sell_{n}"] = (1 - s / mid) * 1e4 if s else None
    return out


def step_depth(cx, st, recs_by_venue, dry):
    ts = dt.datetime.now(dt.timezone.utc).replace(second=0, microsecond=0)
    rows = []
    # 1. site venues, four assets: the 5-minute cost job's latest walk (no call)
    for asset, payload in cx.execute("SELECT asset, payload FROM cost_snapshots WHERE ts > now() - interval '30 minutes'").fetchall():
        for v in (payload or {}).get("venues", []):
            sl = v.get("slip") or {}
            g = lambda n, side: ((sl.get(str(n)) or {}).get(side) or {}).get("bps")  # noqa: E731
            if v.get("mid") is None:
                continue
            rows.append((v["id"], asset, ts, asset, v.get("mid"), v.get("spread_bps"), g(1000, "buy"), g(1000, "sell"),
                         g(10000, "buy"), g(10000, "sell"), g(100000, "buy"), g(100000, "sell"), "cost_snapshots"))
    have = {(r[0], r[3]) for r in rows}
    # 2. live books for the legs of the best pairs
    legs = best_legs(cx, DEPTH_PAIRS)
    keys = {}
    for v, recs in recs_by_venue.items():
        for r in recs:
            keys[(v, key_str(r["book_key"]))] = r
    jobs = []
    for (v, vs), c in legs.items():
        # live books for the non-site venues only: site venues already carry an hourly spread (venue_market_hourly) and
        # the cost job's $10K walk, and HL / Lighter / Pacifica share this IP with the SWAN engine (no added calls).
        if v in EXT_VENUES and (v, c) not in have and keys.get((v, vs)):
            jobs.append((v, vs, c, keys[(v, vs)]))
    jobs = jobs[:DEPTH_MAX_CALLS]

    def one(job):
        v, vs, c, rec = job
        b, a = retry(lambda: V._levels(v, rec["book_key"]))
        return _bps(b, a)

    by_venue_ok, by_venue_err = {}, {}
    with ThreadPoolExecutor(8) as ex:
        futs = {ex.submit(one, j): j for j in jobs}
        for f in as_completed(futs):
            v, vs, c, _ = futs[f]
            try:
                o = f.result()
            except Exception as e:  # noqa: BLE001
                by_venue_err[v] = str(e)[:200]
                continue
            if not o:
                continue
            by_venue_ok[v] = by_venue_ok.get(v, 0) + 1
            rows.append((v, vs, ts, c, o["mid"], o["spread"], o["buy_1000"], o["sell_1000"], o["buy_10000"], o["sell_10000"],
                         o["buy_100000"], o["sell_100000"], "swanperp"))
    for v, n in by_venue_ok.items():
        st.ok(v, "depth", n)
    for v, e in by_venue_err.items():
        if v not in by_venue_ok:
            st.err(v, "depth", e)
    if rows and not dry:
        with cx.cursor() as cur:
            cur.executemany("""INSERT INTO orderbook_depth (venue, venue_symbol, ts, canonical, mid, spread_bps, buy_1k_bps, sell_1k_bps,
                buy_10k_bps, sell_10k_bps, buy_100k_bps, sell_100k_bps, source) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
                ON CONFLICT (venue, venue_symbol, ts) DO NOTHING""", rows)
    log(step="depth", rows=len(rows), live_calls=len(jobs), errors=by_venue_err)


def step_daily(cx, dry):
    if dry:
        return
    n = cx.execute("""INSERT INTO funding_daily (venue, venue_symbol, day, canonical, hours, avg_1h, min_1h, max_1h, avg_oi_usd, avg_vol24_usd, last_mark_px)
        SELECT venue, symbol, (ts AT TIME ZONE 'UTC')::date, min(canonical), count(*), avg(rate), min(rate), max(rate), avg(oi_usd), avg(vol24h_usd),
               (array_agg(mark ORDER BY ts DESC))[1]
          FROM funding_snapshots WHERE ts >= date_trunc('day', now() AT TIME ZONE 'UTC') - interval '2 days'
         GROUP BY 1, 2, 3
        ON CONFLICT (venue, venue_symbol, day) DO UPDATE SET canonical = EXCLUDED.canonical, hours = EXCLUDED.hours, avg_1h = EXCLUDED.avg_1h,
          min_1h = EXCLUDED.min_1h, max_1h = EXCLUDED.max_1h, avg_oi_usd = EXCLUDED.avg_oi_usd, avg_vol24_usd = EXCLUDED.avg_vol24_usd,
          last_mark_px = EXCLUDED.last_mark_px""").rowcount
    log(step="daily", rows=n)


def step_prune(cx, st, dry):
    """Hourly rows older than KEEP_DAYS, only where that day is in funding_daily. Site tables are not touched here."""
    if dry:
        return
    a = cx.execute(f"""DELETE FROM ext_market_hourly e WHERE e.ts < now() - interval '{KEEP_DAYS} days'
        AND EXISTS (SELECT 1 FROM funding_daily d WHERE d.venue = e.venue AND d.venue_symbol = e.venue_symbol AND d.day = (e.ts AT TIME ZONE 'UTC')::date)""").rowcount
    b = cx.execute(f"DELETE FROM orderbook_depth WHERE ts < now() - interval '{KEEP_DAYS} days'").rowcount
    st.ok("all", "prune", a + b)
    log(step="prune", ext_market_hourly=a, orderbook_depth=b)


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", default="fees,markets,history,depth,daily")
    ap.add_argument("--venues", default=",".join(EXT_VENUES))
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--prune", action="store_true", help="also prune (the 00 UTC run does it anyway)")
    a = ap.parse_args(argv)
    url = os.environ.get("SWAN_MARKET_DB")
    if not url:
        print("SWAN_MARKET_DB is not set", file=sys.stderr)
        return 78
    venues = [v for v in a.venues.split(",") if v in EXT_VENUES]
    steps = set(a.only.split(","))
    os.makedirs(os.path.dirname(LOCK), exist_ok=True)
    lk = open(LOCK, "w")
    try:
        fcntl.flock(lk, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        log(step="start", skipped="another run holds the lock")
        return 0
    import psycopg
    t0 = time.time()
    with psycopg.connect(url, autocommit=True, connect_timeout=10) as cx:
        st = Status(cx, a.dry_run)
        recs = {}
        if "fees" in steps:
            step_fees(cx, st, a.dry_run)
        if "markets" in steps:
            recs = step_markets(cx, st, venues, a.dry_run)
            refresh_pairs(cx, a.dry_run)
        if "history" in steps:
            step_history(cx, st, recs, a.dry_run)
        if "depth" in steps:
            step_depth(cx, st, recs, a.dry_run)
            refresh_pairs(cx, a.dry_run)
        if "daily" in steps:
            step_daily(cx, a.dry_run)
        if a.prune or hour_floor().hour == 0:
            step_prune(cx, st, a.dry_run)
        ok = sum(1 for v in venues if v in recs)
        log(step="done", venues_ok=ok, venues=len(venues), s=round(time.time() - t0, 1))
    return 1 if venues and "markets" in steps and ok == 0 else 0


if __name__ == "__main__":
    sys.exit(main())
