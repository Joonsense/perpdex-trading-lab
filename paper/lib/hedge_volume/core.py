"""hedge_volume core: pure (no network, no files). PAPER fill simulator only.

One pair per book. direction +1 = long on the points venue / short on the hedge venue, -1 = the reverse.
Both legs carry the same base quantity, so price moves cancel in total equity; what is left is
  funding   each leg settles hourly: -leg_side x notional x hourly rate (+ rate = longs pay)
  costs     fee per fill (maker 0 / taker on Extended, 0 on Lighter) + slippage from each venue's own book
  basis     the price gap between the two venues at entry vs exit
Per leg the money does NOT cancel: each venue holds its own margin (equity / 2). A price move drains one leg. The engine
  rebalances (moves margin between venues, fixed estimated cost) when a leg falls below rebalance_trigger_pct of its share,
  and liquidates a leg (closes the pair, pays liq_penalty_frac x notional) if the worst price inside the hour pushes that
  leg's margin under maint_margin_frac x notional before the hourly rebalance can run.
Selection: the pair (coin, direction) with the best trailing-window average funding gap that held the same sign for at
least min_same_side_pct of the hours. Every hold_hours the pair is closed and reopened (volume) while the daily cost cap allows.
"""
from __future__ import annotations
import math

LIVE = False   # hardcoded. Not a setting. tests/test_hedge_volume.py fails if this changes.


def new_book(cfg: dict) -> dict:
    cap = float(cfg["capital_usd"]); half = cap / 2
    return dict(cash=cap, legs={cfg["points_venue"]: half, cfg["hedge_venue"]: half}, peak=cap, equity=cap, max_dd_pct=0.0,
                day=None, day_start=cap, day_cost=0.0, halted_day=None, halted_dd=None, pos=None,
                volume={cfg["points_venue"]: 0.0, cfg["hedge_venue"]: 0.0}, fees=0.0, slippage=0.0, funding=0.0, basis=0.0,
                rotations=0, holds_cost_cap=0, opens=0, closes=0, oi_usd_h=0.0, skipped={}, last_reason=None, fills={},
                rebalances=0, rebalance_cost=0.0, liquidations=0, liq_cost=0.0, switches=0)


def _skip(b, why):
    b["skipped"][why] = b["skipped"].get(why, 0) + 1; b["last_reason"] = why


def round_qty(notional, px, steps, mins):
    """Same base quantity on both legs: floor to the coarser step, then check each venue's minimum size and value."""
    step = max(steps)
    q = math.floor(notional / px / step + 1e-9) * step
    ok = q > 0 and all(q + 1e-12 >= m["min_base"] and q * px + 1e-9 >= m["min_quote"] for m in mins)
    return round(q, 10), ok


def leg_cost_usd(fill, mid, qty, fee):
    """(fee, slippage) in USD for one fill; slippage = distance from mid."""
    return qty * fill * fee, qty * abs(fill - mid)


def pick(stats: dict, cfg: dict):
    """stats: {coin: dict(avg=mean hourly (hedge rate - points rate), same=share of hours with the avg's sign, cost_frac=round
    trip cost per $ notional for one rotation)}. Returns (score per $ notional over one hold, coin, direction) or None."""
    best = None
    for coin, s in stats.items():
        if s.get("avg") is None or s.get("same", 0) * 100 < cfg["min_same_side_pct"]: continue
        d = 1 if s["avg"] > 0 else -1          # +1: long points (pays its rate) / short hedge (receives its rate) earns hedge - points
        val = abs(s["avg"]) * cfg["hold_hours"] - s.get("cost_frac", 0.0)
        if best is None or val > best[0]: best = (val, coin, d)
    return best


