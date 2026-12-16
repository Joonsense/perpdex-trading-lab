"""micro_scalp engine core: books, sizing, PAPER fill simulator, stops, kill-switch, gate. Pure (no network, no files).

PAPER ONLY. LIVE is hardcoded False and nothing reads it as a switch: the only "order" function is Engine._fill, which
moves numbers in a dict. There is no exchange client, no signing and no key handling in this package.

Price model: every book is priced on the same Hyperliquid 15m path (the signal source), so the books differ only by
venue costs: taker fee (swanperp.fees), slippage from the venue's own order book at the trade's notional, venue funding
settled hourly, and the venue's minimum order. Cross-venue basis is not modelled.

Bar protocol (the same in live and backtest, which is what keeps them comparable):
  on_bar(t)       bar t has closed: stops/take-profits checked against bar t high/low, timeouts at bar t close,
                  hourly funding when bar t ends on the hour, equity marked at close, kill-switch, then signals at bar t
                  become pending entries.
  execute(...)    pending entries fill at the next bar's open (backtest) or at the live mid right after the close (live).
"""
from __future__ import annotations
import json, math, os
from onchain.fill import round_px, funding_usd
from datetime import datetime, timezone

LIVE = False   # hardcoded. Not a setting. tests/test_micro_scalp.py fails if this is ever anything else.

START_EQUITY = 100.0
MAX_LEV = 3.0
SL_ATR = 2.0          # stop = 2 x ATR(14, 15m) from entry, set on every entry
TP_ATR = 3.0          # take profit = 3 x ATR
STREAK_STOP = 3       # 3 losses in a row -> that strategy stops in that book until the next UTC day
FIXED_RISK = 0.02
STRATS = {"liq_fade": dict(max_bars=4), "oi_squeeze": dict(max_bars=32),   # max hold: 1h and 8h (signals.py H)
          # market crash day, out at 1h, no stop or target (lab.crash_ev: stops cost 98 -> 54..66 bp a trade over 5 years)
          "crash_fade": dict(max_bars=4, stop=False), "crash_fade_b2": dict(max_bars=4, stop=False),
          "crash4h_fade": dict(max_bars=16, stop=False)}   # 4-hour market dump, out at 4h, no stop (lab.crash_horizons)
OWN_BOOK_ONLY = {"crash_fade", "crash_fade_b2", "crash4h_fade"}   # traded only by books listing them
GATE = dict(min_trades=30, min_bp=10.0, min_pf=1.3, max_dd_pct=5.0)
BOOKS = (("lighter_kai", "lighter", "owner"), ("lighter_fixed2", "lighter", "fixed2"),
         ("hyperliquid_kai", "hyperliquid", "owner"), ("hyperliquid_fixed2", "hyperliquid", "fixed2"))
PRIMARY = "lighter_kai"
# Per-book overrides (owner 2026-10-20 "수익률이 매우 큰 것"): a high-risk paper book next to the four rule books.
# risk = fixed fraction of cash per trade, max_lev = notional cap, kill = own drawdown / daily limits instead of killswitch.json.
BOOK_PARAMS = {"lighter_aggr4": dict(risk=0.04, max_lev=5.0, max_drawdown_pct=25.0, daily_loss_limit_pct=None),
               # quant portfolio book (bin/quant.py): base risk scaled per strategy by the allocator (lib/quant/allocator.py)
               "lighter_quant": dict(risk=0.03, max_lev=5.0, max_drawdown_pct=25.0, daily_loss_limit_pct=None),
               "lighter_quant_eq": dict(risk=0.03, max_lev=5.0, max_drawdown_pct=25.0, daily_loss_limit_pct=None)}   # control: no allocator
BOOK_PARAMS["lighter_crash"] = dict(risk=0.0, notional_frac=0.2, max_lev=5.0, max_drawdown_pct=30.0, daily_loss_limit_pct=None,
                                    strats=("crash_fade",), max_same_side=6, streak_stop=None)
