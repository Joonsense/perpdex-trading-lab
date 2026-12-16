"""Event-count compounding engine (simulator only - no orders, no deposits).
Clock = 1 hour. Every settlement / trade close is a payout event; profit is reinvested (subject to min order + cost).
Sleeves: (1) cross-venue delta-neutral funding capture w/ breakeven rotation, (2) liquidation-cascade fade, (3) idle lending.
"""
import os, sys, json, numpy as np, pandas as pd
HERE = os.path.dirname(os.path.abspath(__file__)); BT = os.path.join(HERE, "..", "backtest"); sys.path.insert(0, BT)
import warnings; warnings.filterwarnings("ignore")
from lib import load, SLIPPAGE as BASE_SLIP, START, END, SPLIT, COINS
from strategies import liq_fade

VENUES = ["hyperliquid", "lighter", "dydx", "aster"]
TAKER = {"hyperliquid": 0.00045, "lighter": 0.0, "dydx": 0.0005, "aster": 0.0004}   # base tier, from perp-funding-comparator/fees.py
MIN_ORDER = {"hyperliquid": 10.0, "lighter": 10.0, "dydx": 1.0, "aster": 5.0}      # USD notional
SLIP_VMULT = {"hyperliquid": 1.0, "lighter": 1.0, "dydx": 1.5, "aster": 1.5}       # half-spread multiplier vs HL
DEPTH_VMULT = {"hyperliquid": 1.0, "lighter": 0.6, "dydx": 0.3, "aster": 0.4}      # book depth vs HL
DEPTH10 = {"BTC": 3e6, "ETH": 2e6, "SOL": 8e5, "XRP": 5e5, "DOGE": 4e5, "SUI": 2e5}  # HL USD fillable within ~10bp (assumption)
TRANSFER_USD = 1.0      # withdraw/bridge/gas per venue move (HL withdraw fee $1; L2 gas cents)
HOURS = pd.date_range(START, END, freq="1h", inclusive="left")

# ---------------- data ----------------
def _hourly(s):
    s = s[~s.index.duplicated()].sort_index()
    return s.reindex(HOURS).fillna(0.0)   # aster: 8h settlements -> 0 in other hours (real cash-flow timing)

def load_funding():
    F = {}
    for c in COINS:
        F[("hyperliquid", c)] = _hourly(pd.read_pickle(f"{BT}/data/clean/{c}_hlfund.pkl").fundingRate)
        for v in ["lighter", "dydx", "aster"]:
            F[(v, c)] = _hourly(pd.read_pickle(f"{HERE}/data/{v}_{c}.pkl"))
    return pd.DataFrame(F)

def load_prices():
    return pd.DataFrame({c: load(c, "1h").close.reindex(HOURS).ffill() for c in COINS})

def liq_trades(k=4.0, oi_drop=0.02, H=4):
    """Liquidation-cascade fade trades (params = IS-selected in ../backtest). Gross return incl. price + HL funding, before costs."""
    out = []
    for c in COINS:
        df = load(c, "15m"); pos = pd.Series(liq_fade(df, c, k=k, oi_drop=oi_drop, H=H), index=df.index)
        held = pos.shift(1).fillna(0).values; g = (held * df.ret.values) - held * df.fund.values
        i = 0; n = len(held); idx = df.index
        while i < n:
            if held[i] != 0:
                j = i; side = held[i]; acc = 0.0
                while j < n and held[j] == side: acc += g[j]; j += 1
                out.append(dict(coin=c, side=int(side), entry=idx[i], exit=idx[j - 1] + pd.Timedelta("15min"), gross=acc))
                i = j
            else: i += 1
    t = pd.DataFrame(out); t = t[(t.entry >= START) & (t.exit < END)].sort_values("entry").reset_index(drop=True)
    t["entry_h"] = t.entry.dt.floor("h"); t["exit_h"] = t.exit.dt.ceil("h")
    return t

# ---------------- cost model ----------------
def slip(coin, venue, notional, mult=1.0):
    base = BASE_SLIP[coin] * SLIP_VMULT[venue]
    impact = 0.001 * np.sqrt(max(notional, 0) / (DEPTH10[coin] * DEPTH_VMULT[venue]))  # 10bp at full 10bp-depth
    return (base + impact) * mult

def leg_cost(coin, venue, notional, P):
    return notional * (TAKER[venue] * P["fee_mult"] + slip(coin, venue, notional, P["slip_mult"]))

