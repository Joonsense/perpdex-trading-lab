"""fcopp order sidecar (owner 2026-11-19 "신호가 있으면 실제 트레이딩도 할수있도록").

Signs and sends orders with the official venue SDKs only (lighter-sdk, x10-python-trading-starknet). The node side
(lib/fcopp/exec.mjs) decides what to trade; this file only turns one request into signed venue orders.

Call: uv run --project scripts/fcexec python scripts/fcexec/fcexec.py < request.json  -> one JSON object on stdout.
Request: {"cmd": "markets"|"state"|"order"|"fills", "venue": "lighter"|"extended"|"binance"|"bybit"|"pacifica"|"ondo" (hyperliquid orders only), "syms": [...], "orders": [...], "send": false}
Order:   {"sym": venue symbol, "side": "buy"|"sell", "size": venue units (str), "limit_px": str, "reduce_only": bool,
          "client_id": str}
Orders are always limit IOC at limit_px (the caller caps slippage there). Nothing is sent unless "send" is true AND
FCEXEC_SEND=1 is in the environment (set only by the node runner when exec.json is armed live).

Keys come from the environment only (the runner loads ~/.perpdex-lab/trade.env), never from argv, files in the repo
or stdout. Lighter: LIGHTER_ACCOUNT_INDEX, LIGHTER_API_KEY_INDEX, LIGHTER_API_PRIVATE_KEY. Extended: EXTENDED_API_KEY,
EXTENDED_STARK_PUBLIC_KEY, EXTENDED_STARK_PRIVATE_KEY, EXTENDED_VAULT. Binance: BINANCE_API_KEY, BINANCE_API_SECRET. Bybit:
BYBIT_API_KEY, BYBIT_API_SECRET (fills = read only trade history, 7 days a query). Pacifica: PACIFICA_WALLET, PACIFICA_AGENT_WALLET,
PACIFICA_AGENT_PRIVATE (agent key, cannot withdraw). Ondo:
ONDO_API_KEY_ID, ONDO_API_SECRET (HMAC, trade only key). Use trade only API keys; withdrawals stay manual.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
import sys
import time
import urllib.request
from decimal import ROUND_CEILING, ROUND_DOWN, ROUND_FLOOR, Decimal

LIGHTER_URL = "https://mainnet.zklighter.elliot.ai"

# Global live kill switch (owner 2026-12-03, ops review B9). Every signed order from every worktree and launchd job goes
# through this file, so one flag file outside the repos stops new risk everywhere: `touch ~/.perpdex-lab/KILL`, resume with
# `rm ~/.perpdex-lab/KILL`. While it exists an order request is refused unless every order in it is reduce_only (closing an open
# position must stay possible), and levcfg sends are refused. Cancels, reads and unsent dry runs are untouched.
KILL_FILE = os.environ.get("FC_KILL_FILE") or os.path.join(os.path.expanduser("~"), ".perpdex-lab", "KILL")


def kill_reason(req: dict, send: bool) -> str | None:
    if not send or not os.path.exists(KILL_FILE):
        return None
    cmd = req.get("cmd")
    if cmd == "levcfg":
        return f"KILL switch on ({KILL_FILE}): leverage change refused"
    if cmd == "order":
        risky = [o.get("client_id") for o in (req.get("orders") or []) if not o.get("reduce_only")]
        if risky:
            return f"KILL switch on ({KILL_FILE}): {len(risky)} new risk order(s) refused, reduce_only only"
    return None
UA = {"User-Agent": "fcexec/0.1", "Accept": "application/json"}


def out(obj) -> None:
    sys.stdout.write(json.dumps(obj, default=str))
    sys.stdout.flush()


def get_json(url: str, timeout: float = 10.0):
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode())


def q_step(x: Decimal, step: Decimal, mode) -> Decimal:
    return (x / step).to_integral_value(rounding=mode) * step


def round_order(o: dict, m: dict) -> dict:
    """Size down to the size step; price toward the passive side (buy floor, sell ceil) so the cap is never crossed."""
    size = q_step(Decimal(str(o["size"])), m["size_step"], ROUND_DOWN)
    px = q_step(Decimal(str(o["limit_px"])), m["px_step"], ROUND_FLOOR if o["side"] == "buy" else ROUND_CEILING)
    problems = []
    if size <= 0 or size < m["min_size"]:
        problems.append(f"size {size} below min {m['min_size']}")
    if m.get("min_notional") and size * px < m["min_notional"]:
        problems.append(f"notional {size * px} below min {m['min_notional']}")
    return {**o, "size": size, "limit_px": px, "problems": problems}


def need_env(names: list[str]) -> list[str]:
    return [n for n in names if not os.environ.get(n)]


# ── Lighter ─────────────────────────────────────────────────
LIGHTER_KEYS = ["LIGHTER_ACCOUNT_INDEX", "LIGHTER_API_KEY_INDEX", "LIGHTER_API_PRIVATE_KEY"]


def lighter_markets() -> dict:
    d = get_json(f"{LIGHTER_URL}/api/v1/orderBookDetails")
    res = {}
    for x in d.get("order_book_details", []):
        if x.get("market_type") != "perp" or x.get("status") != "active":
            continue
        sd, pd = int(x["size_decimals"]), int(x["price_decimals"])
        res[x["symbol"]] = {"market_id": int(x["market_id"]), "size_decimals": sd, "price_decimals": pd,
                            "size_step": Decimal(1).scaleb(-sd), "px_step": Decimal(1).scaleb(-pd),
                            "min_size": Decimal(x["min_base_amount"]), "min_notional": Decimal(x["min_quote_amount"])}
    return res


def lighter_state(syms=None) -> dict:
    idx = int(os.environ["LIGHTER_ACCOUNT_INDEX"])
    d = get_json(f"{LIGHTER_URL}/api/v1/account?by=index&value={idx}")
    # fc-plan stage 1 item 4: no account in the answer is a failed read (unknown), not an empty account
    if not isinstance(d, dict) or not d.get("accounts"):
        raise RuntimeError(f"lighter state unknown: no account in answer {str(d)[:120]}")
    a = d["accounts"][0]
    pos = {}
    for p in a.get("positions", []):
        size = Decimal(str(p.get("position", "0"))) * int(p.get("sign", 1) or 1)
        if size != 0 and (not syms or p.get("symbol") in syms):
            imf = float(p.get("initial_margin_fraction") or 0)  # percent, 20.00 = 5x (2026-11-22 leverage in the record)
            pos[p["symbol"]] = {"size": size, "entry_px": p.get("avg_entry_price"), "lev": round(100 / imf, 2) if imf > 0 else None}
    return {"equity": a.get("total_asset_value"), "collateral": a.get("collateral"), "positions": pos}


async def lighter_orders(orders: list[dict], send: bool) -> list[dict]:
    import lighter

    mk = lighter_markets()
    keys_missing = need_env(LIGHTER_KEYS)
    rows = []
    for o in orders:
        m = mk.get(o["sym"])
        rows.append({"o": o, "m": m, "r": round_order(o, m) if m else None})
    results = []
    if keys_missing:
        for x in rows:
            results.append({"client_id": x["o"]["client_id"], "status": "unsigned", "keys_missing": keys_missing,
                            **({"error": "unknown market"} if not x["m"] else {"size": x["r"]["size"], "limit_px": x["r"]["limit_px"], "problems": x["r"]["problems"]})})
        return results
    client = lighter.SignerClient(url=LIGHTER_URL, account_index=int(os.environ["LIGHTER_ACCOUNT_INDEX"]),
                                  api_private_keys={int(os.environ["LIGHTER_API_KEY_INDEX"]): os.environ["LIGHTER_API_PRIVATE_KEY"]})
    try:
        err = client.check_client()
        if err:
            return [{"client_id": x["o"]["client_id"], "status": "error", "error": f"key check: {err}"} for x in rows]
        before = lighter_state([x["o"]["sym"] for x in rows])["positions"] if send else {}
        for x in rows:
            o, m, r = x["o"], x["m"], x["r"]
            if not m or r["problems"]:
                results.append({"client_id": o["client_id"], "status": "rejected", "error": "unknown market" if not m else "; ".join(r["problems"])})
                continue
            base = int(r["size"].scaleb(m["size_decimals"]))
            px = int(r["limit_px"].scaleb(m["price_decimals"]))
            coid = int(hashlib.sha256(o["client_id"].encode()).hexdigest()[:10], 16)  # deterministic, < 2^40
            args = dict(market_index=m["market_id"], client_order_index=coid, base_amount=base, price=px,
                        is_ask=o["side"] == "sell", order_type=client.ORDER_TYPE_LIMIT,
                        time_in_force=client.ORDER_TIME_IN_FORCE_IMMEDIATE_OR_CANCEL,
                        reduce_only=bool(o.get("reduce_only")), order_expiry=client.DEFAULT_IOC_EXPIRY)
            if not send:
                _, tx_info, tx_hash, e = client.sign_create_order(**args, nonce=0, api_key_index=int(os.environ["LIGHTER_API_KEY_INDEX"]))
                results.append({"client_id": o["client_id"], "status": "signed" if not e else "error", "error": e,
                                "size": r["size"], "limit_px": r["limit_px"], "tx_hash": tx_hash})
                continue
            _, resp, e = await client.create_order(**args)
            results.append({"client_id": o["client_id"], "status": "sent" if not e else "error", "error": e,
                            "size": r["size"], "limit_px": r["limit_px"], "tx_hash": getattr(resp, "tx_hash", None)})
        if send:
            # fills from the position change; poll up to ~8 s (standard accounts have a 300 ms taker delay and the
            # tx is sequenced after create_order returns). An IOC that has not filled by then has expired.
            syms = [x["o"]["sym"] for x, r in zip(rows, results) if r.get("status") == "sent"]
            delta, read_ok = {}, not syms
            for _ in range(8):
                await asyncio.sleep(1.0)
                try:
                    after = lighter_state(syms)["positions"] if syms else {}
                except Exception:  # noqa: BLE001  fc-plan item 4: a failed read after a send is not "no fill"
                    continue
                read_ok = True
                delta = {s: after.get(s, {}).get("size", Decimal(0)) - before.get(s, {}).get("size", Decimal(0)) for s in syms}
                if all(v != 0 for v in delta.values()):
                    break
            for res, x in zip(results, rows):
                if res.get("status") == "sent":
                    res["filled"] = delta.get(x["o"]["sym"], Decimal(0)) if read_ok else None
                    res["fill_src"] = "position_delta" if read_ok else "unknown"
        return results
    finally:
        await client.close()


# ── Extended ────────────────────────────────────────────────
EXTENDED_KEYS = ["EXTENDED_API_KEY", "EXTENDED_STARK_PUBLIC_KEY", "EXTENDED_STARK_PRIVATE_KEY", "EXTENDED_VAULT"]


def extended_market_row(mm) -> dict:
    tc = mm.trading_config
    return {"name": mm.name, "size_step": tc.min_order_size_change, "px_step": tc.min_price_change,
            "min_size": tc.min_order_size, "min_notional": None, "is_rfq": bool(getattr(mm, "is_rfq", False))}


def extended_client():
    from x10.clients.rest import RestApiClient
    from x10.config import MAINNET_CONFIG
    from x10.core.stark_account import StarkPerpetualAccount

    acct = None
    if not need_env(EXTENDED_KEYS):
        acct = StarkPerpetualAccount(vault=int(os.environ["EXTENDED_VAULT"]), private_key=os.environ["EXTENDED_STARK_PRIVATE_KEY"],
                                     public_key=os.environ["EXTENDED_STARK_PUBLIC_KEY"], api_key=os.environ["EXTENDED_API_KEY"])
    return RestApiClient(MAINNET_CONFIG, acct), acct


async def extended_state(syms=None) -> dict:
    client, _ = extended_client()
    try:
        try:
            bal = (await client.account.get_balance()).data
            equity, available = bal.equity, bal.available_for_trade
        except Exception as e:  # noqa: BLE001 - Extended answers 404 for an account with no balance yet (venuecheck 2026-11-20)
            if "404" not in str(e):
                raise
            equity, available = Decimal(0), Decimal(0)
        pos = {}
        for p in (await client.account.get_positions()).data or []:
            if not syms or p.market in syms:
                sgn = 1 if str(p.side).upper().endswith("LONG") else -1
                pos[p.market] = {"size": p.size * sgn, "entry_px": p.open_price, "lev": float(p.leverage) if getattr(p, "leverage", None) else None}
        return {"equity": equity, "available": available, "positions": pos}
    finally:
        await client.close()


async def extended_orders(orders: list[dict], send: bool) -> list[dict]:
    from datetime import timedelta

    from x10.config import MAINNET_CONFIG
    from x10.models.order import OrderSide, TimeInForce
    from x10.signing.order_object import create_order_object
    from x10.utils.date import utc_now

    client, acct = extended_client()
    try:
        markets = await client.info.get_markets_dict()
        results = []
        fees = {}
        if acct:
            names = sorted({o["sym"] for o in orders if o["sym"] in markets})
            if names:
                for f in (await client.account.get_fees(market_names=names)).data or []:
                    fees[f.market] = f.taker_fee_rate
        for o in orders:
            mm = markets.get(o["sym"])
            if not mm:
                results.append({"client_id": o["client_id"], "status": "rejected", "error": "unknown market"})
                continue
            if getattr(mm, "is_rfq", False):
                # SDK place_order routes RFQ markets to /user/order/rfq: the IOC is accepted and never fills, so the other
                # leg would be naked (venuecheck 2026-11-20, 339 RFQ markets on mainnet)
                results.append({"client_id": o["client_id"], "status": "rejected", "error": "rfq market: IOC accepted but never fills"})
                continue
            r = round_order(o, extended_market_row(mm))
            if r["problems"]:
                results.append({"client_id": o["client_id"], "status": "rejected", "error": "; ".join(r["problems"])})
                continue
            if not acct:
                results.append({"client_id": o["client_id"], "status": "unsigned", "keys_missing": need_env(EXTENDED_KEYS),
                                "size": r["size"], "limit_px": r["limit_px"]})
                continue
            side = OrderSide.BUY if o["side"] == "buy" else OrderSide.SELL
            kw = dict(amount_of_synthetic=r["size"], price=r["limit_px"], side=side, time_in_force=TimeInForce.IOC,
                      external_id=o["client_id"], reduce_only=bool(o.get("reduce_only")), taker_fee=fees.get(o["sym"], Decimal("0.00025")))
            if not send:
                order = create_order_object(account=acct, market=mm, starknet_domain=MAINNET_CONFIG.signing.starknet_domain,
                                            expire_time=utc_now() + timedelta(hours=1), order_external_id=o["client_id"],
                                            **{k: v for k, v in kw.items() if k != "external_id"})
                results.append({"client_id": o["client_id"], "status": "signed", "size": r["size"], "limit_px": r["limit_px"],
                                "settlement": bool(order.settlement)})
                continue
            try:
                placed = await client.place_order(market_name=o["sym"], **kw)
                results.append({"client_id": o["client_id"], "status": "sent", "venue_order_id": placed.data.id,
                                "size": r["size"], "limit_px": r["limit_px"]})
            except Exception as e:  # noqa: BLE001 - one failed leg must still report
                results.append({"client_id": o["client_id"], "status": "error", "error": str(e)[:300]})
        if send:
            for res in results:
                if res.get("status") != "sent":
                    continue
                try:
                    od = []
                    for _ in range(8):  # IOC reaches a final status quickly; poll up to ~8 s
                        await asyncio.sleep(1.0)
                        od = (await client.account.get_order_by_external_id(res["client_id"])).data or []
                        if od and str(od[0].status).upper().split(".")[-1] in ("FILLED", "CANCELLED", "REJECTED", "EXPIRED"):
                            break
                    if od:
                        res["filled"] = (od[0].filled_qty or Decimal(0)) * (1 if od[0].side == OrderSide.BUY else -1)
                        res["avg_px"] = od[0].average_price
                        res["order_status"] = str(od[0].status)
                        res["fill_src"] = "order"
                except Exception as e:  # noqa: BLE001
                    res["fill_error"] = str(e)[:200]
        return results
    finally:
        await client.close()


# ── Hyperliquid (orders only; reads run in node through lib/hl-info.mjs) ────────
HYPERLIQUID_KEYS = ["HYPERLIQUID_AGENT_ADDRESS", "HYPERLIQUID_AGENT_PRIVATE"]


def hl_px(px: Decimal, sz_dec: int, side: str) -> Decimal:
    """HL price rule: at most 5 significant figures and at most (6 - szDecimals) decimals, integers always allowed.
    Buy rounds down, sell rounds up, so the IOC cap is never crossed."""
    if px <= 0:
        return px
    if px == px.to_integral_value():
        return px
    decimals = max(0, min(6 - sz_dec, 4 - px.adjusted()))
    return q_step(px, Decimal(1).scaleb(-decimals), ROUND_FLOOR if side == "buy" else ROUND_CEILING)


def hyperliquid_orders(orders: list[dict], send: bool, master: str | None, meta: dict) -> list[dict]:
    uni = {u["name"]: u for u in (meta or {}).get("universe", [])}
    miss = need_env(HYPERLIQUID_KEYS)
    rounded, results = [], []
    for o in orders:
        u = uni.get(o["sym"])
        if not u or u.get("isDelisted"):
            results.append({"client_id": o["client_id"], "status": "rejected", "error": "unknown market"})
            continue
        d = int(u["szDecimals"])
        size = q_step(Decimal(str(o["size"])), Decimal(1).scaleb(-d), ROUND_DOWN)
        px = hl_px(Decimal(str(o["limit_px"])), d, o["side"])
        problems = []
        if size <= 0:
            problems.append(f"size {size} below step")
        # HL takes a reduce-only order under $10 (closing a leftover after a partial IOC fill); opens keep the $10 floor
        if size * px < 10 and not o.get("reduce_only"):
            problems.append(f"notional {size * px} below min 10")
        if problems:
            results.append({"client_id": o["client_id"], "status": "rejected", "error": "; ".join(problems)})
            continue
        if miss or not master:
            results.append({"client_id": o["client_id"], "status": "unsigned", "keys_missing": miss or ["master"], "size": size, "limit_px": px})
            continue
        rounded.append((o, size, px))
        results.append({"client_id": o["client_id"], "status": "signed", "size": size, "limit_px": px})
    if not rounded or not send:
        return results

    from eth_account import Account
    from hyperliquid.exchange import Exchange
    from hyperliquid.utils import constants
    from hyperliquid.utils.types import Cloid

    wallet = Account.from_key(os.environ["HYPERLIQUID_AGENT_PRIVATE"])
    ex = Exchange(wallet, constants.MAINNET_API_URL, meta={"universe": list(uni.values())}, account_address=master,
                  spot_meta={"tokens": [], "universe": []})
    reqs = [{"coin": o["sym"], "is_buy": o["side"] == "buy", "sz": float(size), "limit_px": float(px),
             "order_type": {"limit": {"tif": "Ioc"}}, "reduce_only": bool(o.get("reduce_only")),
             "cloid": Cloid("0x" + hashlib.sha256(o["client_id"].encode()).hexdigest()[:32])} for o, size, px in rounded]
    by_id = {r["client_id"]: r for r in results}
    try:
        resp = ex.bulk_orders(reqs)
    except Exception as e:  # noqa: BLE001 - report every leg as error, never raise past the batch
        for o, _, _ in rounded:
            by_id[o["client_id"]].update(status="error", error=str(e)[:300])
        return results
    statuses = (((resp or {}).get("response") or {}).get("data") or {}).get("statuses") if isinstance(resp, dict) and resp.get("status") == "ok" else None
    for i, (o, _, _) in enumerate(rounded):
        r = by_id[o["client_id"]]
        st = statuses[i] if statuses and i < len(statuses) else None
        if st is None:
            r.update(status="error", error=str(resp)[:300])
        elif "filled" in st:
            f = st["filled"]
            sz = Decimal(str(f.get("totalSz", "0")))
            r.update(status="sent", venue_order_id=f.get("oid"), filled=sz if o["side"] == "buy" else -sz,
                     avg_px=Decimal(str(f.get("avgPx", "0"))), fill_src="order")
        elif "resting" in st:  # IOC should never rest; report it so reconcile catches it
            r.update(status="sent", venue_order_id=st["resting"].get("oid"), filled=Decimal(0), order_status="resting")
        elif "error" in st:
            r.update(status="error", error=str(st["error"])[:300], filled=Decimal(0))
        else:
            r.update(status="error", error=str(st)[:300])
    return results


# ── read only fills (real trade history, owner 2026-11-21 "실거래 거래내역 ... db 에 누적") ────────
# One normalized row per venue fill: {fill_id, order_id, client_id, sym, side, size, px, usd, fee_usd, pnl_usd, is_taker, at, kind}.
# Read only: an auth token or API key read, never a signed order. since_ms stops paging once fills are older.
FILL_PAGES = 20


def _dec(x) -> str | None:
    return None if x is None else str(x)


async def lighter_fills(since_ms: int = 0) -> list[dict]:
    import lighter

    idx = int(os.environ["LIGHTER_ACCOUNT_INDEX"])
    client = lighter.SignerClient(url=LIGHTER_URL, account_index=idx,
                                  api_private_keys={int(os.environ["LIGHTER_API_KEY_INDEX"]): os.environ["LIGHTER_API_PRIVATE_KEY"]})
    try:
        token, err = client.create_auth_token_with_expiry(api_key_index=int(os.environ["LIGHTER_API_KEY_INDEX"]))
        if err:
            raise RuntimeError(f"auth token: {err}")
        api = lighter.OrderApi(client.api_client)
        rows, cursor = [], None
        for _ in range(FILL_PAGES):
            r = await api.trades(sort_by="timestamp", limit=100, authorization=token, account_index=idx, sort_dir="desc", cursor=cursor)
            ts = r.trades or []
            for t in ts:
                buy = t.bid_account_id == idx
                taker = (t.is_maker_ask and buy) or (not t.is_maker_ask and not buy)
                fee_raw = t.taker_fee if taker else t.maker_fee
                usd = Decimal(t.usd_amount)
                rows.append({"fill_id": t.trade_id_str or str(t.trade_id), "order_id": (t.bid_id_str if buy else t.ask_id_str) or str(t.bid_id if buy else t.ask_id),
                             "client_id": t.bid_client_id_str if buy else t.ask_client_id_str, "sym": t.market_symbol, "side": "buy" if buy else "sell",
                             "size": t.size, "px": t.price, "usd": str(usd),
                             # fee is an integer rate in units of 1e-6 (0 on standard accounts)
                             "fee_usd": str(usd * Decimal(fee_raw or 0) / Decimal(1_000_000)), "fee_raw": fee_raw,
                             "pnl_usd": t.bid_account_pnl if buy else t.ask_account_pnl, "is_taker": taker,
                             "at": int(t.timestamp), "kind": t.type})
            cursor = getattr(r, "next_cursor", None)
            if not ts or not cursor or min(int(t.timestamp) for t in ts) < since_ms:
                break
        return [x for x in rows if x["at"] >= since_ms]
    finally:
        await client.close()


async def extended_fills(since_ms: int = 0) -> list[dict]:
    client, acct = extended_client()
    if not acct:
        raise RuntimeError("extended keys missing")
    try:
        rows, cursor = [], None
        for _ in range(FILL_PAGES):
            r = await client.account.get_trades(cursor=cursor, limit=100)
            ts = r.data or []
            rows.extend(ts)
            cursor = getattr(getattr(r, "pagination", None), "cursor", None)
            if not ts or not cursor or min(t.created_time for t in ts) < since_ms or len(ts) < 100:
                break
        rows = [t for t in rows if t.created_time >= since_ms]
        # order id -> external id (our client_id) from order history
        ext, cursor = {}, None
        want = {t.order_id for t in rows}
        for _ in range(FILL_PAGES):
            if not want - set(ext):
                break
            r = await client.account.get_orders_history(cursor=cursor, limit=100)
            os_ = r.data or []
            for o in os_:
                ext[o.id] = o.external_id
            cursor = getattr(getattr(r, "pagination", None), "cursor", None)
            if not os_ or not cursor or len(os_) < 100:
                break
        # venue realised pnl per closed position, attached to the fill that closed it (same market, closest time)
        pos = []
        try:
            pos = (await client.account.get_positions_history(limit=100)).data or []
        except Exception:  # noqa: BLE001 - pnl is a cross check only
            pos = []
        out_ = []
        for t in rows:
            side = str(t.side).upper().split(".")[-1].lower()
            out_.append({"fill_id": str(t.id), "order_id": str(t.order_id), "client_id": ext.get(t.order_id), "sym": t.market, "side": side,
                         "size": _dec(t.qty), "px": _dec(t.price), "usd": _dec(t.value), "fee_usd": _dec(t.fee), "pnl_usd": None,
                         "is_taker": bool(t.is_taker), "at": int(t.created_time), "kind": str(t.trade_type).split(".")[-1].lower()})
        closed = [{"market": p.market, "side": str(p.side).split(".")[-1].lower(), "size": _dec(p.size), "open_px": _dec(p.open_price),
                   "exit_px": _dec(p.exit_price), "pnl_usd": _dec(p.realised_pnl), "opened": p.created_time, "closed": p.closed_time,
                   "exit_type": None if p.exit_type is None else str(p.exit_type).split(".")[-1].lower()} for p in pos if p.closed_time]
        return {"fills": out_, "positions": closed}
    finally:
        await client.close()


# ── Binance USDⓈ-M and Bybit V5 (2026-11-22 "잔액이 있는 모든 거래소는 언제든지 진입") ─────────
# Plain HMAC REST (no SDK), same signing as scripts/venuecheck/venuecheck.py. Symbols are venue symbols (BTCUSDC,
# 1000PEPEUSDT); the node side maps HL coins to them. Orders are limit IOC; filled qty and avg price come back in the
# order response (Binance newOrderRespType=RESULT) or from one order read (Bybit).
import hmac  # noqa: E402
import urllib.error  # noqa: E402
import urllib.parse  # noqa: E402

BINANCE_URL = "https://fapi.binance.com"
BYBIT_URL = "https://api.bybit.com"
BINANCE_KEYS = ["BINANCE_API_KEY", "BINANCE_API_SECRET"]
BYBIT_KEYS = ["BYBIT_API_KEY", "BYBIT_API_SECRET"]


def http_raw(method: str, url: str, headers: dict | None = None, data: bytes | None = None, timeout: float = 10.0):
    req = urllib.request.Request(url, headers={**UA, **(headers or {})}, data=data, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            st, txt = r.status, r.read().decode()
    except urllib.error.HTTPError as e:
        st, txt = e.code, e.read().decode()
    try:
        return st, json.loads(txt)
    except ValueError:
        return st, {"text": txt[:300]}


def bn_req(method: str, path: str, params: dict | None = None, signed: bool = True):
    p = dict(params or {})
    if signed:
        p.update({"timestamp": int(time.time() * 1000), "recvWindow": 10000})
    qs = urllib.parse.urlencode({k: (str(v).lower() if isinstance(v, bool) else v) for k, v in p.items()})
    h = {}
    if signed:
        qs += "&signature=" + hmac.new(os.environ["BINANCE_API_SECRET"].encode(), qs.encode(), hashlib.sha256).hexdigest()
        h["X-MBX-APIKEY"] = os.environ["BINANCE_API_KEY"]
    return http_raw(method, f"{BINANCE_URL}{path}?{qs}", h)


def bn_get(path: str, params: dict | None = None, signed: bool = True):
    st, d = bn_req("GET", path, params, signed)
    if st != 200:
        raise RuntimeError(f"binance {path} {st}: {str(d)[:200]}")
    return d


def binance_markets(syms) -> dict:
    rows = {}
    for m in bn_get("/fapi/v1/exchangeInfo", signed=False).get("symbols") or []:
        if m.get("contractType") != "PERPETUAL" or m.get("status") != "TRADING":
            continue
        f = {x["filterType"]: x for x in m["filters"]}
        rows[m["symbol"]] = {"size_step": Decimal(f["LOT_SIZE"]["stepSize"]), "px_step": Decimal(f["PRICE_FILTER"]["tickSize"]),
                             "min_size": Decimal(f["LOT_SIZE"]["minQty"]), "min_notional": Decimal((f.get("MIN_NOTIONAL") or {}).get("notional") or 0)}
    return {s: rows.get(s) for s in syms}


def binance_state() -> dict:
    acct = bn_get("/fapi/v3/account")
    bal = {a["asset"]: a for a in bn_get("/fapi/v3/balance")}
    eq = Decimal(acct.get("totalMarginBalance") or 0)
    stab = [bal[a] for a in ("USDT", "USDC") if a in bal]
    # single asset mode (owner funded USDC, Multi-Assets off): the account total covers USDT only, so sum the stables 1:1
    if stab and not acct.get("multiAssetsMargin"):
        eq = sum((Decimal(x.get("balance") or 0) + Decimal(x.get("crossUnPnl") or 0) for x in stab), Decimal(0))
    pos = {}
    for p in bn_get("/fapi/v3/positionRisk"):
        a = Decimal(p.get("positionAmt") or 0)
        if a != 0:
            prev = pos.get(p["symbol"], {"size": Decimal(0), "entry_px": p.get("entryPrice")})
            pos[p["symbol"]] = {"size": prev["size"] + a, "entry_px": p.get("entryPrice")}
    quote = "USDC" if Decimal((bal.get("USDC") or {}).get("balance") or 0) > Decimal((bal.get("USDT") or {}).get("balance") or 0) else "USDT"
    return {"equity": str(eq), "quote": quote, "positions": {s: {"size": str(x["size"]), "entry_px": x["entry_px"]} for s, x in pos.items()}}


def binance_orders(orders: list[dict], send: bool) -> list[dict]:
    mk = binance_markets([o["sym"] for o in orders])
    res = []
    for o in orders:
        m = mk.get(o["sym"])
        if not m:
            res.append({"client_id": o["client_id"], "error": f"no market {o['sym']}"})
            continue
        r = round_order(o, m)
        if r["problems"]:
            res.append({"client_id": o["client_id"], "error": "; ".join(r["problems"])})
            continue
        row = {"client_id": o["client_id"], "size": str(r["size"]), "limit_px": str(r["limit_px"]), "status": "dry", "filled": "0", "avg_px": None}
        if not send:
            res.append(row)
            continue
        p = {"symbol": o["sym"], "side": "BUY" if o["side"] == "buy" else "SELL", "type": "LIMIT", "timeInForce": "IOC",
             "quantity": str(r["size"]), "price": str(r["limit_px"]), "newClientOrderId": o["client_id"][:36], "newOrderRespType": "RESULT"}
        if o.get("reduce_only"):
            p["reduceOnly"] = True
        st, d = bn_req("POST", "/fapi/v1/order", p)
        if st != 200 or not isinstance(d, dict) or d.get("code") not in (None, 200):
            res.append({"client_id": o["client_id"], "error": f"binance {st} {str(d)[:200]}"})
            continue
        q = Decimal(d.get("executedQty") or 0)
        sign = 1 if o["side"] == "buy" else -1
        res.append({**row, "status": str(d.get("status", "")).lower(), "filled": str(q * sign), "avg_px": d.get("avgPrice") if q > 0 else None, "fill_src": "order_result"})
    return res


def by_req(method: str, path: str, params: dict | None = None, signed: bool = True):
    ts, recv = str(int(time.time() * 1000)), "10000"
    if method == "GET":
        qs = urllib.parse.urlencode(params or {})
        payload, url, data = qs, f"{BYBIT_URL}{path}" + (f"?{qs}" if qs else ""), None
    else:
        payload = json.dumps(params or {})
        url, data = f"{BYBIT_URL}{path}", payload.encode()
    h = {"Content-Type": "application/json"}
    if signed:
        key, sec = os.environ["BYBIT_API_KEY"], os.environ["BYBIT_API_SECRET"]
        sig = hmac.new(sec.encode(), (ts + key + recv + payload).encode(), hashlib.sha256).hexdigest()
        h.update({"X-BAPI-API-KEY": key, "X-BAPI-TIMESTAMP": ts, "X-BAPI-RECV-WINDOW": recv, "X-BAPI-SIGN": sig})
    st, d = http_raw(method, url, h, data)
    return d if isinstance(d, dict) and "retCode" in d else {"retCode": -1, "retMsg": f"http {st}: {str(d)[:200]}"}


def by_get(path: str, params: dict | None = None, signed: bool = True):
    d = by_req("GET", path, params, signed)
    if d.get("retCode") != 0:
        raise RuntimeError(f"bybit {path} code={d.get('retCode')} {d.get('retMsg')}")
    return d.get("result") or {}


def bybit_markets(syms) -> dict:
    rows = {}
    for m in by_get("/v5/market/instruments-info", {"category": "linear", "limit": 1000}, signed=False).get("list") or []:
        rows[m["symbol"]] = {"size_step": Decimal(m["lotSizeFilter"]["qtyStep"]), "px_step": Decimal(m["priceFilter"]["tickSize"]),
                             "min_size": Decimal(m["lotSizeFilter"]["minOrderQty"]), "min_notional": Decimal(m["lotSizeFilter"].get("minNotionalValue") or 0)}
    return {s: rows.get(s) for s in syms}


def bybit_spot_markets(syms) -> dict:
    """Spot instruments for the carry executor (lib/fcopp/spexec.mjs): base qty step, tick, min qty and min order value."""
    rows = {}
    for m in by_get("/v5/market/instruments-info", {"category": "spot", "limit": 1000}, signed=False).get("list") or []:
        lf = m.get("lotSizeFilter") or {}
        rows[m["symbol"]] = {"size_step": Decimal(lf.get("basePrecision") or "1"), "px_step": Decimal((m.get("priceFilter") or {}).get("tickSize") or "1"),
                             "min_size": Decimal(lf.get("minOrderQty") or 0), "min_notional": Decimal(lf.get("minOrderAmt") or 0),
                             "margin": m.get("marginTrading") not in (None, "none")}
    return {s: rows.get(s) for s in syms}


def bybit_state() -> dict:
    # fc-plan stage 1 item 4: an empty wallet list or a missing position list is a failed read (unknown), not 0 or flat
    wl = by_get("/v5/account/wallet-balance", {"accountType": "UNIFIED"}).get("list")
    if not wl:
        raise RuntimeError("bybit state unknown: wallet-balance list empty")
    a = wl[0]
    pl = by_get("/v5/position/list", {"category": "linear", "settleCoin": "USDT"}).get("list")
    if not isinstance(pl, list):
        raise RuntimeError("bybit state unknown: position list missing")
    pos = {}
    for p in pl:
        s = Decimal(p.get("size") or 0)
        if s != 0:
            pos[p["symbol"]] = {"size": str(s if p.get("side") == "Buy" else -s), "entry_px": p.get("avgPrice"), "lev": float(p["leverage"]) if p.get("leverage") else None}
    return {"equity": str(Decimal(a.get("totalEquity") or 0)), "positions": pos}


def bybit_orders(orders: list[dict], send: bool) -> list[dict]:
    # category "spot" (carry executor, 2026-11-22): a sell with "margin": true borrows the coin through UTA spot margin
    # (isLeverage 1); a buy with "margin": true repays from the bought coin. Default category stays linear.
    lin = [o["sym"] for o in orders if o.get("category", "linear") == "linear"]
    spo = [o["sym"] for o in orders if o.get("category") == "spot"]
    mk = {**({f"linear:{k}": v for k, v in bybit_markets(lin).items()} if lin else {}),
          **({f"spot:{k}": v for k, v in bybit_spot_markets(spo).items()} if spo else {})}
    res = []
    for o in orders:
        cat = o.get("category", "linear")
        m = mk.get(f"{cat}:{o['sym']}")
        if not m:
            res.append({"client_id": o["client_id"], "error": f"no {cat} market {o['sym']}"})
            continue
        if cat == "spot" and o.get("margin") and not m.get("margin"):
            res.append({"client_id": o["client_id"], "error": f"spot margin not offered on {o['sym']}"})
            continue
        r = round_order(o, m)
        if r["problems"]:
            res.append({"client_id": o["client_id"], "error": "; ".join(r["problems"])})
            continue
        row = {"client_id": o["client_id"], "size": str(r["size"]), "limit_px": str(r["limit_px"]), "status": "dry", "filled": "0", "avg_px": None}
        if not send:
            res.append(row)
            continue
        cid = o["client_id"][:36]
        body = {"category": cat, "symbol": o["sym"], "side": "Buy" if o["side"] == "buy" else "Sell",
                "orderType": "Limit", "qty": str(r["size"]), "price": str(r["limit_px"]), "timeInForce": "IOC", "orderLinkId": cid}
        if cat == "linear":
            body.update({"reduceOnly": bool(o.get("reduce_only")), "positionIdx": 0})
        elif o.get("margin"):
            body["isLeverage"] = 1
        d = by_req("POST", "/v5/order/create", body)
        if d.get("retCode") != 0:
            res.append({"client_id": o["client_id"], "error": f"bybit code={d.get('retCode')} {d.get('retMsg')}"})
            continue
        # an IOC is done at once; read its fill (realtime keeps recent closed orders, history is the fall back)
        q, avg, stt = Decimal(0), None, "unknown"
        for _ in range(4):
            time.sleep(0.25)
            x = None
            for path in ("/v5/order/realtime", "/v5/order/history"):
                try:
                    lst = by_get(path, {"category": cat, "symbol": o["sym"], "orderLinkId": cid}).get("list") or []
                except RuntimeError:
                    lst = []
                if lst:
                    x = lst[0]
                    break
            if x and x.get("orderStatus") not in ("New", "PartiallyFilled", "Created", "Untriggered"):
                q, stt = Decimal(x.get("cumExecQty") or 0), str(x.get("orderStatus", "")).lower()
                avg = x.get("avgPrice") if q > 0 else None
                break
        sign = 1 if o["side"] == "buy" else -1
        res.append({**row, "status": stt, "filled": str(q * sign), "avg_px": avg, "fill_src": "order_read"})
    return res


# ── Pacifica (owner 2026-11-22 "이것으로 파악하고 진행해라") ─────────────
# Solana Ed25519 signed REST, the same signing as scripts/venuecheck (sorted JSON of {timestamp, expiry_window, type, data},
# base58 signature). Agent key mode: account = main wallet, the agent signs and goes in "agent_wallet". Reads are public GETs.
# Keys (Keychain fcvenue-pacifica-mainnet through exec.mjs KC_MAP): PACIFICA_WALLET + PACIFICA_AGENT_WALLET + PACIFICA_AGENT_PRIVATE,
# or PACIFICA_WALLET + PACIFICA_WALLET_PRIVATE. Min order = market min_order_size in USD notional ($10 on every market, 2026-11-22).
PACIFICA_URL = "https://api.pacifica.fi/api/v1"
PACIFICA_KEYS = ["PACIFICA_WALLET"]


def pc_signer():
    from solders.keypair import Keypair
    priv = os.environ.get("PACIFICA_AGENT_PRIVATE") or os.environ.get("PACIFICA_WALLET_PRIVATE")
    if not priv or not os.environ.get("PACIFICA_WALLET"):
        raise ValueError("keys missing PACIFICA_WALLET and PACIFICA_AGENT_PRIVATE (or PACIFICA_WALLET_PRIVATE)")
    kp = Keypair.from_base58_string(priv)
    agent = os.environ.get("PACIFICA_AGENT_WALLET") if os.environ.get("PACIFICA_AGENT_PRIVATE") else None
    if agent and str(kp.pubkey()) != agent:
        raise ValueError("PACIFICA_AGENT_PRIVATE does not match PACIFICA_AGENT_WALLET")
    if not agent and str(kp.pubkey()) != os.environ["PACIFICA_WALLET"]:
        raise ValueError("PACIFICA_WALLET_PRIVATE does not match PACIFICA_WALLET")
    return kp, agent


def pc_sorted(v):
    return {k: pc_sorted(v[k]) for k in sorted(v)} if isinstance(v, dict) else [pc_sorted(x) for x in v] if isinstance(v, list) else v


def pc_body(kp, agent, typ: str, payload: dict, ts: int | None = None) -> dict:
    """The signed request body (pure apart from the key, tested with a fixed key and timestamp)."""
    import base58
    ts = int(time.time() * 1000) if ts is None else ts
    msg = json.dumps(pc_sorted({"timestamp": ts, "expiry_window": 5000, "type": typ, "data": payload}), separators=(",", ":"))
    sig = base58.b58encode(bytes(kp.sign_message(msg.encode()))).decode()
    return {"account": os.environ["PACIFICA_WALLET"], "signature": sig, "timestamp": ts, "expiry_window": 5000,
            **({"agent_wallet": agent} if agent else {}), **payload}


def pc_get(path: str, **params):
    qs = urllib.parse.urlencode(params)
    st, d = http_raw("GET", f"{PACIFICA_URL}{path}" + (f"?{qs}" if qs else ""))
    if st != 200 or not isinstance(d, dict) or d.get("success") is False:
        raise RuntimeError(f"pacifica GET {path} {st}: {str(d)[:200]}")
    return d.get("data")


def pacifica_markets(syms) -> dict:
    rows = {}
    for m in pc_get("/info") or []:
        if m.get("instrument_type", "perpetual") != "perpetual":
            continue
        rows[m["symbol"]] = {"size_step": Decimal(m["lot_size"]), "px_step": Decimal(m["tick_size"]), "min_size": Decimal(0),
                             "min_notional": Decimal(m.get("min_order_size") or 0), "max_lev": m.get("max_leverage")}
    return {s: rows.get(s) for s in syms}


def pc_positions(acct: str) -> dict:
    pl = pc_get("/positions", account=acct)
    if not isinstance(pl, list):
        raise RuntimeError("pacifica state unknown: positions missing")
    pos = {}
    for p in pl:
        a = Decimal(p.get("amount") or 0)
        if a != 0:
            # liq_px (pl-1, owner 2026-12-01): the venue's liquidation price, read by the vf guard for the 3% early close
            pos[p["symbol"]] = {"size": str(a if p.get("side") == "bid" else -a), "entry_px": p.get("entry_price"),
                                "liq_px": p.get("liquidation_price")}
    return pos


def pacifica_state() -> dict:
    acct = os.environ["PACIFICA_WALLET"]
    a = pc_get("/account", account=acct)
    if not isinstance(a, dict) or a.get("account_equity") is None:
        raise RuntimeError("pacifica state unknown: account missing")
    return {"equity": str(Decimal(a["account_equity"])), "available": a.get("available_to_spend"), "taker_fee": a.get("taker_fee"),
            "positions": pc_positions(acct)}


def pc_order_row(acct: str, oid, cid: str):
    """The order history row of one order (order_id or client_order_id), None when not listed yet."""
    for x in pc_get("/orders/history", account=acct, limit=50) or []:
        if (oid is not None and str(x.get("order_id")) == str(oid)) or x.get("client_order_id") == cid:
            return x
    return None


PC_DONE = ("filled", "cancelled", "canceled", "rejected", "expired")


def pc_tif(o: dict) -> str:
    """IOC unless the order asks for post only (ALO: cancelled instead of crossing). fcscalp sends no tif = IOC."""
    return "ALO" if str(o.get("tif") or "").upper() == "ALO" else "IOC"


def pacifica_cancel(orders: list[dict], send: bool) -> list[dict]:
    """Cancel by our client id (same uuid5 as create). Not found / already done counts as ok (nothing left resting)."""
    import uuid
    kp, agent = pc_signer() if send else (None, None)
    res = []
    for o in orders:
        cid = str(uuid.uuid5(uuid.NAMESPACE_URL, f"fcopp:{o['client_id']}"))
        if not send:
            res.append({"client_id": o["client_id"], "status": "dry"})
            continue
        body = pc_body(kp, agent, "cancel_order", {"symbol": o["sym"], "client_order_id": cid})
        st, d = http_raw("POST", f"{PACIFICA_URL}/orders/cancel", {"Content-Type": "application/json"}, json.dumps(body).encode())
        ok = st == 200 and isinstance(d, dict) and d.get("success") is not False
        gone = not ok and any(w in str(d).lower() for w in ("not found", "does not exist", "already", "filled", "cancelled", "canceled"))
        res.append({"client_id": o["client_id"], "status": "cancelled" if ok else "gone" if gone else "error",
                    **({} if ok or gone else {"error": f"pacifica {st} {str(d)[:200]}"})})
    return res


def pacifica_orders(orders: list[dict], send: bool) -> list[dict]:
    import uuid
    mk = pacifica_markets([o["sym"] for o in orders])
    kp, agent = pc_signer() if send else (None, None)
    acct = os.environ.get("PACIFICA_WALLET")
    res = []
    for o in orders:
        m = mk.get(o["sym"])
        if not m:
            res.append({"client_id": o["client_id"], "error": f"no market {o['sym']}"})
            continue
        r = round_order(o, m)
        if r["problems"]:
            res.append({"client_id": o["client_id"], "error": "; ".join(r["problems"])})
            continue
        row = {"client_id": o["client_id"], "size": str(r["size"]), "limit_px": str(r["limit_px"]), "status": "dry", "filled": "0", "avg_px": None}
        if not send:
            res.append(row)
            continue
        # Pacifica wants a UUID client id: derive it from ours so a re-read finds the same order
        cid = str(uuid.uuid5(uuid.NAMESPACE_URL, f"fcopp:{o['client_id']}"))
        before = Decimal((pc_positions(acct).get(o["sym"]) or {}).get("size") or 0)
        body = pc_body(kp, agent, "create_order", {"symbol": o["sym"], "price": str(r["limit_px"]), "reduce_only": bool(o.get("reduce_only")),
                                                   "amount": str(r["size"]), "side": "bid" if o["side"] == "buy" else "ask", "tif": pc_tif(o),
                                                   "client_order_id": cid})
        st, d = http_raw("POST", f"{PACIFICA_URL}/orders/create", {"Content-Type": "application/json"}, json.dumps(body).encode())
        if st != 200 or not isinstance(d, dict) or d.get("success") is False:
            res.append({"client_id": o["client_id"], "error": f"pacifica {st} {str(d)[:200]}"})
            continue
        oid = (d.get("data") or {}).get("order_id") if isinstance(d.get("data"), dict) else None
        if pc_tif(o) != "IOC":
            # post only rests on the book: no read back here, the caller cancels and reads the position
            res.append({**row, "status": "resting", "venue_order_id": oid, "venue_client_id": cid, "filled": None, "fill_src": "resting"})
            continue
        sign = 1 if o["side"] == "buy" else -1
        q, avg, stt, src = None, None, "unknown", "unknown"
        for _ in range(6):   # an IOC is final at once; the history row can lag a little
            time.sleep(0.4)
            try:
                x = pc_order_row(acct, oid, cid)
            except RuntimeError:
                x = None
            if x and str(x.get("order_status", "")).lower() in PC_DONE:
                q = Decimal(x.get("filled_amount") or 0)
                ap = x.get("average_filled_price") or x.get("avg_price")
                avg, stt, src = (ap if q > 0 else None), str(x.get("order_status")).lower(), "order_read"
                break
        if q is None:
            # no final history row: one order per symbol is in flight, so the position change is the fill (price unknown)
            try:
                after = Decimal((pc_positions(acct).get(o["sym"]) or {}).get("size") or 0)
                q, stt, src = abs(after - before), "position_delta", "position_delta"
            except RuntimeError:
                pass
        res.append({**row, "status": stt, "venue_order_id": oid, "venue_client_id": cid,
                    "filled": str(q * sign) if q is not None else None, "avg_px": avg, "fill_src": src})
    return res


PC_BUY = {"bid", "open_long", "close_short", "buy", "long"}


def pc_fill_row(t: dict) -> dict:
    cause = str(t.get("cause") or t.get("event_type") or "").lower()
    kind = "liquidation" if "liquidat" in cause else "adl" if "adl" in cause or "deleverag" in cause else "trade"
    size, px = t.get("amount"), t.get("price")
    usd = str(Decimal(str(size)) * Decimal(str(px))) if size is not None and px is not None else None
    at = t.get("created_at") or t.get("timestamp")
    et = str(t.get("event_type") or "").lower()
    return {"fill_id": str(t.get("history_id") or t.get("id") or f"{t.get('order_id')}:{at}:{size}"), "order_id": str(t.get("order_id")),
            "client_id": t.get("client_order_id") or None, "sym": t.get("symbol"), "side": "buy" if str(t.get("side", "")).lower() in PC_BUY else "sell",
            "size": size, "px": px, "usd": usd, "fee_usd": t.get("fee"), "pnl_usd": t.get("pnl"),
            "is_taker": ("maker" not in et) if et else None, "at": int(at) if at is not None else None, "kind": kind}


def pacifica_fills(since_ms: int = 0) -> list[dict]:
    acct, now = os.environ["PACIFICA_WALLET"], int(time.time() * 1000)
    rows, cursor = [], None
    for _ in range(FILL_PAGES):
        # the API rejects windows over 30 days (400 "Time range exceeds maximum of 30 days"); with no fill stored yet
        # since_ms is 0, so pacifica never synced. Clamp to the last 29 days.
        start = max(int(since_ms or 0), now - 29 * 86_400_000)
        p = {"account": acct, "start_time": start, "end_time": now, "limit": 100}
        if cursor:
            p["cursor"] = cursor
        qs = urllib.parse.urlencode(p)
        st, d = http_raw("GET", f"{PACIFICA_URL}/trades/history?{qs}")
        if st != 200 or not isinstance(d, dict) or d.get("success") is False:
            raise RuntimeError(f"pacifica trades/history {st}: {str(d)[:200]}")
        lst = d.get("data") or []
        rows += [pc_fill_row(t) for t in lst]
        cursor = d.get("next_cursor")
        if not d.get("has_more") or not cursor or not lst:
            break
    return [r for r in rows if r["at"] is None or r["at"] >= int(since_ms or 0)]


# ── entry ───────────────────────────────────────────────────
# Binance / Bybit read only fills (owner 2026-11-22 "수수료도 감안하고 적용한 실제"). Same normalized row as lighter_fills.
# Binance userTrades needs a symbol: the traded symbols come from the COMMISSION income rows (one per fill, all symbols)
# plus open positions. Both venues cap one query at 7 days, so a first sync reads the last 7 days only.
STABLE_FEE = {"USDT", "USDC", "FDUSD", "BUSD"}
WEEK_MS = 7 * 86_400_000


def binance_fills(since_ms: int = 0) -> list[dict]:
    now = int(time.time() * 1000)
    start = max(int(since_ms or 0), now - WEEK_MS)
    syms = {r.get("symbol") for r in bn_get("/fapi/v1/income", {"incomeType": "COMMISSION", "startTime": start, "limit": 1000}) if r.get("symbol")}
    syms |= set((binance_state().get("positions") or {}).keys())
    forced = binance_forced(start)
    rows = []
    for sym in sorted(syms):
        for t in bn_get("/fapi/v1/userTrades", {"symbol": sym, "startTime": start, "limit": 1000}):
            fee_a = t.get("commissionAsset")
            rows.append({"fill_id": str(t["id"]), "order_id": str(t.get("orderId")), "client_id": None, "sym": sym,
                         "side": "buy" if t.get("buyer") else "sell", "size": t.get("qty"), "px": t.get("price"), "usd": t.get("quoteQty"),
                         "fee_usd": t.get("commission") if fee_a in STABLE_FEE else None, "fee_asset": fee_a, "fee_raw": t.get("commission"),
                         "pnl_usd": t.get("realizedPnl"), "is_taker": not t.get("maker"), "at": int(t["time"]), "kind": forced.get(str(t.get("orderId")), "trade")})
    return rows


# a fill the venue made on its own: BustTrade = liquidation, AdlTrade = auto deleverage (owner 2026-11-22 "청산당하면 반영")
BYBIT_KIND = {"Trade": "trade", "BustTrade": "liquidation", "AdlTrade": "adl"}


def binance_forced(start: int) -> dict:
    """orderId -> liquidation | adl, from the user's forced orders since start (empty when the read fails)."""
    out = {}
    try:
        for o in bn_get("/fapi/v1/forceOrders", {"startTime": start, "limit": 100}) or []:
            out[str(o.get("orderId"))] = "adl" if o.get("autoCloseType") == "ADL" else "liquidation"
    except RuntimeError:
        pass
    return out


