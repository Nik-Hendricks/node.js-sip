#!/usr/bin/env bash
# say.sh — speak text into the active call (live audio mode).
#
# Usage: say.sh "Hello, this is the agent. How can I help?"
#        say.sh -v en-gb "Mind if I ask a question?"
#
# Pipeline: espeak-ng TTS -> ffmpeg (8 kHz mono mu-law) -> TCP audio socket
# (PHONE_AUDIO_PORT, default 8100) -> bridge live push -> RTP -> caller's phone.
# Requires the call to be in live audio mode: {"cmd":"audio_mode","mode":"live"}
set -euo pipefail

HOST="${PHONE_AUDIO_HOST:-127.0.0.1}"
PORT="${PHONE_AUDIO_PORT:-8100}"
VOICE="${ESPEAK_VOICE:-en-us}"
SPEED="${ESPEAK_SPEED:-160}"

args=()
if [ "${1:-}" = "-v" ]; then VOICE="$2"; shift 2; fi
TEXT="$*"
[ -n "$TEXT" ] || { echo "usage: say.sh [-v voice] \"text\"" >&2; exit 2; }

TMP=$(mktemp /tmp/say_XXXX.wav)
trap 'rm -f "$TMP" "$TMP.ulaw"' EXIT

espeak-ng -v "$VOICE" -s "$SPEED" --stdout -w "$TMP" -- "$TEXT"
ffmpeg -y -v error -i "$TMP" -ar 8000 -ac 1 -c:a pcm_mulaw -f mulaw "$TMP.ulaw"

# Send raw mu-law over the audio socket; ffmpeg prints completion to stderr.
{
  cat "$TMP.ulaw"
} | timeout 30 bash -c "cat > /dev/tcp/$HOST/$PORT" 2>/dev/null && echo "said: $TEXT"