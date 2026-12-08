#!/bin/bash
# Kill voice/converse daemons only — match python processes whose args END with
# the daemon script; never match shells (excludes self, parent, and any bash).
SELF=$$; PARENT=$PPID
for p in /proc/[0-9]*/cmdline; do
  pid=${p#/proc/}; pid=${pid%/cmdline}
  [ "$pid" = "$SELF" ] && continue
  [ "$pid" = "$PARENT" ] && continue
  cmd=$(tr '\0' '\n' < "$p" 2>/dev/null)
  first=$(echo "$cmd" | head -1)
  case "$first" in *python*) ;; *) continue;; esac
  case "$cmd" in
    *voice_daemon.py*|*converse_daemon.py*) kill "$pid" 2>/dev/null && echo "killed $pid" ;;
  esac
done
