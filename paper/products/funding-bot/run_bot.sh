#!/bin/bash
# Hourly wrapper for launchd. Reads optional .env (TELEGRAM_BOT_TOKEN, TELEGRAM_CHANNEL_ID, WAITLIST_URL, DRY_RUN).
cd "$(dirname "$0")" || exit 1
set -a; [ -f .env ] && . ./.env; set +a
export DRY_RUN="${DRY_RUN:-1}"
PY="${PY:-$(cd "$(dirname "$0")/../.." && pwd)/.venv/bin/python}"; [ -x "$PY" ] || PY=python3
mkdir -p logs
"$PY" run.py "$@" >> logs/bot.log 2>> logs/bot.err.log
