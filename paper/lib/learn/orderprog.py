"""Order programs: the Lighter $100 live design run in SHADOW (owner 2026-10-22). PAPER ONLY: no order leaves this file.

Every live signal of the verdict strategy that enters the decision ledger (bin/learn.py judge) becomes one program, the exact
order sequence a live executor would send (config/live_lighter.json), followed each second on the live Lighter top of book
(bin/live.py tick):
  pre-trade  kill file, book fresh, symbol allowed, max concurrent, gross exposure, today's realized loss, loss at the stop,
             venue minimum (qty on the lot grid, value >= min_quote)
  entry      config entry_mode "maker_then_taker" (owner 2026-10-22, from the entry execution replay lib/lab/exec_study.py: a
             limit at the signal close filled 99.5 % of the year's fade signals within 5 minutes and kept the taker
             slippage): a resting LIMIT at the signal bar's close (the ledger's px, on the tick grid, buy down / sell up),
             sent as the OTOCO's trigger leg, maker (0 ms, no slippage, maker fee). It fills when the far touch reaches it
             (long: ask <= limit; conservative, never better than the limit). Unfilled after maker_wait_s (900 s = one
             signal bar): cancel (cancel delay), then the IOC path below at the touch then, children re-armed from it.
             A limit the book already crosses at send is a taker order: the IOC path at once.
             entry_mode "ioc" (the design before 2026-10-22): IOC at the touch (ask for a long, bid for a short) inside a
             protective limit ref mid +- max_slip_bp; outside it the program is aborted (unfilled), as an IOC would be.
             Speed bump (config taker_delay_ms, Lighter Standard 300 ms): the program is "sent" with the OTOCO (children
             fixed at send) and the IOC executes at the touch of the first fresh quote after the delay; a triggered stop /
             take profit waits one taker delay, a time exit cancel + taker
  protect    right after the fill: one reduce-only STOP_LOSS and one reduce-only TAKE_PROFIT resting on the venue, sent with the
             entry as one OTOCO group (Lighter grouping type 3), distances from the validated exit rule (sl / tp x ATR) on the FILL price; a stop that dies with this
             process is not a stop, so the design rests both on the venue
  exits      stop / take profit trigger on the Lighter mark price (config trigger_ref; the mid when no mark, counted as
             mid_fallback) and fill at the touch on the exit side (bid for a long) after the speed bump; time exit
             at the ledger's own bar count (ceil(signal, 15m) + T bars) cancels the pair and closes reduce-only IOC;
             lock profit (rule be) moves the stop to entry + 1bp; signal exit only when exit_on_signal (off: the verdict
             sample has none)
  blind      no fresh Lighter quote for stale_s while open: recorded; the resting pair still protects a live account
Fills go to the one fills ledger (state/exec/fills.jsonl, mode shadow_prog, wallet L100); programs to state/exec/programs.json;
the executor hand-off to state/exec/outbox/lighter_brackets.jsonl (swan.bracket.v1, mode shadow: bracket on open, close on a
time / signal exit; stop / take profit exits need nothing, they rest on the venue).
Design switches (config, 2026-10-25, for the pending owner decisions; absent = the 2026-10-22 design): exit_mode "original" = hold
original_bars (4) then the time exit, one fixed price stop original_stop_pct resting on the venue (none set: rejected, never a
program without a resting stop) and a far take profit original_take_pct (default the stop's distance): ~/swan's bracket is a
Lighter OTOCO pair and needs both children (2026-10-27 replay), so the take profit is a placeholder the time exit beats;
require_fund "neg" = HL funding-negative signals only (ledger buckets.fund).
summary(): closed programs vs the ledger's rule_out for the same signal: the execution drag the verdict sample does not pay.
Kept in lib/learn so bin/live.py's code reload picks up edits; state survives a reload (module globals are setdefault)."""
from __future__ import annotations
import json, math, os, threading, time

LIVE = False
SW = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../.."))
CFG = f"{SW}/config/live_lighter.json"
STORE = f"{SW}/state/exec/programs.json"
FILLS = f"{SW}/state/exec/fills.jsonl"
OUTBOX = f"{SW}/state/exec/outbox/lighter_brackets.jsonl"
DONE = ("closed", "aborted", "rejected")
LIVE_STATES = ("resting", "sent", "open")       # resting = maker limit on the book, sent = IOC inside the speed bump, open = filled
BAR_S = 900
# lighter-python SignerClient (elliottech/lighter-python signer_client.py, read 2026-10-22): ORDER_TYPE_MARKET 1, STOP_LOSS 2,
# TAKE_PROFIT 4 (IOC on trigger, a worst price is still required); create_grouped_orders(GROUPING_TYPE_ONE_TRIGGERS_A_ONE_CANCELS_THE_OTHER = 3)
# sends entry + stop + take profit in one transaction, so no moment exists with a position and no resting stop.
LIGHTER_TYPE = dict(ioc="ORDER_TYPE_LIMIT+IOC", stop_market="ORDER_TYPE_STOP_LOSS", take_profit_market="ORDER_TYPE_TAKE_PROFIT", limit="ORDER_TYPE_LIMIT")

