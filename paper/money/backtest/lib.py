"""Reusable backtest engine: bar-close signals, next-bar execution, taker fee + slippage per turnover, HL hourly funding on held positions."""
import os, numpy as np, pandas as pd
ROOT = os.path.dirname(os.path.abspath(__file__))
CLEAN = f"{ROOT}/data/clean"
COINS = ["BTC", "ETH", "SOL", "XRP", "DOGE", "SUI"]
TAKER_FEE = 0.00045          # Hyperliquid base tier perp taker (0.045%)
SPOT_TAKER_FEE = 0.0007      # Hyperliquid base tier spot taker (0.070%) - used for carry hedge leg
SLIPPAGE = {"BTC": 0.0002, "ETH": 0.0002, "SOL": 0.0003, "XRP": 0.0003, "DOGE": 0.0003, "SUI": 0.0005}
START, END = pd.Timestamp("2025-10-01", tz="UTC"), pd.Timestamp("2026-10-01", tz="UTC")
SPLIT = START + (END - START) * 0.7   # first 70% = in-sample (tuning), last 30% = out-of-sample
TF = {"5m": "5min", "15m": "15min", "1h": "1h", "4h": "4h"}

_cache = {}
def load(coin, tf="5m"):
    key = (coin, tf)
    if key in _cache: return _cache[key]
    k = pd.read_pickle(f"{CLEAN}/{coin}_5m.pkl")
    if tf != "5m":
        k = k.resample(TF[tf], label="left", closed="left").agg(dict(open="first", high="max", low="min", close="last",
            volume="sum", quote_volume="sum", taker_buy_volume="sum", oi="last")).dropna(subset=["close"])
    f = pd.read_pickle(f"{CLEAN}/{coin}_hlfund.pkl").fundingRate
    f = f[(f.index > START) & (f.index <= END)]
    # funding paid at hour T accrues to the bar that ends at T (open = T - bar length)
    dt = pd.Timedelta(TF[tf])
    lab = (f.index - dt).floor(TF[tf])
    k["fund"] = f.groupby(lab).sum().reindex(k.index).fillna(0.0)
    k["hlfund_rate"] = pd.read_pickle(f"{CLEAN}/{coin}_hlfund.pkl").fundingRate.reindex(k.index, method="ffill")
    k["ret"] = k.close.pct_change().fillna(0.0)
    _cache[key] = k
    return k

def run(df, pos, coin, slip_mult=1.0, fee=TAKER_FEE, extra_cost=0.0):
    """pos[t] = target position decided at close of bar t (in units of notional / equity, e.g. -1..1).
    Returns per-bar net return series (held over bar t+1) and trades list."""
    pos = pd.Series(pos, index=df.index).fillna(0.0).astype(float)
    held = pos.shift(1).fillna(0.0)
    turnover = pos.diff().abs().fillna(pos.abs())
    cost_rate = fee + SLIPPAGE[coin] * slip_mult + extra_cost
    gross = held * df.ret
    fund = -held * df.fund                      # long pays positive funding
    cost = (turnover * cost_rate).shift(1).fillna(0.0)   # executed at start of next bar
    net = gross + fund - cost
    return net, pd.DataFrame({"held": held, "gf": gross + fund, "cr": cost_rate})

def trades_from(comp):
    """Trade = run of constant non-zero held position. PnL = sum(price+funding) - entry & exit costs."""
    h = comp.held.values; g = comp.gf.values; cr = comp.cr.values if hasattr(comp.cr, "values") else np.full(len(h), comp.cr)
    out = []; cur = 0.0; acc = 0.0
    for i in range(len(h)):
        if h[i] != cur:
            if cur != 0: out.append(acc - abs(cur) * cr[i])
            cur = h[i]; acc = -abs(cur) * cr[i] if cur != 0 else 0.0
        if cur != 0: acc += g[i]
    if cur != 0: out.append(acc - abs(cur) * cr[-1])
    return np.array(out)

def metrics(net_bars, trades):
    """net_bars: bar-level portfolio returns (simple, on equity); computes compounding stats on daily aggregation."""
    if len(net_bars) == 0: return {}
    daily = (1 + net_bars).groupby(net_bars.index.floor("D")).prod() - 1
    eq = (1 + daily).cumprod()
    days = (net_bars.index[-1] - net_bars.index[0]).total_seconds() / 86400 + 1 / 288
    tot = eq.iloc[-1] - 1
    cagr = (eq.iloc[-1]) ** (365 / max(days, 1)) - 1 if eq.iloc[-1] > 0 else -1
    sd = daily.std()
    sharpe = daily.mean() / sd * np.sqrt(365) if sd > 0 else 0.0
    mdd = (eq / eq.cummax() - 1).min()
    t = np.asarray(trades)
    wins, losses = t[t > 0].sum(), -t[t < 0].sum()
    return dict(net=tot, cagr=cagr, win=(t > 0).mean() if len(t) else np.nan,
                pf=wins / losses if losses > 0 else np.inf, mdd=mdd, sharpe=sharpe, trades=len(t))

def portfolio(strategy_fn, params, coins=COINS, tf="5m", slip_mult=1.0, period=None, **kw):
    """Equal-weight basket: each coin gets 1/N of equity at 1x notional. Returns bar returns + pooled trade returns (per-coin units)."""
    rets, trades = [], []
    for c in coins:
        df = load(c, tf)
        pos = strategy_fn(df, c, **params)
        extra = 0.0
        if isinstance(pos, tuple):    # (pos, ("neutral", hedge_cost)) for delta-neutral carry
            pos, (_, extra) = pos
            df = df.assign(ret=0.0)
        net, comp = run(df, pos, c, slip_mult=slip_mult, extra_cost=extra)
        if period is not None:
            a, b = period; m = (net.index >= a) & (net.index < b); net = net[m]; comp = comp[m]
        trades.append(trades_from(comp))
        rets.append(net.rename(c))
    R = pd.concat(rets, axis=1).fillna(0.0)
    return R.mean(axis=1), np.concatenate(trades), R

# ---------- indicators ----------
def rsi(c, n):
    d = c.diff(); up = d.clip(lower=0).ewm(alpha=1 / n, adjust=False).mean(); dn = (-d.clip(upper=0)).ewm(alpha=1 / n, adjust=False).mean()
    return 100 - 100 / (1 + up / dn.replace(0, np.nan))

def atr(df, n=14):
    pc = df.close.shift(1)
    tr = pd.concat([df.high - df.low, (df.high - pc).abs(), (df.low - pc).abs()], axis=1).max(axis=1)
    return tr.rolling(n).mean()

def session_vwap(df, anchor="D"):
    tp = (df.high + df.low + df.close) / 3
    g = df.index.floor(anchor)
    pv = (tp * df.volume).groupby(g).cumsum(); v = df.volume.groupby(g).cumsum()
    return pv / v
