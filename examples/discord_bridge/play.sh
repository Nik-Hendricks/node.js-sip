#!/usr/bin/env bash
# Queue music on the running Discord bridge from the shell.
#
#   ./play.sh '$play https://open.spotify.com/track/...'
#   ./play.sh '$play https://www.youtube.com/watch?v=...'
#   ./play.sh '$queue'
#   ./play.sh '$skip'
#   ./play.sh '$pause'
#   ./play.sh '$stop'
#
# The leading $ is optional; a bare URL means $play.
cmd="$*"
[ -z "$cmd" ] && cmd='$queue'
case "$cmd" in
    http*|www.*) cmd="\$play $cmd" ;;
esac
[[ "$cmd" != \$* ]] && cmd="\$$cmd"

curl -sS --max-time 10 -X POST --data-binary "$cmd" \
    "http://127.0.0.1:${MUSIC_CONTROL_PORT:-8102}/cmd"