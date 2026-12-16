"""Read-only tracking: real accounts by public address, smart-money wallets, yield candidates. No keys, no signing.

  hl_account(address)        HL info clearinghouseState + spotClearinghouseState (positions, margin, USDC)
  lighter_account(l1)        Lighter GET account?by=l1_address (collateral, positions per sub-account)
  evm_balances(address)      ETH + native USDC on Ethereum / Base / Arbitrum through public RPC (USDC addresses from
                             Circle's page, the same rows as swan lib/token-canon.mjs, read 2026-10-20)
  smart_money()              HL public leaderboard -> consistent profitable non-market-maker wallets -> their open positions
                             -> per-coin consensus (who is long / short and how much)
  yield_candidates()         swan local yield map (127.0.0.1:8019), passing rows only
"""
from __future__ import annotations
import time
import requests

LIVE = False
S = requests.Session(); S.headers["User-Agent"] = "swan-paper-track/0.1"
HL = "https://api.hyperliquid.xyz/info"
LIGHTER = "https://mainnet.zklighter.elliot.ai/api/v1"
RPC = {"Ethereum": "https://ethereum-rpc.publicnode.com", "Base": "https://base-rpc.publicnode.com",
       "Arbitrum": "https://arbitrum-one-rpc.publicnode.com"}
USDC = {"Ethereum": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", "Base": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        "Arbitrum": "0xaf88d065e77c8cC2239327C5EDb3A432268e5831"}
YIELD_API = "http://127.0.0.1:8019/api/yields/map"


def _hl(body):
    r = S.post(HL, json=body, timeout=20); r.raise_for_status(); return r.json()


def hl_account(address: str) -> dict:
    c = _hl({"type": "clearinghouseState", "user": address}); sp = _hl({"type": "spotClearinghouseState", "user": address})
    ms = c.get("marginSummary") or {}
    pos = []
    for a in c.get("assetPositions") or []:
        p = a.get("position") or {}
        if not float(p.get("szi") or 0): continue
        pos.append(dict(symbol=p["coin"], qty=float(p["szi"]), entry=float(p.get("entryPx") or 0), value=float(p.get("positionValue") or 0),
                        upnl=float(p.get("unrealizedPnl") or 0), lev=(p.get("leverage") or {}).get("value"),
                        liq=float(p["liquidationPx"]) if p.get("liquidationPx") else None))
    spot = {b["coin"]: float(b["total"]) for b in sp.get("balances") or [] if float(b.get("total") or 0)}
    return dict(venue="hyperliquid", equity=float(ms.get("accountValue") or 0), margin_used=float(ms.get("totalMarginUsed") or 0),
                withdrawable=float(c.get("withdrawable") or 0), positions=pos, spot=spot)


def lighter_account(l1_address: str) -> dict:
    r = S.get(f"{LIGHTER}/account", params={"by": "l1_address", "value": l1_address}, timeout=20); r.raise_for_status()
    accs = r.json().get("accounts") or []
    out = dict(venue="lighter", equity=0.0, positions=[], accounts=[])
    for a in accs:
        out["accounts"].append(a.get("index")); out["equity"] += float(a.get("total_asset_value") or a.get("collateral") or 0)
        for p in a.get("positions") or []:
            q = float(p.get("position") or 0) * (1 if int(p.get("sign", 1)) >= 0 else -1)
            if q: out["positions"].append(dict(symbol=p.get("symbol"), qty=q, entry=float(p.get("avg_entry_price") or 0),
                                              value=float(p.get("position_value") or 0), upnl=float(p.get("unrealized_pnl") or 0)))
    return out


def _rpc(chain, method, params):
    r = S.post(RPC[chain], json=dict(jsonrpc="2.0", id=1, method=method, params=params), timeout=15); r.raise_for_status()
    j = r.json()
    if "error" in j: raise RuntimeError(j["error"])
    return j["result"]


def evm_balances(address: str) -> dict:
    out = {}
    data = "0x70a08231" + address.lower().replace("0x", "").rjust(64, "0")
    for chain in RPC:
        try:
            eth = int(_rpc(chain, "eth_getBalance", [address, "latest"]), 16) / 1e18
            usdc = int(_rpc(chain, "eth_call", [dict(to=USDC[chain], data=data), "latest"]), 16) / 1e6
            out[chain] = dict(eth=eth, usdc=usdc)
        except Exception as e:  # noqa: BLE001
            out[chain] = dict(error=f"{type(e).__name__}: {e}")
    return dict(venue="evm", balances=out)


# ---------------- smart money (HL public leaderboard) ----------------
SM_RULE = dict(min_account=250_000, min_month_roi=0.05, max_month_turnover=60.0, top=40)


def _win(r, name):
    for w, v in r.get("windowPerformances") or []:
        if w == name: return {k: float(x or 0) for k, x in v.items()}
    return dict(pnl=0.0, roi=0.0, vlm=0.0)


def smart_wallets(rule=SM_RULE) -> list:
    """Profitable on day-to-all-time windows that matter (week, month, allTime > 0), sized, and not a market maker
    (month volume / account value under max_month_turnover). Ranked by month PnL."""
    rows = S.get("https://stats-data.hyperliquid.xyz/Mainnet/leaderboard", timeout=90).json().get("leaderboardRows") or []
    keep = []
    for r in rows:
        av = float(r.get("accountValue") or 0)
        if av < rule["min_account"]: continue
        wk, mo, at = _win(r, "week"), _win(r, "month"), _win(r, "allTime")
        if wk["pnl"] <= 0 or mo["pnl"] <= 0 or at["pnl"] <= 0 or mo["roi"] < rule["min_month_roi"]: continue
        if mo["vlm"] / av > rule["max_month_turnover"]: continue
        keep.append(dict(address=r["ethAddress"], name=r.get("displayName"), account=av, week_pnl=wk["pnl"], month_pnl=mo["pnl"],
                         month_roi=mo["roi"], all_pnl=at["pnl"], turnover=round(mo["vlm"] / av, 2)))
    keep.sort(key=lambda x: -x["month_pnl"])
    return keep[: rule["top"]]


def smart_money(rule=SM_RULE) -> dict:
    ws = smart_wallets(rule); cons = {}
    for w in ws:
        try: a = hl_account(w["address"])
        except Exception as e:  # noqa: BLE001
            w["error"] = str(e); continue
        w["positions"] = a["positions"]; w["equity"] = a["equity"]
        w["gross_lev"] = round(sum(abs(p["value"]) for p in a["positions"]) / a["equity"], 2) if a["equity"] else None
        for p in a["positions"]:
            c = cons.setdefault(p["symbol"], dict(long_usd=0.0, short_usd=0.0, n_long=0, n_short=0))
            if p["qty"] > 0: c["long_usd"] += abs(p["value"]); c["n_long"] += 1
            else: c["short_usd"] += abs(p["value"]); c["n_short"] += 1
        time.sleep(0.25)
    for c in cons.values():
        tot = c["long_usd"] + c["short_usd"]
        c["net_usd"] = c["long_usd"] - c["short_usd"]; c["bias"] = round(c["net_usd"] / tot, 3) if tot else 0.0; c["n"] = c["n_long"] + c["n_short"]
    return dict(at=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), rule=rule, wallets=ws,
                consensus=dict(sorted(cons.items(), key=lambda kv: -(kv[1]["long_usd"] + kv[1]["short_usd"]))))


def yield_candidates(amount=10_000, rows=40) -> dict:
    r = S.get(YIELD_API, params=dict(view="move", amt=amount, rows=rows), timeout=20); r.raise_for_status()
    return r.json()
