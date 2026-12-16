#!/bin/bash
# Installs/reloads PAPER loops as LaunchAgents (RunAtLoad + KeepAlive). PAPER ONLY.
# Usage: bash bin/install_launchd.sh [name ...]  (default: compound signals evidence; compound_all = carry scanner, bin/loop_compound_all.sh)
set -e; SW="$(cd "$(dirname "$0")/.." && pwd)"; LA="$HOME/Library/LaunchAgents"; mkdir -p "$LA" "$SW/logs"; U=$(id -u)
for n in ${@:-compound signals evidence}; do
  [ -f "$SW/bin/loop_$n.sh" ] || { echo "no bin/loop_$n.sh"; exit 1; }
  L="com.swan.paper.$n"; P="$LA/$L.plist"
  cat > "$P" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$L</string>
  <key>ProgramArguments</key><array><string>/bin/bash</string><string>$SW/bin/loop_$n.sh</string></array>
  <key>EnvironmentVariables</key><dict><key>SWAN_HOME</key><string>$SW</string><key>PATH</key><string>/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string><key>PYTHONUNBUFFERED</key><string>1</string></dict>
  <key>WorkingDirectory</key><string>$SW</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>60</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$SW/logs/$n.log</string>
  <key>StandardErrorPath</key><string>$SW/logs/$n.err.log</string>
</dict></plist>
PL
  plutil -lint "$P" >/dev/null
  launchctl bootout "gui/$U/$L" 2>/dev/null || true
  launchctl bootstrap "gui/$U" "$P"
  echo "loaded $L"
done
