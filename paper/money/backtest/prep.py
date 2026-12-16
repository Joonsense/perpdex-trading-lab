"""Build clean per-coin datasets: Binance USDT-M 5m klines (price/volume/taker flow), Binance OI metrics, HL hourly funding."""
import glob, os, pandas as pd
ROOT = os.path.dirname(os.path.abspath(__file__))
RAW, HL, OUT = f"{ROOT}/data/raw", f"{ROOT}/data/hl", f"{ROOT}/data/clean"
os.makedirs(OUT, exist_ok=True)
COINS = ["BTC", "ETH", "SOL", "XRP", "DOGE", "SUI"]

def load(coin):
    s = coin + "USDT"
    k = pd.concat([pd.read_csv(f) for f in sorted(glob.glob(f"{RAW}/{s}-5m-*.csv"))])
    k["time"] = pd.to_datetime(k.open_time, unit="ms", utc=True)
    k = k.set_index("time")[["open", "high", "low", "close", "volume", "quote_volume", "taker_buy_volume"]].astype(float)
    k = k[~k.index.duplicated()].sort_index()
    m = pd.concat([pd.read_csv(f) for f in sorted(glob.glob(f"{RAW}/{s}-metrics-*.csv"))])
    m["time"] = pd.to_datetime(m.create_time, utc=True)
    m = m.set_index("time")[["sum_open_interest_value"]].rename(columns={"sum_open_interest_value": "oi"}).astype(float)
    m = m[~m.index.duplicated()].sort_index()
    k["oi"] = m.oi.reindex(k.index).ffill(limit=6)
    f = pd.read_csv(f"{HL}/{coin}_funding.csv", index_col=0, parse_dates=True)
    bf = pd.concat([pd.read_csv(x) for x in sorted(glob.glob(f"{RAW}/{s}-fundingRate-*.csv"))])
    bf["time"] = pd.to_datetime(bf.calc_time, unit="ms", utc=True).dt.floor("h")
    bf = bf.set_index("time").last_funding_rate.astype(float)
    return k, f, bf[~bf.index.duplicated()]

if __name__ == "__main__":
    for c in COINS:
        k, f, bf = load(c)
        k.to_pickle(f"{OUT}/{c}_5m.pkl"); f.to_pickle(f"{OUT}/{c}_hlfund.pkl"); bf.to_pickle(f"{OUT}/{c}_bnfund.pkl")
        gaps = (k.index.to_series().diff() > pd.Timedelta("5min")).sum()
        print(c, len(k), k.index.min(), k.index.max(), "gaps", gaps, "oi nan%", round(k.oi.isna().mean() * 100, 1))
