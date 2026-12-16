import json, sys, time, urllib.request, pandas as pd
out = sys.argv[1]
COINS = "BTC ETH SOL XRP DOGE BNB ADA AVAX LINK SUI LTC DOT NEAR AAVE UNI ARB OP APT INJ TIA SEI WLD ENA TRX BCH FIL ATOM HBAR ONDO TAO".split()
END = int(time.time() * 1000); START = END - 3 * 365 * 86400_000
def get(u):
    for k in range(4):
        try:
            with urllib.request.urlopen(u, timeout=20) as r: return json.loads(r.read())
        except Exception as e: time.sleep(2 + 3 * k)
    return []
for c in COINS:
    s = c + 'USDT'; rows = []; t = START
    while t < END:
        k = get(f'https://fapi.binance.com/fapi/v1/klines?symbol={s}&interval=1h&startTime={t}&limit=1500')
        if not k: break
        rows += k; t = k[-1][0] + 3600_000; time.sleep(0.25)
        if len(k) < 1500: break
    fr = []; t = START
    while t < END:
        k = get(f'https://fapi.binance.com/fapi/v1/fundingRate?symbol={s}&startTime={t}&limit=1000')
        if not k: break
        fr += k; t = k[-1]['fundingTime'] + 1; time.sleep(0.25)
        if len(k) < 1000: break
    if not rows: print(c, 'none'); continue
    df = pd.DataFrame(rows).iloc[:, [0, 1, 2, 3, 4, 7, 10]]; df.columns = ['t', 'o', 'h', 'l', 'c', 'qv', 'tbqv']
    df.astype(float).to_csv(f'{out}/{c}_1h.csv', index=False)
    pd.DataFrame(fr)[['fundingTime', 'fundingRate']].to_csv(f'{out}/{c}_fund.csv', index=False)
    print(c, len(rows), len(fr), flush=True)