# owner 2026-11-02 "기회 찾으면 자동거래, 진입 때 기대값": the crash-day fade (lab.discrim, 5 years positive) on its own $100 book.
# 0.2 x equity a trade, up to 6 coins at once, no 3-loss stop. owner 2026-11-02 "합리적인 것으로 추천": with the 15 extended coins an event
# fills 6 slots (44 of 110 events), so 0.5 x gave max DD -42 % (over the 30 % kill); 0.2 x: CAGR +14.3 %, max DD -17.1 %, every year
# positive, about quarter Kelly (lab.crash_ev.book_sizing, config/crash_ev.json book_sizing)
BOOK_PARAMS["lighter_crash_b2"] = dict(BOOK_PARAMS["lighter_crash"], strats=("crash_fade_b2",))
# owner 2026-11-02 "최대한 이익을 보고 승률 좋기": the same book on the BTC -2.0 % variant (lab.crash_ev.variant btc2: 21 coins,
# 0.2 x, CAGR +17.7 %, max DD -18.1 %, worst year +5.3 % (first read +21.9 % was a 15-minute clock slip between base and extended
# trades, fixed 2026-11-02 evening); chosen by scanning the same five years, so observed beside, not instead)
BOOK_PARAMS["lighter_crash4h"] = dict(BOOK_PARAMS["lighter_crash"], strats=("crash4h_fade",))
# owner 2026-11-02 "기회를 찾아라": lab.crash_horizons (pre-registered 1907b85) 4h dump + BTC 4h -5 %, hold 4h. Test years 2023-10..26-09:
# 114 trades, win 77 %, +589 bp, every year positive; failed only the "new days" test (74 % of its events near a 1h crash day).
# 5 years at 0.2 x, 6 slots: 45 events, CAGR about +27 %, max DD -4.9 % (estimate, simple close-to-close replay)
BOOKS = BOOKS + (("lighter_aggr4", "lighter", "fixed"), ("lighter_crash", "lighter", "fixed"), ("lighter_crash_b2", "lighter", "fixed"),
                 ("lighter_crash4h", "lighter", "fixed"))
HL_MIN_NOTIONAL = 10.0   # Hyperliquid minimum order value (USD)


def kai_risk_pct(peak: float) -> float:
    """owner sizing: 2% at $100, -0.5%p per +$100 of high-water mark ($150 1.75%, $200 1.5%, $250 1.25%), floor 1%."""
    if peak <= START_EQUITY:
        return 0.02
    return max(0.01, 0.02 - 0.005 * (peak - START_EQUITY) / 100.0)


def tier_of(b: dict) -> str:
    """Expectancy bucket: high-water-mark band of $50 for owner books (each band has a lower risk %), one bucket for fixed 2%."""
    if b["sizing"] == "fixed2":
        return "fixed 2%"
    if b["sizing"] == "fixed":
        return f"fixed {BOOK_PARAMS[b['name']]['risk'] * 100:g}%"
    lo = max(START_EQUITY, 50 * math.floor(b["peak_cash"] / 50))
    return f"peak ${lo:.0f}-{lo + 50:.0f}"


def _day(ts) -> str:
    return ts.strftime("%Y-%m-%d") if hasattr(ts, "strftime") else str(ts)[:10]


def new_book(name: str, venue: str, sizing: str) -> dict:
    return dict(name=name, venue=venue, sizing=sizing, cash=START_EQUITY, equity=START_EQUITY, peak_cash=START_EQUITY,
                base_risk=START_EQUITY * 0.02, mtm_peak=START_EQUITY, max_dd_pct=0.0, day=None, day_start=START_EQUITY,
                halt_day=None, halt_mdd=None, streak={}, strat_halt={}, positions=[],
                n=0, wins=0, gross_win=0.0, gross_loss=0.0, sum_bp=0.0, sum_pnl=0.0, fees=0.0, funding=0.0,
                unfilled={}, tiers={}, last_bps=[])


def risk_usd(b: dict) -> tuple[float, float]:
    """(risk in USD, risk as a fraction of cash) for the next entry."""
    if b["sizing"] == "fixed":
        r = BOOK_PARAMS[b["name"]]["risk"]; return b["cash"] * r, r
    if b["sizing"] == "fixed2":
        return b["cash"] * FIXED_RISK, FIXED_RISK
    r = b["base_risk"] * min(1.0, b["cash"] / b["peak_cash"])   # drawdown scales the dollar risk down, % stays at the peak tier
    return r, r / b["cash"] if b["cash"] > 0 else 0.0


def on_new_cash_peak(b: dict) -> None:
    """Called after every close. A new high-water mark raises the dollar risk (never lowers it) and lowers the % tier."""
    if b["cash"] > b["peak_cash"]:
        b["peak_cash"] = b["cash"]
        if b["sizing"] == "owner":
            b["base_risk"] = max(b["base_risk"], b["cash"] * kai_risk_pct(b["cash"]))


