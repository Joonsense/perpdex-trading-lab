#!/bin/bash
# Stops and removes only the hedge_volume LaunchAgent. State (state/hedge_volume/) and logs are kept.
SW="$(cd "$(dirname "$0")/.." && pwd)"; U=$(id -u); L="com.swan.paper.hedge_volume"; P="$HOME/Library/LaunchAgents/$L.plist"
launchctl bootout "gui/$U/$L" 2>/dev/null && echo "stopped $L" || echo "$L was not loaded"
rm -f "$P" && echo "removed $P"
echo "state kept in $SW/state/hedge_volume (delete by hand if you want a fresh start)"
