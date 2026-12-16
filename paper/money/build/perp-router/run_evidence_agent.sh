#!/bin/bash
# hourly SWAN Evidence Agent (paper only). Stop: pkill -f run_evidence_agent.sh
cd "$(dirname "$0")"; [ -f .env ] && set -a && . ./.env && set +a
while true; do /workspace/money/backtest/.venv/bin/python -m evidence_agent.agent >> journal/agent.log 2>&1; /workspace/money/backtest/.venv/bin/python -m evidence_agent.dashboard >/dev/null 2>&1; sleep 3600; done
