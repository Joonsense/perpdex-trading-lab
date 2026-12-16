#!/bin/bash
# hourly SWAN Evidence Agent (replica of box run_evidence_agent.sh). PAPER ONLY.
SW="${SWAN_HOME:-$(cd "$(dirname "$0")/.." && pwd)}"; PY="$SW/.venv/bin/python"; export MONEY_ROOT="$SW/money"; cd "$SW/money/build/perp-router"
while true; do
  if "$PY" "$SW/bin/guard.py" evidence; then
    "$PY" -m evidence_agent.agent >> journal/agent.log 2>&1 && echo "cycle_ok $(date -u +%FT%TZ)"; "$PY" -m evidence_agent.dashboard >/dev/null 2>&1
  else echo "skipped (kill-switch) $(date -u +%FT%TZ)"; fi
  sleep 3600
done