g = globals()
g.setdefault("_LOCK", threading.RLock())
g.setdefault("_PROGS", None)
g.setdefault("_DIRTY", False)
g.setdefault("_LAST_TICK", 0.0)                     # set by tick(): a program is only made when something will follow it
g.setdefault("_PENDING", {})                        # sid -> (row, at): signals compiled at the next tick with its Lighter quote
PENDING_MAX_S = 120                                 # (extra coins, owner 2026-10-30: the judge holds no Lighter book for them)


def _j(p, d):
    try: return json.load(open(p))
    except Exception: return d   # noqa: BLE001


def _grid(x: float, tick: float, up: bool) -> float:
    """x on the venue price grid (Decimal, no float artefacts), rounded up or down."""
    from decimal import Decimal, ROUND_CEILING, ROUND_FLOOR
    t = Decimal(str(tick)); v = Decimal(str(round(x, 12)))           # drop float noise (99.85000000000001) before rounding
    q = (v / t).to_integral_value(ROUND_CEILING if up else ROUND_FLOOR) * t
    return float(q)


def bracket_prices(side: int, entry_ref: float, stop: float, tp: float | None, tick: float, slip_bp: float) -> dict:
    """Prices a live executor sends, on the tick grid, each rounded the conservative way:
    entry limit  buy down / sell up (never pays more than the protective limit)
    stop trigger toward the entry (a slightly smaller loss), take trigger toward the entry (an earlier, smaller gain)
    worst prices the trigger moved max_slip_bp against us (the child is an IOC that must still fill on a fast move)."""
    s = 1 if side > 0 else -1; k = slip_bp / 1e4
    out = dict(entry_limit=_grid(entry_ref * (1 + s * k), tick, up=s < 0),
               stop_trigger=_grid(stop, tick, up=s > 0))
    out["stop_worst"] = _grid(out["stop_trigger"] * (1 - s * k), tick, up=s < 0)
    if tp is not None:
        out["take_trigger"] = _grid(tp, tick, up=s < 0)
        out["take_worst"] = _grid(out["take_trigger"] * (1 - s * k), tick, up=s < 0)
    return out


def cfg() -> dict:
    return _j(CFG, {}) or {}


def qty_for(px: float, spec: dict, notional: float) -> float:
    """Smallest qty on the lot grid with value >= notional and >= the venue minimums."""
    step = float(spec.get("step") or 0) or 1e-8
    need = max(notional / px, float(spec.get("min_base") or 0), float(spec.get("min_quote") or 0) / px)
    q = math.ceil(need / step - 1e-9) * step
    return float(f"{q:.10g}")


def _fill(p: dict, leg: str, side: int, qty: float, px: float, at: float, note: str) -> dict:
    return dict(ts=round(at, 3), mode="shadow_prog", wallet=p["wallet"], venue=p["venue"], symbol=p["symbol"], side=side, qty=qty,
                vwap=px, fee_usd=round(qty * px * p["taker"], 8), status="filled", intent_id=f"{p['id']}:{leg}", program=p["id"],
                leg=leg, note=note)


def _intent(p: dict, leg: str, side: int, qty: float, *, typ: str, px: float | None = None, trigger: float | None = None,
            reduce_only: bool = False) -> dict:
    return dict(schema="swan.order.v1", id=f"{p['id']}:{leg}", ts=p["created"], wallet=p["wallet"], strategy=p["strategy"],
                source="orderprog", venue=p["venue"], kind="perp_dex", symbol=p["symbol"], key=p["key"], side=side, qty=qty,
                reduce_only=reduce_only, order=dict(type=typ, px=px, tif="IOC" if typ == "ioc" else "GTC", max_slip_bp=p["max_slip_bp"]),
                trigger=None if trigger is None else dict(px=trigger, on="venue"),
                group=dict(id=f"{p['id']}:otoco", type="otoco", role=dict(entry="trigger", stop="oco", tp="oco")[leg]) if leg in ("entry", "stop", "tp") else None,
                lighter=dict(order_type=LIGHTER_TYPE[typ], time_in_force="IOC" if typ != "limit" else "GTT", reduce_only=reduce_only))


def _dec(x) -> str:
    from decimal import Decimal
    return format(Decimal(str(x)).normalize(), "f")


def coid_for(sid: str) -> str:
    """The SWAN client_order_id a live executor uses for this program's entry (32 hex, deterministic from the signal)."""
    import hashlib
    return hashlib.sha256(f"orderprog:{sid}".encode()).hexdigest()[:32]


def edge_for(strategy: str, sw: str | None = None) -> tuple[float | None, str]:
    """Expected edge (bp per trade, after cost) a consumer's cost-vs-edge check reads (owner 2026-10-22):
    before the pre-registered verdict passes: the smaller in-sample mean of the 1-year backtest (original exit, validated
    exit rule) - the conservative number, never the out-of-sample one; after it passes: the forward sample mean."""
    sw = sw or SW
    try:
        from learn import verdict as V
        v = V.state(sw)
        if v.get("status") == "pass" and v.get("strategy") == strategy:
            return float(v["sample"]["mean_bp"]), f"forward n={v['sample']['n']} (verdict pass)"
    except Exception:  # noqa: BLE001
        pass
    e = ((_j(f"{sw}/state/learn/exits.json", {}) or {}).get("strategies") or {}).get(strategy) or {}
    xs = [x for x in (((e.get("original") or {}).get("is_") or {}).get("mean_bp"), (e.get("is_") or {}).get("mean_bp")) if x is not None]
    return (float(min(xs)), "backtest in-sample (min of original exit / validated rule)") if xs else (None, "none")


