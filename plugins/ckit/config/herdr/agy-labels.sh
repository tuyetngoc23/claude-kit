#!/bin/sh
# ckit: tells herdr why an Antigravity pane waits. `ckit herdr apply` installs this file and
# `ckit herdr off` removes it. Antigravity reads a JSON object from stdout, so it always prints {}.
input=$(cat)
echo '{}'
[ "${HERDR_ENV:-}" = 1 ] && [ -n "${HERDR_PANE_ID:-}" ] || exit 0
herdr=${HERDR_BIN_PATH:-herdr}

report() {
  source=$1
  shift
  "$herdr" pane report-metadata "$HERDR_PANE_ID" --source "ckit:agy-$source" --agent agy "$@" \
    >/dev/null 2>&1
}

case ${1:-} in
  question) report ask --state-label 'blocked=❓ question' ;;
  permission) report ask --state-label 'blocked=🔐 permission' ;;
  answered) report ask --clear-state-labels ;;
  stop)
    report ask --clear-state-labels
    # Only an explicit true counts as idle: protojson may leave out a false field, and it
    # varies the space after the colon.
    case $input in
      *'"fullyIdle":true'* | *'"fullyIdle": true'*) report bg --clear-state-labels ;;
      *) report bg --state-label 'idle=⏳ background work' --state-label 'done=⏳ background work' ;;
    esac
    ;;
esac
exit 0
