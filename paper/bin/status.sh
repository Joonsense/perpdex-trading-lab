#!/bin/bash
exec "${SWAN_HOME:-$(cd "$(dirname "$0")/.." && pwd)}/.venv/bin/python" "${SWAN_HOME:-$(cd "$(dirname "$0")/.." && pwd)}/bin/status.py"
