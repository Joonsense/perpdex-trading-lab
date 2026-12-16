#!/bin/bash
# hourly compound paper loop (replica of box run_paper_loop.sh). PAPER ONLY.
SW="${SWAN_HOME:-$(cd "$(dirname "$0")/.." && pwd)}"; PY="$SW/.venv/bin/python"; cd "$SW/money/compound"; last=""
while true; do
  h=$(date -u +%Y%m%d%H); m=$(date -u +%M)
  if [ "$h" != "$last" ] && [ "$((10#$m))" -ge 5 ]; then
    if "$PY" "$SW/bin/guard.py" compound; then if "$PY" paper_run.py >> state/paper_loop.log 2>&1; then tail -2 state/paper_loop.log; echo "cycle_ok $(date -u +%FT%TZ)"; else echo "cycle_FAIL $(date -u +%FT%TZ)"; tail -5 state/paper_loop.log; fi; else echo "skipped (kill-switch) $(date -u +%FT%TZ)"; fi
    last=$h
  fi
  sleep 60
done
