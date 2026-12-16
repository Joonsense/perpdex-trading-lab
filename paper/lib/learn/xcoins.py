"""More coins for the liquidation-cascade fade (owner 2026-10-21: more chances, bigger samples). PAPER / RESEARCH ONLY.

Data, same sources and format as money/backtest/prep.py (which stays untouched), written to state/xcoins/clean/:
  <COIN>_5m.pkl      Binance USDT-M 5m klines (open high low close volume quote_volume taker_buy_volume) + Binance OI
                     (daily metrics sum_open_interest_value, forward filled up to 30 min)   data.binance.vision, public
  <COIN>_hlfund.pkl  Hyperliquid hourly funding history (fundingRate, premium)              api.hyperliquid.xyz, public
  <COIN>_bnfund.pkl  Binance funding (last_funding_rate)                                    data.binance.vision, public
Zips are read in memory; nothing raw is kept on disk. Period = the backtest's (2025-10-01 -> 2026-10-01).
load(coin, tf) mirrors money/backtest/lib.load for these files.
"""
from __future__ import annotations
import io, os, sys, time, zipfile, urllib.request
import numpy as np
from concurrent.futures import ThreadPoolExecutor
import pandas as pd

LIVE = False
SW = os.environ.get("SWAN_HOME", os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../..")))
OUT = f"{SW}/state/xcoins/clean"
B = "https://data.binance.vision/data/futures/um"
MONTHS = [f"{y}-{m:02d}" for y, m in [(2025, 10), (2025, 11), (2025, 12)] + [(2026, i) for i in range(1, 10)]]
COINS = ["HYPE", "ZEC", "NEAR", "PUMP", "XMR", "WLD", "ENA", "ZRO", "ARB", "UNI", "AAVE", "STRK", "TAO", "LINK", "ADA", "AVAX", "BNB"]
TF = {"5m": "5min", "15m": "15min", "1h": "1h", "4h": "4h"}
_cache = {}


def _csv(url):
    for i in range(3):
        try:
            raw = urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "swan-paper/1 (research)"}), timeout=30).read()
            z = zipfile.ZipFile(io.BytesIO(raw)); return pd.read_csv(z.open(z.namelist()[0]))
        except urllib.error.HTTPError as e:
            if e.code == 404: return None
            time.sleep(2 * (i + 1))
        except Exception:   # noqa: BLE001
            time.sleep(2 * (i + 1))
    return None


def fetch(coin, pool):
    s = f"{coin}USDT"
    kl = [x for x in pool.map(_csv, [f"{B}/monthly/klines/{s}/5m/{s}-5m-{m}.zip" for m in MONTHS]) if x is not None]
    if not kl: return dict(coin=coin, ok=False, why="no klines")
    k = pd.concat(kl)
    if "open_time" not in k.columns: k.columns = ["open_time", "open", "high", "low", "close", "volume", "close_time", "quote_volume", "count", "taker_buy_volume", "taker_buy_quote_volume", "ignore"][: len(k.columns)]
    k["time"] = pd.to_datetime(pd.to_numeric(k.open_time, errors="coerce"), unit="ms", utc=True)
    k = k.dropna(subset=["time"]).set_index("time")[["open", "high", "low", "close", "volume", "quote_volume", "taker_buy_volume"]].astype(float)
    k = k[~k.index.duplicated()].sort_index()
    days = pd.date_range(max(k.index.min().normalize(), pd.Timestamp("2025-10-01", tz="UTC")), pd.Timestamp("2026-09-30", tz="UTC"), freq="D")
    mt = [x for x in pool.map(_csv, [f"{B}/daily/metrics/{s}/{s}-metrics-{d:%Y-%m-%d}.zip" for d in days]) if x is not None]
    if mt:
        m = pd.concat(mt); m["time"] = pd.to_datetime(m.create_time, utc=True)
        m = m.set_index("time")[["sum_open_interest_value"]].rename(columns={"sum_open_interest_value": "oi"}).astype(float)
        k["oi"] = m[~m.index.duplicated()].sort_index().oi.reindex(k.index).ffill(limit=6)
    else:
        k["oi"] = float("nan")
    fr = [x for x in pool.map(_csv, [f"{B}/monthly/fundingRate/{s}/{s}-fundingRate-{m}.zip" for m in MONTHS]) if x is not None]
    bf = pd.Series(dtype=float)
    if fr:
        b = pd.concat(fr); b["time"] = pd.to_datetime(b.calc_time, unit="ms", utc=True).dt.floor("h")
        bf = b.set_index("time").last_funding_rate.astype(float); bf = bf[~bf.index.duplicated()].sort_index()
    sys.path.insert(0, f"{SW}/money/backtest")
    import fetch_hl as FH
    hf = FH.funding(coin, int(pd.Timestamp("2025-09-25", tz="UTC").timestamp() * 1000), int(pd.Timestamp("2026-10-02", tz="UTC").timestamp() * 1000))
    os.makedirs(OUT, exist_ok=True)
    k.to_pickle(f"{OUT}/{coin}_5m.pkl"); hf.to_pickle(f"{OUT}/{coin}_hlfund.pkl"); bf.to_pickle(f"{OUT}/{coin}_bnfund.pkl")
    return dict(coin=coin, ok=True, bars=len(k), first=str(k.index.min()), last=str(k.index.max()), oi_nan=round(float(k.oi.isna().mean()), 3),
                hl_funding=len(hf), bn_funding=len(bf))


