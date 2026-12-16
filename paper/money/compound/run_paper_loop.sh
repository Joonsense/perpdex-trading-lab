#!/bin/bash
# hourly paper loop, wall-clock based (robust to box suspend): runs once per UTC hour at minute >= 5.
# Stop: pkill -f run_paper_loop.sh   (paper only, no orders)
cd "$(dirname "$0")"
last=""
while true; do
  h=$(date -u +%Y%m%d%H); m=$(date -u +%M)
  if [ "$h" != "$last" ] && [ "$m" -ge 5 ]; then
    /workspace/money/backtest/.venv/bin/python paper_run.py >> state/paper_loop.log 2>&1
    last=$h
  fi
  sleep 60
done