# ---------------- engine ----------------
DEFAULT = dict(capital=10_000, W=72, Hh=72, m=2.0, wF=0.75, rL=0.15, liq_frac=0.25, liq_lev=5, liq_max=3, lev=2.0,
               lend_apy=0.05, fee_mult=1.0, slip_mult=1.0, fund_scale=1.0, transfer_usd=TRANSFER_USD,
               reinvest="threshold", reinvest_band=0.02, rebal_move=0.20, use_funding=True, use_liq=True, rotate=True,
               start=START, end=END, fixed_pair=None,
               # ---- position sizing for the liq-fade bets (+ profit ratchet) ----
               sizing="fixed_fraction", k=0.7, lock=0.0, dd_cut=None, dd_cut_mult=0.5,
               am_up=0.10, am_down=0.25, am_min=0.5, am_max=2.0, perm_seed=None)

class Data:
    def __init__(self):
        self.F = load_funding(); self.P = load_prices(); self.T = liq_trades()
        self.pairs = [(c, lv, sv) for c in COINS for lv in VENUES for sv in VENUES if lv != sv]
        # per-hour spread earned by (long lv, short sv): short receives f_sv, long pays f_lv
        self.S = np.column_stack([(self.F[(sv, c)] - self.F[(lv, c)]).values for c, lv, sv in self.pairs])
        self.trail = {}
        self.fee_pair = np.array([TAKER[lv] + TAKER[sv] for c, lv, sv in self.pairs])
        self.base_pair = np.array([BASE_SLIP[c] * (SLIP_VMULT[lv] + SLIP_VMULT[sv]) for c, lv, sv in self.pairs])
        self.imp_pair = np.array([0.001 * (1 / np.sqrt(DEPTH10[c] * DEPTH_VMULT[lv]) + 1 / np.sqrt(DEPTH10[c] * DEPTH_VMULT[sv])) for c, lv, sv in self.pairs])
    def rt(self, N, P):
        """round-trip (open+close, both legs) cost as fraction of per-leg notional, vector over pairs"""
        return 2 * (self.fee_pair * P["fee_mult"] + (self.base_pair + self.imp_pair * np.sqrt(max(N, 0))) * P["slip_mult"])
    def trailing(self, W):
        if W not in self.trail:
            self.trail[W] = pd.DataFrame(self.S).rolling(W, min_periods=W).mean().values
        return self.trail[W]

