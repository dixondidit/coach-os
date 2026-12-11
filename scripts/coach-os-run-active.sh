#!/bin/bash
# Run a Coach OS script from the active web release, the way the Today Sync
# button does: the release's code and tsx, the caller's working directory.
# Cron calls it from the stable tree, so .env, coach.db and .session-data
# resolve there:
#   cd <deploy-root>/tools/coach-os && <deploy-root>/active/scripts/coach-os-run-active.sh ingest
# The session worker's PM2 entry (tools/coach-os/ecosystem.sessions.config.cjs)
# passes `--env-file FILE` first, so Node loads that file and a missing one is
# a fatal start error:
#   coach-os-run-active.sh --env-file <deploy-root>/tools/coach-os/.env process-session-jobs
# The script argument names a file in tools/coach-os/src/scripts without `.ts`;
# any further arguments pass through. The release is resolved once, so a deploy
# that moves <deploy-root>/active mid-run does not mix two releases.
set -euo pipefail
usage() { echo 'Usage: coach-os-run-active.sh [--env-file FILE] SCRIPT [ARGS...]' >&2; exit 2; }
ENV_FILE=
if [ "${1:-}" = --env-file ]; then
  ENV_FILE="${2:-}"
  [ -n "$ENV_FILE" ] || usage
  shift 2
fi
[[ "${1:-}" =~ ^[a-z0-9-]+$ ]] || usage
APP="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)/tools/coach-os"
SCRIPT="$APP/src/scripts/$1.ts"
[ -f "$SCRIPT" ] || { echo "No such Coach OS script: $SCRIPT" >&2; exit 2; }
shift
if [ -n "$ENV_FILE" ]; then
  exec node "--env-file=$ENV_FILE" --import "$APP/node_modules/tsx/dist/loader.mjs" "$SCRIPT" "$@"
fi
exec node --import "$APP/node_modules/tsx/dist/loader.mjs" "$SCRIPT" "$@"