def bracket_intent(p: dict) -> dict | None:
    """swan.bracket.v1: one open program as the exact call the SWAN executor repo LighterTradingAdapter.place_bracket takes
    (entry IOC OrderRequest + stop_trigger, stop_worst, take_trigger, take_worst), decimals as strings on the venue grid.
    mode: 'shadow' unless config outbox_mode is "live" (owner, the swan-paper half of ~/swan's two-key rule: a LIVE bot there
    takes only mode "live", a SHADOW bot only "shadow"; 2026-10-27, the hard-coded 'shadow' would have refused every live order)."""
    b = p.get("bracket")
    if p.get("state") not in ("resting", "open", "sent", "closed") or not b or "take_trigger" not in b: return None
    return dict(schema="swan.bracket.v1", id=p["id"], mode=outbox_mode(), created=p["created"], signal_id=p["signal_id"],
                strategy=p["strategy"], wallet=p["wallet"], venue=p["venue"], symbol=f"{p['symbol']}-PERP",
                client_order_id=coid_for(p["signal_id"]), side="BUY" if p["side"] > 0 else "SELL", order_type=p.get("entry_type", "IOC"),
                quantity=_dec(p["qty"]), price=_dec(p["maker_limit"] if p.get("entry_type") == "LIMIT" else b["entry_limit"]), stop_trigger=_dec(b["stop_trigger"]),
                stop_worst=_dec(b["stop_worst"]), take_trigger=_dec(b["take_trigger"]), take_worst=_dec(b["take_worst"]),
                time_exit_at=p["time_exit_at"], tick=_dec(p["tick"]),
                expected_edge_bps=None if p.get("edge_bps") is None else _dec(round(p["edge_bps"], 2)), edge_source=p.get("edge_source"))


LIVE_KEYS = ("notional_usd", "max_concurrent", "max_gross_usd", "max_loss_per_trade_usd", "daily_loss_usd", "require_fund", "capital_usd")


def effective(c: dict) -> dict:
    """The config the program runs on. When the outbox is live, config 'live' overrides the sizing keys (owner 2026-10-27: the
    real sub-account holds $90 while the shadow keeps measuring the $12 x 6 design)."""
    if outbox_mode(c) != "live": return c
    live = c.get("live") or {}
    return dict(c, **{k: live[k] for k in LIVE_KEYS if k in live})


def max_concurrent(c: dict) -> int:
    """Open programs allowed at once (live: config live.max_concurrent, else live_max_concurrent, else max_concurrent)."""
    if outbox_mode(c) == "live":
        n = (c.get("live") or {}).get("max_concurrent") or c.get("live_max_concurrent")
        if n: return int(n)
    return int(c.get("max_concurrent", 1))


def outbox_mode(c: dict | None = None) -> str:
    """"live" only when config says so exactly; anything else (missing, typo) is "shadow"."""
    return "live" if (cfg() if c is None else c).get("outbox_mode") == "live" else "shadow"


def close_intent(p: dict) -> dict:
    """swan.bracket.v1 close: cancel the resting pair, then a reduce-only IOC for what is left (time / signal exit)."""
    return dict(schema="swan.bracket.v1", type="close", id=p["id"], mode=outbox_mode(), client_order_id=coid_for(p["signal_id"]),
                symbol=f"{p['symbol']}-PERP", reason=p.get("exit_leg"), at=p.get("closed_at"), max_slip_bp=p["max_slip_bp"])


def _outbox(rows: list, path: str | None = None) -> None:
    if not rows: return
    path = path or OUTBOX
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "a") as f:
        for r in rows: f.write(json.dumps(r, default=str) + "\n")


def _killed(c: dict) -> str | None:
    for f in c.get("kill_files") or []:
        if os.path.exists(os.path.expanduser(f)): return f"kill file {f}"
    return None


def _day_pnl(progs: dict, at: float) -> float:
    d = time.strftime("%Y-%m-%d", time.gmtime(at))
    return sum(p.get("pnl_usd") or 0.0 for p in progs.values() if p["state"] == "closed" and time.strftime("%Y-%m-%d", time.gmtime(p.get("closed_at") or 0)) == d)