def simulate(D, **kw):
    P = dict(DEFAULT, **kw); fs = P["fund_scale"]
    hrs = HOURS; m0 = (hrs >= P["start"]) & (hrs < P["end"]); ii = np.where(m0)[0]
    S = D.S * fs; TR = D.trailing(P["W"]) * fs; prices = D.P.values
    lend_h = (1 + P["lend_apy"]) ** (1 / 8760) - 1
    E0 = P["capital"]; C = E0; F = 0.0; L = 0.0
    cur = None; N = 0.0; ref_px = None
    ev = dict(fund_settle=0, liq_close=0, lend_tick=0, reinvest=0, rotations=0, enters=0, exits=0, rebal=0, skipped_min=0)
    pnl = dict(funding=0.0, liq=0.0, lending=0.0, fees_funding=0.0, fees_liq=0.0, transfers=0.0)
    fund_ev_ret = []; liq_ev_ret = []
    T = D.T[(D.T.entry_h >= P["start"]) & (D.T.exit_h < P["end"])] if P["use_liq"] else D.T.iloc[0:0]
    entries = {}; exits = {}
    for k, r in T.iterrows(): entries.setdefault(r.entry_h, []).append(k)
    if P["perm_seed"] is not None and len(T):   # risk-of-ruin MC: shuffle trade outcomes across the same timestamps
        T = T.copy(); T["gross"] = np.random.default_rng(P["perm_seed"]).permutation(T.gross.values)
    open_liq = {}; eq = np.zeros(len(ii)); alloc = np.zeros((len(ii), 3))
    locked = 0.0; hwm = E0; rpeak = E0; am = 1.0; liq_ev_eq = []
    def bet_size(E):
        R = E - locked; g = R / E0
        mode = P["sizing"]
        if mode == "fixed_fraction": n_ = P["liq_frac"] * E
        elif mode == "fixed_amount": n_ = P["liq_frac"] * E0
        elif mode == "power": n_ = P["liq_frac"] * E0 * (g ** P["k"] if g >= 1 else g)
        elif mode == "anti_martingale": n_ = min(P["liq_frac"] * E0 * am, 2 * P["liq_frac"] * R)
        else: raise ValueError(mode)
        if P["dd_cut"] is not None and R < rpeak * (1 - P["dd_cut"]): n_ *= P["dd_cut_mult"]   # step back after losses
        return n_
    def transfer(nv):
        nonlocal C
        c = nv * P["transfer_usd"] * P["fee_mult"]; C -= c; pnl["transfers"] += c
    # initial liq reserve
    if P["use_liq"]:
        L = P["rL"] * E0; C -= L; transfer(1)
    fixed = None
    if P["fixed_pair"] is not None: fixed = D.pairs.index(tuple(P["fixed_pair"]))
    for n, i in enumerate(ii):
        t = hrs[i]
        # ---- 1. settlements (events) on positions held through hour i ----
        if C > 0:
            g = C * lend_h; C += g; pnl["lending"] += g; ev["lend_tick"] += 1
        if cur is not None and N > 0:
            g = N * S[i, cur]
            F += g; pnl["funding"] += g
            if S[i, cur] != 0: ev["fund_settle"] += 1; fund_ev_ret.append(g / max(F - g, 1e-9))
            # margin rebalance between the two venues after large price move
            c = D.pairs[cur][0]; px = prices[i, COINS.index(c)]
            if ref_px and abs(px / ref_px - 1) > P["rebal_move"]:
                F -= P["transfer_usd"] * P["fee_mult"]; pnl["transfers"] += P["transfer_usd"] * P["fee_mult"]; ev["rebal"] += 1; ref_px = px
        # liq trade closes (event)
        for k in [k for k, (xh, _) in open_liq.items() if xh <= t]:
            xh, notional = open_liq.pop(k); r = T.loc[k]
            cost = leg_cost(r.coin, "hyperliquid", notional, P) * 2
            g = notional * r.gross - cost
            liq_ev_eq.append(g / (C + F + L))
            L += g; pnl["liq"] += g; pnl["fees_liq"] += cost; ev["liq_close"] += 1; liq_ev_ret.append(g / notional)
            am = min(am * (1 + P["am_up"]), P["am_max"]) if g > 0 else max(am * (1 - P["am_down"]), P["am_min"])
        E = C + F + L
        if E > hwm:   # profit ratchet: lock a share of each new high into the lending reserve (never risked)
            locked += P["lock"] * (E - hwm); hwm = E
        rpeak = max(rpeak, E - locked)
        # ---- 2. funding sleeve decision (signal uses data through hour i; earns from i+1) ----
        if P["use_funding"] and not np.isnan(TR[i]).all():
            Nn = (P["wF"] * (E - locked) if cur is None else F) * P["lev"] / 2
            rtv = D.rt(Nn, P); tcost = 2 * P["transfer_usd"] * P["fee_mult"] / max(Nn, 1e-9)
            score = np.nan_to_num(TR[i], nan=-1) * P["Hh"] - P["m"] * rtv / 2
            best = fixed if fixed is not None else int(np.argmax(score))
            exp_best = TR[i, best]
            def venues_of(p): return {D.pairs[p][1], D.pairs[p][2]}
            if cur is None:
                c, lv, sv = D.pairs[best]
                if Nn >= max(MIN_ORDER[lv], MIN_ORDER[sv]) and (fixed is not None or exp_best * P["Hh"] > P["m"] * (rtv[best] + tcost)):
                    cap = P["wF"] * (E - locked); C -= cap; F = cap; transfer(2); N = Nn
                    oc = leg_cost(c, lv, N, P) + leg_cost(c, sv, N, P); F -= oc; pnl["fees_funding"] += oc
                    cur = best; ev["enters"] += 1; ref_px = prices[i, COINS.index(c)]
            else:
                exp_cur = TR[i, cur]
                c0, lv0, sv0 = D.pairs[cur]
                close_c = leg_cost(c0, lv0, N, P) + leg_cost(c0, sv0, N, P)
                nv = len(venues_of(best) - venues_of(cur))
                if fixed is None and exp_cur * P["Hh"] * N < -close_c:   # expected bleed > exit cost -> exit to lending
                    F -= close_c; pnl["fees_funding"] += close_c; C += F; F = 0.0; transfer(2); N = 0.0; cur = None; ev["exits"] += 1
                elif P["rotate"] and best != cur and (exp_best - exp_cur) * P["Hh"] > P["m"] * (rtv[cur] / 2 + rtv[best] / 2 + nv * P["transfer_usd"] * P["fee_mult"] / N):
                    c1, lv1, sv1 = D.pairs[best]
                    oc = close_c + leg_cost(c1, lv1, N, P) + leg_cost(c1, sv1, N, P)
                    F -= oc; pnl["fees_funding"] += oc
                    if nv: F -= nv * P["transfer_usd"] * P["fee_mult"]; pnl["transfers"] += nv * P["transfer_usd"] * P["fee_mult"]
                    cur = best; ev["rotations"] += 1; ref_px = prices[i, COINS.index(c1)]
                # ---- reinvest: resize notional to equity (event-count compounding) ----
                if cur is not None:
                    tgtN = F * P["lev"] / 2; d = tgtN - N
                    band = 0.0 if P["reinvest"] == "every" else P["reinvest_band"]
                    if P["reinvest"] != "none" and abs(d) > band * N and d != 0:
                        c, lv, sv = D.pairs[cur]
                        if abs(d) >= max(MIN_ORDER[lv], MIN_ORDER[sv]):
                            rc = leg_cost(c, lv, abs(d), P) + leg_cost(c, sv, abs(d), P)
                            F -= rc; pnl["fees_funding"] += rc; N = tgtN; ev["reinvest"] += 1
                        elif P["reinvest"] == "every": ev["skipped_min"] += 1
        # ---- 3. liq entries: fixed-fractional on total equity ----
        for k in entries.get(t, []):
            if len(open_liq) >= P["liq_max"]: continue
            notional = bet_size(C + F + L)
            if notional < MIN_ORDER["hyperliquid"] or notional / P["liq_lev"] > L - sum(v[1] for v in open_liq.values()) / P["liq_lev"]:
                ev["skipped_min"] += 1; continue
            open_liq[k] = (T.loc[k].exit_h, notional)
        # ---- 4. weekly sleeve rebalance (liq reserve back to target) ----
        if P["use_liq"] and t.dayofweek == 0 and t.hour == 0 and not open_liq:
            E = C + F + L; tgt = P["rL"] * (E - locked)
            if abs(L - tgt) > 0.25 * tgt and abs(L - tgt) > 20 * P["transfer_usd"]:
                C += L - tgt; L = tgt; transfer(1)
        eq[n] = C + F + L; alloc[n] = (C, F, L)
    idx = hrs[ii]; eqs = pd.Series(eq, index=idx)
    return dict(P=P, eq=eqs, alloc=pd.DataFrame(alloc, index=idx, columns=["lending", "funding", "liq"]), ev=ev, pnl=pnl,
                fund_ev=np.array(fund_ev_ret), liq_ev=np.array(liq_ev_ret), liq_ev_eq=np.array(liq_ev_eq), locked=locked)

