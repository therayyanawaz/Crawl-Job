#!/usr/bin/env bash
# W45 — return to the last commit that was verified as healthy.
#
# USAGE:
#   sudo -u crawl-job bash deploy/rollback.sh            # back to a recorded verified release
#   sudo -u crawl-job bash deploy/rollback.sh <commit>   # back to a named release
#   sudo -u crawl-job bash deploy/rollback.sh --dry-run  # print the plan, change nothing
#
# The marker is only written after the health probe passes, so the
# commit it names was demonstrated to run. Nothing here guesses: if there is no
# marker and no commit argument, it stops.
#
# EXIT CODES: 0 healthy or no change, 1 failed, 2 no valid rollback target.

set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MARKER="${PROJECT_DIR}/storage/deploy/last-known-good.json"
SERVICE_NAME="crawl-job"

red()   { printf '\033[31m%s\033[0m\n' "$*"; }
green() { printf '\033[32m%s\033[0m\n' "$*"; }
blue()  { printf '\033[34m%s\033[0m\n' "$*"; }

# Hold the helper in memory: the target checkout can predate the helper file.
release_marker() { node --input-type=module - "$@" <<< "$RELEASE_MARKER_SOURCE"; }
resolve_commit() { git -C "$PROJECT_DIR" rev-parse --verify --end-of-options "${1}^{commit}" 2>/dev/null; }

DRY_RUN=0
REQUESTED=""
for arg in "$@"; do
    case "$arg" in
        --dry-run) DRY_RUN=1 ;;
        -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
        -*) red "Unknown argument: $arg"; exit 2 ;;
        *)
            if [[ -n "$REQUESTED" ]]; then
                red "Supply at most one commit or tag."
                exit 2
            fi
            REQUESTED="$arg"
            ;;
    esac
done

if ! CURRENT="$(resolve_commit HEAD)"; then
    red "Cannot resolve the checked-out commit."
    exit 2
fi
# Refuse local edits before reading or running any working-tree helpers.
if ! DIRTY="$(git -C "$PROJECT_DIR" status --porcelain=v1 --untracked-files=no)"; then
    red "Could not check the working tree; nothing was changed."
    exit 1
fi
if [[ -n "$DIRTY" ]]; then
    red "Tracked files have staged or unstaged changes. Commit or save them before rollback."
    exit 1
fi
if ! RELEASE_MARKER_SOURCE="$(cat "${PROJECT_DIR}/deploy/release-marker.mjs")"; then
    red "Cannot read the release marker helper."
    exit 2
fi
if [[ -z "$REQUESTED" ]]; then
    REQUESTED="$(release_marker plan "$MARKER" "$CURRENT")" || exit 2
fi
if ! TARGET="$(resolve_commit "$REQUESTED")"; then
    red "$REQUESTED is not a commit in this repository."
    exit 2
fi

blue "Current:  $CURRENT"
blue "Rolling back to: $TARGET"
if [[ "$CURRENT" == "$TARGET" ]]; then
    green "Already on $TARGET; nothing to do."
    exit 0
fi
# Explicit targets may work before the first deployment, but corrupt marker
# data must be reported before checkout or a service change.
release_marker validate "$MARKER" "$CURRENT" || exit 2

if [[ "$DRY_RUN" == "1" ]]; then
    blue "Dry run: would check out $TARGET, install, build, restart $SERVICE_NAME."
    exit 0
fi

# Keep the old commit reachable. A regular checkout also refuses colliding local
# files, including ignored files, instead of trying to preserve them itself.
BACKUP="rollback-backup-$(date -u '+%Y%m%dT%H%M%S')-$$"
git -C "$PROJECT_DIR" branch "$BACKUP" "$CURRENT"
if ! git -C "$PROJECT_DIR" checkout --detach --no-overwrite-ignore "$TARGET"; then
    red "Checkout refused; the build and service were not touched."
    exit 1
fi
cd "$PROJECT_DIR"
npm ci --include=dev --ignore-scripts
npm exec --offline -- tsc
node dist/utils/preflight.js

sudo systemctl restart "$SERVICE_NAME"
sleep 15

if node dist/healthcheck.js >/dev/null 2>&1; then
    if ! release_marker rollback "$MARKER" "$TARGET" "$(node --version)" "$(whoami)"; then
        red "Health passed on $TARGET, but the rollback marker could not be recorded."
        exit 1
    fi
    green "Rolled back to $TARGET; health probe passed."
    exit 0
fi

red "Rolled back to $TARGET, but the health probe failed. Inspect: sudo journalctl -u $SERVICE_NAME -n 100"
exit 1