def bybit_fills(since_ms: int = 0) -> list[dict]:
    now = int(time.time() * 1000)
    start = max(int(since_ms or 0), now - WEEK_MS)
    rows, cursor = [], None
    for _ in range(FILL_PAGES):
        p = {"category": "linear", "startTime": start, "endTime": now, "limit": 100}
        if cursor:
            p["cursor"] = cursor
        r = by_get("/v5/execution/list", p)
        for t in r.get("list") or []:
            kind = BYBIT_KIND.get(t.get("execType") or "Trade")
            if not kind:
                continue   # Funding / Settle / Delivery rows are not trades
            rows.append({"fill_id": t["execId"], "order_id": t.get("orderId"), "client_id": t.get("orderLinkId") or None, "sym": t.get("symbol"),
                         "side": "buy" if t.get("side") == "Buy" else "sell", "size": t.get("execQty"), "px": t.get("execPrice"), "usd": t.get("execValue"),
                         "fee_usd": t.get("execFee"), "pnl_usd": t.get("closedPnl"), "is_taker": not t.get("isMaker"), "at": int(t["execTime"]), "kind": kind})
        cursor = r.get("nextPageCursor")
        if not cursor or not r.get("list"):
            break
    return rows


# ── Ondo Perps (owner 2026-11-24 "이거 구현하도록해라. ondo perp 이다") ─────────────
# HMAC REST: ONDO-SIGN = hex HMAC-SHA256(secret, ts_ms + METHOD + path_with_query + body), ONDO-KEY-ID, ONDO-TIMESTAMP
# (10 s skew allowed). Envelope {success, result, error, error_code}. Markets "BTC-USD.P"; crypto only for the scalp.
# Fees 5bp taker / 2bp maker on every market (api /v1/markets takerFee 0.0005, 2026-11-24). No min size field: min = one step.
ONDO_URL = "https://api.ondoperps.xyz"
ONDO_KEYS = ["ONDO_API_KEY_ID", "ONDO_API_SECRET"]


