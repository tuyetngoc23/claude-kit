#!/bin/sh
# ckit: tells herdr why an Antigravity pane waits. `ckit herdr apply` installs this file and
# `ckit herdr off` removes it. Antigravity reads a JSON object from stdout, so it always prints {}.
# protojson spaces its output differently from build to build, so the white space goes first.
input=$(tr -d ' \t\r\n')
echo '{}'
[ "${HERDR_ENV:-}" = 1 ] || exit 0
pane=${HERDR_PANE_ID:-}
case $pane in '' | *[!A-Za-z0-9:._-]*) exit 0 ;; esac
herdr=${HERDR_BIN_PATH:-herdr}
plan='📋 plan approval'
# One empty file per tool call that is open: <pane>,<conversation>,<step>,<id>,<tool>.
calls=${CLAUDE_KIT_STATE_DIR:-${XDG_STATE_HOME:-${HOME:-}/.local/state}/claude-kit}/herdr/agy

conv=x
case $input in
  *'"conversationId":"'*)
    conv=${input#*'"conversationId":"'}
    conv=${conv%%'"'*}
    case $conv in '' | *[!A-Za-z0-9-]*) conv=x ;; esac
    ;;
esac

report() {
  source=$1
  shift
  "$herdr" pane report-metadata "$pane" --source "ckit:agy-$source" --agent agy "$@" \
    >/dev/null 2>&1
}

# Prints the step, the id and the name of a tool call. The keys of a payload come sorted: `name`
# ends the call and `transcriptPath` follows it. awk reads megabytes in one pass.
call() {
  printf %s "$input" | awk '{
    step = "999999"; id = "x"; name = ""
    if (match($0, /"stepIdx":[0-9]+,"toolCall":/))
      step = sprintf("%06d", substr($0, RSTART + 10, RLENGTH - 22) % 1000000)
    if (match($0, /"name":"[A-Za-z0-9_.-]+"[}],"transcriptPath":/) && RLENGTH < 77) {
      name = substr($0, RSTART + 8, RLENGTH - 28)
      before = substr($0, RSTART < 81 ? 1 : RSTART - 80, RSTART < 81 ? RSTART - 1 : 80)
      if (match(before, /"id":"[A-Za-z0-9_-]+",$/)) id = substr(before, RSTART + 6, RLENGTH - 8)
    }
    print step, id, name
  }'
}

# Calls made together ask in no fixed order, and one that runs is open too: every name is said.
# A question always waits for an answer, so it goes before a permission.
reason() {
  label=
  names=
  more=
  count=0
  for file; do
    tool=${file##*,}
    if [ "$tool" = ask_question ]; then
      label='❓ question'
      return
    fi
    label='🔐 permission'
    [ -n "$tool" ] || continue
    case ", $names, " in *", $tool, "*) continue ;; esac
    if [ "$count" -ge 3 ]; then
      more=', …'
      continue
    fi
    names=${names:+$names, }$tool
    count=$((count + 1))
  done
  [ -z "$names" ] || label="$label · $names$more"
}

tell() {
  reason "$@"
  if [ -n "$label" ]; then
    report ask --state-label "blocked=$label"
  else
    report ask --clear-state-labels
  fi
}

# Hooks of calls made together run side by side, and no hook runs when a call is refused. So
# this looks again after it has told herdr, until the open calls are the ones it has told.
settle() {
  told=unset
  for round in 1 2 3 4 5; do
    set -- "$calls/$pane,"*
    case ${1:-} in *'*') set -- ;; esac
    [ "$*" != "$told" ] || return 0
    told=$*
    tell "$@"
  done
}

# Forgets the open calls of this conversation, or of the whole pane when it has no name.
wipe() {
  if [ "$conv" = x ]; then set -- "$calls/$pane,"*; else set -- "$calls/$pane,$conv,"*; fi
  case ${1:-} in *'*') return 1 ;; esac
  rm -f "$@"
}

case ${1:-} in
  pre | post) set -- "$1" $(call) ;;
esac
key="$pane,$conv,${2:-999999},${3:-x},${4:-}"

case ${1:-} in
  pre)
    [ -d "$calls" ] || mkdir -p "$calls" 2>/dev/null
    if { printf '' >"$calls/$key"; } 2>/dev/null; then settle; else tell "$key"; fi
    ;;
  post)
    [ ! -e "$calls/$key" ] || rm -f "$calls/$key"
    settle
    # A plan is a file written with this flag; the turn then ends and waits for the review.
    case $input in
      *'"RequestFeedback":true'*)
        report plan --state-label "blocked=$plan" --state-label "idle=$plan" \
          --state-label "done=$plan"
        ;;
    esac
    ;;
  turn)
    # Only the first model call of a turn answers a review, and a subagent starts turns too.
    first=1
    case $input in
      *'"invocationNum":0,'* | *'"invocationNum":0}'*) ;;
      *'"invocationNum":'*) first= ;;
    esac
    case $input in
      *'"rootConversationId":"'"$conv"'"'* | *'"rootConversationId":""'*) ;;
      *'"rootConversationId":"'*) first= ;;
    esac
    # A model is called once the calls of its conversation are over; a new turn starts with none.
    if [ -n "$first" ]; then
      conv=x
      report plan --clear-state-labels
      wipe
      settle
    else
      wipe && settle
    fi
    ;;
  stop)
    # Only an explicit true counts as idle: protojson may leave out a field that is false.
    case $input in
      *'"fullyIdle":true'*)
        conv=x
        report bg --clear-state-labels
        ;;
      *) report bg --state-label 'idle=⏳ background work' --state-label 'done=⏳ background work' ;;
    esac
    wipe
    settle
    ;;
esac
exit 0
