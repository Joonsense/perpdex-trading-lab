#!/bin/bash
# Stops and removes one PAPER LaunchAgent by name (state and logs kept). usage: uninstall_paper_job.sh <name>
U=$(id -u); L="com.swan.paper.$1"; P="$HOME/Library/LaunchAgents/$L.plist"
launchctl bootout "gui/$U/$L" 2>/dev/null && echo "stopped $L" || echo "$L was not loaded"; rm -f "$P" && echo "removed $P"