def od_req(method: str, path: str, params: dict | None = None, body: dict | None = None, signed: bool = True):
    qs = urllib.parse.urlencode({k: v for k, v in (params or {}).items() if v is not None})
    pq = path + (f"?{qs}" if qs else "")
    data = json.dumps(body, separators=(",", ":")) if body is not None else ""
    h = {"Content-Type": "application/json"}
    if signed:
        ts = str(int(time.time() * 1000))
        sig = hmac.new(os.environ["ONDO_API_SECRET"].encode(), (ts + method + pq + data).encode(), hashlib.sha256).hexdigest()
        h.update({"ONDO-KEY-ID": os.environ["ONDO_API_KEY_ID"], "ONDO-TIMESTAMP": ts, "ONDO-SIGN": sig})
    st, d = http_raw(method, ONDO_URL + pq, h, data.encode() if data else None)
    if not isinstance(d, dict):
        d = {"success": False, "error": f"http {st}: {str(d)[:200]}"}
    d.setdefault("_status", st)
    return d


def od_get(path: str, params: dict | None = None, signed: bool = True):
    d = od_req("GET", path, params, signed=signed)
    if d.get("_status") != 200 or d.get("success") is False:
        raise RuntimeError(f"ondo {path} {d.get('_status')}: {d.get('error_code') or ''} {str(d.get('error'))[:200]}")
    return d.get("result"), d


