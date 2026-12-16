#!/bin/bash
# Hourly unified market collector (owner 2026-10-20, option B): swanperp venues not on swan -> Postgres.
# launchd com.swan.market-collector, minute :02. One run at a time (lock in collect.py). PAPER / DATA ONLY.
SW="${SWAN_HOME:-$(cd "$(dirname "$0")/.." && pwd)}"
set -a; . "$HOME/.perpdex-lab/swan-market.env"; set +a
cd "$SW/lib" && exec "$SW/.venv/bin/python" -m swanperp.collect "$@"