def compile_program(sid: str, row: dict, quote: dict | None, spec: dict | None, c: dict, progs: dict, at: float) -> dict:
    """One program from a ledger row (at, symbol, side, px, atr, rule, strategies). quote: {bid, ask, ts} on Lighter."""
    import pandas as pd
    c = effective(c)                                           # live sizing overrides (config 'live') when the outbox is live
    side = int(row["side"]); rule = row.get("rule") or {}; sym = row["symbol"]; spec = spec or {}
    mode = c.get("exit_mode", "validated")                     # design switches (pending owner decisions): defaults = the 2026-10-22 design
    if mode == "original":                                     # the strategy's own exit: hold original_bars, a fixed price stop rests on the venue
        rule = dict(T=int(c.get("original_bars", 4)), sl=None, tp=None, be=None, mode="original")
    p = dict(id=f"prog-{sid}", signal_id=sid, strategy=(row.get("strategies") or ["?"])[0], wallet=c.get("wallet", "L100"),
             venue=c.get("venue", "lighter"), symbol=sym, key=spec.get("key"), side=side, created=round(at, 3), signal_at=row["at"],
             ref_px=row.get("px"), atr=row.get("atr"), rule=rule, taker=float(spec.get("taker") or 0.0), max_slip_bp=c.get("max_slip_bp", 15.0),
             state="new", intents=[], log=[], reject=[], blind_s=0.0)
    t_sig = pd.Timestamp(row["at"]); p["time_exit_at"] = (t_sig.ceil("15min") + pd.Timedelta(seconds=BAR_S * int(rule.get("T") or 0))).timestamp()
    bid, ask, qts = (quote or {}).get("bid"), (quote or {}).get("ask"), (quote or {}).get("ts")
    rej = []
    k = _killed(c)
    if k: rej.append(k)
    if sym not in (c.get("symbols") or []): rej.append("symbol_not_allowed")
    if mode == "original":
        if not c.get("original_stop_pct"): rej.append("no_exit_rule")             # a stop must rest on the venue: no stop, no program
    elif not rule.get("sl") or not row.get("atr"): rej.append("no_exit_rule")
    if c.get("require_fund") and ((row.get("buckets") or {}).get("fund") != c["require_fund"]): rej.append("fund_filter")
    if not bid or not ask or not qts or at - qts > c.get("stale_s", 10): rej.append("stale_book")
    if not spec: rej.append("no_spec")
    live_ = [x for x in progs.values() if x["state"] in LIVE_STATES]
    if len(live_) >= max_concurrent(c): rej.append("max_concurrent")
    dl = c.get("daily_loss_usd", 1.0)                          # null = no day stop (owner 2026-10-30 shadow design: it cut every slot count)
    if dl is not None and _day_pnl(progs, at) <= -abs(dl): rej.append("daily_loss")
    if rej and "stale_book" in rej or not bid or not ask:
        p.update(state="rejected", reject=rej); p["log"].append(dict(at=at, to="rejected", why=",".join(rej))); return p
    px = ask if side > 0 else bid; mid = (bid + ask) / 2
    q = qty_for(px, spec, c.get("notional_usd", 12.0)); val = q * px
    if sum(x["qty"] * (x.get("entry") or x.get("send_px") or 0.0) for x in live_) + val > c.get("max_gross_usd", 25.0): rej.append("max_gross")
    sl_d = (float(c.get("original_stop_pct") or 0) or None) if mode == "original" else rule["sl"] * row["atr"] if rule.get("sl") and row.get("atr") else None
    if sl_d is not None and val * sl_d + 2 * val * p["taker"] > c.get("max_loss_per_trade_usd", 0.5): rej.append("loss_at_stop")
    p.update(qty=q, value_usd=round(val, 4))
    lim = mid * (1 + side * p["max_slip_bp"] / 1e4)
    if spec.get("tick"): lim = _grid(lim, float(spec["tick"]), up=side < 0)        # buy limit down, sell limit up
    p["intents"].append(_intent(p, "entry", side, q, typ="ioc", px=lim))
    if rej:
        p.update(state="rejected", reject=rej); p["log"].append(dict(at=at, to="rejected", why=",".join(rej))); return p
    limit = p["intents"][0]["order"]["px"]; p["entry_limit"] = limit
    delay = taker_delay_s(c)
    if not delay and ((side > 0 and px > limit) or (side < 0 and px < limit)):
        p.update(state="aborted"); p["log"].append(dict(at=at, to="aborted", why="IOC outside the protective limit")); return p
    tick = float(spec.get("tick") or 0) or None
    tp_d = (float(c.get("original_take_pct") or c.get("original_stop_pct") or 0) or None) if mode == "original" else None if not rule.get("tp") else rule["tp"] * row["atr"]
    p.update(tick=tick, sl_d=sl_d, tp_d=tp_d, be_d=None if rule.get("be") is None else rule["be"] * row["atr"], exit_mode=mode,
             maker=float(spec.get("maker") or 0.0), entry_fee=p["taker"], entry_type="IOC")
    p["edge_bps"], p["edge_source"] = edge_for(p["strategy"])
    if c.get("entry_mode", "ioc") == "maker_then_taker" and row.get("px") and tick:
        mlim = _grid(float(row["px"]), tick, up=side < 0)                      # the signal bar's close, buy down / sell up
        crosses = (ask <= mlim) if side > 0 else (bid >= mlim)
        if not crosses:                                                        # rests as maker: the OTOCO's trigger leg is a LIMIT
            p["intents"][0] = _intent(p, "entry", side, q, typ="limit", px=mlim)
            _arm(p, mlim, mid)
            p.update(state="resting", entry=None, entry_at=None, entry_vs_ref_bp=None, fills=[], entry_type="LIMIT", entry_limit=mlim, maker_limit=mlim,
                     send_px=px, sent_at=round(at, 3), rest_until=round(at + float(c.get("maker_wait_s") or 900), 3), entry_fee=p["maker"])
            p["log"].append(dict(at=at, to="resting", px=mlim, why=f"maker limit at the signal close {mlim} (touch {px}); stop / take profit armed from it; taker fallback after {float(c.get('maker_wait_s') or 900):.0f} s"))
            return p
        p["log"].append(dict(at=at, to="new", px=mlim, why=f"book already through the signal close {mlim}: the entry is a taker order (IOC path)"))
    _arm(p, px, mid)
    p.update(state="open", entry=px, entry_at=round(at, 3), entry_vs_ref_bp=None if not row.get("px") else round(side * (px / row["px"] - 1) * 1e4, 2),
             send_px=px, fills=[_fill(p, "entry", side, q, px, at, "IOC at the touch")])
    if delay:                                                   # Lighter speed bump: the OTOCO is sent now, the IOC executes delay later
        p.update(state="sent", entry=None, entry_at=None, entry_vs_ref_bp=None, fills=[], sent_at=round(at, 3), fill_after=round(at + delay, 3))
        p["log"].append(dict(at=at, to="sent", px=px, why=f"OTOCO sent (entry IOC limit {limit}, stop / take profit fixed at send); executes after {delay * 1000:.0f} ms"))
        return p
    p["log"].append(dict(at=at, to="open", px=px, why="entry filled; stop / take profit rest as OCO"))
    return p