def ondo_pairs() -> list[dict]:
    r, _ = od_get("/v1/markets", signed=False)
    return ((r or {}).get("perps") or {}).get("tradingPairs") or []


def ondo_markets(syms) -> dict:
    rows = {}
    for m in ondo_pairs():
        if m.get("disabled"):
            continue
        step = Decimal(str(m.get("baseIncrement") or "0"))
        if step <= 0:
            continue
        mx = max((float(x.get("maxLeverage") or 0) for x in m.get("marginInfo") or []), default=0) or None
        rows[m["market"]] = {"size_step": step, "px_step": Decimal(str(m.get("quoteIncrement") or "0.0001")), "min_size": step,
                             "min_notional": Decimal(0), "max_lev": mx, "taker": m.get("takerFee"), "maker": m.get("makerFee"), "tags": m.get("tags")}
    return {s: rows.get(s) for s in syms} if syms else rows


def ondo_state() -> dict:
    # an empty balance or a missing position list is a failed read (unknown), never 0 or flat
    b, _ = od_get("/v1/perps/balance")
    if not isinstance(b, dict) or b.get("marginBalance") is None:
        raise RuntimeError("ondo state unknown: balance missing")
    pl, _ = od_get("/v1/perps/positions")
    if not isinstance(pl, list):
        raise RuntimeError("ondo state unknown: position list missing")
    pos = {}
    for p in pl:
        q = Decimal(str(p.get("netQuantity") or 0))
        if q != 0 and p.get("direction") in ("long", "short"):
            # pl-1: ondo sends liquidationPrice "0" on cross positions, so liq_px stays None there and the guard
            # measures the distance from the account cushion (marginBalance minus totalMaintenanceMargin = mm)
            lp = float(p.get("liquidationPrice") or 0)
            pos[p["market"]] = {"size": str(q if p["direction"] == "long" else -q), "entry_px": p.get("averageEntryPrice"),
                                "lev": float(p["leverage"]) if p.get("leverage") else None,
                                "liq_px": str(lp) if lp > 0 else None, "mark_px": p.get("markPrice")}
    return {"equity": str(Decimal(str(b["marginBalance"]))), "free": b.get("availableMargin"), "positions": pos,
            "mm": b.get("totalMaintenanceMargin")}