def gate(b: dict) -> dict:
    n = b["n"]; bp = b["sum_bp"] / n if n else 0.0
    pf = (b["gross_win"] / b["gross_loss"]) if b["gross_loss"] > 0 else (math.inf if b["gross_win"] > 0 else 0.0)
    checks = dict(trades=n >= GATE["min_trades"], bp=bp > GATE["min_bp"], pf=pf >= GATE["min_pf"], dd=b["max_dd_pct"] <= GATE["max_dd_pct"])
    return dict(passed=all(checks.values()), checks=checks, n=n, bp=round(bp, 2), pf=(round(pf, 3) if math.isfinite(pf) else "inf"),
                max_dd_pct=round(b["max_dd_pct"], 3))


class Engine:
    """specs: {venue: {coin: dict(min_quote, min_base, step)}}. fees: {venue: taker fraction}.
    slip: callable(venue, coin, side, notional) -> bps from mid, or None when the visible book is too thin."""

    def __init__(self, specs, fees, slip, books=None, max_same_side=None, strats=None, book_defs=None, risk_scale=None, basis=None):
        """max_same_side: at most this many open positions per direction per book, across coins and strategies
        (None = no limit). Same-bar signals are taken in strats order (liq_fade, oi_squeeze, ...), then coin order.
        strats: strategy table override ({name: dict(max_bars)}, bars in the caller's bar size). book_defs: which books
        this engine runs (default BOOKS). risk_scale(book, strategy) -> multiplier on the book's risk (allocator).
        basis(venue, coin) -> venue mid / reference mid - 1 right now, or None (backtests: 0). On-chain precision: a fill is
        reference x (1 + basis) x (1 +- slippage), rounded against us onto the venue tick grid (lib/onchain/fill.py)."""
        assert LIVE is False
        self.specs, self.fees, self.slip, self.max_same_side = specs, fees, slip, max_same_side
        self.strats = strats or STRATS
        self.risk_scale = risk_scale
        self.basis = basis
        self.books = books if books is not None else {}
        for n, v, s in (book_defs or BOOKS):        # books added later start fresh at $100 next to the existing ones
            self.books.setdefault(n, new_book(n, v, s))
        self.trades: list[dict] = []    # closed trades since the last drain (caller persists them)
        self.skips: list[dict] = []     # entries that did not fill, with the reason
        self.events: list[str] = []

    # ---------- helpers ----------
    def _unfilled(self, b, reason, **kw):
        b["unfilled"][reason] = b["unfilled"].get(reason, 0) + 1
        self.skips.append(dict(book=b["name"], reason=reason, **kw))

    def _basis(self, venue, coin):
        if self.basis is None: return 0.0
        try: x = self.basis(venue, coin)
        except Exception: x = None   # noqa: BLE001  no basis reading: assume the venue trades at the reference
        return x if x is not None and abs(x) < 0.01 else 0.0

    def _spec(self, venue, coin):
        return (self.specs.get(venue) or {}).get(coin) or {}

    def _close(self, b, p, ts, ref_exit, reason, slip_bps, liq_fee=0.0):
        side = p["side"]
        bo = self._basis(b["venue"], p["coin"])
        raw = ref_exit * (1 + bo) * (1 - side * slip_bps / 1e4)        # the exit's own slippage only (entry slippage stays paid)
        px = round_px(raw, self._spec(b["venue"], p["coin"]), -side)
        fee = p["qty"] * px * self.fees[b["venue"]] + liq_fee * p["qty"] * px
        price_pnl = side * p["qty"] * (px - p["entry_px"])
        q, bi = p["qty"], p.get("basis_in", 0.0)
        mid_pnl = side * q * (ref_exit - p["ref_entry"])
        basis_pnl = side * q * (ref_exit * bo - p["ref_entry"] * bi)
        slip_usd = -(q * p["ref_entry"] * (1 + bi) * p["slip_in_bps"] / 1e4 + q * ref_exit * (1 + bo) * slip_bps / 1e4)
        tick_usd = price_pnl - mid_pnl - basis_pnl - slip_usd
        pnl = price_pnl - p["fee_in"] - fee + p["funding"]
        b["cash"] += price_pnl - fee + p["funding"]      # entry fee already left cash at entry
        bp = pnl / p["notional"] * 1e4
        b["n"] += 1; b["sum_bp"] += bp; b["sum_pnl"] += pnl; b["fees"] += p["fee_in"] + fee; b["funding"] += p["funding"]
        b["last_bps"] = (b["last_bps"] + [round(bp, 2)])[-20:]
        sr = b.setdefault("strat_R", {}); sr[p["strategy"]] = (sr.get(p["strategy"], []) + [round(pnl / p["risk_usd"], 4) if p["risk_usd"] else 0.0])[-100:]
        if pnl > 0: b["wins"] += 1; b["gross_win"] += pnl
        else: b["gross_loss"] += -pnl
        tier = p.get("tier") or f"{p['risk_pct'] * 100:.2f}%"
        t = b["tiers"].setdefault(tier, dict(n=0, sum_bp=0.0, sum_R=0.0, sum_pnl=0.0))
        t["n"] += 1; t["sum_bp"] += bp; t["sum_R"] += pnl / p["risk_usd"] if p["risk_usd"] else 0.0; t["sum_pnl"] += pnl
        s = p["strategy"]; day = _day(ts)
        b["streak"][s] = b["streak"].get(s, 0) + 1 if pnl <= 0 else 0
        if BOOK_PARAMS.get(b["name"], {}).get("streak_stop", STREAK_STOP) is not None and b["streak"][s] >= STREAK_STOP and b["strat_halt"].get(s) != day:
            b["strat_halt"][s] = day; self.events.append(f"{b['name']} {s}: {STREAK_STOP} losses in a row, stopped for {day}")
        b["positions"].remove(p)
        on_new_cash_peak(b)
        self.trades.append(dict(book=b["name"], venue=b["venue"], sizing=b["sizing"], strategy=s, coin=p["coin"], side=side,
                                signal_bar=p["signal_bar"], entry_at=p["entry_at"], exit_at=str(ts), exit_reason=reason,
                                ref_entry=p["ref_entry"], ref_exit=ref_exit, entry_px=round(p["entry_px"], 8), exit_px=round(px, 8),
                                qty=p["qty"], notional=round(p["notional"], 4), risk_usd=round(p["risk_usd"], 4),
                                risk_pct=p["risk_pct"], stop=p["stop_ref"], tp=p["tp_ref"], lev_capped=p["lev_capped"],
                                slip_in_bps=p["slip_in_bps"], slip_out_bps=round(slip_bps, 3), fees=round(p["fee_in"] + fee, 6),
                                funding=round(p["funding"], 6), pnl=round(pnl, 6), net_bp=round(bp, 3),
                                attrib=dict(mid=round(mid_pnl, 6), basis=round(basis_pnl, 6), slippage=round(slip_usd, 6),
                                            tick=round(tick_usd, 6), fees=round(-(p["fee_in"] + fee), 6), funding=round(p["funding"], 6),
                                            liq_fee=round(-liq_fee * p["qty"] * px, 6)),
                                basis_in_bp=round(bi * 1e4, 3), basis_out_bp=round(bo * 1e4, 3),
                                event=p.get("event"), cascade_state=(p.get("event") or {}).get("cascade_state"),
                                R=round(pnl / p["risk_usd"], 4) if p["risk_usd"] else None, cash_after=round(b["cash"], 6)))

    def exit_signal(self, coin, strategy, ts, ref_px, reason="signal"):
        """Close every open (coin, strategy) position in every book at ref_px (a strategy's own exit, e.g. ORB)."""
        for b in self.books.values():
            for p in [p for p in b["positions"] if p["coin"] == coin and p["strategy"] == strategy]:
                self._close(b, p, ts, ref_px, reason, self._exit_slip(b, p))

    def _exit_slip(self, b, p):
        s = self.slip(b["venue"], p["coin"], -p["side"], p["notional"])
        return s if s is not None else p["slip_in_bps"]   # thin book on exit: reuse the entry slippage, never skip an exit

    # ---------- bar close ----------
    def on_bar(self, ts, bars: dict, signals: dict, funding: dict | None = None, atr: dict | None = None, events: dict | None = None):
        """ts: bar open time. bars: {coin: dict(open, high, low, close)}. signals: {coin: [(strategy, side)]}.
        funding: {venue: {coin: hourly rate}} when this bar ends on the hour (+ = longs pay). atr: {coin: atr fraction}.
        Returns pending entries for the next bar."""
        day = _day(ts)
        for b in self.books.values():
            if b["day"] != day:                       # UTC day rollover: day loss base, 3-loss streaks and the day halt reset
                b["day"], b["day_start"], b["streak"] = day, b["equity"], {}
                if b["halt_day"] and b["halt_day"] != day: b["halt_day"] = None
            for p in list(b["positions"]):
                k = bars.get(p["coin"])
                if not k: continue
                side = p["side"]; ref = None; why = None
                lo, hi, op = k["low"], k["high"], k["open"]
                stop_hit = (lo <= p["stop_ref"]) if side > 0 else (hi >= p["stop_ref"])
                tp_hit = (hi >= p["tp_ref"]) if side > 0 else (lo <= p["tp_ref"])
                if stop_hit:                                  # both touched in one bar: assume the stop came first
                    gap = (op <= p["stop_ref"]) if side > 0 else (op >= p["stop_ref"])
                    ref, why = (op if gap else p["stop_ref"]), "stop"
                elif tp_hit:
                    gap = (op >= p["tp_ref"]) if side > 0 else (op <= p["tp_ref"])
                    ref, why = (op if gap else p["tp_ref"]), "take_profit"
                if why is None:
                    p["bars"] += 1
                    if funding and b["venue"] in funding and p["coin"] in funding[b["venue"]]:
                        mark = k["close"] * (1 + p.get("basis_in", 0.0))     # settles on position value at the mark, not entry value
                        p["funding"] += funding_usd(side, p["qty"], mark, funding[b["venue"]][p["coin"]])
                    if p["bars"] >= self.strats[p["strategy"]]["max_bars"]:
                        ref, why = k["close"], f"timeout_{p['bars']}bars"
                if why:
                    self._close(b, p, ts, ref, why, self._exit_slip(b, p))
            self._margin_check(b, ts, bars)
            # mark to market at the close (venue price = reference x (1 + entry basis))
            # a coin missing from this bar marks at its last known close (entry reference if none yet), never dropped (audit F04b)
            lp = b.setdefault("last_px", {}); lp.update({c: k["close"] for c, k in bars.items() if k and k.get("close")})
            unreal = sum(p["side"] * p["qty"] * (lp.get(p["coin"], p["ref_entry"]) * (1 + p.get("basis_in", 0.0)) - p["entry_px"]) + p["funding"]
                         for p in b["positions"])
            b["equity"] = b["cash"] + unreal
            b["mtm_peak"] = max(b["mtm_peak"], b["equity"])
            dd = (1 - b["equity"] / b["mtm_peak"]) * 100
            b["max_dd_pct"] = max(b["max_dd_pct"], dd)
        pend = []
        for coin, sigs in signals.items():
            for strat, side in sigs:
                pend.append(dict(coin=coin, strategy=strat, side=side, signal_bar=str(ts), atr_frac=(atr or {}).get(coin),
                                 event=(events or {}).get(coin) if strat == "liq_fade" else None))
        return pend

    def _margin_check(self, b, ts, bars):
        """Cross margin on chain: if the account value at the bar's worst prices falls below the sum of maintenance margins,
        every position is liquidated at those prices and pays the venue liquidation fee. Needs mmf in the specs."""
        ps = [p for p in b["positions"] if p["coin"] in bars and self._spec(b["venue"], p["coin"]).get("mmf")]
        if not ps: return
        worst = {id(p): (bars[p["coin"]]["low"] if p["side"] > 0 else bars[p["coin"]]["high"]) * (1 + p.get("basis_in", 0.0)) for p in ps}
        acct = b["cash"] + sum(p["side"] * p["qty"] * (worst[id(p)] - p["entry_px"]) + p["funding"] for p in ps)
        maint = sum(self._spec(b["venue"], p["coin"])["mmf"] * p["qty"] * worst[id(p)] for p in ps)
        if acct >= maint: return
        self.events.append(f"{b['name']}: LIQUIDATED, account ${acct:.4f} < maintenance ${maint:.4f}")
        for p in list(ps):
            ref = bars[p["coin"]]["low"] if p["side"] > 0 else bars[p["coin"]]["high"]
            self._close(b, p, ts, ref, "liquidation", self._exit_slip(b, p), liq_fee=self._spec(b["venue"], p["coin"]).get("liq_fee", 0.0))

    def kill_check(self, limits: dict) -> list[str]:
        """limits: config/killswitch.json values. Daily loss -> no new entries until the next UTC day.
        Max drawdown -> no new entries until state/micro_scalp_PAUSED is removed (caller writes the file)."""
        out = []
        for b in self.books.values():
            lim = dict(limits, **{k: v for k, v in BOOK_PARAMS.get(b["name"], {}).items() if k in ("max_drawdown_pct", "daily_loss_limit_pct")})
            dl = (b["equity"] / b["day_start"] - 1) * 100 if b["day_start"] else 0.0
            dd = (1 - b["equity"] / b["mtm_peak"]) * 100
            if not b["halt_mdd"] and dd >= lim["max_drawdown_pct"]:
                b["halt_mdd"] = f"drawdown {dd:.2f}% >= {lim['max_drawdown_pct']}%"; out.append(f"{b['name']}: {b['halt_mdd']}")
            if lim["daily_loss_limit_pct"] is not None and not b["halt_day"] and dl <= -lim["daily_loss_limit_pct"]:
                b["halt_day"] = b["day"]; out.append(f"{b['name']}: day loss {dl:.2f}% <= -{lim['daily_loss_limit_pct']}%, stopped for {b['day']}")
        self.events += out
        return out

    # ---------- entries (the PAPER fill simulator) ----------
    def execute(self, pending: list, ref_px: dict, ts, paused_global: bool = False, hard_paused: set | None = None):
        """ref_px: {coin: Hyperliquid price at the fill moment (next bar open, or live mid)}."""
        hard_paused = hard_paused or set()
        order = {s: i for i, s in enumerate(self.strats)}
        for e in sorted(pending, key=lambda x: order.get(x["strategy"], 99)):   # stable: coin order kept within a strategy
            for b in self.books.values():
                self._fill(b, e, ref_px.get(e["coin"]), ts, paused_global, b["name"] in hard_paused)

    def _fill(self, b, e, ref, ts, paused_global, hard_paused):
        coin, strat, side = e["coin"], e["strategy"], e["side"]
        kw = dict(coin=coin, strategy=strat, side=side, signal_bar=e["signal_bar"], at=str(ts))
        bp_ = BOOK_PARAMS.get(b["name"], {}); only = bp_.get("strats")
        if (only is not None and strat not in only) or (only is None and strat in OWN_BOOK_ONLY): return None   # not this book's
        if paused_global: return self._unfilled(b, "paused_global", **kw)
        if hard_paused or b["halt_mdd"]: return self._unfilled(b, "halted_drawdown", **kw)
        if b["halt_day"]: return self._unfilled(b, "halted_daily_loss", **kw)
        if b["strat_halt"].get(strat) == _day(ts): return self._unfilled(b, "halted_3_losses", **kw)
        if any(p["coin"] == coin and p["strategy"] == strat for p in b["positions"]): return self._unfilled(b, "already_open", **kw)
        cap = bp_.get("max_same_side", self.max_same_side)
        if cap is not None and sum(p["side"] == side for p in b["positions"]) >= cap:
            return self._unfilled(b, "same_side_limit", **kw)
        if not ref or not e.get("atr_frac") or not (e["atr_frac"] > 0): return self._unfilled(b, "no_price_or_atr", **kw)
        no_stop = self.strats.get(strat, {}).get("stop") is False
        stop_frac = SL_ATR * e["atr_frac"]
        risk, risk_pct = risk_usd(b)
        if self.risk_scale is not None:
            k = self.risk_scale(b, strat); risk, risk_pct = risk * k, risk_pct * k
        want = bp_["notional_frac"] * b["equity"] if bp_.get("notional_frac") else risk / stop_frac
        room = BOOK_PARAMS.get(b["name"], {}).get("max_lev", MAX_LEV) * b["equity"] - sum(p["notional"] for p in b["positions"])
        notional = min(want, room); capped = want > room
        sp = self.specs[b["venue"]][coin]
        slip = self.slip(b["venue"], coin, side, max(notional, sp["min_quote"]))
        if slip is None: return self._unfilled(b, "book_too_thin", notional=round(notional, 2), **kw)
        bi = self._basis(b["venue"], coin)
        raw = ref * (1 + bi) * (1 + side * slip / 1e4)
        px = round_px(raw, sp, side)
        qty = math.floor(max(notional, 0) / px / sp["step"] + 1e-9) * sp["step"]
        notional_f = qty * px
        if qty <= 0 or qty + 1e-12 < sp["min_base"] or notional_f + 1e-9 < sp["min_quote"]:
            return self._unfilled(b, "min_notional", want_usd=round(want, 4), room_usd=round(room, 4), notional=round(notional_f, 4),
                                  min_quote=sp["min_quote"], min_base=sp["min_base"], **kw)
        fee = notional_f * self.fees[b["venue"]]
        b["cash"] -= fee
        stop_ref = ref * (1 - side * stop_frac); tp_ref = ref * (1 + side * TP_ATR * e["atr_frac"])
        if no_stop: stop_ref, tp_ref, stop_frac = (0.0, ref * 1e6, 1.0) if side > 0 else (ref * 1e6, 0.0, 1.0)   # never touched: time exit only
        b["positions"].append(dict(coin=coin, strategy=strat, side=side, signal_bar=e["signal_bar"], entry_at=str(ts),
                                   ref_entry=ref, entry_px=px, qty=qty, notional=notional_f, fee_in=fee, funding=0.0, bars=0,
                                   stop_ref=stop_ref, tp_ref=tp_ref, stop_frac=stop_frac, risk_usd=qty * px * stop_frac,
                                   risk_pct=round(risk_pct, 5), tier=tier_of(b), lev_capped=capped, slip_in_bps=round(slip, 3),
                                   basis_in=bi, tick_in_bps=round(side * (px / raw - 1) * 1e4, 4), event=e.get("event")))

    # ---------- reporting ----------
    def summary(self, b: dict) -> dict:
        g = gate(b); n = b["n"]
        tiers = {k: dict(n=v["n"], bp_per_trade=round(v["sum_bp"] / v["n"], 2), R_per_trade=round(v["sum_R"] / v["n"], 3),
                         usd_per_trade=round(v["sum_pnl"] / v["n"], 4)) for k, v in sorted(b["tiers"].items())}
        lb = b["last_bps"][-10:]
        return dict(book=b["name"], venue=b["venue"], sizing=b["sizing"], equity=round(b["equity"], 4), cash=round(b["cash"], 4),
                    ret_pct=round((b["equity"] / START_EQUITY - 1) * 100, 3), trades=n,
                    win_rate=round(b["wins"] / n, 3) if n else None, bp_per_trade=g["bp"], pf=g["pf"], max_dd_pct=g["max_dd_pct"],
                    usd_per_trade=round(b["sum_pnl"] / n, 4) if n else None, fees=round(b["fees"], 4), funding=round(b["funding"], 4),
                    risk_now_usd=round(risk_usd(b)[0], 4), risk_now_pct=round(risk_usd(b)[1] * 100, 3), peak_cash=round(b["peak_cash"], 4),
                    open=[dict(strategy=p["strategy"], coin=p["coin"], side=p["side"], notional=round(p["notional"], 2),
                               stop=round(p["stop_ref"], 6), tp=round(p["tp_ref"], 6), bars=p["bars"]) for p in b["positions"]],
                    halts=dict(daily=b["halt_day"], drawdown=b["halt_mdd"], three_losses={s: d for s, d in b["strat_halt"].items() if d == b["day"]}),
                    unfilled=dict(b["unfilled"]), expectancy_by_risk_tier=tiers,
                    last10_bp_per_trade=round(sum(lb) / len(lb), 2) if lb else None, gate=g)


def trade_key(t: dict) -> tuple:
    return (t.get("book"), t.get("coin"), t.get("strategy"), str(t.get("signal_bar")), str(t.get("exit_at")))


def new_trades(path: str, trades: list, tail_bytes: int = 65536) -> list:
    """trades not already among the last lines of the trade log: the log is appended before state.json is replaced, so a
    crash between the two re-closes the same trades on the retry; they are written once (2026-11-01 audit F13)."""
    if not trades or not os.path.exists(path): return trades
    with open(path, "rb") as f:
        f.seek(max(0, os.path.getsize(path) - tail_bytes)); lines = f.read().decode(errors="ignore").splitlines()
    seen = set()
    for x in lines:
        try: seen.add(trade_key(json.loads(x)))
        except (ValueError, AttributeError): pass
    return [t for t in trades if trade_key(t) not in seen]


def utcnow():
    return datetime.now(timezone.utc)
