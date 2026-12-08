#!/bin/bash
for p in /proc/[0-9]*/cmdline; do
  pid=${p#/proc/}; pid=${pid%/cmdline}
  [ "$pid" = "$$" ] && continue
  [ "$pid" = "$PPID" ] && continue
  cmd=$(tr '\0' ' ' < "$p" 2>/dev/null)
  case "$cmd" in
    *phone_llm_supervise*) kill "$pid" 2>/dev/null && echo "killed sup $pid" ;;
    *llama-server*38596*) kill "$pid" 2>/dev/null && echo "killed server $pid" ;;
  esac
done
