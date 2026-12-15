#!/bin/bash
# Build a new immutable Coach OS release from the committed HEAD; activate only
# after validation. No live source sync.
# Usage: COACH_OS_DEPLOY_ROOT=/srv/coachos ./scripts/deploy-coach-os-core.sh <ssh-host> [deploy-root]
# Refuses a dirty tree, a HEAD not on origin/main, or a HEAD that does not
# contain the live release's commit. COACH_OS_RELEASE_FORCE=1 skips those checks;
# the committed HEAD still ships, never uncommitted edits.
set -euo pipefail
HOST="${1:?Usage: deploy-coach-os-core.sh <ssh-host> [deploy-root]}"
DEPLOY_ROOT="${2:-${COACH_OS_DEPLOY_ROOT:-}}"
[ -n "$DEPLOY_ROOT" ] || { echo 'COACH_OS_DEPLOY_ROOT (or 2nd argument) is required'; exit 1; }
[[ "$HOST" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.@-]*$ ]] || { echo 'Invalid SSH host/alias'; exit 1; }
[[ "$DEPLOY_ROOT" =~ ^/[a-zA-Z0-9._/-]+$ ]] || { echo 'Invalid deploy root path'; exit 1; }
DEPLOY_ROOT="${DEPLOY_ROOT%/}"

SCRIPT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
LOCAL_DIR="$SCRIPT_DIR/tools/coach-os"
SHA="$(git -C "$SCRIPT_DIR" rev-parse HEAD)"
refuse() { echo "✗ $1 Set COACH_OS_RELEASE_FORCE=1 to ship $SHA anyway."; exit 1; }
if [ "${COACH_OS_RELEASE_FORCE:-}" != 1 ]; then
  [ -z "$(git -C "$SCRIPT_DIR" status --porcelain)" ] || refuse 'The working tree has uncommitted changes.'
  git -C "$SCRIPT_DIR" fetch -q origin main
  git -C "$SCRIPT_DIR" merge-base --is-ancestor "$SHA" origin/main || refuse "HEAD $SHA is not on origin/main."