def _arm(p: dict, px: float, mid: float) -> None:
    """Stop / take profit / lock from an entry price px (the OTOCO children, fixed when the entry leg is sent); replaces any
    earlier children (a maker limit that fell back to a taker entry re-arms from the new price)."""
    side, q = p["side"], p["qty"]; tick = p.get("tick")
    raw_stop = px * (1 - side * p["sl_d"]); raw_tp = None if p.get("tp_d") is None else px * (1 + side * p["tp_d"])
    bp = bracket_prices(side, mid, raw_stop, raw_tp, tick, p["max_slip_bp"]) if tick else None
    p.update(stop=bp["stop_trigger"] if bp else round(raw_stop, 10), tp=None if raw_tp is None else (bp["take_trigger"] if bp else round(raw_tp, 10)), bracket=bp,
             lock=None if p.get("be_d") is None else dict(trigger=round(px * (1 + side * p["be_d"]), 10), stop_to=round(px * (1 + side * 1e-4), 10)))
    p["initial_stop"] = p["stop"]
    p["intents"] = [i for i in p["intents"] if i["id"].split(":")[1] not in ("stop", "tp")]
    p["intents"].append(_intent(p, "stop", -side, q, typ="stop_market", trigger=p["stop"], reduce_only=True))
    if p["tp"]: p["intents"].append(_intent(p, "tp", -side, q, typ="take_profit_market", trigger=p["tp"], reduce_only=True))


def _close(p: dict, at: float, px: float, leg: str, why: str) -> None:
    s = p["side"]; p["fills"].append(_fill(p, leg, -s, p["qty"], px, at, why))
    gross = s * (px / p["entry"] - 1); fee = p.get("entry_fee", p["taker"]) + p["taker"]
    p.update(state="closed", exit=px, closed_at=round(at, 3), exit_leg=leg, ret_bp=round((gross - fee) * 1e4, 2),
             pnl_usd=round((gross - fee) * p["qty"] * p["entry"], 6))
    if leg in ("time", "signal"): p["intents"].append(_intent(p, leg, -s, p["qty"], typ="ioc", px=px * (1 - s * p["max_slip_bp"] / 1e4), reduce_only=True))
    p["log"].append(dict(at=at, to="closed", px=px, why=why))


def taker_delay_s(c: dict) -> float:
    """Lighter speed bump for taker orders (IOC entry, triggered stop / take profit, reduce-only close), seconds. 0 when unset."""
    return float(c.get("taker_delay_ms") or 0) / 1000


def _exit_delay_s(c: dict, leg: str) -> float:
    """A triggered stop / take profit is an IOC taker order: one taker delay. A time / signal exit cancels the resting pair
    first (cancel delay) and then sends a reduce-only IOC (taker delay)."""
    return taker_delay_s(c) + (float(c.get("cancel_delay_ms") or 0) / 1000 if leg in ("time", "signal") else 0.0)


def _ref(quote: dict, c: dict) -> tuple[float, str]:
    """The price stop / take profit triggers watch: Lighter's mark price (config trigger_ref "mark", the venue's order
    trigger_status for a resting SL / TP is "mark-price"), the mid when no mark is known (recorded as a fallback)."""
    mid = (quote["bid"] + quote["ask"]) / 2
    if c.get("trigger_ref") == "mark":
        m = quote.get("mark")
        return (float(m), "mark") if m else (mid, "mid_fallback")
    return mid, "mid"