def od_cid(cid: str) -> str:
    return "".join(ch if ch.isalnum() or ch in "_-" else "-" for ch in str(cid))[:64]


OD_OPEN = ("open", "pending", "untriggered")


def ondo_orders(orders: list[dict], send: bool) -> list[dict]:
    mk = ondo_markets([o["sym"] for o in orders])
    res = []
    for o in orders:
        m = mk.get(o["sym"])
        if not m:
            res.append({"client_id": o["client_id"], "error": f"no market {o['sym']}"})
            continue
        r = round_order(o, m)
        if r["problems"]:
            res.append({"client_id": o["client_id"], "error": "; ".join(r["problems"])})
            continue
        row = {"client_id": o["client_id"], "size": str(r["size"]), "limit_px": str(r["limit_px"]), "status": "dry", "filled": "0", "avg_px": None}
        if not send:
            res.append(row)
            continue
        cid = od_cid(o["client_id"])
        body = {"market": o["sym"], "side": o["side"], "type": "limit", "price": str(r["limit_px"]), "size": str(r["size"]),
                "timeInForce": "IOC", "reduceOnly": bool(o.get("reduce_only")), "clientOrderId": cid}
        post = str(o.get("tif") or "").upper() == "ALO"
        if post:   # Ondo post only = GTC + postOnly; a crossing order is refused (400 post_only_has_match)
            body.update({"timeInForce": "GTC", "postOnly": True})
        d = od_req("POST", "/v1/perps/orders", body=body)
        x = d.get("result") if isinstance(d.get("result"), dict) else None
        if d.get("_status") not in (200, 201) or d.get("success") is False or not x:
            res.append({"client_id": o["client_id"], "error": f"ondo {d.get('_status')} {d.get('error_code') or ''} {str(d.get('error'))[:160]}"})
            continue
        if post:
            res.append({**row, "status": "resting", "order_id": x.get("orderId"), "filled": None, "fill_src": "resting"})
            continue
        src = "order_result"
        # an IOC is done at once; if the create answer is still open/pending, read the order back a few times
        for _ in range(4):
            if str(x.get("status", "")).lower() not in OD_OPEN:
                break
            time.sleep(0.25)
            try:
                y, _ = od_get(f"/v1/perps/orders/{x.get('orderId')}")
                if isinstance(y, dict):
                    x, src = y, "order_read"
            except RuntimeError:
                pass
        q = Decimal(str(x.get("filledSize") or 0))
        cost = Decimal(str(x.get("filledCost") or 0))
        avg = str(cost / q) if q > 0 and cost > 0 else None
        sign = 1 if o["side"] == "buy" else -1
        res.append({**row, "status": str(x.get("status", "")).lower() or "unknown", "filled": str(q * sign), "avg_px": avg,
                    "order_id": x.get("orderId"), "fee": x.get("fee"), "fill_src": src})
    return res