fi
node "$SCRIPT_DIR/scripts/check-runtime.mjs"
EXPECTED_NODE="$(cat "$SCRIPT_DIR/.nvmrc")"
EXPECTED_NPM="$(node -p "require('$LOCAL_DIR/package.json').packageManager.slice(4)")"
[[ "$EXPECTED_NODE" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$EXPECTED_NPM" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
RELEASE_ID="$(node -e 'console.log(new Date().toISOString().replace(/[^0-9]/g, "") + "-" + require("node:crypto").randomUUID())')"
RELEASE_ROOT="$DEPLOY_ROOT/releases/$RELEASE_ID"
# Read-only: the commit the live web release was built from, empty before
# releases recorded one.
LIVE_SHA="$(ssh "$HOST" node - <<'LIVE'
const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const web = JSON.parse(execFileSync('pm2', ['jlist'], { encoding: 'utf8' })).find((app) => app.name === 'coach-os');
const entry = web?.pm2_env?.pm_exec_path;
if (entry) {
  try { process.stdout.write(JSON.parse(readFileSync(path.resolve(path.dirname(entry), '../../../../release.json'), 'utf8')).sha || ''); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}
LIVE
)"
if [ -z "$LIVE_SHA" ]; then
  echo '! The live release records no commit; skipping the older-than-live check.'
elif [ "${COACH_OS_RELEASE_FORCE:-}" != 1 ] && ! git -C "$SCRIPT_DIR" merge-base --is-ancestor "$LIVE_SHA" "$SHA" 2>/dev/null; then
  refuse "HEAD $SHA does not contain the live release $LIVE_SHA; this would roll Coach OS back."
fi
# Reject incompatible hosts before any transfer; reserve a unique final build path.
ssh "$HOST" bash -s -- "$EXPECTED_NODE" "$EXPECTED_NPM" "$RELEASE_ID" "$DEPLOY_ROOT" <<'PREFLIGHT'
set -euo pipefail
expected_node="$1"
expected_npm="$2"
release_id="$3"
deploy_root="$4"
[[ "$release_id" =~ ^[0-9]+-[a-f0-9-]+$ ]]
[[ "$deploy_root" =~ ^/[a-zA-Z0-9._/-]+$ ]]
node_version="$(node --version 2>/dev/null || true)"
npm_version="$(npm --version 2>/dev/null || true)"
if [ "$node_version" != "v$expected_node" ] || [ "$npm_version" != "$expected_npm" ]; then
  echo "✗ Coach OS requires Node $expected_node / npm $expected_npm; host has ${node_version:-none} / ${npm_version:-none}."
  echo 'Complete the separately authorized runtime and PM2 transition before deploying.'
  exit 1
fi
command -v make >/dev/null && command -v g++ >/dev/null
test -f "$deploy_root/tools/coach-os/.env"
umask 077
mkdir -p "$deploy_root/releases"
mkdir "$deploy_root/releases/$release_id"
mkdir -p "$deploy_root/releases/$release_id"/{tools/coach-os,src/components/anatomy,src/components/dashboard,src/lib,src/utils,src/styles,scripts}
PREFLIGHT

# Ship only committed Coach OS Core files: ignored local state never reaches the VM.
SOURCE_DIR="$(mktemp -d)"
trap 'rm -rf "$SOURCE_DIR"' EXIT
git -C "$SCRIPT_DIR" archive "$SHA" tools/coach-os src/lib src/components/InstructionMarkers.tsx \
  src/components/InstructionMarkers.module.css src/components/anatomy src/components/dashboard src/utils/date.ts src/styles/dashboard.css \
  scripts/coach-os-release.mjs scripts/coach-os-run-active.sh | tar -x -C "$SOURCE_DIR"

if [ -n "${COACH_OS_WRANGLER_FILE:-}" ]; then
  [ -f "$COACH_OS_WRANGLER_FILE" ] || { echo "✗ COACH_OS_WRANGLER_FILE '$COACH_OS_WRANGLER_FILE' not found."; exit 1; }
  cp "$COACH_OS_WRANGLER_FILE" "$SOURCE_DIR/wrangler.toml"
elif git -C "$SCRIPT_DIR" cat-file -e "$SHA:wrangler.toml" 2>/dev/null; then
  git -C "$SCRIPT_DIR" show "$SHA:wrangler.toml" > "$SOURCE_DIR/wrangler.toml"
fi

if [ -n "${COACH_OS_DEFAULTS_ENV:-}" ]; then
  [[ "$COACH_OS_DEFAULTS_ENV" =~ ^[a-zA-Z0-9._/-]+$ && "$COACH_OS_DEFAULTS_ENV" != /* && "$COACH_OS_DEFAULTS_ENV" != *..* ]] \
    || { echo 'Invalid COACH_OS_DEFAULTS_ENV path'; exit 1; }
  git -C "$SCRIPT_DIR" cat-file -e "$SHA:$COACH_OS_DEFAULTS_ENV" 2>/dev/null \
    || { echo "✗ COACH_OS_DEFAULTS_ENV '$COACH_OS_DEFAULTS_ENV' is not committed in $SHA."; exit 1; }
  git -C "$SCRIPT_DIR" show "$SHA:$COACH_OS_DEFAULTS_ENV" > "$SOURCE_DIR/tools/coach-os/tenant.defaults.env"
elif [ -n "${COACH_OS_DEFAULTS_ENV_FILE:-}" ]; then
  [ -f "$COACH_OS_DEFAULTS_ENV_FILE" ] \
    || { echo "✗ COACH_OS_DEFAULTS_ENV_FILE '$COACH_OS_DEFAULTS_ENV_FILE' not found."; exit 1; }
  cp "$COACH_OS_DEFAULTS_ENV_FILE" "$SOURCE_DIR/tools/coach-os/tenant.defaults.env"
fi

if [ -n "${COACH_OS_CORE_EXCLUDES:-}" ]; then
  IFS=',' read -r -a EXCLUDE_ITEMS <<< "$COACH_OS_CORE_EXCLUDES"
  for raw_exclude in "${EXCLUDE_ITEMS[@]}"; do
    rel="${raw_exclude#"${raw_exclude%%[![:space:]]*}"}"
    rel="${rel%"${rel##*[![:space:]]}"}"
    [ -n "$rel" ] || continue
    [[ "$rel" =~ ^(src|tools/coach-os)/[a-zA-Z0-9._/-]+$ && "$rel" != *..* ]] \
      || { echo "Invalid COACH_OS_CORE_EXCLUDES path: $rel"; exit 1; }
    rm -rf "$SOURCE_DIR/$rel"
  done
fi

echo "→ Staging $SHA to $HOST:$RELEASE_ROOT"
rsync -az --delete \
  --exclude='node_modules' --exclude='dist' \
  --exclude='*.db*' --exclude='*.sqlite*' \
  --exclude='.env*' --exclude='.session-data' --exclude='.e2e-state' \
  --exclude='*.log' --exclude='.astro' \
  "$SOURCE_DIR/tools/coach-os/" "$HOST:$RELEASE_ROOT/tools/coach-os/"
# Shared imports retain their repository-relative paths within this release.
rsync -az "$SOURCE_DIR/src/lib/" "$HOST:$RELEASE_ROOT/src/lib/"
rsync -az "$SOURCE_DIR/src/components/InstructionMarkers.tsx" \
  "$SOURCE_DIR/src/components/InstructionMarkers.module.css" "$HOST:$RELEASE_ROOT/src/components/"
rsync -az "$SOURCE_DIR/src/components/anatomy/" "$HOST:$RELEASE_ROOT/src/components/anatomy/"
rsync -az "$SOURCE_DIR/src/components/dashboard/" "$HOST:$RELEASE_ROOT/src/components/dashboard/"
rsync -az "$SOURCE_DIR/src/utils/date.ts" "$HOST:$RELEASE_ROOT/src/utils/"
rsync -az "$SOURCE_DIR/src/styles/dashboard.css" "$HOST:$RELEASE_ROOT/src/styles/"
if [ -f "$SOURCE_DIR/wrangler.toml" ]; then
  rsync -az "$SOURCE_DIR/wrangler.toml" "$HOST:$RELEASE_ROOT/wrangler.toml"
fi
# Cron jobs run Coach OS scripts through the active release's copy of the wrapper.
rsync -az "$SOURCE_DIR/scripts/coach-os-release.mjs" "$SOURCE_DIR/scripts/coach-os-run-active.sh" "$HOST:$RELEASE_ROOT/scripts/"
ssh "$HOST" node "$RELEASE_ROOT/scripts/coach-os-release.mjs" \
  "$RELEASE_ROOT" "$DEPLOY_ROOT/tools/coach-os" "$EXPECTED_NODE" "$EXPECTED_NPM" "$SHA"
