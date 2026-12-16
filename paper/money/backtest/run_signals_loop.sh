#!/bin/bash
# 15-min paper signal loop (liq_fade). Paper only, no orders. Stop: pkill -f run_signals_loop.sh
cd "$(dirname "$0")"
while true; do
  .venv/bin/python signals.py >> state/signals_loop.log 2>&1
  sleep 900
done
