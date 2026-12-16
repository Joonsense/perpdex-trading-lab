#!/bin/bash
# Years BEFORE the backtest (2023-09 .. 2025-09) from the same free public Binance archive (no key), for lib/lab/prehist.py.
# Then: python -c "import sys; sys.path.insert(0,'lib'); from lab import prehist as PH; PH.build()" (HL funding: fetch_hl.funding
# into data/pre/clean/<coin>_hlfund.pkl where it is allowed; otherwise build() spreads the Binance 8 h rate). PUBLIC DATA ONLY.
mkdir -p "$(dirname "$0")/data/pre/raw" && cd "$(dirname "$0")/data/pre/raw"
SYMS="BTCUSDT ETHUSDT SOLUSDT XRPUSDT DOGEUSDT SUIUSDT"
B=https://data.binance.vision/data/futures/um
python3 - "$B" $SYMS > urls.txt <<'PY'
import sys, datetime as dt
B, S = sys.argv[1], sys.argv[2:]
y, m, L = 2023, 9, []
while (y, m) <= (2025, 9):
    for s in S: L += [f"{B}/monthly/klines/{s}/5m/{s}-5m-{y}-{m:02d}.zip", f"{B}/monthly/fundingRate/{s}/{s}-fundingRate-{y}-{m:02d}.zip"]
    m += 1; y, m = (y + 1, 1) if m > 12 else (y, m)
d = dt.date(2023, 9, 1)
while d <= dt.date(2025, 9, 30):
    L += [f"{B}/daily/metrics/{s}/{s}-metrics-{d}.zip" for s in S]; d += dt.timedelta(days=1)
print("\n".join(L))
PY
xargs -P 24 -n 1 curl -s -f -O < urls.txt
for f in *.zip; do unzip -oq "$f" && rm "$f"; done
ls | wc -l