def load(coin, tf="5m", out=None, start=None, end=None):
    """money/backtest/lib.load, for state/xcoins/clean (out / start / end: another folder and period, lab.prehist_x)."""
    out = out or OUT; key = (coin, tf, out)
    if key in _cache: return _cache[key]
    k = pd.read_pickle(f"{out}/{coin}_5m.pkl")
    if tf != "5m":
        k = k.resample(TF[tf], label="left", closed="left").agg(dict(open="first", high="max", low="min", close="last", volume="sum",
                                                                      quote_volume="sum", taker_buy_volume="sum", oi="last")).dropna(subset=["close"])
    f = pd.read_pickle(f"{out}/{coin}_hlfund.pkl").fundingRate
    s, e = start or pd.Timestamp("2025-10-01", tz="UTC"), end or pd.Timestamp("2026-10-01", tz="UTC")
    f2 = f[(f.index > s) & (f.index <= e)]; dt = pd.Timedelta(TF[tf])
    k["fund"] = f2.groupby((f2.index - dt).floor(TF[tf])).sum().reindex(k.index).fillna(0.0)
    k["hlfund_rate"] = f.reindex(k.index, method="ffill")
    k["ret"] = k.close.pct_change().fillna(0.0)
    _cache[key] = k
    return k


if __name__ == "__main__":
    coins = sys.argv[1:] or COINS
    with ThreadPoolExecutor(8) as pool:
        for c in coins:
            t = time.time()
            try: r = fetch(c, pool)
            except Exception as e: r = dict(coin=c, ok=False, why=f"{type(e).__name__}: {e}"[:200])   # noqa: BLE001
            print(time.strftime("%H:%M:%S"), r, f"{time.time() - t:.0f}s", flush=True)


# ---------------- liquidation-cascade fade on the extra coins ----------------
MAX_RT_COST_BP = 10.0          # a coin whose Lighter round trip costs more than this is left out before any result is seen
STRAT = "liquidation_cascade_fade"


def cost_side(coin) -> float | None:
    """Per side, as a fraction: half the measured Lighter spread x 1.15 (the 6 base coins' measured $200 slippage is about
    1.1-1.2 x half their spread) + 0.5 bp latency, at least 1 bp. None when the spread was not measured."""
    import json
    sp = (json.load(open(f"{SW}/state/xcoins/lighter_spread_bp.json")) if os.path.exists(f"{SW}/state/xcoins/lighter_spread_bp.json") else {}).get(coin)
    return None if sp is None else max(sp / 2 * 1.15 + 0.5, 1.0) / 1e4


def journal_path(strat: str) -> str:
    return f"{SW}/state/xcoins/journal_fade.pkl" if strat == STRAT else f"{SW}/state/xcoins/journal_{strat}.pkl"


def journal(coins, reg=None, strat: str = STRAT, loader=None, cost_of=None) -> pd.DataFrame:
    """A strategy's trades on the extra coins, in the journal format (lib/learn/journal.py), after Lighter costs."""
    import numpy as np
    from zoo import registry as R, evaluate as E
    from learn.journal import trades_of, price_args
    from learn.features import frame_features, FEATURES
    s = (reg or R.load())[strat]; rows = []
    for c in coins:
        cs = (cost_of or cost_side)(c)
        if cs is None or 2 * cs * 1e4 > MAX_RT_COST_BP: continue
        df = (loader or load)(c, s["tf"]); pos = s["fn"](df, c, **s["params"])
        _, comp = E.BL.run(df, pos, "BTC", slip_mult=0.0, fee=0.0, extra_cost=cs)     # "BTC" only to satisfy the lookup: slip_mult 0, cost = extra
        ff = frame_features(df)
        for t in trades_of(comp, df.index, **price_args(df, not isinstance(pos, tuple))):
            snap = ff.loc[t["decided"]].to_dict() if t["decided"] in ff.index else {}
            rows.append(dict(strategy=strat, coin=c, tf=s["tf"], **{k: v for k, v in t.items() if k not in ("i0", "i1")}, win=int(t["pnl"] > 0),
                             **{f"f_{k}": snap.get(k, "na") for k in FEATURES}, cost_side=cs))
    j = pd.DataFrame(rows)
    if len(j): j["side_lbl"] = np.where(j.side > 0, "long", "short")
    return j


