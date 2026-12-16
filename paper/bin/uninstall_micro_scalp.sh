#!/bin/bash
# Stops and removes only the micro_scalp LaunchAgent. State (state/micro_scalp/) and logs are kept.
SW="$(cd "$(dirname "$0")/.." && pwd)"; U=$(id -u); L="com.swan.paper.micro_scalp"; P="$HOME/Library/LaunchAgents/$L.plist"
launchctl bootout "gui/$U/$L" 2>/dev/null && echo "stopped $L" || echo "$L was not loaded"
rm -f "$P" && echo "removed $P"
echo "state kept in $SW/state/micro_scalp (delete by hand if you want a fresh \$100 start)"
