#!/bin/bash
# hourly all-venue PAPER book (separate state dir). PAPER ONLY.
SW="${SWAN_HOME:-$(cd "$(dirname "$0")/.." && pwd)}"; PY="$SW/.venv/bin/python"; cd "$SW/money/compound_all"; last=""
while true; do
  h=$(date -u +%Y%m%d%H); m=$(date -u +%M)
  if [ "$h" != "$last" ] && [ "$((10#$m))" -ge 7 ]; then
    if "$PY" run.py >> state/loop.log 2>&1; then tail -2 state/loop.log; echo "cycle_ok $(date -u +%FT%TZ)"; else echo "cycle_FAIL $(date -u +%FT%TZ)"; tail -5 state/loop.log; fi
    last=$h
  fi
  sleep 60
done