# ---------------- live observation on the extra coins (verdict observe_only: ledger rows, never a plan) ----------------
OBS_ID = STRAT + "@x"          # kept apart from the base-coin fade in the ledger and the decay watch
CRASH_ID = "fade_crash_day@x"  # market crash-day fade on these coins (lab.families.fade_crash_day; lab.crash_ev: 5 years 486 trades
CRASH = dict(k=5.4, btc=0.028, H=4)   # +108.3 bp, out of sample for a rule set on the base coins). Observation rows only.


g = globals()
g.setdefault("_LK", {}); g.setdefault("_LF", {})   # live 15m candles / HL funding per coin, kept across calls and code reloads
DAY_MS = 86_400_000


def _live_k(c: str, now_ms: int) -> pd.DataFrame:
    """HL 15m candles for the last 40 days: the full window once, then only the bars since the cached end (2026-10-30: the
    full 40 days for 15 coins every 15 min shared the HL request budget with the live and zoo jobs)."""
    from micro_scalp import data as D
    old, full = _LK.get(c), now_ms - 40 * DAY_MS
    start = int(old.index[-3].timestamp() * 1000) if old is not None and len(old) > 3 and now_ms - old.index[-1].timestamp() * 1000 < DAY_MS else full
    d = D._post({"type": "candleSnapshot", "req": {"coin": c, "interval": "15m", "startTime": start, "endTime": now_ms}})
    k = pd.DataFrame(d); k.index = pd.to_datetime(k.t, unit="ms", utc=True)
    k = k[["o", "h", "l", "c", "v"]].astype(float).rename(columns=dict(o="open", h="high", l="low", c="close", v="volume"))
    if start != full:
        k = pd.concat([old, k]); k = k[~k.index.duplicated(keep="last")].sort_index()
        k = k[k.index >= pd.Timestamp(full, unit="ms", tz="UTC")]
    _LK[c] = k; return k


def _live_f(c: str, now_ms: int) -> pd.Series:
    """HL hourly funding for the last 40 days, incremental like _live_k."""
    from micro_scalp import data as D
    old, full = _LF.get(c), now_ms - 40 * DAY_MS
    inc = old is not None and len(old) > 2 and now_ms - old.index[-1].timestamp() * 1000 < DAY_MS
    f = D.hl_funding(c, int(old.index[-2].timestamp() * 1000) if inc else full)
    if inc:
        f = pd.concat([old, f]); f = f[~f.index.duplicated(keep="last")].sort_index()
        f = f[f.index >= pd.Timestamp(full, unit="ms", tz="UTC")]
    _LF[c] = f; return f


LIVE_CACHE = f"{SW}/state/xcoins/live_cache.pkl"


