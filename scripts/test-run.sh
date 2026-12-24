#!/usr/bin/env bash
# Test wrapper: `scripts/test-run.sh <command…>` runs the command at nice -n 10
# while holding one of HADRON_TEST_SLOTS (default 2) machine-wide slots, so every
# worktree and subagent together run at most that many test runs at once; a caller
# without a slot waits in line. `npm test` and `npm run test:e2e` go through it;
# wrap a single suite the same way: scripts/test-run.sh node test/unit/test-x.js
# Without flock(1) (macOS) the command only gets the nice.
set -u
[ $# -gt 0 ] || { echo "usage: scripts/test-run.sh <command…>" >&2; exit 2; }
NICE=(nice -n 10)
# A run started by a wrapped run already holds a slot.
if [ -n "${HADRON_TEST_SLOT:-}" ] || ! command -v flock >/dev/null 2>&1; then
  exec "${NICE[@]}" "$@"
fi
SLOTS=${HADRON_TEST_SLOTS:-2}
DIR=${HADRON_TEST_SLOT_DIR:-/tmp/hadron-test-slots-$(id -u)}
mkdir -p "$DIR" && chmod 700 "$DIR" 2>/dev/null
waited=0
while :; do
  for i in $(seq 1 "$SLOTS"); do
    exec 9>"$DIR/slot-$i"
    if flock -n 9; then
      [ "$waited" -gt 0 ] && echo "[test-run] got slot $i after ${waited}s" >&2
      # The wrapper holds the slot and the command does not inherit it (9>&-):
      # a server a crashed suite leaves behind can never keep a slot taken.
      HADRON_TEST_SLOT=$i "${NICE[@]}" "$@" 9>&- &
      child=$!
      trap 'kill -TERM "$child" 2>/dev/null' TERM INT HUP
      wait "$child"; code=$?
      # a trapped signal interrupts wait: collect the command's own exit
      kill -0 "$child" 2>/dev/null && { wait "$child"; code=$?; }
      exit "$code"
    fi
    exec 9>&-
  done
  [ "$waited" -eq 0 ] && echo "[test-run] $SLOTS test runs already going on this machine — waiting for a slot" >&2
  sleep 5; waited=$((waited + 5))
done