def step(p: dict, at: float, quote: dict | None, signal_alive: bool | None = None, c: dict | None = None) -> bool:
    """Advance one sent / open program on one quote. Returns True when it changed."""
    if p["state"] not in LIVE_STATES: return False
    c = c or {}; s = p["side"]
    bid, ask, qts = (quote or {}).get("bid"), (quote or {}).get("ask"), (quote or {}).get("ts")
    fresh = bool(bid and ask and qts and at - qts <= c.get("stale_s", 10))
    if p["state"] == "resting":                                 # maker limit at the signal close, waiting for the far touch
        lim = p["maker_limit"]
        if fresh and ((s > 0 and ask <= lim) or (s < 0 and bid >= lim)):
            p.update(state="open", entry=lim, entry_at=round(at, 3), entry_vs_ref_bp=None if not p.get("ref_px") else round(s * (lim / p["ref_px"] - 1) * 1e4, 2),
                     maker_wait_s=round(at - p["sent_at"], 1), fills=[_fill(p, "entry", s, p["qty"], lim, at, f"maker limit at the signal close, filled after {at - p['sent_at']:.0f} s")])
            p["log"].append(dict(at=at, to="open", px=lim, why="maker limit filled; stop / take profit already rest as OCO")); return True
        if at >= p["time_exit_at"]:
            p.update(state="aborted"); p["log"].append(dict(at=at, to="aborted", why="maker limit unfilled up to the time exit; cancelled")); return True
        if at < p["rest_until"]:
            if not fresh: p["blind_s"] = round(p.get("blind_s", 0.0) + 1.0, 1)
            return False
        if not fresh:
            p["blind_s"] = round(p.get("blind_s", 0.0) + 1.0, 1)
            if at - p["rest_until"] > c.get("entry_ttl_s", 60):
                p.update(state="aborted"); p["log"].append(dict(at=at, to="aborted", why="maker limit unfilled and no fresh quote for the taker fallback")); return True
            return False
        mid = (bid + ask) / 2; px = ask if s > 0 else bid                  # cancel the limit, IOC at the touch inside the protective limit
        lim2 = mid * (1 + s * p["max_slip_bp"] / 1e4); lim2 = _grid(lim2, p["tick"], up=s < 0) if p.get("tick") else lim2
        if (s > 0 and px > lim2) or (s < 0 and px < lim2):
            p.update(state="aborted"); p["log"].append(dict(at=at, to="aborted", px=px, why="maker limit unfilled; taker fallback outside the protective limit")); return True
        _arm(p, px, mid); d = float(c.get("cancel_delay_ms") or 0) / 1000 + taker_delay_s(c)
        p["intents"][0] = _intent(p, "entry", s, p["qty"], typ="ioc", px=lim2)
        p.update(entry_limit=lim2, entry_type="IOC", entry_fee=p["taker"], send_px=px, sent_at=round(at, 3), fill_after=round(at + d, 3), fallback=True)
        p["log"].append(dict(at=at, to="sent", px=px, why=f"maker limit unfilled after {at - p['sent_at'] if False else float(c.get('maker_wait_s') or 900):.0f} s: cancelled, IOC at the touch (limit {lim2}), children re-armed; executes after {d * 1000:.0f} ms"))
        if not d:
            p.update(state="open", entry=px, entry_at=round(at, 3), entry_vs_ref_bp=None if not p.get("ref_px") else round(s * (px / p["ref_px"] - 1) * 1e4, 2),
                     fills=[_fill(p, "entry", s, p["qty"], px, at, "IOC at the touch (maker fallback)")])
        p["state"] = "open" if not d else "sent"; return True
    if p["state"] == "sent":                                    # the IOC executes after the speed bump, at the touch then
        if not fresh:
            if at - p["sent_at"] > c.get("entry_ttl_s", 60):
                p.update(state="aborted"); p["log"].append(dict(at=at, to="aborted", why="no fresh quote after send")); return True
            p["blind_s"] = round(p.get("blind_s", 0.0) + 1.0, 1); return False
        if at < p["fill_after"]: return False
        px = ask if s > 0 else bid; lim = p["entry_limit"]
        if (s > 0 and px > lim) or (s < 0 and px < lim):
            p.update(state="aborted"); p["log"].append(dict(at=at, to="aborted", px=px, why="IOC outside the protective limit after the speed bump; children cancelled")); return True
        p.update(state="open", entry=px, entry_at=round(at, 3), entry_vs_ref_bp=None if not p.get("ref_px") else round(s * (px / p["ref_px"] - 1) * 1e4, 2),
                 entry_vs_send_bp=round(s * (px / p["send_px"] - 1) * 1e4, 2), fills=[_fill(p, "entry", s, p["qty"], px, at, f"IOC at the touch after {(at - p['sent_at']) * 1000:.0f} ms")])
        p["log"].append(dict(at=at, to="open", px=px, why="entry filled; stop / take profit already rest as OCO")); return True
    if not fresh:
        p["blind_s"] = round(p.get("blind_s", 0.0) + 1.0, 1); return False
    mid = (bid + ask) / 2; out = bid if s > 0 else ask
    pe = p.get("pending_exit")
    if pe:                                                      # triggered: the child IOC executes after the speed bump
        if at < pe["fill_after"]: return False
        _close(p, at, out, pe["leg"], pe["why"] + f", filled {(at - pe['at']) * 1000:.0f} ms after the trigger"); p.pop("pending_exit", None); return True
    ref, src = _ref(quote, c)
    p.setdefault("trigger_src", {}); p["trigger_src"][src] = p["trigger_src"].get(src, 0) + 1
    hit = None
    if s * (ref - p["stop"]) <= 0: hit = ("stop", f"stop triggered on {src}" if p["stop"] == p["initial_stop"] else f"locked stop triggered on {src}")
    elif p.get("tp") and s * (ref - p["tp"]) >= 0: hit = ("tp", f"take profit triggered on {src}")
    elif at >= p["time_exit_at"]: hit = ("time", f"time exit after {p['rule'].get('T')} bars")
    elif c.get("exit_on_signal") and signal_alive is False: hit = ("signal", "strategy signal gone")
    if hit:
        d = _exit_delay_s(c, hit[0])
        if not d: _close(p, at, out, hit[0], hit[1]); return True
        p["pending_exit"] = dict(leg=hit[0], why=hit[1], at=round(at, 3), fill_after=round(at + d, 3), ref=ref)
        p["log"].append(dict(at=at, to="open", why=f"{hit[1]} ({ref}); executes after {d * 1000:.0f} ms")); return True
    lk = p.get("lock")
    if lk and not p.get("lock_done") and s * (mid - lk["trigger"]) >= 0:
        if s * lk["stop_to"] > s * p["stop"]: p["stop"] = lk["stop_to"]
        p["lock_done"] = True; p["log"].append(dict(at=at, to="open", why=f"lock profit: stop to {lk['stop_to']}")); return True
    return False


