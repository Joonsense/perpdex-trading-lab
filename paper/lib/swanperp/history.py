"""Public funding history -> points [(ms, paid_fraction_per_settlement)], + own hourly snapshot store for venues without history.
avg_apr(points, days) = sum(paid in window) / window_hours * 8760 * 100. Requires coverage >= min_days. PAPER/DATA ONLY."""
from __future__ import annotations
import os, json, time, sqlite3, requests
S = requests.Session(); S.headers["User-Agent"] = "swan-paper/0.2"
def _g(u, **p): r = S.get(u, params=p, timeout=20); r.raise_for_status(); return r.json()
def _t0(days=31): return int(time.time() * 1000) - days * 86400 * 1000
def hyperliquid(rec):
    out, st = [], _t0()
    for _ in range(4):
        d = S.post("https://api.hyperliquid.xyz/info", json={"type": "fundingHistory", "coin": rec["book_key"], "startTime": st}, timeout=20).json()
        if not d: break
        out += [(x["time"], float(x["fundingRate"])) for x in d]; st = d[-1]["time"] + 1
        if len(d) < 500: break
    return out
def lighter(rec):
    t = int(time.time()); d = _g("https://mainnet.zklighter.elliot.ai/api/v1/fundings", market_id=rec["book_key"], resolution="1h", start_timestamp=t - 31 * 86400, end_timestamp=t, count_back=1000)
    return [(int(x["timestamp"]) * 1000, (float(x["rate"]) / 100) * (1 if x["direction"] == "long" else -1)) for x in d.get("fundings", [])]
def dydx(rec):
    out, before = [], None
    for _ in range(9):
        p = dict(limit=100) if before is None else dict(limit=100, effectiveBeforeOrAt=before)
        d = _g(f"https://indexer.dydx.trade/v4/historicalFunding/{rec['book_key']}", **p).get("historicalFunding", [])
        if not d: break
        import datetime as dt
        for x in d: out.append((int(dt.datetime.fromisoformat(x["effectiveAt"].replace("Z", "+00:00")).timestamp() * 1000), float(x["rate"])))
        before = d[-1]["effectiveAt"]
        if out[-1][0] < _t0() or len(d) < 100: break
        before = dt.datetime.fromtimestamp(out[-1][0] / 1000 - 0.001, dt.timezone.utc).isoformat().replace("+00:00", "Z")
    return out
def _binlike(base, sym): return [(x["fundingTime"], float(x["fundingRate"])) for x in _g(f"{base}/fapi/v1/fundingRate", symbol=sym, startTime=_t0(), limit=1000)]
def binance(rec): return _binlike("https://fapi.binance.com", rec["book_key"])
def aster(rec): return _binlike("https://fapi.asterdex.com", rec["book_key"])
def bybit(rec):
    out, end = [], int(time.time() * 1000)
    for _ in range(5):
        d = _g("https://api.bybit.com/v5/market/funding/history", category="linear", symbol=rec["book_key"], endTime=end, limit=200)["result"]["list"]
        if not d: break
        out += [(int(x["fundingRateTimestamp"]), float(x["fundingRate"])) for x in d]; end = int(d[-1]["fundingRateTimestamp"]) - 1
        if end < _t0(): break
    return out
def okx(rec):
    out, after = [], ""
    for _ in range(8):
        p = dict(instId=rec["book_key"][0], limit=100)
        if after: p["after"] = after
        d = _g("https://www.okx.com/api/v5/public/funding-rate-history", **p)["data"]
        if not d: break
        out += [(int(x["fundingTime"]), float(x["realizedRate"] or x["fundingRate"])) for x in d]; after = d[-1]["fundingTime"]
        if int(after) < _t0(): break
    return out
def bitget(rec):
    out = []
    for pg in range(1, 5):
        d = _g("https://api.bitget.com/api/v2/mix/market/history-fund-rate", symbol=rec["book_key"], productType="USDT-FUTURES", pageSize=100, pageNo=pg)["data"]
        if not d: break
        out += [(int(x["fundingTime"]), float(x["fundingRate"])) for x in d]
        if int(d[-1]["fundingTime"]) < _t0(): break
    return out
def gate(rec): return [(int(x["t"]) * 1000, float(x["r"])) for x in _g("https://api.gateio.ws/api/v4/futures/usdt/funding_rate", contract=rec["book_key"][0], limit=1000)]
FETCH = dict(hyperliquid=hyperliquid, lighter=lighter, dydx=dydx, binance=binance, bybit=bybit, okx=okx, bitget=bitget, gate=gate)  # aster on hold (ext.HOLD, owner 2026-10-20)

class OwnStore:
    """Own hourly snapshots (hourly-equivalent rate) for every venue; used where no public history exists."""
    def __init__(self, path):
        import threading; self.lk = threading.Lock(); self.db = sqlite3.connect(path, check_same_thread=False); self.db.execute("create table if not exists h(hr integer, venue text, symbol text, hourly real, primary key(hr,venue,symbol))")
    def add(self, recs, now=None):
        hr = int((now or time.time()) // 3600)
        self.db.executemany("insert or replace into h values(?,?,?,?)", [(hr, r["venue"], r["symbol"], r["hourly"]) for r in recs]); self.db.commit()
    def points(self, venue, symbol):
        with self.lk: return [(hr * 3600 * 1000, v) for hr, v in self.db.execute("select hr, hourly from h where venue=? and symbol=? and hr>=?", (venue, symbol, int(time.time() // 3600) - 31 * 24))]

def avg_apr(points, days, min_days=7, now_ms=None):
    """(apr_pct, coverage_days) or (None, cov) if coverage < min_days. Points = settlement payments (fraction)."""
    now_ms = now_ms or int(time.time() * 1000); lo = now_ms - days * 86400_000
    pts = [p for p in points if lo <= p[0] <= now_ms]
    if not points: return None, 0.0
    cov = min((now_ms - min(p[0] for p in points)) / 86400_000, days)
    if cov < min_days - 0.25 or not pts: return None, round(cov, 2)
    return sum(v for _, v in pts) / (cov * 24) * 8760 * 100, round(cov, 2)

class Hist:
    def __init__(self, cache_path, own: OwnStore, ttl=6 * 3600):
        self.p, self.own, self.ttl = cache_path, own, ttl
        self.c = json.load(open(cache_path)) if os.path.exists(cache_path) else {}
    def get(self, rec):
        if rec.get("_db"):  # record read from the shared database: its hourly funding rows, no venue call (swanperp/db.py)
            from . import db as D
            try: return D.points(rec), "db"
            except Exception: return self.own.points(rec["venue"], rec["symbol"]), "own"  # noqa: BLE001
        k = f'{rec["venue"]}|{rec["symbol"]}'; e = self.c.get(k)
        if rec["venue"] not in FETCH: return self.own.points(rec["venue"], rec["symbol"]), "own"
        if e and time.time() - e["t"] < self.ttl: return e["pts"], "api"
        try:
            pts = FETCH[rec["venue"]](rec); self.c[k] = dict(t=time.time(), pts=pts); return pts, "api"
        except Exception:  # noqa: BLE001
            return self.own.points(rec["venue"], rec["symbol"]), "own"
    def save(self):
        lim = time.time() - 2 * 86400; self.c = {k: v for k, v in self.c.items() if v["t"] > lim}; json.dump(self.c, open(self.p, "w"))
