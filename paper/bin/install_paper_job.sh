#!/bin/bash
# Installs one PAPER loop as its own LaunchAgent (RunAtLoad + KeepAlive), after its tests pass. Touches no other job.
# usage: install_paper_job.sh <name> <tests file or -> <script> [args...]     e.g. install_paper_job.sh zoo lib/tests/test_zoo.py bin/zoo.py run
set -e; SW="$(cd "$(dirname "$0")/.." && pwd)"; LA="$HOME/Library/LaunchAgents"; U=$(id -u)
N="$1"; T="$2"; shift 2; L="com.swan.paper.$N"; P="$LA/$L.plist"; mkdir -p "$LA" "$SW/logs"
[ "$T" = "-" ] || "$SW/.venv/bin/python" -m pytest -q "$SW/$T" >/dev/null || { echo "tests failed, not installing"; exit 1; }
ARGS="<string>$SW/.venv/bin/python</string><string>$SW/$1</string>"; shift; for a in "$@"; do ARGS="$ARGS<string>$a</string>"; done
cat > "$P" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$L</string>
  <key>ProgramArguments</key><array>$ARGS</array>
  <key>EnvironmentVariables</key><dict><key>SWAN_HOME</key><string>$SW</string><key>PATH</key><string>/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string><key>PYTHONUNBUFFERED</key><string>1</string></dict>
  <key>WorkingDirectory</key><string>$SW</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>60</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$SW/logs/$N.log</string>
  <key>StandardErrorPath</key><string>$SW/logs/$N.err.log</string>
</dict></plist>
PL
plutil -lint "$P" >/dev/null
launchctl bootout "gui/$U/$L" 2>/dev/null || true
launchctl bootstrap "gui/$U" "$P"
echo "loaded $L"; launchctl list | grep "$L"
