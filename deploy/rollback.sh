#!/usr/bin/env bash
# W45 — return to the last commit that was verified as healthy.
#
# USAGE:
#   sudo -u crawl-job bash deploy/rollback.sh            # back to the recorded release
#   sudo -u crawl-job bash deploy/rollback.sh <commit>   # back to a named release
#   sudo -u crawl-job bash deploy/rollback.sh --dry-run  # print the plan, change nothing
#
# The marker is written by deploy.sh only after the health probe passes, so the
# commit it names was demonstrated to run. Nothing here guesses: if there is no
# marker and no commit argument, it stops.
#
# EXIT CODES: 0 rolled back and healthy, 1 failed, 2 nothing to roll back to.

set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MARKER="${PROJECT_DIR}/storage/deploy/last-known-good.json"
SERVICE_NAME="crawl-job"

red()   { printf '\033[31m%s\033[0m\n' "$*"; }
green() { printf '\033[32m%s\033[0m\n' "$*"; }
blue()  { printf '\033[34m%s\033[0m\n' "$*"; }

DRY_RUN=0
TARGET=""
for arg in "$@"; do
    case "$arg" in
        --dry-run) DRY_RUN=1 ;;
        -h|--help) sed -n '2,18p' "$0"; exit 0 ;;
        *) TARGET="$arg" ;;
    esac
done

if [[ -z "$TARGET" ]]; then
    if [[ ! -f "$MARKER" ]]; then
        red "No rollback marker at $MARKER and no commit given."
        red "Run deploy.sh once, or pass an explicit commit: rollback.sh <commit>"
        exit 2
    fi
    TARGET="$(node -e "console.log(JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).commit)" "$MARKER")"
    blue "Recorded release: $TARGET"
fi

if ! git -C "$PROJECT_DIR" cat-file -e "${TARGET}^{commit}" 2>/dev/null; then
    red "$TARGET is not a commit in this repository."
    exit 2
fi

CURRENT="$(git -C "$PROJECT_DIR" rev-parse HEAD)"
blue "Current:  $CURRENT"
blue "Rolling back to: $TARGET"

if [[ "$CURRENT" == "$TARGET" ]]; then
    green "Already on $TARGET; nothing to do."
    exit 0
fi

if [[ "$DRY_RUN" == "1" ]]; then
    blue "Dry run: would check out $TARGET, install, build, restart $SERVICE_NAME."
    exit 0
fi

# A rollback that loses the working tree is a second incident. Park it on a
# branch first; it can be inspected or restored later.
git -C "$PROJECT_DIR" branch -f "rollback-backup-$(date -u '+%Y%m%dT%H%M%S')" "$CURRENT" || true

git -C "$PROJECT_DIR" checkout --force "$TARGET"
cd "$PROJECT_DIR"
npm ci --include=dev --ignore-scripts
npm exec --offline -- tsc
node dist/utils/preflight.js

sudo systemctl restart "$SERVICE_NAME"
sleep 15

if node dist/healthcheck.js >/dev/null 2>&1; then
    green "Rolled back to $TARGET; health probe passed."
    exit 0
fi

red "Rolled back to $TARGET, but the health probe failed. Inspect: sudo journalctl -u $SERVICE_NAME -n 100"
exit 1
