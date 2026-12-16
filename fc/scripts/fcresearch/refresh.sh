#!/bin/zsh
# Weekly research refresh: refetch public history up to today 00:00Z (old rows kept by merge),
# then rerun the replay, studies and audits. Public data only, no keys, no orders.
# Stops the whole run on the first 429/418 (FC_STOP_ON_429) so it never fights the live collectors.
set -euo pipefail
cd "${0:A:h}/../.."
export FC_STOP_ON_429=1 NODE_NO_WARNINGS=1
LOG_DIR="${FCRESEARCH_DIR:-$HOME/.perpdex-lab/fcresearch}/logs"
mkdir -p "$LOG_DIR"
ts() { date -u +%FT%TZ; }
step() { echo "$(ts) start $*"; node "$@"; echo "$(ts) done $1"; }
{
  echo "$(ts) refresh begin end=$(date -u +%F)"
  step scripts/fcresearch/acquire.mjs --force
  step scripts/fcresearch/acquire_x.mjs --force
  step scripts/fcresearch/research.mjs
  step scripts/fcresearch/studies.mjs
  step scripts/fcresearch/audit.mjs
  step scripts/fcresearch/breadth_acquire.mjs
  step scripts/fcresearch/breadth.mjs
  echo "$(ts) refresh ok"
} >> "$LOG_DIR/refresh.log" 2>&1
