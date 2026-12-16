#!/bin/bash
# 15-min liq-fade paper signal loop (replica of box run_signals_loop.sh). PAPER ONLY, no orders.
SW="${SWAN_HOME:-$(cd "$(dirname "$0")/.." && pwd)}"; PY="$SW/.venv/bin/python"; cd "$SW/money/backtest"
while true; do
  if "$PY" "$SW/bin/guard.py" signals; then "$PY" signals.py >> state/signals_loop.log 2>&1 && tail -1 state/signals_loop.log && echo "cycle_ok $(date -u +%FT%TZ)"; else echo "skipped (kill-switch) $(date -u +%FT%TZ)"; fi
  sleep 900
done