class Engine:
    """quote(venue, coin, side, qty) -> (fill_px, mid) or (fill_px, mid, fee_rate, tag) or None."""

    def __init__(self, cfg, specs, fees, quote, book=None):
        assert LIVE is False
        self.cfg, self.specs, self.fees, self.quote = cfg, specs, fees, quote
        self.b = book if book is not None else new_book(cfg)
        for k, v in new_book(cfg).items(): self.b.setdefault(k, v)     # older state files gain new counters
        self.log: list[dict] = []
        self.P, self.H = cfg["points_venue"], cfg["hedge_venue"]

    def _fee(self, v, q):
        tag = q[3] if len(q) > 3 else "taker"
        self.b["fills"][f"{v}:{tag}"] = self.b["fills"].get(f"{v}:{tag}", 0) + 1
        return q[2] if len(q) > 2 and q[2] is not None else self.fees[v]

    LEV_HEADROOM = 0.8          # use at most 80% of a venue's max leverage
    MIN_LIQ_BUFFER = 0.10       # a leg must survive a 10% adverse move: 1 / leverage - maintenance >= 10%

    def lev_ok(self, coin) -> bool:
        """On-chain venue limits for this book's leg leverage (lib/onchain/specs.py: max_lev, mmf per venue and coin).
        Unknown limits pass (older specs); a venue order above max leverage would be rejected, one too close to
        maintenance is liquidated by an ordinary move."""
        lev = float(self.cfg["leg_leverage"])
        for v in (self.P, self.H):
            sp = (self.specs.get(v) or {}).get(coin) or {}
            ml, mmf = sp.get("max_lev"), sp.get("mmf")
            if ml and lev > float(ml) * self.LEV_HEADROOM: return False
            if mmf is not None and 1 / lev - float(mmf) < self.MIN_LIQ_BUFFER: return False
        return True

    def notional(self):
        return self.cfg["leg_leverage"] * min(self.b["legs"].values())

    # ---------- accounting ----------
    def settle_funding(self, rates: dict):
        p = self.b["pos"]
        if not p: return 0.0
        tot = 0.0
        for v, side in ((self.P, p["dir"]), (self.H, -p["dir"])):
            r = rates.get(v, {}).get(p["coin"])
            if r is None: continue
            f = -side * p["qty"] * p.get("mid_last", p["mid_in"]) * r     # on position value at the last mark (on-chain rule)
            self.b["legs"][v] += f; p["funding"] += f; tot += f
        self.b["funding"] += tot; self.b["cash"] += tot
        self.b["oi_usd_h"] += p["qty"] * p.get("mid_last", p["mid_in"])
        return tot

    def _m(self, v, coin, key, cfg_key):
        """Per venue, per coin margin figure from the on-chain specs (mmf, liq_fee), else the config estimate."""
        x = (self.specs.get(v) or {}).get(coin, {}).get(key)
        return float(x) if x is not None else float(self.cfg[cfg_key])

    def leg_unreal(self, px: dict) -> dict:
        p = self.b["pos"]
        if not p: return {self.P: 0.0, self.H: 0.0}
        return {self.P: p["dir"] * p["qty"] * (px[self.P] - p["px"][self.P]),
                self.H: -p["dir"] * p["qty"] * (px[self.H] - p["px"][self.H])}

    def mark(self, mids: dict, day: str, ts=None, hi_lo: dict | None = None):
        """mids: {venue: {coin: px}}. hi_lo: {venue: (high, low)} of the held coin over the last hour (liquidation check)."""
        b, p, cfg = self.b, self.b["pos"], self.cfg
        if b["day"] != day:
            b["day"], b["day_start"], b["day_cost"] = day, b["equity"], 0.0
            if b["halted_day"] and b["halted_day"] != day: b["halted_day"] = None
        if p and all(p["coin"] in mids.get(v, {}) for v in (self.P, self.H)):
            n = p["qty"] * p["mid_in"]
            if hi_lo:     # worst price inside the hour for each leg: long leg -> low, short leg -> high
                worst = {}
                for v, side in ((self.P, p["dir"]), (self.H, -p["dir"])):
                    hi, lo = hi_lo.get(v, (mids[v][p["coin"]],) * 2)
                    worst[v] = lo if side > 0 else hi
                wu = self.leg_unreal(worst)
                for v in (self.P, self.H):     # maintenance on the leg's position value at its worst price
                    if b["legs"][v] + wu[v] < self._m(v, p["coin"], "mmf", "maint_margin_frac") * p["qty"] * worst[v]:
                        self._liquidate(ts, v, worst, p["qty"] * worst[v]); break
            p = b["pos"]
            if p:
                p["mid_last"] = sum(mids[v][p["coin"]] for v in (self.P, self.H)) / 2
                u = self.leg_unreal({v: mids[v][p["coin"]] for v in (self.P, self.H)})
                eq_leg = {v: b["legs"][v] + u[v] for v in u}
                tot = sum(eq_leg.values())
                if min(eq_leg.values()) < tot / 2 * cfg["rebalance_trigger_pct"] / 100:
                    c = cfg["rebalance_cost_usd"]
                    for v in eq_leg: b["legs"][v] += tot / 2 - eq_leg[v]          # equalise leg equity
                    lo_v = min(eq_leg, key=eq_leg.get); b["legs"][lo_v] -= c
                    b["cash"] -= c; b["rebalances"] += 1; b["rebalance_cost"] += c; b["day_cost"] += c
                    self.log.append(dict(ev="rebalance", at=str(ts), coin=p["coin"], dir=p["dir"], qty=p["qty"],
                                         legs_before={k: round(v, 4) for k, v in eq_leg.items()}, cost=c))
        unreal = sum(self.leg_unreal({v: mids[v][b["pos"]["coin"]] for v in (self.P, self.H)}).values()) if b["pos"] and all(
            b["pos"]["coin"] in mids.get(v, {}) for v in (self.P, self.H)) else 0.0
        b["equity"] = b["cash"] + unreal
        b["peak"] = max(b["peak"], b["equity"])
        dd = (1 - b["equity"] / b["peak"]) * 100; b["max_dd_pct"] = max(b["max_dd_pct"], dd)
        dl = (b["equity"] / b["day_start"] - 1) * 100
        if not b["halted_dd"] and dd >= cfg["max_drawdown_pct"]: b["halted_dd"] = f"drawdown {dd:.2f}% >= {cfg['max_drawdown_pct']}%"
        if not b["halted_day"] and dl <= -cfg["daily_loss_limit_pct"]: b["halted_day"] = day

    def _liquidate(self, ts, leg, worst, n):
        """A leg hit maintenance margin inside the hour: the pair is closed at that hour's worst price for that leg (the other
        leg closes at the same price, so price pnl cancels) and the liquidation penalty is paid."""
        b, p = self.b, self.b["pos"]
        px = worst[leg]
        u = self.leg_unreal({self.P: px, self.H: px})
        pen = self._m(leg, p["coin"], "liq_fee", "liq_penalty_frac") * n
        for v in u: b["legs"][v] += u[v]
        b["legs"][leg] -= pen
        b["cash"] += sum(u.values()) - pen; b["basis"] += sum(u.values())
        b["liquidations"] += 1; b["liq_cost"] += pen; b["day_cost"] += pen
        for v in (self.P, self.H): b["volume"][v] += p["qty"] * px
        self.log.append(dict(ev="liquidation", at=str(ts), coin=p["coin"], dir=p["dir"], qty=p["qty"], leg=leg, px=px, penalty=round(pen, 4)))
        tot = sum(b["legs"].values())
        for v in b["legs"]: b["legs"][v] = tot / 2      # margin regrouped after the event (estimate)
        b["pos"] = None

    # ---------- the PAPER fill simulator ----------
    def _close(self, ts, reason):
        b, p = self.b, self.b["pos"]
        legs = {}
        for v, side in ((self.P, -p["dir"]), (self.H, p["dir"])):
            q = self.quote(v, p["coin"], side, p["qty"])
            if q is None: return False
            legs[v] = q
        price_pnl = 0.0; cost = 0.0; slip_tot = 0.0
        for v, open_side in ((self.P, p["dir"]), (self.H, -p["dir"])):
            fill, mid = legs[v][0], legs[v][1]
            fee, slip = leg_cost_usd(fill, mid, p["qty"], self._fee(v, legs[v]))
            pnl = open_side * p["qty"] * (fill - p["px"][v])
            b["legs"][v] += pnl - fee; price_pnl += pnl; cost += fee; slip_tot += slip
            b["fees"] += fee; b["slippage"] += slip; b["volume"][v] += p["qty"] * fill
        b["cash"] += price_pnl - cost; b["basis"] += price_pnl; b["day_cost"] += cost + slip_tot; b["closes"] += 1
        self.log.append(dict(ev="close", at=str(ts), coin=p["coin"], dir=p["dir"], qty=p["qty"], reason=reason,
                             px={v: legs[v][0] for v in legs}, held_h=p.get("held_h", 0), funding=round(p["funding"], 6),
                             price_pnl=round(price_pnl, 6), fees=round(cost, 6)))
        b["pos"] = None
        return True

    def _open(self, ts, coin, direction):
        b = self.b
        if coin not in self.specs.get(self.P, {}) or coin not in self.specs.get(self.H, {}): return _skip(b, "no_spec")
        probe = self.quote(self.P, coin, direction, None)
        if probe is None: return _skip(b, "book_unavailable")
        mid = probe[1]
        qty, ok = round_qty(self.notional(), mid, [self.specs[v][coin]["step"] for v in (self.P, self.H)],
                            [self.specs[v][coin] for v in (self.P, self.H)])
        if not ok: return _skip(b, "min_order")
        legs = {}
        for v, s in ((self.P, direction), (self.H, -direction)):
            q = self.quote(v, coin, s, qty)
            if q is None: return _skip(b, "book_too_thin")
            legs[v] = q
        cost = 0.0; slip_tot = 0.0
        for v in legs:
            fee, slip = leg_cost_usd(legs[v][0], legs[v][1], qty, self._fee(v, legs[v]))
            b["legs"][v] -= fee; cost += fee; slip_tot += slip
            b["fees"] += fee; b["slippage"] += slip; b["volume"][v] += qty * legs[v][0]
        b["cash"] -= cost; b["day_cost"] += cost + slip_tot; b["opens"] += 1
        b["pos"] = dict(coin=coin, dir=direction, qty=qty, px={v: legs[v][0] for v in legs}, mid_in=mid, opened=str(ts),
                        held_h=0, funding=0.0, cost_in=cost)
        self.log.append(dict(ev="open", at=str(ts), coin=coin, dir=direction, qty=qty, notional=round(qty * mid, 4),
                             px={v: legs[v][0] for v in legs}, fees=round(cost, 6), slip=round(slip_tot, 6)))

    # ---------- one hourly decision ----------
    def step(self, ts, stats: dict, paused_global=False):
        """stats: see pick(). Call after settle_funding + mark."""
        b, cfg = self.b, self.cfg
        p = b["pos"]
        if p: p["held_h"] += 1
        if b["halted_dd"]:
            if p: self._close(ts, "drawdown_stop")
            return _skip(b, "halted_drawdown")
        if paused_global: return _skip(b, "paused_global")
        if b["halted_day"]: return _skip(b, "halted_daily_loss")
        if p and p["held_h"] < cfg["hold_hours"]: return
        blocked = [c for c in stats if not self.lev_ok(c)]
        if blocked: b["skipped"]["venue_leverage_limit"] = b["skipped"].get("venue_leverage_limit", 0) + len(blocked)
        best = pick({c: s for c, s in stats.items() if c not in blocked}, cfg)
        if best is None:
            if p: self._close(ts, "no_pair_passes")
            return _skip(b, "no_candidate")
        n = self.notional()
        rot_cost = stats[best[1]].get("cost_frac", 0.0) * n * (1.0 if p else 0.5)
        if b["day_cost"] + rot_cost > cfg["daily_cost_cap_usd"]:
            b["holds_cost_cap"] += 1; return _skip(b, "daily_cost_cap")
        if p:
            if (p["coin"], p["dir"]) != (best[1], best[2]): b["switches"] += 1
            if not self._close(ts, "rotate"): return _skip(b, "close_book_unavailable")
        self._open(ts, best[1], best[2])
        if b["pos"]:
            b["rotations"] += 1
            b["last_reason"] = f"open {best[1]} dir {best[2]:+d} gap {stats[best[1]]['avg'] * 8760 * 100:+.1f}% APR"

    def summary(self) -> dict:
        b = self.b; P = self.P; vp = b["volume"][P]; cap = self.cfg["capital_usd"]
        net = b["equity"] - cap
        cost = b["fees"] + b["slippage"] + b["rebalance_cost"] + b["liq_cost"]
        return dict(leverage=self.cfg["leg_leverage"], equity=round(b["equity"], 4), net_usd=round(net, 4), ret_pct=round(net / cap * 100, 3),
                    volume=dict((k, round(v, 2)) for k, v in b["volume"].items()), points_venue=P,
                    cost_usd=round(cost, 4), fees_usd=round(b["fees"], 4), slippage_usd=round(b["slippage"], 4),
                    funding_usd=round(b["funding"], 4), basis_usd=round(b["basis"], 4),
                    rebalances=b["rebalances"], rebalance_cost=round(b["rebalance_cost"], 4),
                    liquidations=b["liquidations"], liq_cost=round(b["liq_cost"], 4),
                    net_per_10k_points_volume=round(net / vp * 1e4, 4) if vp else None,
                    cost_per_10k_points_volume=round(cost / vp * 1e4, 4) if vp else None,
                    fills=dict(b["fills"]), rotations=b["rotations"], switches=b["switches"], holds_for_cost_cap=b["holds_cost_cap"],
                    oi_usd_h=round(b["oi_usd_h"], 2), legs={k: round(v, 4) for k, v in b["legs"].items()},
                    max_dd_pct=round(b["max_dd_pct"], 3), day_cost=round(b["day_cost"], 4),
                    halts=dict(daily=b["halted_day"], drawdown=b["halted_dd"]), skipped=dict(b["skipped"]), last=b["last_reason"],
                    pos=(dict(coin=b["pos"]["coin"], dir=b["pos"]["dir"], qty=b["pos"]["qty"], held_h=b["pos"]["held_h"],
                              notional=round(b["pos"]["qty"] * b["pos"]["mid_in"], 2), funding=round(b["pos"]["funding"], 6)) if b["pos"] else None))
