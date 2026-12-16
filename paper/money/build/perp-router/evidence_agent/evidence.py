"""Evidence collectors. Every item carries source + timestamp (provenance) so a decision can be replayed."""
import os, json, csv, datetime as dt, urllib.request
ROOT = os.environ.get("MONEY_ROOT", "/workspace/money")
def now(): return dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds")
def _hl(body):
    req = urllib.request.Request("https://api.hyperliquid.xyz/info", data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=20) as r: return json.loads(r.read())
def hl_market(coins):
    """Live HL funding (hourly), OI, mark, 24h change."""
    meta, ctx = _hl({"type": "metaAndAssetCtxs"}); out = {}
    for u, x in zip(meta["universe"], ctx):
        if u["name"] in coins:
            mark, prev = float(x["markPx"]), float(x["prevDayPx"] or x["markPx"])
            out[u["name"]] = dict(source="hyperliquid:metaAndAssetCtxs", ts=now(), funding_1h=float(x["funding"]), funding_apr=float(x["funding"]) * 8760,
                                  oi_usd=float(x["openInterest"]) * mark, mark=mark, chg24h=mark / prev - 1 if prev else 0.0)
    return out
def liq_signals():
    """Latest liquidation-cascade-fade state from the 15m signal loop (backtest/signals.py)."""
    p = f"{ROOT}/backtest/state/open_positions.json"; log = f"{ROOT}/backtest/state/signals_loop.log"
    opens = json.load(open(p)) if os.path.exists(p) else []
    last = {}
    if os.path.exists(log):
        for line in open(log).readlines()[-60:]:
            if "| signal:" in line:
                parts = line.split(); last[parts[2]] = dict(source="backtest/signals.py", line=line.strip())
    return dict(open=opens, last=last)
def funding_arb_state():
    """Cross-venue funding arb sleeve of the compound engine (compound/paper_run.py, params validated OOS)."""
    p = f"{ROOT}/compound/state/engine_state.json"
    if not os.path.exists(p): return None
    s = json.load(open(p)); return dict(source="compound/paper_run.py", ts=s.get("last_hour"), cur_pair_idx=s.get("cur"), notional=s.get("N"), funding_pnl=s.get("F"), events=s.get("ev"))
def funding_events(n=20):
    p = f"{ROOT}/compound/state/events.csv"
    if not os.path.exists(p): return []
    return list(csv.DictReader(open(p)))[-n:]