def live_signals_proc(coins, timeout: float = 120.0) -> dict:
    """live_signals in its own interpreter, the candle / funding cache kept on disk (LIVE_CACHE). In the live job's thread
    the ~1 s read took ~33 s (2026-10-30 16:15, 16:30: the feed parsing holds the interpreter lock). Falls back to the
    in-process read when the child fails."""
    import json, subprocess, tempfile
    out = tempfile.NamedTemporaryFile(suffix=".json", delete=False).name
    code = ("import sys, json; sys.path.insert(0, sys.argv[1]); from learn import xcoins as XC; XC._cache_io(False); "
            "r = XC.live_signals(json.loads(sys.argv[2])); XC._cache_io(True); json.dump(r, open(sys.argv[3], 'w'))")
    try:
        subprocess.run([sys.executable, "-c", code, os.path.join(SW, "lib"), json.dumps(list(coins)), out], cwd=SW, timeout=timeout,
                       check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return json.load(open(out))
    except Exception:  # noqa: BLE001
        return live_signals(coins)
    finally:
        try: os.remove(out)
        except OSError: pass


def _cache_io(save: bool) -> None:
    """Load (save=False) or write the live candle / funding cache. Never raises."""
    try:
        if save:
            tmp = LIVE_CACHE + ".tmp"; pd.to_pickle(dict(k=_LK, f=_LF), tmp); os.replace(tmp, LIVE_CACHE)
        elif os.path.exists(LIVE_CACHE):
            d = pd.read_pickle(LIVE_CACHE); _LK.update(d.get("k") or {}); _LF.update(d.get("f") or {})
    except Exception:  # noqa: BLE001
        pass


def live_signals(coins) -> dict:
    """The fade's position on the last closed HL 15m bar per extra coin (HL candles 40 d, HL funding, Binance 5m OI read as of
    5 minutes before the close like the replay and the zoo; the fade reads 4 bars of OI, the buckets 16). A new entry = position on the last bar != the bar before. Public data only."""
    from micro_scalp import data as D
    from zoo import live as L, registry as R
    s = R.load()[STRAT]; now = pd.Timestamp.now("UTC"); now_ms = int(now.timestamp() * 1000); out, status, crash = [], {}, []
    try:                                                     # BTC's 1h return per bar for the crash-day rule (2 days, topped-up reads)
        from learn import candles as KC
        bk = KC.get("BTC", "15m", 2, now_ms); btc1h = bk.close / bk.close.shift(4) - 1
    except Exception: btc1h = None   # noqa: BLE001

    def one(c):                                              # 4 coins at a time (2026-10-30: one by one took ~40 s of the ~88 s lag)
        try:
            f = _live_f(c, now_ms); k = _live_k(c, now_ms)
            k = k[k.index + pd.Timedelta("15min") <= now]
            df = L.frame(k, "15m", f, L.oi_hist(c, "15m"), L.OI_LAG["15m"])   # 2026-10-30: replay OI (close - 5 min), 5m points, ~15 h is enough
            pos = pd.Series(s["fn"](df, c, **s["params"]), index=df.index).fillna(0.0)
            hi, lo, cl = df.high, df.low, df.close
            tr = pd.concat([hi - lo, (hi - cl.shift()).abs(), (lo - cl.shift()).abs()], axis=1).max(axis=1)
            atr = float(tr.rolling(14).mean().iloc[-1] / cl.iloc[-1])
            p1, p0 = float(pos.iloc[-1]), float(pos.iloc[-2])
            status[c] = dict(bar=str(df.index[-1]), pos=p1, atr=round(atr, 6))
            from learn.features import frame_features
            fb = {k: str(v) for k, v in frame_features(df).iloc[-1].to_dict().items()}       # market buckets at the signal bar
            status[c]["buckets"] = fb
            if p1 != 0 and p1 != p0:
                out.append(dict(coin=c, side=int(np.sign(p1)), bar=str(df.index[-1]), close=float(cl.iloc[-1]), atr=atr, buckets=fb))
            if btc1h is not None:                            # crash day: z < -k now, BTC 1h < -btc, no entry in the 3 bars before
                z = cl.pct_change(4) / (cl.pct_change().rolling(2880, min_periods=500).std() * 2)
                cond = ((z < -CRASH["k"]) & (btc1h.reindex(cl.index) < -CRASH["btc"])).fillna(False).values
                if cond[-1] and not cond[-CRASH["H"]:-1].any():
                    crash.append(dict(coin=c, side=1, bar=str(df.index[-1]), close=float(cl.iloc[-1]), atr=atr, buckets=fb,
                                      z=round(float(z.iloc[-1]), 2), btc_1h=round(float(btc1h.reindex(cl.index).iloc[-1]), 5)))
        except Exception as e:   # noqa: BLE001
            status[c] = dict(error=f"{type(e).__name__}: {e}"[:120])
    with ThreadPoolExecutor(4) as pool: list(pool.map(one, coins))
    out.sort(key=lambda x: list(coins).index(x["coin"]))
    return dict(at=str(now), signals=out, status=status, crash=crash)


def frames_15m(coins, days: int = 4) -> dict:
    """HL 15m candles (open / high / low / close) per extra coin, for settling observe_extra ledger rows in bin/learn.py: the
    judge's frames cover the 6 base coins only, so without these an extra-coin row never settled (found 2026-10-22)."""
    import time
    from micro_scalp import data as D
    now_ms = int(time.time() * 1000); out = {}
    for c in coins:
        try:
            d = D._post({"type": "candleSnapshot", "req": {"coin": c, "interval": "15m", "startTime": now_ms - days * 86_400_000, "endTime": now_ms}})
            k = pd.DataFrame(d); k.index = pd.to_datetime(k.t, unit="ms", utc=True)
            out[c] = k[["o", "h", "l", "c"]].astype(float).rename(columns=dict(o="open", h="high", l="low", c="close"))
        except Exception: pass   # noqa: BLE001
        time.sleep(0.3)
    return out


def as_ledger_sig(x: dict, live_px: float | None, rule: dict | None, obs_id: str = OBS_ID) -> dict:
    """Ledger row input for an observed extra-coin entry (decision observe_extra: no plan, ever)."""
    import hashlib
    sid = hashlib.sha1((f"x|{x['coin']}|{x['side']}|{x['bar']}" + ("" if obs_id == OBS_ID else f"|{obs_id}")).encode()).hexdigest()[:12]
    cs = cost_side(x["coin"]) or 0.0
    return dict(signal_id=sid, symbol=x["coin"], side="long" if x["side"] > 0 else "short", strategy_id=[obs_id], decision="observe_extra",
                gates={}, expired=False, _px=live_px or x["close"], _atr=x["atr"], estimated_cost_bps=2 * cs * 1e4,
                exit_rule=None if not rule else dict(rule=rule))