def stats(r):
    eq = r["eq"]; E0 = r["P"]["capital"]
    eq0 = pd.concat([pd.Series([E0], index=[eq.index[0] - pd.Timedelta("1h")]), eq])
    d = eq0.resample("D").last().ffill(); dr = d.pct_change().dropna()
    days = (eq.index[-1] - eq.index[0]).total_seconds() / 86400 + 1 / 24
    fin = eq.iloc[-1]; cagr = (fin / E0) ** (365 / days) - 1
    sh = dr.mean() / dr.std() * np.sqrt(365) if dr.std() > 0 else 0
    mdd = (eq0 / eq0.cummax() - 1).min()
    ev = r["ev"]; payout = ev["fund_settle"] + ev["liq_close"]
    per_ev = (fin / E0) ** (1 / max(payout, 1)) - 1
    return dict(final=fin, ret=fin / E0 - 1, cagr=cagr, mdd=mdd, sharpe=sh, payout_events=payout,
                all_events=payout + ev["lend_tick"], per_event_bps=per_ev * 1e4,
                fund_ev_bps=r["fund_ev"].mean() * 1e4 if len(r["fund_ev"]) else np.nan,
                liq_ev_bps=r["liq_ev"].mean() * 1e4 if len(r["liq_ev"]) else np.nan,
                liq_ev_eq_bps=r["liq_ev_eq"].mean() * 1e4 if len(r.get("liq_ev_eq", [])) else np.nan, locked=r.get("locked", 0.0),
                worst_day=dr.min(), **ev,
                **{f"pnl_{k}": v for k, v in r["pnl"].items()})
