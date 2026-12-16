"""Offline check (no network): the 15-minute ORB replay in signals.py must reproduce the backtest's ORB trades.
Feeds a sliding 1-day window of the backtest's 5m pickles into orb_replay every 3 bars and compares the trade list
with strategies.orb run once over the whole period. Run: ../../.venv/bin/python test_orb_replay.py [COIN] [DAYS]"""
import sys, numpy as np, pandas as pd
import lib, strategies, signals as sn

def backtest_trades(df, coin):
    pos = strategies.orb(df, coin, **sn.ORB); c = df.close.values; out = []; cur = None
    for i in range(1, len(pos)):
        if pos[i] != pos[i - 1]:
            if cur: out.append((cur[0], cur[1], str(df.index[i]), int(cur[2]))); cur = None
            if pos[i] != 0: cur = (str(df.index[i]), c[i], pos[i])
    return out

def replay_trades(df, coin, start):
    snap = {"fetched_at": "test", "origin": "test", "venues": {"hyperliquid": {"taker_bps": 4.5, "coins": {}, "est_default": 2.0}}}
    book, ost, closed, log = [], {}, [], []
    ends = range(start, len(df), 3)
    for e in ends:
        win = df.iloc[: e + 1]; win = win[win.index > win.index[-1] - pd.Timedelta(days=1)]
        sn.candles = lambda coin, iv, days, w=win: w
        sn.orb_replay(coin, book, ost, snap, pd.Timestamp.now("UTC"), closed, log)
    return [(r["entry_bar"], r["entry_px"], r["exit_bar"], r["side"]) for r in closed if r["exit_reason"] != "gap"], ends

if __name__ == "__main__":
    coin = sys.argv[1] if len(sys.argv) > 1 else "BTC"; days = int(sys.argv[2]) if len(sys.argv) > 2 else 12
    full = lib.load(coin, "5m")[["open", "high", "low", "close", "volume"]]
    df = full[full.index >= full.index[-1] - pd.Timedelta(days=days)]
    start = 288   # first day only arms the replay
    rep, _ = replay_trades(df, coin, start)
    t0 = df.index[start]
    bt = [t for t in backtest_trades(df, coin) if pd.Timestamp(t[0]) > t0 and pd.Timestamp(t[2]) <= df.index[-1]]
    rep = [t for t in rep if pd.Timestamp(t[0]) > t0]
    same = [(a[0], round(a[1], 6), a[2], a[3]) for a in bt] == [(b[0], round(b[1], 6), b[2], b[3]) for b in rep]
    print(f"{coin} {days}d: backtest trades {len(bt)} | replay trades {len(rep)} | identical {same}")
    if not same:
        for a, b in zip(bt, rep): print(" bt", a, "\n rp", b)
    sys.exit(0 if same and len(bt) > 0 else 1)
