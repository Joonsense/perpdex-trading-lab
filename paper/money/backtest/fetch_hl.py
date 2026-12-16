"""Fetch free public Hyperliquid data (no key): hourly funding history + candles (HL keeps only last ~5000 candles per interval)."""
import json, time, os, requests, pandas as pd
URL = "https://api.hyperliquid.xyz/info"
COINS = ["BTC", "ETH", "SOL", "XRP", "DOGE", "SUI"]
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "data", "hl")
os.makedirs(OUT, exist_ok=True)

def post(body):
    for i in range(5):
        r = requests.post(URL, json=body, timeout=30)
        if r.status_code == 200:
            return r.json()
        time.sleep(2 ** i)
    r.raise_for_status()

def funding(coin, start_ms, end_ms):
    rows, t = [], start_ms
    while t < end_ms:
        d = post({"type": "fundingHistory", "coin": coin, "startTime": t, "endTime": end_ms})
        if not d: break
        rows += d
        nt = d[-1]["time"] + 1
        if nt <= t: break
        t = nt
        time.sleep(0.2)
    df = pd.DataFrame(rows)
    df["time"] = pd.to_datetime(df["time"], unit="ms", utc=True).dt.floor("h")
    df["fundingRate"] = df.fundingRate.astype(float); df["premium"] = df.premium.astype(float)
    return df.drop_duplicates("time").set_index("time")[["fundingRate", "premium"]]

def candles(coin, interval, start_ms, end_ms):
    d = post({"type": "candleSnapshot", "req": {"coin": coin, "interval": interval, "startTime": start_ms, "endTime": end_ms}})
    df = pd.DataFrame(d)
    df["time"] = pd.to_datetime(df["t"], unit="ms", utc=True)
    for c in "ohlcv": df[c] = df[c].astype(float)
    return df.set_index("time")[["o", "h", "l", "c", "v"]].rename(columns=dict(o="open", h="high", l="low", c="close", v="volume"))

if __name__ == "__main__":
    end = int(time.time() * 1000); start = int(pd.Timestamp("2025-09-25", tz="UTC").timestamp() * 1000)
    for c in COINS:
        f = funding(c, start, end); f.to_csv(f"{OUT}/{c}_funding.csv"); print(c, "funding", len(f), f.index.min(), f.index.max())
        for iv in ["5m", "1h"]:
            k = candles(c, iv, start, end); k.to_csv(f"{OUT}/{c}_{iv}.csv"); print(c, iv, len(k), k.index.min())
