#!/bin/bash
# Supervise converse_daemon (autonomous phone brain).
# DEEP_LEN=0 routes EVERY phone turn to the qwen4 deep lane (the fast model
# remains only as an automatic fallback if the deep lane errors).
export DEEP_LEN=0
while true; do
  /tmp/vosk-venv/bin/python /root/node.js-sip/phone-agent/converse_daemon.py >> /tmp/converse_daemon.log 2>&1
  echo "[converse_supervisor] $(date -Is) converse_daemon exited, restarting" >> /tmp/converse_daemon.log
  sleep 1
done