# ---------------- process glue (bin/learn.py judge adds, bin/live.py tick steps) ----------------
def _load() -> dict:
    global _PROGS
    if _PROGS is None: _PROGS = (_j(STORE, {}) or {}).get("programs") or {}
    return _PROGS


def save(force: bool = False) -> None:
    global _DIRTY
    with _LOCK:
        if not (_DIRTY or force) or _PROGS is None: return
        os.makedirs(os.path.dirname(STORE), exist_ok=True); t = f"{STORE}.{os.getpid()}.tmp"
        keep = dict(sorted(_PROGS.items(), key=lambda kv: kv[1]["created"])[-2000:])
        json.dump(dict(at=time.time(), rule=__doc__.split("\n")[0], programs=keep), open(t, "w"), default=str); os.replace(t, STORE); _DIRTY = False


def on_signal(sid: str, row: dict, quote: dict | None, at: float | None = None, specs: dict | None = None) -> dict | None:
    """Called once per new ledger row of the verdict strategy. Never raises."""
    global _DIRTY
    try:
        from exec import ledger as XL
        at = at or time.time(); c = cfg()
        specs = specs if specs is not None else (((_j(f"{SW}/state/onchain/specs.json", {}) or {}).get("venues") or {}).get(c.get("venue", "lighter")) or {})
        with _LOCK:
            progs = _load()
            if f"prog-{sid}" in progs: return progs[f"prog-{sid}"]
            p = compile_program(sid, row, quote, specs.get(row["symbol"]), c, progs, at)
            if p["state"] in LIVE_STATES and at - _LAST_TICK > 10:   # nobody steps it: record, never leave it open unattended
                p.update(state="rejected", reject=["no_tick_runner"], fills=[]); p["log"].append(dict(at=at, to="rejected", why="no tick runner"))
            progs[p["id"]] = p; _DIRTY = True
            XL.append(FILLS, p.get("fills") or [])
            _outbox([x for x in (bracket_intent(p),) if x])
        save(); return p
    except Exception:  # noqa: BLE001
        return None


def queue_signal(sid: str, row: dict, at: float | None = None) -> None:
    """A ledger row whose Lighter quote only the tick runner has (extra coins): tick() compiles it with quote_fn within
    PENDING_MAX_S, else it is recorded rejected (stale_book). Never raises."""
    try:
        with _LOCK: _PENDING.setdefault(sid, (dict(row), at or time.time()))
    except Exception:  # noqa: BLE001
        pass


def signal_or_queue(sid: str, row: dict, quote: dict | None, at: float | None = None) -> dict | None:
    """The judge's entry point: compile now on a fresh quote, else queue it so tick() compiles it on the live Book's quote once
    one is fresh (within PENDING_MAX_S). A cascade is when the Lighter ws feed drops (2026-10-29 20:46: dropped the second
    the signal came; 6 of 24 programs rejected stale_book, reconnect takes ~1 s). Never raises."""
    try:
        at = at or time.time()
        if quote and quote.get("bid") and quote.get("ask") and quote.get("ts") and at - quote["ts"] <= cfg().get("stale_s", 10):
            return on_signal(sid, row, quote, at)
        queue_signal(sid, row, at); return None
    except Exception:  # noqa: BLE001
        return None


def _fresh(q: dict | None, at: float, c: dict) -> bool:
    return bool(q and q.get("bid") and q.get("ask") and q.get("ts") and at - q["ts"] <= c.get("stale_s", 10))


def _book(quote_fn):
    """The live Book the quote function closes over (bin/live.py), or None."""
    for cell in (getattr(quote_fn, "__closure__", None) or ()):
        b = getattr(cell.cell_contents, "book", None)
        if b is not None and hasattr(b, "add_coin"): return b
    return None


def _with_mark(quote_fn, coin: str) -> dict | None:
    """quote_fn(coin) plus Lighter's mark price. bin/live.py passes mark from its next restart on; until then the mark is read
    from the live Book the quote function closes over (book.lt[coin]["mark"], Lighter market_stats). Never raises."""
    q = quote_fn(coin)
    if not q or q.get("mark"): return q
    try:
        for cell in (getattr(quote_fn, "__closure__", None) or ()):
            book = getattr(cell.cell_contents, "book", None)
            m = ((getattr(book, "lt", None) or {}).get(coin) or {}).get("mark")
            if m: return dict(q, mark=m)
    except Exception:  # noqa: BLE001
        pass
    return q


