#!/bin/bash
# Download free public Binance USDT-M futures data (no API key) from data.binance.vision
cd "$(dirname "$0")/data/raw"
SYMS="BTCUSDT ETHUSDT SOLUSDT XRPUSDT DOGEUSDT SUIUSDT"
MONTHS="2025-10 2025-11 2025-12 2026-01 2026-02 2026-03 2026-04 2026-05 2026-06 2026-07 2026-08 2026-09"
B=https://data.binance.vision/data/futures/um
jobs=()
for s in $SYMS; do for m in $MONTHS; do
  echo "$B/monthly/klines/$s/5m/$s-5m-$m.zip"
  echo "$B/monthly/fundingRate/$s/$s-fundingRate-$m.zip"
done; done > urls.txt
# daily metrics (OI) 
d=2025-10-01
while [ "$d" \< "2026-10-01" ]; do for s in $SYMS; do echo "$B/daily/metrics/$s/$s-metrics-$d.zip"; done; d=$(date -d "$d +1 day" +%F); done >> urls.txt
cat urls.txt | xargs -P 24 -n 1 curl -s -f -O
for f in *.zip; do unzip -oq "$f" && rm "$f"; done
ls | wc -l
