#!/bin/bash
# Keep the voice daemon (STT + TTS) alive. Uses the vosk venv python
# (faster-whisper + piper live there).
cd /root/node.js-sip/phone-agent
export PYTHONUNBUFFERED=1
while true; do
  /tmp/vosk-venv/bin/python voice_daemon.py >> /tmp/voice_daemon.log 2>&1
  echo "[sup] voice daemon exited ($?), restarting in 2s" >> /tmp/voice_daemon.log
  sleep 2
done