def tick(at: float, quote_fn, alive_fn=None) -> int:
    """quote_fn(coin) -> {bid, ask, ts} or None; alive_fn(program) -> bool | None. Never raises; returns programs closed."""
    global _DIRTY, _LAST_TICK
    n = 0; _LAST_TICK = at
    c0 = cfg() if _PENDING else {}
    for sid, (row, t0) in list(_PENDING.items()):
        try:
            q = _with_mark(quote_fn, row["symbol"]) if at - t0 <= PENDING_MAX_S else None
            if at - t0 <= PENDING_MAX_S and not _fresh(q, at, c0):   # not followed yet: track the coin (the live Book stores Lighter
                b = _book(quote_fn)                             # quotes for tracked coins only) and wait for a fresh quote
                if b is not None and row["symbol"] not in b.coins: b.add_coin(row["symbol"])
                continue
            _PENDING.pop(sid, None); on_signal(sid, row, q, at)
        except Exception: _PENDING.pop(sid, None)   # noqa: BLE001
    try:
        from exec import ledger as XL
        c = cfg()
        with _LOCK:
            for p in _load().values():
                if p["state"] not in LIVE_STATES: continue
                k = len(p["fills"])
                if step(p, at, _with_mark(quote_fn, p["symbol"]), alive_fn(p) if alive_fn else None, c):
                    _DIRTY = True; XL.append(FILLS, p["fills"][k:]); n += p["state"] == "closed"
                    if p["state"] == "closed" and p.get("exit_leg") in ("time", "signal"): _outbox([close_intent(p)])
        if n or int(at) % 10 == 0: save()
    except Exception:  # noqa: BLE001
        pass
    return n


def summary(progs: dict | None = None, ledger_rows: dict | None = None) -> dict:
    progs = _load() if progs is None else progs
    from collections import Counter
    closed = [p for p in progs.values() if p["state"] == "closed"]
    res = dict(n=len(progs), states=dict(Counter(p["state"] for p in progs.values())),
               rejects=dict(Counter(r for p in progs.values() for r in p.get("reject") or [])), closed=len(closed))
    if closed:
        r = [p["ret_bp"] for p in closed]
        res.update(win=round(sum(x > 0 for x in r) / len(r), 4), mean_bp=round(sum(r) / len(r), 2), pnl_usd=round(sum(p["pnl_usd"] for p in closed), 4),
                   exits=dict(Counter(p["exit_leg"] for p in closed)),
                   entry_vs_ref_bp=round(sum(p.get("entry_vs_ref_bp") or 0 for p in closed) / len(closed), 2))
        ev = [p["entry_vs_send_bp"] for p in closed if p.get("entry_vs_send_bp") is not None]
        if ev: res["entry_vs_send_bp"] = round(sum(ev) / len(ev), 2)               # speed bump cost: touch at execution vs at send
        src = Counter()
        for p in closed: src.update(p.get("trigger_src") or {})
        if src: res["trigger_src"] = dict(src)                                       # mark vs mid_fallback ticks
        mk = [p for p in closed if p.get("maker_limit") is not None]
        if mk: res["maker"] = dict(n=len(mk), filled_share=round(sum(not p.get("fallback") for p in mk) / len(mk), 3),
                                   wait_s=round(sum(p.get("maker_wait_s") or 0 for p in mk if not p.get("fallback")) / max(sum(not p.get("fallback") for p in mk), 1), 1))
    if ledger_rows:
        pair = [(p["ret_bp"], (ledger_rows.get(p["signal_id"]) or {}).get("rule_out", {}) or {}) for p in closed]
        pair = [(a, b["ret_bp"]) for a, b in pair if b.get("ret_bp") is not None]
        if pair: res["vs_ledger"] = dict(n=len(pair), prog_mean_bp=round(sum(a for a, _ in pair) / len(pair), 2),
                                         ledger_mean_bp=round(sum(b for _, b in pair) / len(pair), 2),
                                         drag_bp=round(sum(a - b for a, b in pair) / len(pair), 2))
    return res


def gate(sm: dict, c: dict | None = None, progs: dict | None = None) -> dict:
    """Pre-registered go-live gate for the shadow programs (config go_live_gate). Reads; decides nothing by itself."""
    g = ((c if c is not None else cfg()) or {}).get("go_live_gate") or {}
    progs = _load() if progs is None else progs
    if not g: return dict(status="invalid", why="go_live_gate 없음")
    if sm.get("closed", 0) < g["min_closed"]: return dict(status="insufficient", why=f"그림자 청산 {sm.get('closed', 0)}/{g['min_closed']}건")
    vl = sm.get("vs_ledger") or {}; tried = [p for p in progs.values() if p["state"] in ("resting", "open", "sent", "closed", "aborted")]
    chk = dict(drag=vl.get("drag_bp") is not None and vl["drag_bp"] >= g["min_drag_bp"], mean=(sm.get("mean_bp") or -1e9) >= g["min_mean_bp"],
               blind=max([p.get("blind_s") or 0 for p in progs.values()] or [0]) <= g["max_blind_s"],
               abort=(sum(p["state"] == "aborted" for p in tried) / len(tried) if tried else 1.0) <= g["max_abort_share"])
    miss = [k for k, ok in chk.items() if not ok]
    return dict(status="fail" if miss else "pass", checks=chk, why=("미달 " + ", ".join(miss)) if miss else "그림자 실행 조건 통과")