def ondo_cancel(orders: list[dict], send: bool) -> list[dict]:
    """Cancel by our client id (DELETE /v1/perps/orders/client:{id}). Not found / already done counts as ok."""
    res = []
    for o in orders:
        if not send:
            res.append({"client_id": o["client_id"], "status": "dry"})
            continue
        d = od_req("DELETE", f"/v1/perps/orders/client:{od_cid(o['client_id'])}")
        ok = d.get("_status") in (200, 201, 204) and d.get("success") is not False
        gone = not ok and (d.get("_status") == 404 or any(w in str(d).lower() for w in ("not found", "not_found", "already", "filled", "cancel")))
        res.append({"client_id": o["client_id"], "status": "cancelled" if ok else "gone" if gone else "error",
                    **({} if ok or gone else {"error": f"ondo {d.get('_status')} {d.get('error_code') or ''} {str(d.get('error'))[:160]}"})})
    return res


def od_ms(t) -> int:
    if isinstance(t, (int, float)):
        return int(t if t > 1e11 else t * 1000)
    from datetime import datetime
    s = str(t).replace("Z", "+00:00")
    if "." in s:   # RFC3339 with nanoseconds: python takes at most 6 fraction digits
        head, rest = s.split(".", 1)
        frac = "".join(ch for ch in rest if ch.isdigit())
        tz = rest[len(frac):]
        s = f"{head}.{frac[:6]}{tz}"
    return int(datetime.fromisoformat(s).timestamp() * 1000)


def ondo_fills(since_ms: int = 0) -> list[dict]:
    now = int(time.time() * 1000)
    start = max(int(since_ms or 0), now - WEEK_MS)
    rows, cursor = [], None
    for _ in range(FILL_PAGES):
        r, d = od_get("/v1/perps/fills", {"startTime": start, "endTime": now, "limit": 100, "cursor": cursor})
        for t in r or []:
            fee = Decimal(str(t.get("fee") or 0)) - Decimal(str(t.get("feeRebate") or 0))
            rows.append({"fill_id": str(t["id"]), "order_id": t.get("orderId"), "client_id": t.get("clientOrderId") or None, "sym": t.get("market"),
                         "side": t.get("side"), "size": t.get("size"), "px": t.get("price"), "usd": t.get("filledCost"),
                         "fee_usd": str(fee), "pnl_usd": t.get("pnl"), "is_taker": not t.get("isMaker"), "at": od_ms(t.get("time")),
                         "kind": "adl" if t.get("isADL") else "trade"})
        cursor = ((d.get("pageInfo") or {}).get("nextCursor")) or None
        if not cursor or not r:
            break
    return rows


def ondo_levcfg(syms: list, want, send: bool) -> dict:
    out = {}
    mk = ondo_markets(syms)
    for s in syms:
        m = mk.get(s)
        if not m:
            out[s] = {"lev": None, "mode": None, "max": None, "src": "not listed"}
            continue
        r, _ = od_get("/v1/perps/leverage", {"market": s})
        cur = next((x for x in (r or []) if x.get("market") == s), None)
        mx = m.get("max_lev")
        out[s] = {"lev": float(cur["leverage"]) if cur and cur.get("leverage") else None, "mode": "cross", "max": mx}
        if send and want and out[s]["lev"] is not None and out[s]["lev"] < want:
            to = min(int(want), int(mx or want))
            d = od_req("POST", "/v1/perps/leverage", body={"market": s, "leverage": str(to)})
            ok = d.get("_status") == 200 and d.get("success") is not False
            out[s]["set"] = to if ok else None
            if not ok: out[s]["set_error"] = f"{d.get('_status')} {str(d.get('error'))[:160]}"
    return out



# owner 2026-11-23 "거래소 레버리지 설정 확인": the account leverage setting per market (margin mode puts $20 margin x lev
# notional in, so the venue setting must be at least the lev the scalp may pick or the venue locks more margin).
# cmd levcfg: read {sym: {lev, mode, max}}; with want and send=true it raises a lower setting to want (capped at the
# market max). Raising never lowers, an account setting only, never an order. Positions already open keep their size.
async def levcfg(venue: str, syms: list, want, send: bool) -> dict:
    want = int(want) if want else None
    out = {}
    if venue == "binance":
        listed = {m["symbol"] for m in bn_get("/fapi/v1/exchangeInfo", signed=False).get("symbols") or [] if m.get("status") == "TRADING"}
        for s in syms:
            if s not in listed:
                out[s] = {"lev": None, "mode": None, "max": None, "src": "not listed"}
                continue
            r = bn_get("/fapi/v1/symbolConfig", {"symbol": s})
            r = r[0] if isinstance(r, list) and r else {}
            br = bn_get("/fapi/v1/leverageBracket", {"symbol": s})
            br = br[0] if isinstance(br, list) and br else br
            mx = max((int(b.get("initialLeverage") or 0) for b in (br or {}).get("brackets") or []), default=None)
            out[s] = {"lev": int(r["leverage"]) if r.get("leverage") else None, "mode": (r.get("marginType") or "").lower() or None, "max": mx}
            if send and want and out[s]["lev"] is not None and out[s]["lev"] < want:
                to = min(want, mx or want)
                st, d = bn_req("POST", "/fapi/v1/leverage", {"symbol": s, "leverage": to})
                out[s]["set"] = to if st == 200 else None
                if st != 200: out[s]["set_error"] = f"{st} {str(d)[:160]}"
    elif venue == "bybit":
        ins = {m["symbol"]: m for m in by_get("/v5/market/instruments-info", {"category": "linear", "limit": 1000}, signed=False).get("list") or []}
        for s in syms:
            pl = by_get("/v5/position/list", {"category": "linear", "symbol": s}).get("list") or []
            p = pl[0] if pl else {}
            mx = float(((ins.get(s) or {}).get("leverageFilter") or {}).get("maxLeverage") or 0) or None
            out[s] = {"lev": float(p["leverage"]) if p.get("leverage") else None, "mode": {0: "cross", 1: "isolated"}.get(p.get("tradeMode")), "max": mx}
            if send and want and out[s]["lev"] is not None and out[s]["lev"] < want:
                to = min(want, int(mx or want))
                d = by_req("POST", "/v5/position/set-leverage", {"category": "linear", "symbol": s, "buyLeverage": str(to), "sellLeverage": str(to)})
                ok = d.get("retCode") in (0, 110043)
                out[s]["set"] = to if ok else None
                if not ok: out[s]["set_error"] = f"{d.get('retCode')} {d.get('retMsg')}"
    elif venue == "lighter":
        idx = int(os.environ["LIGHTER_ACCOUNT_INDEX"])
        d = get_json(f"{LIGHTER_URL}/api/v1/account?by=index&value={idx}")
        a = (d.get("accounts") or [{}])[0]
        acc = {p.get("symbol"): p for p in a.get("positions", [])}
        det = {x["symbol"]: x for x in get_json(f"{LIGHTER_URL}/api/v1/orderBookDetails").get("order_book_details", []) if x.get("market_type") == "perp"}
        todo = []
        for s in syms:
            m, p = det.get(s) or {}, acc.get(s)
            imf = float((p or {}).get("initial_margin_fraction") or 0)
            dimf = float(m.get("default_initial_margin_fraction") or 0) / 100  # basis points -> percent
            mimf = float(m.get("min_initial_margin_fraction") or 0) / 100
            lev = round(100 / imf, 2) if imf > 0 else (round(100 / dimf, 2) if dimf > 0 else None)
            out[s] = {"lev": lev, "mode": {0: "cross", 1: "isolated"}.get(int((p or {}).get("margin_mode") or 0)), "max": round(100 / mimf, 2) if mimf > 0 else None,
                      "src": "account" if imf > 0 else "market default"}
            if send and want and lev is not None and lev < want and m:
                todo.append((s, int(m["market_id"]), min(want, int(out[s]["max"] or want))))
        if todo:
            import lighter
            client = lighter.SignerClient(url=LIGHTER_URL, account_index=idx,
                                          api_private_keys={int(os.environ["LIGHTER_API_KEY_INDEX"]): os.environ["LIGHTER_API_PRIVATE_KEY"]})
            try:
                for s, mid, to in todo:
                    mode = client.ISOLATED_MARGIN_MODE if out[s]["mode"] == "isolated" else client.CROSS_MARGIN_MODE
                    _, resp, err = await client.update_leverage(mid, mode, to)
                    out[s]["set"] = None if err else to
                    if err: out[s]["set_error"] = str(err)[:160]
            finally:
                await client.close()
    elif venue == "extended":
        client, _ = extended_client()
        try:
            mk = await client.info.get_markets_dict()
            ok = [x for x in syms if x in mk]
            cur = {x.market: x.leverage for x in ((await client.account.get_leverage(market_names=ok)).data or [])} if ok else {}
            for s in syms:
                m = mk.get(s)
                if not m:
                    out[s] = {"lev": None, "mode": None, "max": None, "src": "not listed"}
                    continue
                mx = None
                try:
                    mx = float(m.trading_config.max_leverage) if m else None
                except Exception:  # noqa: BLE001 - the SDK field name moved between versions; max is a report field only
                    mx = None
                out[s] = {"lev": float(cur[s]) if cur.get(s) is not None else None, "mode": "cross", "max": mx}
                if send and want and out[s]["lev"] is not None and out[s]["lev"] < want:
                    to = min(want, int(mx or want))
                    try:
                        await client.account.update_leverage(market_name=s, leverage=Decimal(to))
                        out[s]["set"] = to
                    except Exception as e:  # noqa: BLE001
                        out[s]["set"], out[s]["set_error"] = None, str(e)[:160]
        finally:
            await client.close()
    elif venue == "pacifica":
        acct = os.environ["PACIFICA_WALLET"]
        mk = pacifica_markets(syms)
        try:
            st = pc_get("/account/settings", account=acct) or []
        except RuntimeError:
            st = []
        cfg = {x.get("symbol"): x for x in (st if isinstance(st, list) else st.get("margin_settings") or [])}
        kp = agent = None
        for s in syms:
            mx = int((mk.get(s) or {}).get("max_lev") or 0) or None
            c = cfg.get(s)
            lev = int(c["leverage"]) if c and c.get("leverage") else mx  # no row = the market default (max leverage, cross)
            out[s] = {"lev": lev, "mode": "isolated" if (c or {}).get("isolated") else "cross", "max": mx, "src": "account" if c else "market default"}
            if send and want and lev is not None and lev < want:
                to = min(want, mx or want)
                if kp is None:
                    kp, agent = pc_signer()
                body = pc_body(kp, agent, "update_leverage", {"symbol": s, "leverage": to})
                stt, d = http_raw("POST", f"{PACIFICA_URL}/account/leverage", {"Content-Type": "application/json"}, json.dumps(body).encode())
                ok = stt == 200 and isinstance(d, dict) and d.get("success") is not False
                out[s]["set"] = to if ok else None
                if not ok: out[s]["set_error"] = f"{stt} {str(d)[:160]}"
    elif venue == "ondo":
        out = ondo_levcfg(syms, want, send)
    else:
        raise ValueError(f"levcfg {venue} not supported")
    return out


