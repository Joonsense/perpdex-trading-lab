#!/usr/bin/env bash
# Runs each tests folder in its own pytest process (several projects share module names such as run.py).
set -u
cd "$(dirname "$0")"
PY=${PY:-.venv/bin/python}
fail=0
for d in lib/tests products/funding-bot/tests money/tournament/tests money/micro100/tests \
         money/build/perp-funding-comparator/tests money/build/perp-router/tests; do
  printf '%-45s ' "$d"
  out=$("$PY" -m pytest -q -p no:cacheprovider "$d" 2>&1); rc=$?
  echo "$out" | tail -1
  [ $rc -ne 0 ] && { echo "$out" | grep -E '^(FAILED|ERROR)'; fail=1; }
done
exit $fail
