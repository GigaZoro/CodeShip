#!/usr/bin/env bash
# AB#22358: the failing-first proof, then the pre-review gate. Run from the root of a prepared checkout.
head_sha=c9c8ebe4d937da2e4bced011e8b059d8d2d1f2e7
base_sha=7c12139c5c0e3579cb399bfd7888c3c8b87c113c
here="$(cd "$(dirname "$0")" && pwd)"
[ "$(git rev-parse HEAD)" = "$head_sha" ] || { echo "HEAD is not $head_sha"; exit 7; }
[ -z "$(git status --porcelain)" ] || { echo "the checkout has edits"; git status --short | head; exit 7; }
uptime
node "$HOME/.agents/tools/revert-proof.mjs" --worktree . --base "$base_sha" --head "$head_sha" --log "$here/logs" --minutes 15 --spec "$here/cases.json"
proof=$?
echo "proof exit $proof"
[ -z "$(git status --porcelain)" ] || { echo "the checkout is not clean after the proof"; git status --short | head; exit 9; }
[ "$proof" = 0 ] || exit 8
CHECK_CHANGED_FAIL_FAST=1 CHECK_CHANGED_TEST_STEP_MAX=21600 vp run check:changed
gate=$?
uptime
echo "proof exit $proof, check:changed exit $gate"
exit "$gate"