# ── exchange side stop triggers (owner 2026-12-15 "손절·익절을 거래소에 미리 걸어 두는 주문") ────────
# A backstop only: the bot still exits by polling (dirwatch / stepDir). The trigger sits wider than the bot stop so it fires
# only when the bot is down or too slow. Every trigger is reduce only (the KILL switch lets it through, like a close).
# Request: {"cmd": "trigger", "venue": v, "orders": [{"sym", "side" (the CLOSE side: sell for a long), "size", "trig_px",
#           "kind": "sl"|"tp", "client_id"}]} -> [{"client_id", "status": "placed"|"dry"|"error", "id", "trig_px", "size"}]
# Cancel:  {"cmd": "trigcancel", "venue": v, "orders": [{"sym", "id", "client_id"}]} -> [{"client_id", "status": "cancelled"|"gone"|"error"}]
# Placement semantics are the ones venuecheck proved on mainnet (scripts/venuecheck/venuecheck.py _trigger / cancel).

def trig_round(o: dict, m: dict) -> tuple[Decimal, Decimal, list[str]]:
    """Size down to the step; trigger price away from the market (a sell stop rounds down, a buy stop up), so the
    backstop is never tighter than asked."""
    size = q_step(Decimal(str(o["size"])), m["size_step"], ROUND_DOWN)
    away_down = (o["side"] == "sell") == (o.get("kind", "sl") == "sl")
    px = q_step(Decimal(str(o["trig_px"])), m["px_step"], ROUND_FLOOR if away_down else ROUND_CEILING)
    problems = []
    if size <= 0 or (m.get("min_size") and size < m["min_size"]):
        problems.append(f"size {size} below min {m.get('min_size')}")
    if px <= 0:
        problems.append(f"trigger price {px}")
    return size, px, problems


def trig_exec_px(side: str, trig: Decimal, step: Decimal) -> Decimal:
    """Worst fill once triggered (market style): 10% through the trigger, like venuecheck (bid*0.9 / ask*1.1)."""
    return q_step(trig * (Decimal("0.9") if side == "sell" else Decimal("1.1")), step, ROUND_DOWN)


def trig_coid(cid: str) -> int:
    return int(hashlib.sha256(("trig:" + str(cid)).encode()).hexdigest()[:10], 16)


async def lighter_trigger(orders: list[dict], send: bool) -> list[dict]:
    import lighter
    mk = lighter_markets()
    res = []
    client = None
    try:
        for o in orders:
            m = mk.get(o["sym"])
            if not m:
                res.append({"client_id": o["client_id"], "status": "error", "error": "unknown market"})
                continue
            size, px, prob = trig_round(o, m)
            if prob:
                res.append({"client_id": o["client_id"], "status": "error", "error": "; ".join(prob)})
                continue
            coid = trig_coid(o["client_id"])
            row = {"client_id": o["client_id"], "trig_px": str(px), "size": str(size), "id": str(coid)}
            if not send:
                res.append({**row, "status": "dry"})
                continue
            if client is None:
                client = lighter.SignerClient(url=LIGHTER_URL, account_index=int(os.environ["LIGHTER_ACCOUNT_INDEX"]),
                                              api_private_keys={int(os.environ["LIGHTER_API_KEY_INDEX"]): os.environ["LIGHTER_API_PRIVATE_KEY"]})
            fn = client.create_sl_order if o.get("kind", "sl") == "sl" else client.create_tp_order
            _, resp, e = await fn(m["market_id"], coid, int(size.scaleb(m["size_decimals"])), int(px.scaleb(m["price_decimals"])),
                                  int(trig_exec_px(o["side"], px, m["px_step"]).scaleb(m["price_decimals"])), o["side"] == "sell", True)
            res.append({**row, "status": "placed" if not e else "error", **({"error": str(e)[:300]} if e else {}),
                        "tx_hash": getattr(resp, "tx_hash", None)})
        return res
    finally:
        if client is not None:
            await client.close()


async def lighter_trigcancel(orders: list[dict], send: bool) -> list[dict]:
    """Lighter cancels by the venue order index, so read the active orders and match our client index."""
    import lighter
    if not send:
        return [{"client_id": o.get("client_id"), "status": "dry"} for o in orders]
    mk = lighter_markets()
    idx = int(os.environ["LIGHTER_ACCOUNT_INDEX"])
    client = lighter.SignerClient(url=LIGHTER_URL, account_index=idx,
                                  api_private_keys={int(os.environ["LIGHTER_API_KEY_INDEX"]): os.environ["LIGHTER_API_PRIVATE_KEY"]})
    try:
        token, err = client.create_auth_token_with_expiry(api_key_index=int(os.environ["LIGHTER_API_KEY_INDEX"]))
        if err:
            raise RuntimeError(f"auth token: {err}")
        api = lighter.OrderApi(client.api_client)
        res = []
        for o in orders:
            m = mk.get(o["sym"])
            if not m:
                res.append({"client_id": o.get("client_id"), "status": "error", "error": "unknown market"})
                continue
            act = await api.account_active_orders(authorization=token, account_index=idx, market_id=m["market_id"])
            hit = [x for x in (getattr(act, "orders", None) or []) if str(x.client_order_index) == str(o["id"])]
            if not hit:
                res.append({"client_id": o.get("client_id"), "status": "gone"})
                continue
            errs = []
            for x in hit:
                _, _, e = await client.cancel_order(market_index=m["market_id"], order_index=int(x.order_index))
                if e:
                    errs.append(str(e)[:200])
            res.append({"client_id": o.get("client_id"), "status": "error" if errs else "cancelled", **({"error": "; ".join(errs)} if errs else {})})
        return res
    finally:
        await client.close()


async def extended_trigger(orders: list[dict], send: bool) -> list[dict]:
    from x10.config import MAINNET_CONFIG
    from x10.models.order import OrderPriceType, OrderSide, OrderTriggerDirection, OrderTriggerPriceType, OrderType, TimeInForce
    from x10.signing.order_object import OrderConditionalTriggerParam, create_order_object
    client, acct = extended_client()
    try:
        markets = await client.info.get_markets_dict()
        res = []
        for o in orders:
            mm = markets.get(o["sym"])
            if not mm:
                res.append({"client_id": o["client_id"], "status": "error", "error": "unknown market"})
                continue
            m = extended_market_row(mm)
            size, px, prob = trig_round(o, m)
            if prob:
                res.append({"client_id": o["client_id"], "status": "error", "error": "; ".join(prob)})
                continue
            row = {"client_id": o["client_id"], "trig_px": str(px), "size": str(size)}
            if not send or not acct:
                res.append({**row, "status": "dry" if acct else "unsigned"})
                continue
            kind = o.get("kind", "sl")
            # a reduce only sell below the mark is a stop loss (fires going DOWN); above the mark a take profit (UP)
            direction = OrderTriggerDirection.DOWN if (o["side"] == "sell") == (kind == "sl") else OrderTriggerDirection.UP
            try:
                fee = Decimal("0.00025")
                try:
                    for f in (await client.account.get_fees(market_names=[o["sym"]])).data or []:
                        fee = f.taker_fee_rate
                except Exception:  # noqa: BLE001
                    pass
                obj = create_order_object(account=acct, market=mm, amount_of_synthetic=size, price=trig_exec_px(o["side"], px, m["px_step"]),
                                          side=OrderSide.BUY if o["side"] == "buy" else OrderSide.SELL,
                                          starknet_domain=MAINNET_CONFIG.signing.starknet_domain, order_type=OrderType.CONDITIONAL,
                                          time_in_force=TimeInForce.GTT, order_external_id="trig-" + str(o["client_id"])[:50], reduce_only=True,
                                          taker_fee=fee,
                                          trigger=OrderConditionalTriggerParam(trigger_price=px, trigger_price_type=OrderTriggerPriceType.MARK,
                                                                               direction=direction, execution_price_type=OrderPriceType.MARKET))
                r = await client.orders.place_order(obj)
                ok = r.error is None and r.data is not None
                res.append({**row, "status": "placed" if ok else "error", "id": str(r.data.id) if r.data else None,
                            **({} if ok else {"error": str(r.error)[:300]})})
            except Exception as e:  # noqa: BLE001
                res.append({**row, "status": "error", "error": f"{type(e).__name__}: {str(e)[:300]}"})
        return res
    finally:
        await client.close()


async def extended_trigcancel(orders: list[dict], send: bool) -> list[dict]:
    if not send:
        return [{"client_id": o.get("client_id"), "status": "dry"} for o in orders]
    client, _ = extended_client()
    try:
        res = []
        for o in orders:
            try:
                await client.orders.cancel_order(order_id=int(o["id"]))
                res.append({"client_id": o.get("client_id"), "status": "cancelled"})
            except Exception as e:  # noqa: BLE001
                gone = any(w in str(e).lower() for w in ("not found", "404", "already", "filled", "cancel"))
                res.append({"client_id": o.get("client_id"), "status": "gone" if gone else "error", **({} if gone else {"error": str(e)[:300]})})
        return res
    finally:
        await client.close()


def hyperliquid_trigger(orders: list[dict], send: bool, master: str | None, meta: dict, cancel: bool = False) -> list[dict]:
    uni = {u["name"]: u for u in (meta or {}).get("universe", [])}
    if not send:
        return [{"client_id": o.get("client_id"), "status": "dry"} for o in orders]
    miss = need_env(HYPERLIQUID_KEYS)
    if miss or not master:
        return [{"client_id": o.get("client_id"), "status": "unsigned", "keys_missing": miss or ["master"]} for o in orders]
    from eth_account import Account
    from hyperliquid.exchange import Exchange
    from hyperliquid.utils import constants
    ex = Exchange(Account.from_key(os.environ["HYPERLIQUID_AGENT_PRIVATE"]), constants.MAINNET_API_URL, meta={"universe": list(uni.values())},
                  account_address=master, spot_meta={"tokens": [], "universe": []})
    res = []
    for o in orders:
        try:
            if cancel:
                r = ex.cancel(o["sym"], int(o["id"]))
                st = (((r or {}).get("response") or {}).get("data") or {}).get("statuses") or []
                ok = r.get("status") == "ok" and st and st[0] == "success"
                low = str(r).lower()
                gone = (not ok) and ("never placed" in low or "already canceled" in low or "filled" in low)
                res.append({"client_id": o.get("client_id"), "status": "cancelled" if ok else "gone" if gone else "error",
                            **({} if ok or gone else {"error": str(r)[:300]})})
                continue
            u = uni.get(o["sym"])
            if not u:
                res.append({"client_id": o["client_id"], "status": "error", "error": "unknown market"})
                continue
            d = int(u["szDecimals"])
            size = q_step(Decimal(str(o["size"])), Decimal(1).scaleb(-d), ROUND_DOWN)
            kind = o.get("kind", "sl")
            away_down = (o["side"] == "sell") == (kind == "sl")
            px = hl_px(Decimal(str(o["trig_px"])), d, "buy" if away_down else "sell")  # buy rounding = floor, sell = ceil
            r = ex.order(o["sym"], o["side"] == "buy", float(size), float(px),
                         {"trigger": {"triggerPx": float(px), "isMarket": True, "tpsl": kind}}, reduce_only=True)
            st = (((r or {}).get("response") or {}).get("data") or {}).get("statuses") or [] if isinstance(r, dict) else []
            s0 = st[0] if st else None
            oid = (s0.get("resting") or {}).get("oid") if isinstance(s0, dict) else None
            ok = r.get("status") == "ok" and oid is not None
            res.append({"client_id": o["client_id"], "status": "placed" if ok else "error", "id": str(oid) if oid is not None else None,
                        "trig_px": str(px), "size": str(size), **({} if ok else {"error": str(r)[:300]})})
        except Exception as e:  # noqa: BLE001
            res.append({"client_id": o.get("client_id"), "status": "error", "error": f"{type(e).__name__}: {str(e)[:300]}"})
    return res


