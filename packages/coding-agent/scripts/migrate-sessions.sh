#!/usr/bin/env bash
# Migrate legacy root sessions. Usage: ./migrate-sessions.sh [--dry-run]
set -e
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
exec node --conditions=pi-source "$SCRIPT_DIR/migrate-sessions.ts" "${PI_AGENT_DIR:-$HOME/.pi/agent}" "$@"
