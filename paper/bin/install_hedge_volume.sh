#!/bin/bash
# Installs the hedge_volume PAPER loop as its own LaunchAgent (RunAtLoad + KeepAlive). Touches no other com.swan.paper job.
set -e; SW="$(cd "$(dirname "$0")/.." && pwd)"; LA="$HOME/Library/LaunchAgents"; U=$(id -u); L="com.swan.paper.hedge_volume"; P="$LA/$L.plist"
mkdir -p "$LA" "$SW/logs" "$SW/state/hedge_volume"
"$SW/.venv/bin/python" -m pytest -q "$SW/lib/tests/test_hedge_volume.py" >/dev/null || { echo "tests failed, not installing"; exit 1; }
cat > "$P" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$L</string>
  <key>ProgramArguments</key><array><string>$SW/.venv/bin/python</string><string>$SW/bin/hedge_volume.py</string><string>run</string></array>
  <key>EnvironmentVariables</key><dict><key>SWAN_HOME</key><string>$SW</string><key>PATH</key><string>/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string><key>PYTHONUNBUFFERED</key><string>1</string></dict>
  <key>WorkingDirectory</key><string>$SW</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>60</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$SW/logs/hedge_volume.log</string>
  <key>StandardErrorPath</key><string>$SW/logs/hedge_volume.err.log</string>
</dict></plist>
PL
plutil -lint "$P" >/dev/null
launchctl bootout "gui/$U/$L" 2>/dev/null || true
launchctl bootstrap "gui/$U" "$P"
echo "loaded $L"; launchctl list | grep "$L"