def pacifica_trigger(orders: list[dict], send: bool) -> list[dict]:
    import uuid
    mk = pacifica_markets([o["sym"] for o in orders])
    kp, agent = pc_signer() if send else (None, None)
    res = []
    for o in orders:
        m = mk.get(o["sym"])
        if not m:
            res.append({"client_id": o["client_id"], "status": "error", "error": "unknown market"})
            continue
        size, px, prob = trig_round(o, m)
        if prob:
            res.append({"client_id": o["client_id"], "status": "error", "error": "; ".join(prob)})
            continue
        row = {"client_id": o["client_id"], "trig_px": str(px), "size": str(size)}
        if not send:
            res.append({**row, "status": "dry"})
            continue
        cid = str(uuid.uuid5(uuid.NAMESPACE_URL, f"fcopp:trig:{o['client_id']}"))
        body = pc_body(kp, agent, "create_stop_order", {"symbol": o["sym"], "side": "bid" if o["side"] == "buy" else "ask", "reduce_only": True,
                                                        "stop_order": {"stop_price": str(px), "amount": str(size), "client_order_id": cid}})
        st, d = http_raw("POST", f"{PACIFICA_URL}/orders/stop/create", {"Content-Type": "application/json"}, json.dumps(body).encode())
        ok = st == 200 and isinstance(d, dict) and d.get("success") is not False
        dd = d.get("data") if isinstance(d, dict) else None
        oid = dd.get("order_id") if isinstance(dd, dict) else None
        res.append({**row, "status": "placed" if ok and oid is not None else "error", "id": str(oid) if oid is not None else None,
                    **({} if ok and oid is not None else {"error": f"pacifica {st} {str(d)[:200]}"})})
    return res


def pacifica_trigcancel(orders: list[dict], send: bool) -> list[dict]:
    if not send:
        return [{"client_id": o.get("client_id"), "status": "dry"} for o in orders]
    kp, agent = pc_signer()
    res = []
    for o in orders:
        last = None
        for path, typ in (("/orders/stop/cancel", "cancel_stop_order"), ("/orders/cancel", "cancel_order")):
            body = pc_body(kp, agent, typ, {"symbol": o["sym"], "order_id": int(o["id"])})
            st, d = http_raw("POST", f"{PACIFICA_URL}{path}", {"Content-Type": "application/json"}, json.dumps(body).encode())
            last = (st, d)
            if st == 200 and isinstance(d, dict) and d.get("success") is not False:
                break
        st, d = last
        ok = st == 200 and isinstance(d, dict) and d.get("success") is not False
        gone = not ok and any(w in str(d).lower() for w in ("not found", "does not exist", "already", "filled", "cancelled", "canceled"))
        res.append({"client_id": o.get("client_id"), "status": "cancelled" if ok else "gone" if gone else "error",
                    **({} if ok or gone else {"error": f"pacifica {st} {str(d)[:200]}"})})
    return res


def ondo_trigger(orders: list[dict], send: bool) -> list[dict]:
    mk = ondo_markets([o["sym"] for o in orders])
    res = []
    for o in orders:
        m = mk.get(o["sym"])
        if not m:
            res.append({"client_id": o["client_id"], "status": "error", "error": "unknown market"})
            continue
        size, px, prob = trig_round(o, m)
        if prob:
            res.append({"client_id": o["client_id"], "status": "error", "error": "; ".join(prob)})
            continue
        row = {"client_id": o["client_id"], "trig_px": str(px), "size": str(size)}
        if not send:
            res.append({**row, "status": "dry"})
            continue
        typ = "stopLoss" if o.get("kind", "sl") == "sl" else "takeProfit"
        d = od_req("POST", "/v1/perps/stop_order", body={"market": o["sym"], "positionDirection": "long" if o["side"] == "sell" else "short",
                                                         "type": typ, "triggerPrice": str(px), "quantity": str(size)})
        ok = d.get("_status") in (200, 201) and d.get("success") is not False
        oid = (d.get("result") or {}).get("orderId") if isinstance(d.get("result"), dict) else None
        res.append({**row, "status": "placed" if ok else "error", "id": f"stop:{o['sym']}:{typ}:{oid or ''}",
                    **({} if ok else {"error": f"ondo {d.get('_status')} {d.get('error_code') or ''} {str(d.get('error'))[:160]}"})})
    return res


def ondo_trigcancel(orders: list[dict], send: bool) -> list[dict]:
    """DELETE /stop_order?market&type answered success but left the order listed (venuecheck 2026-11-24), so cancel the
    listed order by id first and keep the market+type delete as the fallback."""
    if not send:
        return [{"client_id": o.get("client_id"), "status": "dry"} for o in orders]
    res = []
    for o in orders:
        _, mk, typ, *rest = (str(o["id"]) + ":").split(":", 3) if str(o["id"]).startswith("stop:") else ("", o["sym"], "stopLoss", "")
        sid = (rest[0] if rest else "").rstrip(":")
        d = od_req("DELETE", f"/v1/perps/orders/{sid}") if sid else {"_status": 0}
        ok = d.get("_status") in (200, 201, 204) and d.get("success") is not False
        if not ok:
            d = od_req("DELETE", "/v1/perps/stop_order", {"market": mk, "type": typ})
            ok = d.get("_status") in (200, 201, 204) and d.get("success") is not False
        gone = not ok and (d.get("_status") == 404 or any(w in str(d).lower() for w in ("not found", "not_found", "already", "filled")))
        res.append({"client_id": o.get("client_id"), "status": "cancelled" if ok else "gone" if gone else "error",
                    **({} if ok or gone else {"error": f"ondo {d.get('_status')} {str(d.get('error'))[:160]}"})})
    return res


TRIGGER_FNS = {"lighter": (lighter_trigger, lighter_trigcancel), "extended": (extended_trigger, extended_trigcancel),
               "pacifica": (pacifica_trigger, pacifica_trigcancel), "ondo": (ondo_trigger, ondo_trigcancel)}


async def trigger_cmd(req: dict, send: bool):
    venue, cmd, orders = req.get("venue"), req.get("cmd"), req.get("orders") or []
    if venue == "hyperliquid":
        return hyperliquid_trigger(orders, send, req.get("master"), req.get("meta") or {}, cancel=cmd == "trigcancel")
    if venue not in TRIGGER_FNS:
        raise ValueError(f"{venue} triggers not supported")
    keys = {"lighter": LIGHTER_KEYS, "extended": EXTENDED_KEYS, "pacifica": PACIFICA_KEYS, "ondo": ONDO_KEYS}[venue]
    miss = need_env(keys)
    if miss and send:
        raise ValueError(f"keys missing {','.join(miss)}")
    fn = TRIGGER_FNS[venue][1 if cmd == "trigcancel" else 0]
    r = fn(orders, send)
    return await r if asyncio.iscoroutine(r) else r


async def main() -> None:
    req = json.loads(sys.stdin.read() or "{}")
    cmd, venue = req.get("cmd"), req.get("venue")
    send = bool(req.get("send")) and os.environ.get("FCEXEC_SEND") == "1"
    t0 = time.time()
    try:
        kill = kill_reason(req, send)
        if kill:
            raise PermissionError(kill)
        if cmd in ("trigger", "trigcancel"):
            res = await trigger_cmd(req, send)
        elif cmd == "levcfg":
            res = await levcfg(venue, req.get("syms", []), req.get("want"), send)
        elif venue == "lighter":
            if cmd == "markets":
                mk = lighter_markets()
                res = {s: mk.get(s) for s in req.get("syms", [])}
            elif cmd == "state":
                miss = need_env(["LIGHTER_ACCOUNT_INDEX"])
                res = {"keys_missing": miss} if miss else lighter_state(req.get("syms"))
            elif cmd == "order":
                res = await lighter_orders(req.get("orders", []), send)
            elif cmd == "fills":
                miss = need_env(LIGHTER_KEYS)
                res = {"keys_missing": miss} if miss else {"fills": await lighter_fills(int(req.get("since_ms") or 0))}
            else:
                raise ValueError(f"unknown cmd {cmd}")
        elif venue == "extended":
            if cmd == "markets":
                client, _ = extended_client()
                try:
                    mk = await client.info.get_markets_dict()
                finally:
                    await client.close()
                res = {s: (extended_market_row(mk[s]) if s in mk else None) for s in req.get("syms", [])}
            elif cmd == "state":
                miss = need_env(EXTENDED_KEYS)
                res = {"keys_missing": miss} if miss else await extended_state(req.get("syms"))
            elif cmd == "order":
                res = await extended_orders(req.get("orders", []), send)
            elif cmd == "fills":
                miss = need_env(EXTENDED_KEYS)
                res = {"keys_missing": miss} if miss else await extended_fills(int(req.get("since_ms") or 0))
            else:
                raise ValueError(f"unknown cmd {cmd}")
        elif venue == "hyperliquid":
            if cmd == "order":
                res = hyperliquid_orders(req.get("orders", []), send, req.get("master"), req.get("meta") or {})
            else:
                raise ValueError(f"hyperliquid {cmd} runs in node (lib/fcopp/hlexec.mjs)")
        elif venue == "pacifica":
            if cmd == "markets":
                res = pacifica_markets(req.get("syms", []))
            elif cmd == "state":
                miss = need_env(PACIFICA_KEYS)
                res = {"keys_missing": miss} if miss else pacifica_state()
            elif cmd == "order":
                miss = need_env(PACIFICA_KEYS)
                if miss:
                    raise ValueError(f"keys missing {','.join(miss)}")
                res = pacifica_orders(req.get("orders", []), send)
            elif cmd == "cancel":
                miss = need_env(PACIFICA_KEYS)
                if miss:
                    raise ValueError(f"keys missing {','.join(miss)}")
                res = pacifica_cancel(req.get("orders", []), send)
            elif cmd == "fills":
                miss = need_env(PACIFICA_KEYS)
                res = {"keys_missing": miss} if miss else {"fills": pacifica_fills(int(req.get("since_ms") or 0))}
            else:
                raise ValueError(f"pacifica {cmd} not supported")
        elif venue == "ondo":
            if cmd == "markets":
                res = ondo_markets(req.get("syms", []))
            elif cmd == "state":
                miss = need_env(ONDO_KEYS)
                res = {"keys_missing": miss} if miss else ondo_state()
            elif cmd == "order":
                miss = need_env(ONDO_KEYS)
                if miss:
                    raise ValueError(f"keys missing {','.join(miss)}")
                res = ondo_orders(req.get("orders", []), send)
            elif cmd == "cancel":
                miss = need_env(ONDO_KEYS)
                if miss:
                    raise ValueError(f"keys missing {','.join(miss)}")
                res = ondo_cancel(req.get("orders", []), send)
            elif cmd == "fills":
                miss = need_env(ONDO_KEYS)
                res = {"keys_missing": miss} if miss else {"fills": ondo_fills(int(req.get("since_ms") or 0))}
            else:
                raise ValueError(f"ondo {cmd} not supported")
        elif venue in ("binance", "bybit"):
            keys = BINANCE_KEYS if venue == "binance" else BYBIT_KEYS
            if cmd == "markets" and venue == "bybit" and req.get("category") == "spot":
                res = bybit_spot_markets(req.get("syms", []))
            elif cmd == "markets":
                res = (binance_markets if venue == "binance" else bybit_markets)(req.get("syms", []))
            elif cmd == "state":
                miss = need_env(keys)
                res = {"keys_missing": miss} if miss else (binance_state() if venue == "binance" else bybit_state())
            elif cmd == "order":
                miss = need_env(keys)
                if miss:
                    raise ValueError(f"keys missing {','.join(miss)}")
                res = (binance_orders if venue == "binance" else bybit_orders)(req.get("orders", []), send)
            elif cmd == "fills":
                miss = need_env(keys)
                res = {"keys_missing": miss} if miss else {"fills": (binance_fills if venue == "binance" else bybit_fills)(int(req.get("since_ms") or 0))}
            else:
                raise ValueError(f"{venue} {cmd} not supported")
        else:
            raise ValueError(f"unsupported venue {venue}")
        out({"ok": True, "venue": venue, "cmd": cmd, "send": send, "ms": int((time.time() - t0) * 1000), "result": res})
    except Exception as e:  # noqa: BLE001
        out({"ok": False, "venue": venue, "cmd": cmd, "send": send, "error": f"{type(e).__name__}: {str(e)[:300]}"})


if __name__ == "__main__":
    asyncio.run(main())
